import { Router, type IRouter } from "express";
import axios from "axios";
import { randomUUID } from "node:crypto";
import { eq, and, desc, count, sql, gte, lt, inArray, isNotNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { db, usersTable, settingsTable, marketsTable, markets2Table, bidsTable, depositsTable, withdrawalsTable, resultsTable, noticesTable, upiMethodsTable, apkFilesTable } from "@workspace/db";
import { userAuthMiddleware, type AuthRequest } from "../middlewares/auth.js";
import { getTodayDateIST, parseTimeString } from "../lib/date-utils.js";
import { allocateBetFunds } from "../lib/bid-processor.js";
import { notifyGatewayDepositCreated } from "../lib/scheduler.js";
import {
  calculateInstantDepositBonusAmount,
  encryptGatewayCheckoutToken,
  validateGatewayTokenEncryptionKey,
} from "../lib/payment-gateway.js";

const router: IRouter = Router();

// Helper function to validate bid numbers based on game type
function isValidBidNumber(gameType: string, number: string): boolean {
  switch (gameType) {
    case "single_digit":
      return /^\d{1}$/.test(number); // 1 digit
    case "jodi":
      return /^\d{2}$/.test(number); // 2 digits
    case "odd_even":
      return /^([0-9],)*[0-9]+$/.test(number); // comma-separated digits like "0,2,4,6,8"
    case "single_panna":
    case "double_panna":
    case "triple_panna":
      return /^\d{3}$/.test(number); // 3 digits
    case "half_sangam":
      return /^\d{1,3}-\d{1,3}$/.test(number); // [Ank]-[Patti] or [Patti]-[Ank] format
    case "full_sangam":
      return /^\d{3}-\d{3}$/.test(number); // [Open Patti]-[Close Patti] format
    default:
      return false;
  }
}

// Helper function to get valid marketopenclose options based on game type
function getValidMarketopenclose(gameType: string): string[] {
  switch (gameType) {
    case "single_digit":
      return ["open-bids", "close-bids"];
    case "jodi":
      return ["open-bids", "close-bids"];
    case "odd_even":
      return ["open-bids", "close-bids"];
    case "single_panna":
    case "double_panna":
    case "triple_panna":
      return ["open-bids", "close-bids"]; // normalized to use hyphens consistently
    case "half_sangam":
      return ["Open Ank - Close Patti", "Open Patti - Close Ank"];
    case "full_sangam":
      return ["full-sangam"];
    default:
      return [];
  }
}

// Helper function to normalize marketopenclose value
function normalizeMarketopenclose(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "-").replace(/-+/g, "-");
}

// Helper function to validate marketopenclose
function isValidMarketopenclose(gameType: string, value: string): boolean {
  const normalized = normalizeMarketopenclose(value);
  const validOptions = getValidMarketopenclose(gameType);
  return validOptions.some(opt => normalizeMarketopenclose(opt) === normalized);
}

// Helper function to check if betting is allowed (not within 10 minutes of market close)
function isBettingAllowed(closeTime: string): boolean {
  try {
    const now = new Date();
    const { hours: closeHour, minutes: closeMin } = parseTimeString(closeTime);
    
    const closeDate = new Date();
    closeDate.setHours(closeHour, closeMin, 0, 0);
    
    // If close time is earlier than current time today, it means close time is tomorrow
    if (closeDate < now) {
      closeDate.setDate(closeDate.getDate() + 1);
    }
    
    // Calculate 10 minutes before close time
    const cutoffTime = new Date(closeDate.getTime() - 10 * 60 * 1000);
    
    // Betting is allowed if current time is before cutoff
    return now < cutoffTime;
  } catch (error) {
    console.error("Error checking betting time:", error);
    return true; // Allow betting if there's an error parsing time
  }
}

// User Profile Routes
router.get("/user/profile", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, req.userId!));
  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }

  res.json({
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    walletBalance: parseFloat(user.walletBalance as string),
    bonusBalance: parseFloat(user.bonusBalance as string),
    isBlocked: user.isBlocked,
    referralCode: user.referralCode,
    referredBy: user.referredBy,
    totalReferrals: user.totalReferrals,
    totalReferralEarnings: parseFloat(user.totalReferralEarnings as string),
    createdAt: user.createdAt.toISOString(),
  });
});

const UpdateProfileBody = z.object({
  name: z.string().min(1).optional(),
  phone: z.string().min(4).optional(),
});

const ApplyReferralBody = z.object({
  referralCode: z.string().trim().min(1).max(64).transform((code) => code.toUpperCase()),
});

