import { Router, type IRouter, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { createHash, createHmac, createVerify, randomBytes, randomInt } from "node:crypto";
import { and, eq, gte, isNotNull, lt, sql } from "drizzle-orm";
import {
  db,
  adminsTable,
  passwordResetOtpsTable,
  referralApplicationsTable,
  settingsTable,
  usersTable,
  walletTransactionsTable,
} from "@workspace/db";
import { AdminLoginBody } from "@workspace/api-zod";
import { authMiddleware, signToken, signUserToken, userAuthMiddleware, type AuthRequest } from "../middlewares/auth.js";
import { consumeEmailSignupOtp, consumeEmailSignupVerification } from "./email-otp.js";

const router: IRouter = Router();

const GoogleLoginBody = z.object({
  email: z.string().trim().email().optional(),
  phone: z.string().trim().min(4).max(32).optional(),
  googleIdToken: z.string().min(1).max(8192).optional(),
  idToken: z.string().min(1).max(8192).optional(),
}).refine((body) => Boolean(body.googleIdToken) !== Boolean(body.idToken), {
  message: "Provide exactly one Google/Firebase ID token",
});

let googleCerts: { value: Record<string, string | object>; expiresAt: number } | undefined;

async function loadGoogleSigningKeys(projectId: string): Promise<Record<string, string | object>> {
  const endpoints = [
    `https://www.googleapis.com/robot/v1/metadata/x509/securetoken.google.com/${encodeURIComponent(projectId)}`,
    "https://www.googleapis.com/identitytoolkit/v3/relyingparty/publicKeys",
  ];
  const failures: string[] = [];

  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        failures.push(`${endpoint} -> HTTP ${response.status}`);
        continue;
      }
      const keys = await response.json() as Record<string, string | object>;
      if (Object.keys(keys).length > 0) {
        return keys;
      }
      failures.push(`${endpoint} -> empty response`);
    } catch (error) {
      failures.push(`${endpoint} -> ${error instanceof Error ? error.message : "network error"}`);
    }
  }

  throw new Error(`Unable to load Firebase signing certificates (${failures.join("; ")})`);
}

