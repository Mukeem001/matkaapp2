import { Router, type IRouter } from "express";
import { eq, and, gte, lte, desc, ne } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { db, depositsTable, usersTable } from "@workspace/db";
import { ApproveDepositParams, RejectDepositParams } from "@workspace/api-zod";
import { authMiddleware } from "../middlewares/auth.js";
import { getDateRangeIST } from "../lib/date-utils.js";

const router: IRouter = Router();

const formatDeposit = (d: typeof depositsTable.$inferSelect, userName: string) => ({
  id: d.id,
  userId: d.userId,
  userName,
  amount: parseFloat(d.amount as string),
  bonusAmount: Number(d.bonusAmount),
  status: d.status,
  paymentMethod: d.paymentMethod,
  transactionId: d.transactionId,
  screenshotUrl: d.screenshotUrl,
  createdAt: d.createdAt.toISOString(),
  processedAt: d.processedAt?.toISOString() ?? null,
});

router.get("/deposits", authMiddleware, async (req, res): Promise<void> => {
  const { createdType, createdAfter, createdBefore, userId } = req.query;
  
  const conditions: any[] = [ne(depositsTable.status, "duplicate")];
  
  // Add userId filter if provided
  if (typeof userId === "string") {
    const userIdNum = Number(userId);
    if (Number.isSafeInteger(userIdNum)) {
      conditions.push(eq(depositsTable.userId, userIdNum));
    }
  }
  
  if (createdType && createdType !== 'undefined') {
    const range = getDateRangeIST(createdType as string);
    if (range) {
      conditions.push(gte(depositsTable.createdAt, range.from));
      conditions.push(lte(depositsTable.createdAt, range.to));
      console.log(`[Deposits Filter] createdType: ${createdType}, custom: no, conditions: ${conditions.length}`);
    }
  } else if (createdAfter || createdBefore) {
    if (createdAfter) {
      conditions.push(gte(depositsTable.createdAt, new Date(createdAfter as string)));
    }
    if (createdBefore) {
      conditions.push(lte(depositsTable.createdAt, new Date(createdBefore as string)));
    }
    console.log(`[Deposits Filter] createdType: undefined, custom: yes, conditions: ${conditions.length}`);
  } else {
    console.log(`[Deposits Filter] createdType: undefined, custom: no, conditions: 0`);
  }

  const deposits = await db
    .select({
      id: depositsTable.id,
      userId: depositsTable.userId,
      userName: usersTable.name,
      amount: depositsTable.amount,
      bonusAmount: depositsTable.bonusAmount,
      status: depositsTable.status,
      paymentMethod: depositsTable.paymentMethod,
      transactionId: depositsTable.transactionId,
      screenshotUrl: depositsTable.screenshotUrl,
      createdAt: depositsTable.createdAt,
      processedAt: depositsTable.processedAt,
    })
    .from(depositsTable)
    .leftJoin(usersTable, eq(depositsTable.userId, usersTable.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(depositsTable.createdAt));

  console.log(`[Deposits Filter] Found ${deposits.length} deposits`);

  res.json(deposits.map(d => ({
    ...d,
    userName: d.userName ?? "Unknown",
    amount: parseFloat(d.amount as string),
    bonusAmount: Number(d.bonusAmount),
    createdAt: d.createdAt.toISOString(),
    processedAt: d.processedAt?.toISOString() ?? null,
  })));
});

router.post("/deposits/:id/approve", authMiddleware, async (req, res): Promise<void> => {
  const params = ApproveDepositParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid ID" });
    return;
  }

  try {
    const depositId = params.data.id;
    const result = await db.transaction(async (tx) => {
      const [deposit] = await tx.select().from(depositsTable)
        .where(eq(depositsTable.id, depositId))
        .for("update");
      if (!deposit || deposit.status !== "pending") {
        return { kind: "not-pending" as const };
      }
      if (deposit.gatewayMerchantOrderId || deposit.gatewayOrderId) {
        return { kind: "gateway" as const };
      }

      const [updatedDeposit] = await tx.update(depositsTable)
        .set({ status: "success", processedAt: new Date() })
        .where(and(
          eq(depositsTable.id, depositId),
          eq(depositsTable.status, "pending"),
        ))
        .returning();
      if (!updatedDeposit) {
        return { kind: "not-pending" as const };
      }

      const [user] = await tx.update(usersTable)
        .set({ walletBalance: sql`${usersTable.walletBalance} + ${deposit.amount}` })
        .where(eq(usersTable.id, deposit.userId))
        .returning();

      if (!user) {
        throw new Error(`User ${deposit.userId} for deposit ${deposit.id} was not found`);
      }
      return { kind: "approved" as const, deposit: updatedDeposit, user };
    });

    if (result.kind === "gateway") {
      res.status(409).json({ error: "Instant deposits are verified automatically" });
      return;
    }
    if (result.kind !== "approved") {
      res.status(409).json({ error: "Deposit not found or already processed" });
      return;
    }
    res.json(formatDeposit(result.deposit, result.user.name ?? "Unknown"));
  } catch (error) {
    console.error("Error approving deposit:", error);
    res.status(500).json({ error: "Failed to approve deposit", details: (error as Error).message });
  }
});

router.post("/deposits/:id/reject", authMiddleware, async (req, res): Promise<void> => {
  const params = RejectDepositParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid ID" });
    return;
  }

  const result = await db.transaction(async (tx) => {
    const [existingDeposit] = await tx.select().from(depositsTable)
      .where(eq(depositsTable.id, params.data.id))
      .for("update");
    if (!existingDeposit || existingDeposit.status !== "pending") {
      return { kind: "not-pending" as const };
    }
    if (existingDeposit.gatewayMerchantOrderId || existingDeposit.gatewayOrderId) {
      return { kind: "gateway" as const };
    }
    const [deposit] = await tx.update(depositsTable)
      .set({ status: "rejected", processedAt: new Date() })
      .where(and(
        eq(depositsTable.id, params.data.id),
        eq(depositsTable.status, "pending"),
      ))
      .returning();
    return deposit ? { kind: "rejected" as const, deposit } : { kind: "not-pending" as const };
  });

  if (result.kind === "gateway") {
    res.status(409).json({ error: "Instant deposits are verified automatically" });
    return;
  }
  if (result.kind !== "rejected") {
    res.status(404).json({ error: "Deposit not found" });
    return;
  }

  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, result.deposit.userId));
  res.json(formatDeposit(result.deposit, user?.name ?? "Unknown"));
});

export default router;
