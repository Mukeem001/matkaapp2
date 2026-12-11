import { Router, type IRouter, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { randomBytes, randomInt } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { db, adminsTable, emailOtpsTable, passwordResetOtpsTable, settingsTable, usersTable } from "@workspace/db";
import { AdminLoginBody } from "@workspace/api-zod";
import { authMiddleware, signToken, signUserToken, userAuthMiddleware, type AuthRequest } from "../middlewares/auth.js";

const router: IRouter = Router();

const FirebaseGoogleLoginBody = z.object({
  email: z.string().trim().email().optional(),
  phone: z.preprocess(
    (phone) => phone === null || (typeof phone === "string" && phone.trim() === "") ? undefined : phone,
    z.string().trim().min(4).max(32).optional(),
  ),
  idToken: z.string().min(1).max(8192).optional(),
  googleIdToken: z.string().min(1).max(8192).optional(),
}).refine((body) => Boolean(body.idToken) !== Boolean(body.googleIdToken), {
  message: "Provide exactly one Firebase ID token",
});

const FirebaseServiceAccount = z.object({
  project_id: z.string().min(1),
  client_email: z.string().email(),
  private_key: z.string().min(1),
});

function getFirebaseAdminApp() {
  const existingApp = getApps().find((app) => app.name === "google-user-auth");
  if (existingApp) {
    return existingApp;
  }

  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!rawServiceAccount) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing");
  }

  const serviceAccount = FirebaseServiceAccount.parse(JSON.parse(rawServiceAccount));
  return initializeApp({
    credential: cert({
      projectId: serviceAccount.project_id,
      clientEmail: serviceAccount.client_email,
      privateKey: serviceAccount.private_key,
    }),
  }, "google-user-auth");
}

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

router.post("/auth/google-login", async (req, res): Promise<void> => {
  const parsed = FirebaseGoogleLoginBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Firebase ID token is required" });
    return;
  }
  const idToken = parsed.data.idToken ?? parsed.data.googleIdToken!;

  let firebaseAuth;
  try {
    firebaseAuth = getAuth(getFirebaseAdminApp());
  } catch (error) {
    console.error("[Google login] Firebase Admin configuration is invalid", error instanceof Error ? error.message : "Unknown error");
    res.status(503).json({ error: "Google login is not configured" });
    return;
  }

  let decodedToken;
  try {
    decodedToken = await firebaseAuth.verifyIdToken(idToken, true);
  } catch {
    res.status(401).json({ error: "Invalid or expired Firebase ID token" });
    return;
  }

  const email = decodedToken.email?.trim().toLowerCase();
  if (
    !email
    || !z.string().email().safeParse(email).success
    || (parsed.data.email && parsed.data.email.trim().toLowerCase() !== email)
    || !decodedToken.email_verified
    || decodedToken.firebase?.sign_in_provider !== "google.com"
  ) {
    res.status(401).json({ error: "A verified Google account is required" });
    return;
  }

  const name = decodedToken.name?.trim().slice(0, 100) || email.split("@")[0];
  const phone = parsed.data.phone;
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${email}))`);

    const [emailUser] = await tx.select().from(usersTable)
      .where(sql`lower(${usersTable.email}) = ${email}`)
      .limit(1);
    if (emailUser) {
      if (emailUser.isBlocked) {
        return { error: "User is blocked", status: 403 as const };
      }

      if (!phone || emailUser.phone) {
        return { user: emailUser };
      }

      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"phone:" + phone}))`);
      const [phoneUser] = await tx.select({ id: usersTable.id }).from(usersTable)
        .where(eq(usersTable.phone, phone))
        .limit(1);
      if (phoneUser && phoneUser.id !== emailUser.id) {
        return { error: "Phone number is already in use", status: 409 as const };
      }

      const [updatedUser] = await tx.update(usersTable)
        .set({ phone })
        .where(eq(usersTable.id, emailUser.id))
        .returning();
      if (!updatedUser) {
        throw new Error("Failed to save Google account phone number");
      }
      return { user: updatedUser };
    }

    if (phone) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"phone:" + phone}))`);
      const [phoneUser] = await tx.select({ id: usersTable.id }).from(usersTable)
        .where(eq(usersTable.phone, phone))
        .limit(1);
      if (phoneUser) {
        return { error: "Phone number is already in use", status: 409 as const };
      }
    }

    let referralCode: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateReferralCode();
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${candidate}))`);
      const [existingCode] = await tx.select({ id: usersTable.id })
        .from(usersTable)
        .where(eq(usersTable.referralCode, candidate))
        .limit(1);
      if (!existingCode) {
        referralCode = candidate;
        break;
      }
    }
    if (!referralCode) {
      throw new Error("Unable to generate a unique referral code");
    }

    const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);
    const [user] = await tx.insert(usersTable)
      .values({
        name,
        email,
        phone: phone ?? null,
        password: passwordHash,
        referralCode,
      })
      .returning();

    if (!user) {
      throw new Error("Failed to create Google user");
    }

    return { user };
  });

  if ("error" in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  const user = result.user;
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
      totalReferralEarnings: parseFloat(user.totalReferralEarnings as string),
      createdAt: user.createdAt.toISOString(),
    },
  });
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
        totalReferralEarnings: parseFloat(user.totalReferralEarnings as string),
        createdAt: user.createdAt.toISOString(),
      },
    });
  } catch (error: any) {
    console.error("User login error:", error);
    res.status(500).json({ error: "Internal server error", details: error?.message });
  }
});