async function verifyFirebaseIdToken(token: string): Promise<Record<string, any>> {
  let projectId = process.env.GOOGLE_FIREBASE_PROJECT_ID?.trim()
    || process.env.FIREBASE_PROJECT_ID?.trim();
  if (!projectId && process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      projectId = typeof serviceAccount.project_id === "string"
        ? serviceAccount.project_id.trim()
        : undefined;
    } catch {
      projectId = undefined;
    }
  }
  if (!projectId) {
    throw new ReferralRuleError(503, "Google login is not configured");
  }

  const [headerPart, payloadPart, signaturePart, ...extra] = token.split(".");
  if (!headerPart || !payloadPart || !signaturePart || extra.length) {
    throw new Error("Malformed Firebase ID token");
  }
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  if (!header.kid || typeof payload !== "object") {
    throw new Error("Malformed Firebase ID token");
  }

  const now = Math.floor(Date.now() / 1000);
  if (
    payload.iss !== `https://securetoken.google.com/${projectId}`
    || payload.aud !== projectId
    || typeof payload.sub !== "string"
    || payload.sub.length === 0
    || typeof payload.exp !== "number"
    || payload.exp <= now
  ) {
    throw new Error("Invalid Firebase ID token claims");
  }

  if (!googleCerts || googleCerts.expiresAt <= Date.now()) {
    googleCerts = {
      value: await loadGoogleSigningKeys(projectId),
      expiresAt: Date.now() + 55 * 60 * 1000,
    };
  }

  const certificate = googleCerts.value[header.kid];
  if (!certificate) {
    googleCerts = undefined;
    throw new Error("Unknown Firebase signing key");
  }

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerPart}.${payloadPart}`);
  verifier.end();
  const verified = typeof certificate === "string"
    ? verifier.verify(certificate, Buffer.from(signaturePart, "base64url"))
    : false;
  if (!verified) {
    throw new Error("Invalid Firebase ID token signature");
  }
  return payload;
}

router.post("/auth/google-login", async (req, res): Promise<void> => {
  const parsed = GoogleLoginBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "A valid Google/Firebase ID token is required" });
    return;
  }

  const idToken = parsed.data.googleIdToken ?? parsed.data.idToken!;
  let payload: Record<string, any>;
  try {
    payload = await verifyFirebaseIdToken(idToken);
  } catch (error) {
    if (error instanceof ReferralRuleError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    console.error("[Google login] Firebase ID token verification failed", error);
    res.status(401).json({ error: "Invalid or expired Google/Firebase ID token" });
    return;
  }

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (
    !email
    || !z.string().email().safeParse(email).success
    || payload.email_verified !== true
    || payload.firebase?.sign_in_provider !== "google.com"
    || (parsed.data.email && parsed.data.email.trim().toLowerCase() !== email)
  ) {
    res.status(401).json({ error: "A verified Google account is required" });
    return;
  }

  const uid = typeof payload.sub === "string" ? payload.sub : "";
  if (!uid) {
    res.status(401).json({ error: "Invalid Google account identity" });
    return;
  }

  const name = typeof payload.name === "string" && payload.name.trim()
    ? payload.name.trim().slice(0, 100)
    : email.split("@")[0];
  const requestedPhone = parsed.data.phone;

  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`firebase:${uid}`}))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${email}))`);

      const [uidUser] = await tx.select().from(usersTable)
        .where(eq(usersTable.firebaseUid, uid))
        .limit(1);
      if (uidUser) {
        return uidUser.isBlocked
          ? { error: "User is blocked", status: 403 as const }
          : { user: uidUser };
      }

      const [emailUser] = await tx.select().from(usersTable)
        .where(sql`lower(${usersTable.email}) = ${email}`)
        .limit(1);

      if (emailUser) {
        if (emailUser.isBlocked) {
          return { error: "User is blocked", status: 403 as const };
        }
        if (emailUser.firebaseUid && emailUser.firebaseUid !== uid) {
          return { error: "Email is linked to a different Google account", status: 409 as const };
        }

        if (requestedPhone) {
          if (emailUser.phone && emailUser.phone !== requestedPhone) {
            return { error: "Phone number does not match the account", status: 409 as const };
          }
          const [phoneOwner] = await tx.select({ id: usersTable.id })
            .from(usersTable)
            .where(eq(usersTable.phone, requestedPhone))
            .limit(1);
          if (phoneOwner && phoneOwner.id !== emailUser.id) {
            return { error: "Phone number is already in use", status: 409 as const };
          }
        }

        const [linkedUser] = await tx.update(usersTable)
          .set({
            firebaseUid: uid,
            ...(requestedPhone && !emailUser.phone ? { phone: requestedPhone } : {}),
          })
          .where(eq(usersTable.id, emailUser.id))
          .returning();
        return linkedUser ? { user: linkedUser } : { error: "Unable to link Google account", status: 409 as const };
      }

      if (requestedPhone) {
        const [phoneOwner] = await tx.select({ id: usersTable.id })
          .from(usersTable)
          .where(eq(usersTable.phone, requestedPhone))
          .limit(1);
        if (phoneOwner) {
          return { error: "Phone number is already in use", status: 409 as const };
        }
      }

      const referralCode = `KALYAN${randomBytes(8).toString("hex").toUpperCase()}`;
      const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);
      const [createdUser] = await tx.insert(usersTable)
        .values({
          name,
          email,
          phone: requestedPhone ?? null,
          password: passwordHash,
          firebaseUid: uid,
          referralCode,
        })
        .returning();
      return createdUser ? { user: createdUser } : { error: "Failed to create Google user", status: 500 as const };
    });

    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    const user = result.user;
    res.json({
      token: signUserToken(user.id),
      user: {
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
        createdAt: user.createdAt.toISOString(),
      },
    });
  } catch (error) {
    console.error("[Google login] Database/login failed", error);
    res.status(500).json({ error: "Google login failed" });
  }
});

