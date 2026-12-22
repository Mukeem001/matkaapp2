import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import axios from "axios";
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db, depositsTable, usersTable } from "@workspace/db";

type GatewayCheckoutStatus = {
  status?: unknown;
  merchantConfirmed?: unknown;
  canFulfill?: unknown;
  merchantOrderId?: unknown;
  baseAmount?: unknown;
};

function getTokenEncryptionKey(): Buffer {
  const encodedKey = process.env.PAY_GATEWAY_TOKEN_ENCRYPTION_KEY;
  if (!encodedKey) {
    throw new Error("PAY_GATEWAY_TOKEN_ENCRYPTION_KEY is not configured");
  }

  const key = Buffer.from(encodedKey, "base64");
  if (key.length !== 32 || key.toString("base64") !== encodedKey) {
    throw new Error("PAY_GATEWAY_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  return key;
}

export function validateGatewayTokenEncryptionKey(): void {
  getTokenEncryptionKey();
}

export function encryptGatewayCheckoutToken(token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getTokenEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${authTag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

function decryptGatewayCheckoutToken(encryptedToken: string): string {
  const [version, encodedIv, encodedTag, encodedCiphertext, ...extra] = encryptedToken.split(".");
  if (version !== "v1" || !encodedIv || !encodedTag || !encodedCiphertext || extra.length > 0) {
    throw new Error("Invalid encrypted gateway checkout token");
  }

  const decipher = createDecipheriv(
    "aes-256-gcm",
    getTokenEncryptionKey(),
    Buffer.from(encodedIv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(encodedTag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function amountToCents(value: unknown): number | null {
  const amount = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const cents = Math.round(amount * 100);
  return Math.abs(amount * 100 - cents) < 0.000001 ? cents : null;
}

export function isConfirmedGatewayOrder(
  order: GatewayCheckoutStatus,
  merchantOrderId: string,
  depositAmount: number | string,
): boolean {
  return order.status === "merchant_confirmed" &&
    order.merchantConfirmed === true &&
    order.canFulfill === true &&
    order.merchantOrderId === merchantOrderId &&
    amountToCents(order.baseAmount) === amountToCents(depositAmount);
}

async function markGatewayDepositDuplicateIfAlreadyCredited(depositId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [deposit] = await tx.select()
      .from(depositsTable)
      .where(eq(depositsTable.id, depositId))
      .for("update");

    if (!deposit || deposit.status !== "pending" || !deposit.gatewayMerchantOrderId) {
      return true;
    }

    const legacyReferenceCondition = deposit.gatewayOrderId
      ? or(
        eq(depositsTable.transactionId, deposit.gatewayMerchantOrderId),
        eq(depositsTable.transactionId, deposit.gatewayOrderId),
      )
      : eq(depositsTable.transactionId, deposit.gatewayMerchantOrderId);
    const [successfulLegacyDeposit] = await tx.select({ id: depositsTable.id })
      .from(depositsTable)
      .where(and(
        eq(depositsTable.userId, deposit.userId),
        legacyReferenceCondition,
        isNull(depositsTable.gatewayMerchantOrderId),
        eq(depositsTable.status, "success"),
        ne(depositsTable.id, deposit.id),
      ))
      .for("update")
      .limit(1);

    if (!successfulLegacyDeposit) {
      return false;
    }

    await tx.update(depositsTable)
      .set({ status: "duplicate", processedAt: new Date() })
      .where(and(
        eq(depositsTable.id, deposit.id),
        eq(depositsTable.status, "pending"),
      ));

    return true;
  });
}

async function creditConfirmedDeposit(
  depositId: number,
  gatewayOrder: GatewayCheckoutStatus,
): Promise<boolean> {
  const [updatedDepositId] = await db.transaction(async (tx) => {
    const [deposit] = await tx.select()
      .from(depositsTable)
      .where(eq(depositsTable.id, depositId))
      .for("update");

    if (!deposit || deposit.status !== "pending") {
      return [];
    }

    if (
      deposit.gatewayMerchantOrderId !== gatewayOrder.merchantOrderId ||
      amountToCents(deposit.amount) !== amountToCents(gatewayOrder.baseAmount)
    ) {
      throw new Error(`Gateway order does not match pending deposit ${deposit.id}`);
    }

    const legacyReferenceCondition = deposit.gatewayOrderId
      ? or(
        eq(depositsTable.transactionId, deposit.gatewayMerchantOrderId),
        eq(depositsTable.transactionId, deposit.gatewayOrderId),
      )
      : eq(depositsTable.transactionId, deposit.gatewayMerchantOrderId);
    const matchingLegacyDeposits = await tx.select({
      id: depositsTable.id,
      status: depositsTable.status,
    })
      .from(depositsTable)
      .where(and(
        eq(depositsTable.userId, deposit.userId),
        legacyReferenceCondition,
        isNull(depositsTable.gatewayMerchantOrderId),
        inArray(depositsTable.status, ["pending", "success"]),
        ne(depositsTable.id, deposit.id),
      ))
      .orderBy(depositsTable.id)
      .for("update");

    if (matchingLegacyDeposits.some((legacyDeposit) => legacyDeposit.status === "success")) {
      await tx.update(depositsTable)
        .set({ status: "duplicate", processedAt: new Date() })
        .where(and(
          eq(depositsTable.id, deposit.id),
          eq(depositsTable.status, "pending"),
        ));
      const pendingLegacyDepositIds = matchingLegacyDeposits
        .filter((legacyDeposit) => legacyDeposit.status === "pending")
        .map((legacyDeposit) => legacyDeposit.id);
      if (pendingLegacyDepositIds.length > 0) {
        await tx.update(depositsTable)
          .set({ status: "duplicate", processedAt: new Date() })
          .where(and(
            inArray(depositsTable.id, pendingLegacyDepositIds),
            eq(depositsTable.status, "pending"),
          ));
      }
      return [];
    }

    const pendingLegacyDepositIds = matchingLegacyDeposits
      .filter((legacyDeposit) => legacyDeposit.status === "pending")
      .map((legacyDeposit) => legacyDeposit.id);
    if (pendingLegacyDepositIds.length > 0) {
      await tx.update(depositsTable)
        .set({ status: "duplicate", processedAt: new Date() })
        .where(and(
          inArray(depositsTable.id, pendingLegacyDepositIds),
          eq(depositsTable.status, "pending"),
        ));
    }

    const [updated] = await tx.update(depositsTable)
      .set({ status: "success", processedAt: new Date() })
      .where(and(
        eq(depositsTable.id, deposit.id),
        eq(depositsTable.status, "pending"),
      ))
      .returning({ id: depositsTable.id });

    if (!updated) {
      return [];
    }

    const [updatedUser] = await tx.update(usersTable)
      .set({ walletBalance: sql`${usersTable.walletBalance} + ${deposit.amount}` })
      .where(eq(usersTable.id, deposit.userId))
      .returning({ id: usersTable.id });

    if (!updatedUser) {
      throw new Error(`User ${deposit.userId} for deposit ${deposit.id} was not found`);
    }

    return [updated.id];
  });

  return updatedDepositId !== undefined;
}

export async function syncConfirmedGatewayDeposits(): Promise<void> {
  const gatewayUrl = process.env.PAY_GATEWAY_URL?.trim();
  if (!gatewayUrl || !process.env.PAY_GATEWAY_TOKEN_ENCRYPTION_KEY) {
    return;
  }

  validateGatewayTokenEncryptionKey();

  const baseUrl = new URL(gatewayUrl);
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password) {
    throw new Error("PAY_GATEWAY_URL must be a valid HTTPS origin");
  }

  const pendingDeposits = await db.select({
    id: depositsTable.id,
    amount: depositsTable.amount,
    gatewayMerchantOrderId: depositsTable.gatewayMerchantOrderId,
    gatewayOrderId: depositsTable.gatewayOrderId,
    gatewayCheckoutTokenEncrypted: depositsTable.gatewayCheckoutTokenEncrypted,
  })
    .from(depositsTable)
    .where(and(
      eq(depositsTable.status, "pending"),
      isNotNull(depositsTable.gatewayMerchantOrderId),
      isNotNull(depositsTable.gatewayOrderId),
      isNotNull(depositsTable.gatewayCheckoutTokenEncrypted),
    ))
    .orderBy(depositsTable.createdAt)
    .limit(100);

  for (const deposit of pendingDeposits) {
    try {
      if (
        !deposit.gatewayMerchantOrderId ||
        !deposit.gatewayOrderId ||
        !deposit.gatewayCheckoutTokenEncrypted
      ) {
        continue;
      }

      if (await markGatewayDepositDuplicateIfAlreadyCredited(deposit.id)) {
        continue;
      }

      const checkoutToken = decryptGatewayCheckoutToken(deposit.gatewayCheckoutTokenEncrypted);
      const statusUrl = new URL(
        `/api/checkout/orders/${encodeURIComponent(deposit.gatewayOrderId)}`,
        baseUrl,
      ).toString();
      const response = await axios.get<GatewayCheckoutStatus>(statusUrl, {
        headers: { "x-checkout-token": checkoutToken },
        timeout: 10_000,
        maxRedirects: 0,
      });

      const order = response.data;
      if (order.status === "expired") {
        await db.update(depositsTable)
          .set({ status: "rejected", processedAt: new Date() })
          .where(and(
            eq(depositsTable.id, deposit.id),
            eq(depositsTable.status, "pending"),
          ));
        continue;
      }

      if (!isConfirmedGatewayOrder(order, deposit.gatewayMerchantOrderId, deposit.amount)) {
        if (
          order.status === "merchant_confirmed" &&
          (order.merchantOrderId !== deposit.gatewayMerchantOrderId ||
            amountToCents(order.baseAmount) !== amountToCents(deposit.amount))
        ) {
          console.error(`[Payment Gateway] Confirmation mismatch for deposit ${deposit.id}`);
          await db.update(depositsTable)
            .set({ status: "rejected", processedAt: new Date() })
            .where(and(
              eq(depositsTable.id, deposit.id),
              eq(depositsTable.status, "pending"),
            ));
        }
        continue;
      }

      if (await creditConfirmedDeposit(deposit.id, order)) {
        console.log(`[Payment Gateway] Deposit ${deposit.id} confirmed and wallet credited`);
      }
    } catch (error) {
      const details = axios.isAxiosError(error)
        ? `HTTP ${error.response?.status ?? error.code ?? "network error"}`
        : error instanceof Error ? error.message : String(error);
      console.error(`[Payment Gateway] Could not sync deposit ${deposit.id}: ${details}`);
    }
  }
}