const UpdateUserPasswordBody = z.object({
  newPassword: z.string().min(6).max(128),
});

router.put("/auth/update-password", userAuthMiddleware, async (req: AuthRequest, res): Promise<void> => {
  const parsed = UpdateUserPasswordBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "New password must be between 6 and 128 characters" });
    return;
  }

  const userId = req.userId;
  if (!Number.isInteger(userId) || !userId || userId < 1) {
    res.status(401).json({ error: "Invalid user token" });
    return;
  }

  const [user] = await db.select({
    id: usersTable.id,
    isBlocked: usersTable.isBlocked,
  }).from(usersTable)
    .where(eq(usersTable.id, userId));

  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  if (user.isBlocked) {
    res.status(403).json({ error: "User is blocked" });
    return;
  }

  const password = await bcrypt.hash(parsed.data.newPassword, 10);
  await db.update(usersTable)
    .set({ password })
    .where(eq(usersTable.id, userId));

  res.json({ success: true, message: "Password updated successfully" });
});

const EmailOtpRequestBody = z.object({
  email: z.string().trim().email().transform((email) => email.toLowerCase()),
});
const OTP_EXPIRY_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_SEND_WINDOW_MS = 60 * 60 * 1000;
const OTP_MAX_SENDS_PER_WINDOW = 5;
const OTP_MAX_ATTEMPTS = 5;