const PasswordResetEmailBody = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
});

const PasswordResetBody = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  otp: z.string().regex(/^\d{6}$/),
  newPassword: z.string().min(6).max(128),
});

const passwordResetRequestMessage = "If an account exists for this email, password reset instructions have been sent";
const passwordResetOtpExpiryMs = 10 * 60 * 1000;
const passwordResetResendCooldownMs = 60 * 1000;
const passwordResetSendWindowMs = 60 * 60 * 1000;
const passwordResetMaxSendsPerWindow = 5;
const passwordResetMaxAttempts = 5;
const referralApplicationLimit = 3;
const referralApplicationWindowMs = 24 * 60 * 60 * 1000;

type ReferralTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

type ReferralFingerprints = {
  phone: string;
  ip: string;
  device: string | null;
};

class ReferralRuleError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

function fingerprintReferralSignal(kind: string, value: string): string {
  const secret = process.env.REFERRAL_FINGERPRINT_SECRET
    ?? process.env.JWT_SECRET;
  if (!secret) {
    throw new ReferralRuleError(503, "Referral anti-abuse fingerprinting is not configured");
  }
  return createHmac("sha256", secret).update(`${kind}:${value}`).digest("hex");
}

function parseReferralDeviceId(req: Request): string | null {
  const value = req.get("X-Device-Id");
  if (value === undefined) return null;

  const deviceId = value.trim();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(deviceId)) {
    throw new ReferralRuleError(400, "X-Device-Id must be 8-128 valid characters");
  }
  return fingerprintReferralSignal("device", deviceId);
}

function getReferralFingerprints(phone: string, ip: string | undefined, device: string | null): ReferralFingerprints {
  const normalizedPhone = phone.replace(/\D/g, "");
  const normalizedIp = ip?.trim().toLowerCase().replace(/^::ffff:/, "");
  if (normalizedPhone.length < 4 || !normalizedIp) {
    throw new ReferralRuleError(503, "Unable to verify referral request");
  }

  return {
    phone: fingerprintReferralSignal("phone", normalizedPhone),
    ip: fingerprintReferralSignal("ip", normalizedIp),
    device,
  };
}