router.post("/user/apply-referral", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const parsed = ApplyReferralBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "A valid referral code is required" });
    return;
  }

  const userId = req.userId;
  if (!Number.isInteger(userId) || !userId || userId < 1) {
    res.status(401).json({ error: "Invalid user token" });
    return;
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('apply-referral'))`);

    const [user] = await tx.select().from(usersTable)
      .where(eq(usersTable.id, userId))
      .for("update");
    if (!user) {
      return { error: "User not found", status: 404 as const };
    }
    if (user.isBlocked) {
      return { error: "User is blocked", status: 403 as const };
    }
    if (user.referredBy) {
      return { error: "A referral code has already been applied", status: 409 as const };
    }

    const [referrer] = await tx.select().from(usersTable)
      .where(eq(usersTable.referralCode, parsed.data.referralCode))
      .for("update");
    if (!referrer) {
      return { error: "Invalid referral code", status: 400 as const };
    }
    if (referrer.id === user.id) {
      return { error: "You cannot apply your own referral code", status: 400 as const };
    }
    const referralAncestors = await tx.execute(sql`
      WITH RECURSIVE referral_ancestors AS (
        SELECT id, referred_by, ARRAY[id] AS visited
        FROM users
        WHERE id = ${referrer.id}
        UNION ALL
        SELECT parent.id, parent.referred_by, referral_ancestors.visited || parent.id
        FROM users AS parent
        INNER JOIN referral_ancestors
          ON parent.referral_code = referral_ancestors.referred_by
        WHERE NOT parent.id = ANY(referral_ancestors.visited)
      )
      SELECT 1
      FROM referral_ancestors
      WHERE id = ${user.id}
      LIMIT 1
    `);
    if (referralAncestors.rows.length > 0) {
      return { error: "Circular referrals are not allowed", status: 409 as const };
    }

    const [settings] = await tx.select({
      referralBonusAmount: settingsTable.referralBonusAmount,
      referralJoiningBonusAmount: settingsTable.referralJoiningBonusAmount,
    }).from(settingsTable).limit(1);
    const referrerReward = Number(settings?.referralBonusAmount ?? 0).toFixed(2);
    const joiningBonus = Number(settings?.referralJoiningBonusAmount ?? 0).toFixed(2);

    await tx.update(usersTable)
      .set({
        referredBy: referrer.referralCode,
        walletBalance: sql`${usersTable.walletBalance} + ${joiningBonus}`,
      })
      .where(eq(usersTable.id, user.id));

    await tx.update(usersTable)
      .set({
        totalReferrals: sql`${usersTable.totalReferrals} + 1`,
        walletBalance: sql`${usersTable.walletBalance} + ${referrerReward}`,
        totalReferralEarnings: sql`${usersTable.totalReferralEarnings} + ${referrerReward}`,
      })
      .where(eq(usersTable.id, referrer.id));

    return { success: true };
  });

  if ("error" in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  res.json({
    success: true,
    message: "Referral code applied successfully! Bonus added.",
  });
});

router.put("/user/profile", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const parsed = UpdateProfileBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  const [user] = await db.update(usersTable)
    .set(parsed.data)
    .where(eq(usersTable.id, req.userId!))
    .returning();

  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }

  res.json({
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    walletBalance: parseFloat(user.walletBalance as string),
    bonusBalance: parseFloat(user.bonusBalance as string),
    totalReferralEarnings: parseFloat(user.totalReferralEarnings as string),
    isBlocked: user.isBlocked,
    createdAt: user.createdAt.toISOString(),
  });
});

// Markets Routes
router.get("/user/markets", userAuthMiddleware, async (req, res): Promise<void> => {
  const markets = await db.select().from(marketsTable).where(eq(marketsTable.isActive, true));

  res.json({
    markets: markets.map(market => ({
      id: market.id,
      name: market.name,
      openTime: market.openTime,
      closeTime: market.closeTime,
      isActive: market.isActive,
      createdAt: market.createdAt.toISOString(),
    })),
  });
});




// Markets2 Routes
router.get("/user/markets2", userAuthMiddleware, async (req, res): Promise<void> => {
  const markets2 = await db.select().from(markets2Table).where(eq(markets2Table.isActive, true));

  res.json({
    markets: markets2.map(market => ({
      id: market.id,
      name: market.name,
      openTime: market.openTime,
      closeTime: market.closeTime,
      isActive: market.isActive,
      openResult: market.openResult,
      closeResult: market.closeResult,
      jodiResult: market.jodiResult,
      createdAt: market.createdAt.toISOString(),
    })),
  });
});



// Bidding Routes
const PlaceBidBody = z.object({
  marketId: z.number().int().positive(),
  gameType: z.enum(["single_digit", "jodi", "single_panna", "double_panna", "triple_panna", "half_sangam", "full_sangam"]),
  amount: z.number().positive().min(1).max(10000), // Min 1, max 10000
  number: z.string().min(1).max(7), // Max 7 chars: supports formats like "106-168" (3-3) or "4-106" (1-3)
  marketopenclose: z.string().optional().default("open-bids"), // Market open/close type
});

// Bids2 Schema - Only single_digit, jodi, and odd_even
const PlaceBids2Body = z.object({
  marketId: z.number().int().positive(),
  gameType: z.enum(["single_digit", "jodi", "odd_even"]),
  amount: z.number().positive().min(1).max(10000),
  number: z.string().min(1).max(10), // single_digit: "2", jodi: "25", odd_even: "0,2,4,6,8"
  marketopenclose: z.string().optional().default("open-bids"),
});

class InsufficientBidBalanceError extends Error {}

router.post("/user/bids",  userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const parsed = PlaceBidBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }

  const { marketId, gameType, number, amount, marketopenclose } = parsed.data;
  const userId = req.userId!;

  // Check if market exists and is active
  const [market] = await db.select().from(marketsTable).where(and(
    eq(marketsTable.id, marketId),
    eq(marketsTable.isActive, true)
  ));

  if (!market) {
    res.status(404).json({ error: "Market not found or market is inactive" });
    return;
  }

  // Check if betting is allowed (not within 10 minutes of market close)
  if (!isBettingAllowed(market.closeTime)) {
    res.status(400).json({ error: "Betting not allowed - market is closing soon (within 10 minutes of close time)" });
    return;
  }

  // Check user balance and status
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
  if (!user || user.isBlocked) {
    res.status(403).json({ error: "User not found or blocked" });
    return;
  }

  // Validate bid number format based on game type
  if (!isValidBidNumber(gameType, number)) {
    res.status(400).json({ error: "Invalid bid number for selected game type" });
    return;
  }

  // Validate marketopenclose based on gameType
  if (!isValidMarketopenclose(gameType, marketopenclose)) {
    const validMarketopenclose = getValidMarketopenclose(gameType);
    res.status(400).json({ 
      error: `Invalid market open/close type for ${gameType}. Valid options: ${validMarketopenclose.join(", ")}` 
    });
    return;
  }

  const normalizedMarketopenclose = normalizeMarketopenclose(marketopenclose);

  const todayIST = getTodayDateIST();
  const todayStart = new Date(`${todayIST}T00:00:00.000+05:30`);
  const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);

  // Prevent duplicate bids within the same IST calendar day.
  const [existingBid] = await db.select()
    .from(bidsTable)
    .where(and(
      eq(bidsTable.userId, userId),
      eq(bidsTable.marketId, marketId),
      eq(bidsTable.gameType, gameType),
      eq(bidsTable.number, number),
      eq(bidsTable.marketopenclose, normalizedMarketopenclose),
      gte(bidsTable.createdAt, todayStart),
      lt(bidsTable.createdAt, tomorrowStart)
    ));

  if (existingBid) {
    res.status(409).json({ error: "Duplicate bid not allowed" });
    return;
  }

  let bid: typeof bidsTable.$inferSelect;
  try {
    bid = await db.transaction(async (tx) => {
      const [lockedUser] = await tx.select().from(usersTable)
        .where(eq(usersTable.id, userId))
        .for("update");
      if (!lockedUser || lockedUser.isBlocked) {
        throw new InsufficientBidBalanceError("User not found or blocked");
      }

      const allocation = allocateBetFunds(amount, lockedUser.walletBalance, lockedUser.bonusBalance);
      if (!allocation.sufficient) {
        throw new InsufficientBidBalanceError("Insufficient balance");
      }

      await tx.update(usersTable)
        .set({
          walletBalance: sql`${usersTable.walletBalance} - ${allocation.walletAmount}`,
          bonusBalance: sql`${usersTable.bonusBalance} - ${allocation.bonusAmount}`,
        })
        .where(eq(usersTable.id, userId));

      const currentTime = new Date();
      const [createdBid] = await tx.insert(bidsTable)
        .values({
          userId,
          marketId,
          marketName: market.name,
          gameType,
          amount: allocation.amount,
          bonusAmount: allocation.bonusAmount,
          number,
          marketopenclose: normalizedMarketopenclose,
          openTime: market.openTime,
          closeTime: market.closeTime,
          currentTime,
        })
        .returning();

      return createdBid;
    });
  } catch (error) {
    if (error instanceof InsufficientBidBalanceError) {
      res.status(400).json({ error: error.message });
      return;
    }
    throw error;
  }

  res.status(201).json({
    bid: {
      id: bid.id,
      marketId: bid.marketId,
      marketName: bid.marketName,
      gameType: bid.gameType,
      amount: parseFloat(bid.amount as string),
      bonusAmount: parseFloat(bid.bonusAmount as string),
      number: bid.number,
      marketopenclose: normalizedMarketopenclose,
      openTime: bid.openTime,
      closeTime: bid.closeTime,
      currentTime: bid.currentTime?.toISOString() ?? null,
      status: bid.status,
      createdAt: bid.createdAt.toISOString(),
    },
  });
});

router.get("/user/bids", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = (page - 1) * limit;

  const userId = req.userId!;

  const [totalResult] = await db.select({ count: count() })
    .from(bidsTable)
    .where(eq(bidsTable.userId, userId));

  const bids = await db.select({
    id: bidsTable.id,
    marketId: bidsTable.marketId,
    marketName: bidsTable.marketName,
    gameType: bidsTable.gameType,
    amount: bidsTable.amount,
    bonusAmount: bidsTable.bonusAmount,
    number: bidsTable.number,
    marketopenclose: bidsTable.marketopenclose,
    openTime: bidsTable.openTime,
    closeTime: bidsTable.closeTime,
    currentTime: bidsTable.currentTime,
    status: bidsTable.status,
    createdAt: bidsTable.createdAt,
  })
    .from(bidsTable)
    .where(eq(bidsTable.userId, userId))
    .orderBy(desc(bidsTable.createdAt))
    .limit(limit)
    .offset(offset);

  res.json({
    bids: bids.map(bid => ({
      id: bid.id,
      marketId: bid.marketId,
      marketName: bid.marketName,
      gameType: bid.gameType,
      amount: parseFloat(bid.amount as string),
      bonusAmount: parseFloat(bid.bonusAmount as string),
      number: bid.number,
      marketopenclose: bid.marketopenclose,
      openTime: bid.openTime,
      closeTime: bid.closeTime,
      currentTime: bid.currentTime?.toISOString(),
      status: bid.status,
      createdAt: bid.createdAt.toISOString(),
    })),
    total: totalResult?.count ?? 0,
    page,
    limit,
  });
});

// NOTE: All markets2 bidding functionality has been moved to dedicated /api/bids2 routes in bids2.ts
// Routes: POST /api/bids2, GET /api/bids2, etc.
// This maintains complete separation from regular market bidding

// Markets2 Results (with automatic updates)
router.get("/user/markets2-results", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = (page - 1) * limit;

  // Get results from markets2 table directly (only 2-digit jodi result)
  const results = await db.select({
    id: markets2Table.id,
    name: markets2Table.name,
    jodiResult: markets2Table.jodiResult,
    createdAt: markets2Table.createdAt,
  })
    .from(markets2Table)
    .where(eq(markets2Table.isActive, true))
    .orderBy(desc(markets2Table.createdAt))
    .limit(limit)
    .offset(offset);

  const [totalResult] = await db.select({ count: count() })
    .from(markets2Table)
    .where(eq(markets2Table.isActive, true));

  res.json({
    results: results.map(r => ({
      marketId: r.id,
      marketName: r.name,
      result: r.jodiResult || "N/A",
      updatedAt: r.createdAt.toISOString(),
    })),
    total: totalResult?.count ?? 0,
    page,
    limit,
  });
});

// Deposits Routes
const CreateGatewayOrderBody = z.object({
  amount: z.number()
    .finite()
    .positive()
    .refine((amount) => Math.abs(amount * 100 - Math.round(amount * 100)) < 0.000001),
});

router.post("/user/deposits/create-order", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const parsed = CreateGatewayOrderBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "A positive amount with at most two decimal places is required" });
    return;
  }

  let depositSettings: Pick<
    typeof settingsTable.$inferSelect,
    "instantDepositMinAmount" | "instantDepositMaxAmount" | "instantDepositBonusPercent"
  > | undefined;
  try {
    [depositSettings] = await db.select({
      instantDepositMinAmount: settingsTable.instantDepositMinAmount,
      instantDepositMaxAmount: settingsTable.instantDepositMaxAmount,
      instantDepositBonusPercent: settingsTable.instantDepositBonusPercent,
    }).from(settingsTable).limit(1);
  } catch (error) {
    console.error("[Payment Gateway] Could not load instant deposit settings:", error);
    res.status(500).json({ error: "Unable to load deposit settings" });
    return;
  }

  const minAmount = Number(depositSettings?.instantDepositMinAmount ?? 10);
  const maxAmount = Number(depositSettings?.instantDepositMaxAmount ?? 99_999);
  const bonusPercent = Number(depositSettings?.instantDepositBonusPercent ?? 5);
  if (
    !Number.isFinite(minAmount) ||
    !Number.isFinite(maxAmount) ||
    !Number.isFinite(bonusPercent) ||
    minAmount <= 0 ||
    maxAmount < minAmount ||
    maxAmount > 1_000_000 ||
    bonusPercent < 0 ||
    bonusPercent > 100
  ) {
    console.error("[Payment Gateway] Instant deposit settings are invalid");
    res.status(503).json({ error: "Instant deposit settings are invalid" });
    return;
  }
  if (parsed.data.amount < minAmount || parsed.data.amount > maxAmount) {
    res.status(400).json({
      error: `Deposit amount must be between ₹${minAmount.toFixed(2)} and ₹${maxAmount.toFixed(2)}`,
      minAmount,
      maxAmount,
    });
    return;
  }

  const gatewayUrl = process.env.PAY_GATEWAY_URL?.trim();
  const apiKey = process.env.PAY_GATEWAY_API_KEY?.trim();
  if (!gatewayUrl || !apiKey || !process.env.PAY_GATEWAY_TOKEN_ENCRYPTION_KEY) {
    res.status(503).json({ error: "Payment gateway is not configured" });
    return;
  }
  try {
    validateGatewayTokenEncryptionKey();
  } catch {
    res.status(503).json({ error: "Payment gateway encryption key is invalid" });
    return;
  }

  let orderUrl: string;
  try {
    const baseUrl = new URL(gatewayUrl);
    if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password) {
      res.status(503).json({ error: "Payment gateway configuration is invalid" });
      return;
    }
    orderUrl = new URL("/api/merchant/orders", baseUrl).toString();
  } catch {
    res.status(503).json({ error: "Payment gateway configuration is invalid" });
    return;
  }

  const merchantOrderId = `TXN${Date.now()}-${randomUUID()}`;
  const bonusAmount = calculateInstantDepositBonusAmount(parsed.data.amount, bonusPercent);
  try {
    const gatewayResponse = await axios.post(
      orderUrl,
      { amount: parsed.data.amount, merchantOrderId },
      {
        headers: { "x-api-key": apiKey },
        timeout: 15_000,
        maxRedirects: 0,
        validateStatus: () => true,
      },
    );

    if (gatewayResponse.status >= 200 && gatewayResponse.status < 300) {
      const order = gatewayResponse.data as {
        orderId?: unknown;
        checkoutToken?: unknown;
        merchantOrderId?: unknown;
        baseAmount?: unknown;
      } | null;
      if (
        !order ||
        typeof order.orderId !== "string" ||
        !/^[a-f\d]{24}$/i.test(order.orderId) ||
        typeof order.checkoutToken !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(order.checkoutToken) ||
        order.merchantOrderId !== merchantOrderId ||
        Number(order.baseAmount) !== parsed.data.amount
      ) {
        console.error("[Payment Gateway] Invalid order response received");
        res.status(502).json({ error: "Payment gateway returned an invalid order response" });
        return;
      }

      try {
        await db.insert(depositsTable).values({
          userId: req.userId!,
          amount: parsed.data.amount.toFixed(2),
          bonusAmount,
          paymentMethod: "upi",
          transactionId: merchantOrderId,
          gatewayMerchantOrderId: merchantOrderId,
          gatewayOrderId: order.orderId,
          gatewayCheckoutTokenEncrypted: encryptGatewayCheckoutToken(order.checkoutToken),
          status: "pending",
        });
        notifyGatewayDepositCreated();
      } catch (error) {
        console.error("[Payment Gateway] Could not save pending order:", error);
        res.status(500).json({ error: "Payment order was created but could not be saved" });
        return;
      }

      res.status(gatewayResponse.status).json(gatewayResponse.data);
      return;
    }

    const responseData = gatewayResponse.data as { error?: unknown; message?: unknown } | null;
    const message = typeof responseData?.error === "string"
      ? responseData.error
      : typeof responseData?.message === "string"
        ? responseData.message
        : "Payment gateway rejected the order";
    res.status(gatewayResponse.status).json({ error: message });
  } catch (error) {
    if (axios.isAxiosError(error)) {
      if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
        res.status(504).json({ error: "Payment gateway request timed out" });
        return;
      }

      console.error("[Payment Gateway] Order request failed:", error.code ?? error.message);
      res.status(502).json({ error: "Unable to reach payment gateway" });
      return;
    }

    console.error("[Payment Gateway] Unexpected order request failure:", error);
    res.status(502).json({ error: "Unable to create payment order" });
  }
});

const CreateDepositBody = z.object({
  amount: z.number().positive(),
  paymentMethod: z.string().default("upi"),
  transactionId: z.string().optional(),
  screenshotUrl: z.string().optional(),
});

function formatUserDeposit(deposit: typeof depositsTable.$inferSelect) {
  return {
    id: deposit.id,
    amount: parseFloat(deposit.amount as string),
    bonusAmount: Number(deposit.bonusAmount),
    status: deposit.status,
    paymentMethod: deposit.paymentMethod,
    transactionId: deposit.transactionId,
    screenshotUrl: deposit.screenshotUrl,
    createdAt: deposit.createdAt.toISOString(),
    processedAt: deposit.processedAt?.toISOString(),
  };
}

router.post("/user/deposits", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const parsed = CreateDepositBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  try {
    const userId = req.userId!;
    const submittedTransactionId = parsed.data.transactionId?.trim();
    if (submittedTransactionId) {
      const [existingGatewayDeposit] = await db.select().from(depositsTable)
        .where(and(
          eq(depositsTable.userId, userId),
          or(
            eq(depositsTable.gatewayMerchantOrderId, submittedTransactionId),
            eq(depositsTable.gatewayOrderId, submittedTransactionId),
          ),
        ))
        .limit(1);

      if (existingGatewayDeposit) {
        if (Number(existingGatewayDeposit.amount) !== parsed.data.amount) {
          console.warn(`[Deposits] Legacy submission amount differed from gateway deposit ${existingGatewayDeposit.id}`);
        }
        res.status(200).json({ deposit: formatUserDeposit(existingGatewayDeposit) });
        return;
      }
    }

    const hasManualPaymentDetails = Boolean(
      parsed.data.transactionId?.trim() || parsed.data.screenshotUrl?.trim(),
    );

    if (parsed.data.paymentMethod.trim().toLowerCase() === "upi" && !hasManualPaymentDetails) {
      const recentGatewayOrderAfter = new Date(Date.now() - 10 * 60 * 1000);
      const recentGatewayDeposits = await db.select().from(depositsTable)
        .where(and(
          eq(depositsTable.userId, userId),
          eq(depositsTable.amount, parsed.data.amount.toFixed(2)),
          inArray(depositsTable.status, ["pending", "success"]),
          isNotNull(depositsTable.gatewayMerchantOrderId),
          gte(depositsTable.createdAt, recentGatewayOrderAfter),
        ))
        .orderBy(desc(depositsTable.createdAt))
        .limit(2);

      if (recentGatewayDeposits.length === 1) {
        const [existingGatewayDeposit] = recentGatewayDeposits;
        res.status(200).json({ deposit: formatUserDeposit(existingGatewayDeposit) });
        return;
      }
    }

    const [deposit] = await db.insert(depositsTable)
      .values({
        userId,
        amount: parsed.data.amount.toString(),
        paymentMethod: parsed.data.paymentMethod,
        transactionId: parsed.data.transactionId || null,
        screenshotUrl: parsed.data.screenshotUrl || null,
        status: "pending",
        processedAt: null,
      })
      .returning();

    res.status(201).json({ deposit: formatUserDeposit(deposit) });
  } catch (error) {
    console.error("Error creating deposit:", error);
    res.status(500).json({ error: "Failed to create deposit", details: (error as Error).message });
  }
});

router.get("/user/deposits", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = (page - 1) * limit;

  const userId = req.userId!;

  const [totalResult] = await db.select({ count: count() })
    .from(depositsTable)
    .where(and(
      eq(depositsTable.userId, userId),
      ne(depositsTable.status, "duplicate"),
    ));

  const deposits = await db.select()
    .from(depositsTable)
    .where(and(
      eq(depositsTable.userId, userId),
      ne(depositsTable.status, "duplicate"),
    ))
    .orderBy(desc(depositsTable.createdAt))
    .limit(limit)
    .offset(offset);

  res.json({
    deposits: deposits.map(deposit => ({
      id: deposit.id,
      amount: parseFloat(deposit.amount as string),
      bonusAmount: Number(deposit.bonusAmount),
      status: deposit.status,
      paymentMethod: deposit.paymentMethod,
      transactionId: deposit.transactionId,
      screenshotUrl: deposit.screenshotUrl,
      createdAt: deposit.createdAt.toISOString(),
      processedAt: deposit.processedAt?.toISOString(),
    })),
    total: totalResult?.count ?? 0,
    page,
    limit,
  });
});

// Withdrawals Routes
const CreateWithdrawalBody = z.object({
  amount: z.number().positive(),
  bankName: z.string().optional(),
  accountNumber: z.string().optional(),
  ifscCode: z.string().optional(),
  upiId: z.string().optional(),
});

router.post("/user/withdrawals", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const parsed = CreateWithdrawalBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  const userId = req.userId!;

  // Check user balance
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
  if (!user || user.isBlocked) {
    res.status(403).json({ error: "User not found or blocked" });
    return;
  }

  const currentBalance = parseFloat(user.walletBalance as string);
  if (currentBalance < parsed.data.amount) {
    res.status(400).json({ error: "Insufficient balance" });
    return;
  }

  // Deduct balance immediately when withdrawal is requested
  let withdrawal: any;
  await db.transaction(async (tx) => {
    const [newWithdrawal] = await tx.insert(withdrawalsTable)
      .values({
        userId,
        ...parsed.data,
        amount: parsed.data.amount.toString(),
      })
      .returning();
    withdrawal = newWithdrawal;

    // Deduct balance from user wallet immediately
    await tx.update(usersTable)
      .set({ walletBalance: sql`${usersTable.walletBalance} - ${parsed.data.amount}` })
      .where(eq(usersTable.id, userId));
  });

  res.status(201).json({
    withdrawal: {
      id: withdrawal.id,
      amount: parseFloat(withdrawal.amount as string),
      status: withdrawal.status,
      bankName: withdrawal.bankName,
      accountNumber: withdrawal.accountNumber,
      ifscCode: withdrawal.ifscCode,
      upiId: withdrawal.upiId,
      createdAt: withdrawal.createdAt.toISOString(),
    },
  });
});

router.get("/user/withdrawals", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = (page - 1) * limit;

  const userId = req.userId!;

  const [totalResult] = await db.select({ count: count() })
    .from(withdrawalsTable)
    .where(eq(withdrawalsTable.userId, userId));

  const withdrawals = await db.select()
    .from(withdrawalsTable)
    .where(eq(withdrawalsTable.userId, userId))
    .orderBy(desc(withdrawalsTable.createdAt))
    .limit(limit)
    .offset(offset);

  res.json({
    withdrawals: withdrawals.map(withdrawal => ({
      id: withdrawal.id,
      amount: parseFloat(withdrawal.amount as string),
      status: withdrawal.status,
      bankName: withdrawal.bankName,
      accountNumber: withdrawal.accountNumber,
      ifscCode: withdrawal.ifscCode,
      upiId: withdrawal.upiId,
      createdAt: withdrawal.createdAt.toISOString(),
      processedAt: withdrawal.processedAt?.toISOString(),
    })),
    total: totalResult?.count ?? 0,
    page,
    limit,
  });
});

// Results Routes
router.get("/user/results", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = (page - 1) * limit;

  const [totalResult] = await db.select({ count: count() }).from(resultsTable);

  const results = await db.select({
    id: resultsTable.id,
    marketId: resultsTable.marketId,
    marketName: marketsTable.name,
    resultDate: resultsTable.resultDate,
    openResult: resultsTable.openResult,
    closeResult: resultsTable.closeResult,
    jodiResult: resultsTable.jodiResult,
    pannaResult: resultsTable.pannaResult,
    declaredAt: resultsTable.declaredAt,
    createdAt: resultsTable.createdAt,
  })
    .from(resultsTable)
    .leftJoin(marketsTable, eq(resultsTable.marketId, marketsTable.id))
    .orderBy(desc(resultsTable.createdAt))
    .limit(limit)
    .offset(offset);

  res.json({
    results: results.map(result => ({
      id: result.id,
      marketId: result.marketId,
      marketName: result.marketName,
      resultDate: result.resultDate,
      openResult: result.openResult,
      closeResult: result.closeResult,
      jodiResult: result.jodiResult,
      pannaResult: result.pannaResult,
      declaredAt: result.declaredAt?.toISOString(),
      createdAt: result.createdAt.toISOString(),
    })),
    total: totalResult?.count ?? 0,
    page,
    limit,
  });
});

// Dashboard Stats
router.get("/user/dashboard", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const userId = req.userId!;

  // Get user info
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));

  // Get bid stats
  const [bidStats] = await db.select({
    totalBids: count(),
    totalAmount: sql<number>`sum(cast(${bidsTable.amount} as decimal))`,
    wonBids: sql<number>`count(case when ${bidsTable.status} = 'won' then 1 end)`,
    lostBids: sql<number>`count(case when ${bidsTable.status} = 'lost' then 1 end)`,
    pendingBids: sql<number>`count(case when ${bidsTable.status} = 'pending' then 1 end)`,
    totalWinnings: sql<number>`sum(case when ${bidsTable.status} = 'won' then cast(${bidsTable.amount} as decimal) * 9 else 0 end)`, // Approximate winnings
  })
    .from(bidsTable)
    .where(eq(bidsTable.userId, userId));

  res.json({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      walletBalance: parseFloat(user.walletBalance as string),
      isBlocked: user.isBlocked,
    },
    stats: {
      totalBids: bidStats?.totalBids ?? 0,
      totalBidAmount: bidStats?.totalAmount ?? 0,
      wonBids: bidStats?.wonBids ?? 0,
      lostBids: bidStats?.lostBids ?? 0,
      pendingBids: bidStats?.pendingBids ?? 0,
      totalWinnings: bidStats?.totalWinnings ?? 0,
    },
  });
});

// Win History
router.get("/user/wins", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = (page - 1) * limit;

  const userId = req.userId!;

  const [totalResult] = await db.select({ count: count() })
    .from(bidsTable)
    .where(and(eq(bidsTable.userId, userId), eq(bidsTable.status, "won")));

  const wins = await db.select({
    id: bidsTable.id,
    marketId: bidsTable.marketId,
    marketName: marketsTable.name,
    gameType: bidsTable.gameType,
    amount: bidsTable.amount,
    number: bidsTable.number,
    status: bidsTable.status,
    createdAt: bidsTable.createdAt,
  })
    .from(bidsTable)
    .leftJoin(marketsTable, eq(bidsTable.marketId, marketsTable.id))
    .where(and(eq(bidsTable.userId, userId), eq(bidsTable.status, "won")))
    .orderBy(desc(bidsTable.createdAt))
    .limit(limit)
    .offset(offset);

  res.json({
    wins: wins.map(win => ({
      id: win.id,
      marketId: win.marketId,
      marketName: win.marketName,
      gameType: win.gameType,
      amount: parseFloat(win.amount as string),
      number: win.number,
      status: win.status,
      createdAt: win.createdAt.toISOString(),
    })),
    total: totalResult?.count ?? 0,
    page,
    limit,
  });
});

// Daily Leaderboard (Top winners)
router.get("/user/leaderboard", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const limit = parseInt(req.query.limit as string) || 10;

  // Get top winners by total winnings today
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);

  const leaderboard = await db.select({
    userId: bidsTable.userId,
    userName: usersTable.name,
    totalWinnings: sql<number>`sum(cast(${bidsTable.amount} as decimal))`,
    winCount: sql<number>`count(*)`,
  })
    .from(bidsTable)
    .leftJoin(usersTable, eq(bidsTable.userId, usersTable.id))
    .where(and(
      eq(bidsTable.status, "won"),
      sql`${bidsTable.createdAt} >= ${today}`,
      sql`${bidsTable.createdAt} < ${tomorrow}`
    ))
    .groupBy(bidsTable.userId, usersTable.name)
    .orderBy(sql`sum(cast(${bidsTable.amount} as decimal)) desc`)
    .limit(limit);

  res.json({
    leaderboard: leaderboard.map((entry, index) => ({
      rank: index + 1,
      userId: entry.userId,
      userName: entry.userName || "Anonymous",
      totalWinnings: entry.totalWinnings || 0,
      winCount: entry.winCount || 0,
    })),
  });
});

// Notices/Announcements - Get notices for current user (broadcast + user-specific)
router.get("/user/notices", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  try {
    const userId = req.userId!;
    
    // Get all active notices
    const allNotices = await db.select()
      .from(noticesTable)
      .where(eq(noticesTable.isActive, true))
      .orderBy(desc(noticesTable.createdAt));

    // Filter to show only:
    // 1. Broadcast notices (userId is null)
    // 2. Notices specific to this user (userId matches)
    const userNotices = allNotices.filter(notice => 
      notice.userId === null || notice.userId === userId
    );

    res.json({
      total: userNotices.length,
      notices: userNotices.map(notice => ({
        id: notice.id,
        title: notice.title,
        content: notice.content,
        type: notice.userId === null ? "broadcast" : "personal",
        createdAt: notice.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    console.error("[User Notices] Error:", err);
    res.status(500).json({ error: "Failed to fetch notices" });
  }
});

// Get UPI Methods available for users
router.get("/user/upi-methods",  async (_req: AuthRequest, res): Promise<void> => {
  try {
    const methods = await db.select().from(upiMethodsTable)
      .where(eq(upiMethodsTable.isActive, "true"))
      .orderBy(upiMethodsTable.createdAt);
    
    const formattedMethods = methods.map((method: any) => ({
      id: method.id,
      name: method.name,
      upiId: method.upiId,
      displayName: method.displayName || method.name,
    }));
    
    res.json(formattedMethods);
  } catch (error) {
    console.error("Error fetching UPI methods:", error);
    res.status(500).json({ error: "Failed to fetch UPI methods", details: (error as Error).message });
  }
});

// Get APK Files available for download
router.get("/user/apk-files", userAuthMiddleware, async (_req: AuthRequest, res): Promise<void> => {
  try {
    const files = await db.select().from(apkFilesTable)
      .where(eq(apkFilesTable.isActive, "true"))
      .orderBy(desc(apkFilesTable.createdAt));
    
    const formattedFiles = files.map((file: any) => ({
      id: file.id,
      filename: file.filename,
      filepath: file.filepath,
      filesize: file.filesize,
      versionCode: file.version_code,
      versionName: file.version_name,
      createdAt: file.created_at,
    }));
    
    res.json(formattedFiles);
  } catch (error) {
    console.error("Error fetching APK files:", error);
    res.status(500).json({ error: "Failed to fetch APK files", details: (error as Error).message });
  }
});

export default router;