async function sendEmailOtp(req: Request, res: Response, requireExistingOtp = false): Promise<void> {
  const parsed = EmailOtpRequestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "A valid email is required" });
    return;
  }

  const { email } = parsed.data;
  const [existingUser] = await db.select({ id: usersTable.id })
    .from(usersTable)
    .where(eq(usersTable.email, email));
  if (existingUser) {
    res.status(409).json({ error: "Email is already registered" });
    return;
  }

  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) {
    res.status(503).json({ error: "Email verification is not configured" });
    return;
  }

  const otp = randomInt(100000, 1000000).toString();
  const otpHash = await bcrypt.hash(otp, 10);
  const reservation = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${email}))`);
    const [existingOtp] = await tx.select().from(emailOtpsTable)
      .where(eq(emailOtpsTable.email, email))
      .for("update");
    const now = new Date();

    if (requireExistingOtp && !existingOtp) {
      return { allowed: false as const, status: 400, error: "Request an OTP before resending" };
    }

    if (existingOtp && now.getTime() - existingOtp.lastSentAt.getTime() < OTP_RESEND_COOLDOWN_MS) {
      const retryAfterSeconds = Math.ceil(
        (OTP_RESEND_COOLDOWN_MS - (now.getTime() - existingOtp.lastSentAt.getTime())) / 1000,
      );
      return { allowed: false as const, status: 429, error: "Please wait before requesting another OTP", retryAfterSeconds };
    }

    const withinWindow = existingOtp
      && now.getTime() - existingOtp.sendWindowStartedAt.getTime() < OTP_SEND_WINDOW_MS;
    if (withinWindow && existingOtp.sendCount >= OTP_MAX_SENDS_PER_WINDOW) {
      const retryAfterSeconds = Math.ceil(
        (OTP_SEND_WINDOW_MS - (now.getTime() - existingOtp.sendWindowStartedAt.getTime())) / 1000,
      );
      return { allowed: false as const, status: 429, error: "OTP send limit reached", retryAfterSeconds };
    }

    const sendWindowStartedAt = withinWindow ? existingOtp.sendWindowStartedAt : now;
    const sendCount = withinWindow ? existingOtp.sendCount + 1 : 1;
    const values = {
      otpHash,
      expiresAt: new Date(now.getTime() + OTP_EXPIRY_MS),
      attempts: 0,
      lastSentAt: now,
      sendWindowStartedAt,
      sendCount,
    };

    if (existingOtp) {
      await tx.update(emailOtpsTable).set(values).where(eq(emailOtpsTable.email, email));
    } else {
      await tx.insert(emailOtpsTable).values({ email, ...values });
    }

    return { allowed: true as const };
  });

  if (!reservation.allowed) {
    res.status(reservation.status).json({
      error: reservation.error,
      ...(reservation.retryAfterSeconds ? { retryAfterSeconds: reservation.retryAfterSeconds } : {}),
    });
    return;
  }

  try {
    const delivery = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: "Your Kalyan verification code",
        text: `Your verification code is ${otp}. It expires in 10 minutes. Do not share this code.`,
        html: `<p>Your Kalyan verification code is <strong>${otp}</strong>.</p><p>It expires in 10 minutes. Do not share this code.</p>`,
      }),
    });

    if (!delivery.ok) {
      console.error(`[Email OTP] Resend API returned HTTP ${delivery.status}`);
      res.status(502).json({ error: "Could not send verification email" });
      return;
    }
  } catch (error) {
    console.error("[Email OTP] Email delivery failed:", error);
    res.status(502).json({ error: "Could not send verification email" });
    return;
  }

  res.json({
    message: "Verification code sent",
    expiresInSeconds: OTP_EXPIRY_MS / 1000,
    resendAfterSeconds: OTP_RESEND_COOLDOWN_MS / 1000,
  });
}

router.post("/auth/email-otp/send", (req, res) => sendEmailOtp(req, res));
router.post("/auth/email-otp/resend", (req, res) => sendEmailOtp(req, res, true));

const SignupBody = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().transform((email) => email.toLowerCase()),
  phone: z.preprocess(
    (phone) => phone === null || (typeof phone === "string" && phone.trim() === "") ? undefined : phone,
    z.string().trim().min(4).max(32).optional(),
  ),
  password: z.string().min(6),
  otp: z.string().regex(/^\d{6}$/),
  referralCode: z.string().trim().max(64).optional(),
});

function generateReferralCode(): string {
  return Array.from({ length: 8 }, () => String.fromCharCode(65 + randomInt(26))).join("");
}

class InvalidReferralCodeError extends Error {}

async function registerUser(req: Request, res: Response): Promise<void> {
  const parsed = SignupBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  const { name, email, phone, password, otp } = parsed.data;
  const referralCode = parsed.data.referralCode?.trim().toUpperCase() || undefined;

  const [existingEmail] = await db.select({ id: usersTable.id })
    .from(usersTable)
    .where(eq(usersTable.email, email));
  if (existingEmail) {
    res.status(409).json({ error: "Email is already registered" });
    return;
  }

  if (phone) {
    const [existingPhone] = await db.select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.phone, phone));
    if (existingPhone) {
      res.status(409).json({ error: "Phone is already in use" });
      return;
    }
  }

  try {
    const registration = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${email}))`);
      const [emailOtp] = await tx.select().from(emailOtpsTable)
        .where(eq(emailOtpsTable.email, email))
        .for("update");
      if (!emailOtp) {
        return { error: "Request an email verification code first" as const, status: 400 };
      }
      if (emailOtp.expiresAt.getTime() <= Date.now()) {
        return { error: "Verification code expired; request a new one" as const, status: 400 };
      }
      if (emailOtp.attempts >= OTP_MAX_ATTEMPTS) {
        return { error: "Too many incorrect codes; request a new one" as const, status: 429 };
      }
      if (!(await bcrypt.compare(otp, emailOtp.otpHash))) {
        const nextAttempts = emailOtp.attempts + 1;
        await tx.update(emailOtpsTable)
          .set({ attempts: sql`${emailOtpsTable.attempts} + 1` })
          .where(eq(emailOtpsTable.email, email));
        return {
          error: nextAttempts >= OTP_MAX_ATTEMPTS
            ? "Too many incorrect codes; request a new one"
            : "Invalid verification code",
          status: nextAttempts >= OTP_MAX_ATTEMPTS ? 429 : 400,
        } as const;
      }

      const [registeredEmail] = await tx.select({ id: usersTable.id })
        .from(usersTable)
        .where(eq(usersTable.email, email));
      if (registeredEmail) {
        return { error: "Email is already registered" as const, status: 409 };
      }

      if (phone) {
        const [registeredPhone] = await tx.select({ id: usersTable.id })
          .from(usersTable)
          .where(eq(usersTable.phone, phone));
        if (registeredPhone) {
          return { error: "Phone is already in use" as const, status: 409 };
        }
      }

      let referrer: typeof usersTable.$inferSelect | undefined;
      if (referralCode) {
        [referrer] = await tx.select()
          .from(usersTable)
          .where(eq(usersTable.referralCode, referralCode))
          .limit(1);
        if (!referrer) {
          throw new InvalidReferralCodeError("Invalid referral code");
        }
      }

      let generatedReferralCode: string | undefined;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = generateReferralCode();
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${candidate}))`);
        const [existingCode] = await tx.select({ id: usersTable.id })
          .from(usersTable)
          .where(eq(usersTable.referralCode, candidate))
          .limit(1);
        if (!existingCode) {
          generatedReferralCode = candidate;
          break;
        }
      }
      if (!generatedReferralCode) {
        throw new Error("Unable to generate a unique referral code");
      }

      const [settings] = referrer
        ? await tx.select({
          referralBonusAmount: settingsTable.referralBonusAmount,
          referralJoiningBonusAmount: settingsTable.referralJoiningBonusAmount,
        }).from(settingsTable).limit(1)
        : [];
      const referralBonusAmount = Number(settings?.referralBonusAmount ?? 0);
      const referralJoiningBonusAmount = referrer
        ? Number(settings?.referralJoiningBonusAmount ?? 0)
        : 0;

      const hashedPassword = await bcrypt.hash(password, 10);
      const [createdUser] = await tx.insert(usersTable)
        .values({
          name,
          email,
          phone: phone ?? null,
          password: hashedPassword,
          walletBalance: referralJoiningBonusAmount.toFixed(2),
          referralCode: generatedReferralCode,
          referredBy: referrer?.referralCode ?? null,
        })
        .returning();

      if (!createdUser) {
        throw new Error("Failed to create user");
      }

      await tx.delete(emailOtpsTable).where(eq(emailOtpsTable.email, email));

      if (referrer) {
        await tx.update(usersTable)
          .set({
            totalReferrals: sql`${usersTable.totalReferrals} + 1`,
            walletBalance: sql`${usersTable.walletBalance} + ${referralBonusAmount.toFixed(2)}`,
            totalReferralEarnings: sql`${usersTable.totalReferralEarnings} + ${referralBonusAmount.toFixed(2)}`,
          })
          .where(eq(usersTable.id, referrer.id));
      }

      return { user: createdUser } as const;
    });

    if ("error" in registration) {
      res.status(registration.status).json({ error: registration.error });
      return;
    }

    const user = registration.user;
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
        totalReferralEarnings: parseFloat(user.totalReferralEarnings as string),
        createdAt: user.createdAt.toISOString(),
      },
    });
  } catch (error) {
    if (error instanceof InvalidReferralCodeError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      res.status(409).json({ error: "Email or phone is already registered" });
      return;
    }
    throw error;
  }
}

router.post("/auth/signup", registerUser);
router.post("/user/register", registerUser);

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