async function lockReferralProcessing(tx: ReferralTransaction): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('referral-processing'))`);
}

async function createsReferralCycle(
  tx: ReferralTransaction,
  userId: number,
  referrerId: number,
): Promise<boolean> {
  const ancestors = await tx.execute(sql`
    WITH RECURSIVE referral_ancestors AS (
      SELECT id, referred_by, ARRAY[id] AS visited
      FROM users
      WHERE id = ${referrerId}
      UNION ALL
      SELECT parent.id, parent.referred_by, referral_ancestors.visited || parent.id
      FROM users AS parent
      INNER JOIN referral_ancestors
        ON parent.referral_code = referral_ancestors.referred_by
      WHERE NOT parent.id = ANY(referral_ancestors.visited)
    )
    SELECT 1
    FROM referral_ancestors
    WHERE id = ${userId}
    LIMIT 1
  `);
  return ancestors.rows.length > 0;
}

async function assertReferralApplicationLimit(
  tx: ReferralTransaction,
  fingerprints: ReferralFingerprints,
): Promise<void> {
  const since = new Date(Date.now() - referralApplicationWindowMs);
  await tx.update(referralApplicationsTable)
    .set({
      phoneFingerprint: null,
      ipFingerprint: null,
      deviceFingerprint: null,
    })
    .where(and(
      lt(referralApplicationsTable.createdAt, since),
      isNotNull(referralApplicationsTable.ipFingerprint),
    ));

  const [counts] = await tx.select({
    phone: sql<number>`count(*) filter (where ${referralApplicationsTable.phoneFingerprint} = ${fingerprints.phone})`,
    ip: sql<number>`count(*) filter (where ${referralApplicationsTable.ipFingerprint} = ${fingerprints.ip})`,
    device: sql<number>`count(*) filter (where ${referralApplicationsTable.deviceFingerprint} = ${fingerprints.device})`,
  }).from(referralApplicationsTable).where(gte(referralApplicationsTable.createdAt, since));

  if (
    Number(counts.phone) >= referralApplicationLimit
    || Number(counts.ip) >= referralApplicationLimit
    || (fingerprints.device && Number(counts.device) >= referralApplicationLimit)
  ) {
    throw new ReferralRuleError(429, "Referral limit reached for this phone, IP, or device. Try again after 24 hours.");
  }
}

async function recordReferralBonus(
  tx: ReferralTransaction,
  userId: number,
  relatedUserId: number,
  amount: number,
  referenceKey: string,
): Promise<void> {
  if (amount <= 0) return;

  const [ledgerEntry] = await tx.insert(walletTransactionsTable)
    .values({
      userId,
      relatedUserId,
      amount: amount.toFixed(2),
      type: "referral_bonus",
      wallet: "bonus",
      referenceKey,
    })
    .onConflictDoNothing({ target: walletTransactionsTable.referenceKey })
    .returning({ id: walletTransactionsTable.id });

  if (!ledgerEntry) {
    throw new ReferralRuleError(409, "Referral bonus has already been processed");
  }
}

async function applyReferralRewards(
  tx: ReferralTransaction,
  referredUserId: number,
  referrer: typeof usersTable.$inferSelect,
  fingerprints: ReferralFingerprints,
): Promise<typeof usersTable.$inferSelect> {
  const [application] = await tx.insert(referralApplicationsTable)
    .values({
      referredUserId,
      referrerUserId: referrer.id,
      phoneFingerprint: fingerprints.phone,
      ipFingerprint: fingerprints.ip,
      deviceFingerprint: fingerprints.device,
    })
    .onConflictDoNothing({ target: referralApplicationsTable.referredUserId })
    .returning({ id: referralApplicationsTable.id });

  if (!application) {
    throw new ReferralRuleError(409, "You have already applied a referral code");
  }

  const [settings] = await tx.select({
    referralBonusAmount: settingsTable.referralBonusAmount,
    referralJoiningBonusAmount: settingsTable.referralJoiningBonusAmount,
  }).from(settingsTable).limit(1);
  const referrerReward = Number(settings?.referralBonusAmount ?? 0);
  const joiningBonus = Number(settings?.referralJoiningBonusAmount ?? 0);
  if (
    !Number.isFinite(referrerReward)
    || referrerReward < 0
    || !Number.isFinite(joiningBonus)
    || joiningBonus < 0
  ) {
    throw new Error("Referral reward settings contain an invalid amount");
  }

  await recordReferralBonus(
    tx,
    referredUserId,
    referrer.id,
    joiningBonus,
    `referral:${referredUserId}:joining`,
  );
  const [updatedReferredUser] = await tx.update(usersTable)
    .set({
      referredBy: referrer.referralCode,
      bonusBalance: sql`${usersTable.bonusBalance} + ${joiningBonus.toFixed(2)}`,
    })
    .where(eq(usersTable.id, referredUserId))
    .returning();
  if (!updatedReferredUser) {
    throw new Error("Referred user disappeared while applying the referral");
  }

  await recordReferralBonus(
    tx,
    referrer.id,
    referredUserId,
    referrerReward,
    `referral:${referredUserId}:referrer`,
  );
  const [updatedReferrer] = await tx.update(usersTable)
    .set({
      totalReferrals: sql`${usersTable.totalReferrals} + 1`,
      bonusBalance: sql`${usersTable.bonusBalance} + ${referrerReward.toFixed(2)}`,
    })
    .where(eq(usersTable.id, referrer.id))
    .returning({ id: usersTable.id });
  if (!updatedReferrer) {
    throw new Error("Referrer disappeared while applying the referral");
  }

  return updatedReferredUser;
}

async function sendPasswordResetEmail(email: string, otp: string): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) {
    return false;
  }

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: "Reset your password",
        text: `Your password reset code is ${otp}. It expires in 10 minutes. If you did not request this, ignore this email.`,
        html: `<p>Your password reset code is <strong>${otp}</strong>.</p><p>It expires in 10 minutes. If you did not request this, ignore this email.</p>`,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error(`[Password reset] Resend request failed with status ${response.status}`);
      return false;
    }

    return true;
  } catch (error) {
    console.error("[Password reset] Email provider request failed", error instanceof Error ? error.message : "Unknown error");
    return false;
  }
}

router.post("/auth/forgot-password/send-otp", async (req, res): Promise<void> => {
  const parsed = PasswordResetEmailBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Valid email is required" });
    return;
  }

  if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
    res.status(503).json({ error: "Password reset email is not configured" });
    return;
  }

  const email = parsed.data.email;
  const [user] = await db.select({ id: usersTable.id })
    .from(usersTable)
    .where(sql`lower(${usersTable.email}) = ${email}`)
    .limit(1);

  if (!user) {
    res.json({ success: true, message: passwordResetRequestMessage });
    return;
  }

  const otp = String(randomInt(100000, 1_000_000));
  const otpHash = await bcrypt.hash(otp, 10);
  const now = new Date();

  const canSend = await db.transaction(async (tx) => {
    const [inserted] = await tx.insert(passwordResetOtpsTable)
      .values({
        email,
        otpHash,
        expiresAt: new Date(now.getTime() + passwordResetOtpExpiryMs),
        attempts: 0,
        lastSentAt: now,
        sendWindowStartedAt: now,
        sendsInWindow: 1,
      })
      .onConflictDoNothing({ target: passwordResetOtpsTable.email })
      .returning({ id: passwordResetOtpsTable.id });

    if (inserted) {
      return true;
    }

    const [existing] = await tx.select()
      .from(passwordResetOtpsTable)
      .where(eq(passwordResetOtpsTable.email, email))
      .for("update");

    if (!existing || now.getTime() - existing.lastSentAt.getTime() < passwordResetResendCooldownMs) {
      return false;
    }

    const withinWindow = now.getTime() - existing.sendWindowStartedAt.getTime() < passwordResetSendWindowMs;
    if (withinWindow && existing.sendsInWindow >= passwordResetMaxSendsPerWindow) {
      return false;
    }

    await tx.update(passwordResetOtpsTable)
      .set({
        otpHash,
        expiresAt: new Date(now.getTime() + passwordResetOtpExpiryMs),
        attempts: 0,
        lastSentAt: now,
        sendWindowStartedAt: withinWindow ? existing.sendWindowStartedAt : now,
        sendsInWindow: withinWindow ? existing.sendsInWindow + 1 : 1,
      })
      .where(eq(passwordResetOtpsTable.email, email));

    return true;
  });

  if (!canSend) {
    res.json({ success: true, message: passwordResetRequestMessage });
    return;
  }

  if (!await sendPasswordResetEmail(email, otp)) {
    await db.delete(passwordResetOtpsTable)
      .where(and(
        eq(passwordResetOtpsTable.email, email),
        eq(passwordResetOtpsTable.otpHash, otpHash),
      ));
    res.status(503).json({ error: "Unable to send password reset email" });
    return;
  }

  res.json({ success: true, message: passwordResetRequestMessage });
});

router.post("/auth/forgot-password/reset", async (req, res): Promise<void> => {
  const parsed = PasswordResetBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Valid email, six-digit OTP, and password are required" });
    return;
  }

  const { email, otp, newPassword } = parsed.data;
  const reset = await db.transaction(async (tx) => {
    const [record] = await tx.select()
      .from(passwordResetOtpsTable)
      .where(eq(passwordResetOtpsTable.email, email))
      .for("update");

    if (!record) {
      return false;
    }

    if (record.expiresAt.getTime() <= Date.now() || record.attempts >= passwordResetMaxAttempts) {
      await tx.delete(passwordResetOtpsTable)
        .where(eq(passwordResetOtpsTable.email, email));
      return false;
    }

    if (!await bcrypt.compare(otp, record.otpHash)) {
      await tx.update(passwordResetOtpsTable)
        .set({ attempts: sql`${passwordResetOtpsTable.attempts} + 1` })
        .where(eq(passwordResetOtpsTable.email, email));
      return false;
    }

    const [updatedUser] = await tx.update(usersTable)
      .set({ password: await bcrypt.hash(newPassword, 10) })
      .where(sql`lower(${usersTable.email}) = ${email}`)
      .returning({ id: usersTable.id });

    await tx.delete(passwordResetOtpsTable)
      .where(eq(passwordResetOtpsTable.email, email));

    return Boolean(updatedUser);
  });

  if (!reset) {
    res.status(400).json({ error: "Invalid or expired reset code" });
    return;
  }

  res.json({ success: true, message: "Password reset successfully" });
});

router.post("/auth/login", async (req, res): Promise<void> => {
  try {
    const parsed = AdminLoginBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }

    const { email, password } = parsed.data;
    const [admin] = await db.select().from(adminsTable).where(eq(adminsTable.email, email));

    if (!admin) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }

    const valid = await bcrypt.compare(password, admin.password);
    if (!valid) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }

    const token = signToken(admin.id);
    res.json({
      token,
      admin: {
        id: admin.id,
        email: admin.email,
        name: admin.name,
        createdAt: admin.createdAt.toISOString(),
      },
    });
  } catch (error: any) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Internal server error", details: error?.message });
  }
});

const UserLoginBody = z.object({
  email: z.string().trim().email().transform((email) => email.toLowerCase()).optional(),
  phone: z.string().trim().min(1).optional(),
  password: z.string().min(1),
}).refine((body) => Boolean(body.email) !== Boolean(body.phone), {
  message: "Provide either email or phone",
});

router.post("/auth/user/login", async (req, res): Promise<void> => {
  try {
    const parsed = UserLoginBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }

    const { email, phone, password } = parsed.data;
    const [user] = await db.select().from(usersTable).where(
      email ? eq(usersTable.email, email) : eq(usersTable.phone, phone!),
    );

    if (!user || user.isBlocked) {
      res.status(401).json({ error: "Invalid email/phone or password" });
      return;
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      res.status(401).json({ error: "Invalid email/phone or password" });
      return;
    }

    const token = signUserToken(user.id);
    res.json({
      token,
      user: {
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
        createdAt: user.createdAt.toISOString(),
      },
    });
  } catch (error: any) {
    console.error("User login error:", error);
    res.status(500).json({ error: "Internal server error", details: error?.message });
  }
});

const SignupBody = z.object({
  name: z.string().min(1),
  phone: z.string().trim().min(4).optional(),
  password: z.string().min(6),
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()).optional(),
  otp: z.string().regex(/^\d{6}$/).optional(),
  emailVerificationToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  referralCode: z.string().trim().max(64).optional(),
}).superRefine((body, ctx) => {
  if (!body.email && !body.phone) {
    ctx.addIssue({ code: "custom", message: "Phone is required when email is not provided" });
  }
  if (body.email && !body.otp && !body.emailVerificationToken) {
    ctx.addIssue({ code: "custom", message: "Email OTP or verification token is required" });
  }
  if (!body.email && (body.otp || body.emailVerificationToken)) {
    ctx.addIssue({ code: "custom", message: "OTP fields require email" });
  }
});

class InvalidReferralCodeError extends Error {}

class EmailSignupError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

async function registerUser(req: Request, res: Response): Promise<void> {
  const parsed = SignupBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  const { name, password, email, otp, emailVerificationToken } = parsed.data;
  const phone = parsed.data.phone ?? (`9${createHash("sha256").update(email ?? "").digest("hex").replace(/\D/g, "").padEnd(9, "0").slice(0, 9)}`);
  const referralCode = parsed.data.referralCode?.trim().toUpperCase() || undefined;
  let referralFingerprints: ReferralFingerprints | undefined;
  if (referralCode) {
    try {
      referralFingerprints = getReferralFingerprints(
        phone,
        req.ip || req.socket.remoteAddress,
        parseReferralDeviceId(req),
      );
    } catch (error) {
      if (error instanceof ReferralRuleError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      throw error;
    }
  }

  const [existing] = await db.select().from(usersTable).where(eq(usersTable.phone, phone));
  if (existing) {
    res.status(409).json({ error: "Phone already in use" });
    return;
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  let user: typeof usersTable.$inferSelect | undefined;
  try {
    user = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"signup-phone:" + phone}))`);
      const [existingPhone] = await tx.select({ id: usersTable.id })
        .from(usersTable)
        .where(eq(usersTable.phone, phone))
        .limit(1);
      if (existingPhone) {
        throw new ReferralRuleError(409, "Phone already in use");
      }

      if (email) {
        const [existingEmail] = await tx.select({ id: usersTable.id })
          .from(usersTable)
          .where(sql`lower(${usersTable.email}) = ${email}`)
          .limit(1);
        if (existingEmail) {
          throw new EmailSignupError(409, "Email already in use");
        }
        const verified = otp
          ? await consumeEmailSignupOtp(tx, email, otp)
          : Boolean(emailVerificationToken) && await consumeEmailSignupVerification(tx, email, emailVerificationToken);
        if (!verified) {
          throw new EmailSignupError(400, "A valid email verification is required");
        }
      }

      let referrer: typeof usersTable.$inferSelect | undefined;
      if (referralCode) {
        await lockReferralProcessing(tx);

        [referrer] = await tx.select()
          .from(usersTable)
          .where(eq(usersTable.referralCode, referralCode))
          .limit(1);
        if (!referrer) {
          throw new InvalidReferralCodeError("Invalid referral code");
        }
        if (!referralFingerprints) {
          throw new Error("Referral fingerprint data was not prepared");
        }
        await assertReferralApplicationLimit(tx, referralFingerprints);
      }

      const [createdUser] = await tx.insert(usersTable)
        .values({
          name,
          email: email ?? `user_${phone}@matka.local`,
          phone,
          password: hashedPassword,
          referralCode: `KALYAN${randomBytes(8).toString("hex").toUpperCase()}`,
          referredBy: referrer?.referralCode ?? null,
        })
        .returning();

      if (!createdUser) {
        throw new Error("Failed to create user");
      }

      if (referrer) {
        if (!referralFingerprints) {
          throw new Error("Referral fingerprint data was not prepared");
        }
        return applyReferralRewards(tx, createdUser.id, referrer, referralFingerprints);
      }

      return createdUser;
    });
  } catch (error) {
    if (error instanceof InvalidReferralCodeError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof EmailSignupError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    if (error instanceof ReferralRuleError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    throw error;
  }

  if (!user) {
    res.status(500).json({ error: "Failed to create user" });
    return;
  }

  const token = signUserToken(user.id);
  res.status(201).json({
    token,
    user: {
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
      createdAt: user.createdAt.toISOString(),
    },
  });
}

router.post("/auth/signup", registerUser);
router.post("/user/register", registerUser);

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

  try {
    await db.transaction(async (tx) => {
      await lockReferralProcessing(tx);

      const [user] = await tx.select().from(usersTable)
        .where(eq(usersTable.id, userId))
        .for("update");
      if (!user) {
        throw new ReferralRuleError(404, "User not found");
      }
      if (user.isBlocked) {
        throw new ReferralRuleError(403, "User is blocked");
      }
      if (user.referredBy) {
        throw new ReferralRuleError(409, "You have already applied a referral code");
      }
      if (user.referralCode === parsed.data.referralCode) {
        throw new ReferralRuleError(400, "You cannot use your own referral code");
      }

      const [referrer] = await tx.select().from(usersTable)
        .where(eq(usersTable.referralCode, parsed.data.referralCode))
        .for("update");
      if (!referrer) {
        throw new ReferralRuleError(400, "Invalid referral code");
      }
      if (await createsReferralCycle(tx, user.id, referrer.id)) {
        throw new ReferralRuleError(409, "Circular referrals are not allowed");
      }

      const fingerprints = getReferralFingerprints(
        user.phone,
        req.ip || req.socket.remoteAddress,
        parseReferralDeviceId(req),
      );
      await assertReferralApplicationLimit(tx, fingerprints);
      await applyReferralRewards(tx, user.id, referrer, fingerprints);
    });
  } catch (error) {
    if (error instanceof ReferralRuleError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    throw error;
  }

  res.json({
    success: true,
    message: "Referral code applied successfully! Bonus added.",
  });
});

router.get("/auth/me", authMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const [admin] = await db.select().from(adminsTable).where(eq(adminsTable.id, req.adminId!));
  if (!admin) {
    res.status(404).json({ error: "Admin not found" });
    return;
  }
  res.json({
    id: admin.id,
    email: admin.email,
    name: admin.name,
    createdAt: admin.createdAt.toISOString(),
  });
});

router.get("/auth/user/me", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, req.userId!));
  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  res.json({
    id: user.id,
    name: user.name,
    phone: user.phone,
    walletBalance: parseFloat(user.walletBalance as string),
    bonusBalance: parseFloat(user.bonusBalance as string),
    isBlocked: user.isBlocked,
    referralCode: user.referralCode,
    referredBy: user.referredBy,
    totalReferrals: user.totalReferrals,
    createdAt: user.createdAt.toISOString(),
  });
});

const ChangeCredentialsBody = z.object({
  newUsername: z.string().min(3, "Username must be at least 3 characters").optional(),
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(6, "New password must be at least 6 characters").optional(),
});

router.post("/auth/change-credentials", authMiddleware, async (req: AuthRequest, res): Promise<void> => {
  try {
    const parsed = ChangeCredentialsBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid request", details: parsed.error });
      return;
    }

    const { newUsername, currentPassword, newPassword } = parsed.data;
    const adminId = req.adminId!;

    // Get current admin
    const [admin] = await db.select().from(adminsTable).where(eq(adminsTable.id, adminId));
    if (!admin) {
      res.status(404).json({ error: "Admin not found" });
      return;
    }

    // Verify current password
    const valid = await bcrypt.compare(currentPassword, admin.password);
    if (!valid) {
      res.status(401).json({ error: "Current password is incorrect" });
      return;
    }

    // Prepare update object
    const updateData: Record<string, string> = {};
    
    if (newUsername) {
      updateData.name = newUsername;
    }

    if (newPassword) {
      const hashedPassword = await bcrypt.hash(newPassword, 10);
      updateData.password = hashedPassword;
    }

    if (Object.keys(updateData).length === 0) {
      res.status(400).json({ error: "No changes to make" });
      return;
    }

    // Update admin
    await db.update(adminsTable)
      .set(updateData)
      .where(eq(adminsTable.id, adminId));

    res.json({
      success: true,
      message: "Credentials updated successfully",
      admin: {
        id: admin.id,
        email: admin.email,
        name: newUsername || admin.name,
      },
    });
  } catch (error: any) {
    console.error("Change credentials error:", error);
    res.status(500).json({ error: "Internal server error", details: error?.message });
  }
});

export default router;
