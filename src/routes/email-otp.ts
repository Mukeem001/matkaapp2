import { Router, type IRouter } from "express";
import bcrypt from "bcryptjs";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, emailSignupOtpsTable, usersTable } from "@workspace/db";

const router: IRouter = Router();
const EmailSignupOtpBody = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
});
const VerifyEmailSignupOtpBody = EmailSignupOtpBody.extend({
  otp: z.string().regex(/^\d{6}$/),
});

const otpExpiryMs = 10 * 60 * 1000;
const resendCooldownMs = 60 * 1000;
const sendWindowMs = 60 * 60 * 1000;
const maxSendsPerWindow = 5;
const maxAttempts = 5;
const genericMessage = "If this email can be verified, a code has been sent";
type EmailSignupTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
let ensureTablePromise: Promise<void> | undefined;

async function ensureEmailSignupTable(): Promise<void> {
  if (!ensureTablePromise) {
    ensureTablePromise = db.execute(sql`
      CREATE TABLE IF NOT EXISTS "email_signup_otps" (
        "email" text PRIMARY KEY NOT NULL,
        "otp_hash" text NOT NULL,
        "expires_at" timestamp NOT NULL,
        "attempts" integer DEFAULT 0 NOT NULL,
        "last_sent_at" timestamp NOT NULL,
        "send_window_started_at" timestamp NOT NULL,
        "sends_in_window" integer DEFAULT 1 NOT NULL,
        "verified_at" timestamp,
        "verification_token_hash" text
      )
    `).then(() => undefined);
  }
  try {
    await ensureTablePromise;
  } catch (error) {
    ensureTablePromise = undefined;
    throw error;
  }
}

async function sendVerificationEmail(email: string, otp: string): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) return false;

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
        subject: "Verify your email address",
        text: `Your email verification code is ${otp}. It expires in 10 minutes.`,
        html: `<p>Your email verification code is <strong>${otp}</strong>.</p><p>It expires in 10 minutes.</p>`,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error(`[Email verification] Resend request failed with status ${response.status}`);
      return false;
    }

    return true;
  } catch (error) {
    console.error("[Email verification] Email provider request failed", error instanceof Error ? error.message : "Unknown error");
    return false;
  }
}


export async function consumeEmailSignupOtp(
  tx: EmailSignupTransaction,
  email: string,
  otp: string,
): Promise<boolean> {
  const [challenge] = await tx.select()
    .from(emailSignupOtpsTable)
    .where(eq(emailSignupOtpsTable.email, email))
    .for("update");

  if (!challenge || challenge.expiresAt.getTime() <= Date.now() || challenge.attempts >= maxAttempts) {
    return false;
  }

  if (!await bcrypt.compare(otp, challenge.otpHash)) {
    await tx.update(emailSignupOtpsTable)
      .set({ attempts: sql`${emailSignupOtpsTable.attempts} + 1` })
      .where(eq(emailSignupOtpsTable.email, email));
    return false;
  }

  await tx.delete(emailSignupOtpsTable)
    .where(eq(emailSignupOtpsTable.email, email));
  return true;
}

export async function consumeEmailSignupVerification(
  tx: EmailSignupTransaction,
  email: string,
  verificationToken: string,
): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(verificationToken)) return false;

  const [challenge] = await tx.select()
    .from(emailSignupOtpsTable)
    .where(eq(emailSignupOtpsTable.email, email))
    .for("update");

  if (
    !challenge
    || !challenge.verifiedAt
    || challenge.expiresAt.getTime() <= Date.now()
    || !challenge.verificationTokenHash
  ) {
    return false;
  }

  const tokenHash = createHash("sha256").update(verificationToken).digest();
  const storedHash = Buffer.from(challenge.verificationTokenHash, "hex");
  if (storedHash.length !== tokenHash.length || !timingSafeEqual(storedHash, tokenHash)) {
    return false;
  }

  await tx.delete(emailSignupOtpsTable)
    .where(eq(emailSignupOtpsTable.email, email));
  return true;
}

router.post("/auth/email-otp/send", async (req, res): Promise<void> => {
  const parsed = EmailSignupOtpBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Valid email is required" });
    return;
  }

  if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
    res.status(503).json({ error: "Email verification is not configured" });
    return;
  }

  try {
    await ensureEmailSignupTable();
  } catch (error) {
    console.error("[Email verification] Failed to ensure email_signup_otps table", error);
    res.status(503).json({ error: "Email verification database is temporarily unavailable" });
    return;
  }

  const email = parsed.data.email;
  const [existingUser] = await db.select({ id: usersTable.id })
    .from(usersTable)
    .where(sql`lower(${usersTable.email}) = ${email}`)
    .limit(1);
  if (existingUser) {
    res.json({ success: true, message: genericMessage });
    return;
  }

  const otp = String(randomInt(100000, 1_000_000));
  const otpHash = await bcrypt.hash(otp, 10);
  const now = new Date();
  const canSend = await db.transaction(async (tx) => {
    const [inserted] = await tx.insert(emailSignupOtpsTable)
      .values({
        email,
        otpHash,
        expiresAt: new Date(now.getTime() + otpExpiryMs),
        attempts: 0,
        lastSentAt: now,
        sendWindowStartedAt: now,
        sendsInWindow: 1,
      })
      .onConflictDoNothing({ target: emailSignupOtpsTable.email })
      .returning({ email: emailSignupOtpsTable.email });

    if (inserted) return true;

    const [existing] = await tx.select()
      .from(emailSignupOtpsTable)
      .where(eq(emailSignupOtpsTable.email, email))
      .for("update");
    if (!existing || now.getTime() - existing.lastSentAt.getTime() < resendCooldownMs) {
      return false;
    }

    const withinWindow = now.getTime() - existing.sendWindowStartedAt.getTime() < sendWindowMs;
    if (withinWindow && existing.sendsInWindow >= maxSendsPerWindow) {
      return false;
    }

    await tx.update(emailSignupOtpsTable)
      .set({
        otpHash,
        expiresAt: new Date(now.getTime() + otpExpiryMs),
        attempts: 0,
        lastSentAt: now,
        sendWindowStartedAt: withinWindow ? existing.sendWindowStartedAt : now,
        sendsInWindow: withinWindow ? existing.sendsInWindow + 1 : 1,
        verifiedAt: null,
        verificationTokenHash: null,
      })
      .where(eq(emailSignupOtpsTable.email, email));

    return true;
  });

  if (!canSend) {
    res.json({ success: true, message: genericMessage });
    return;
  }

  if (!await sendVerificationEmail(email, otp)) {
    await db.delete(emailSignupOtpsTable)
      .where(and(
        eq(emailSignupOtpsTable.email, email),
        eq(emailSignupOtpsTable.otpHash, otpHash),
      ));
    res.status(503).json({ error: "Unable to send email verification code" });
    return;
  }

  res.json({ success: true, message: genericMessage });
});

router.post("/auth/email-otp/verify", async (req, res): Promise<void> => {
  const parsed = VerifyEmailSignupOtpBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Valid email and six-digit OTP are required" });
    return;
  }

  try {
    await ensureEmailSignupTable();
  } catch (error) {
    console.error("[Email verification] Failed to ensure email_signup_otps table", error);
    res.status(503).json({ error: "Email verification database is temporarily unavailable" });
    return;
  }

  const { email, otp } = parsed.data;
  const verificationToken = randomBytes(32).toString("hex");
  const verificationTokenHash = createHash("sha256").update(verificationToken).digest("hex");
  const verified = await db.transaction(async (tx) => {
    const [challenge] = await tx.select()
      .from(emailSignupOtpsTable)
      .where(eq(emailSignupOtpsTable.email, email))
      .for("update");

    if (!challenge || challenge.expiresAt.getTime() <= Date.now() || challenge.attempts >= maxAttempts) {
      if (challenge && challenge.expiresAt.getTime() <= Date.now()) {
        await tx.delete(emailSignupOtpsTable)
          .where(eq(emailSignupOtpsTable.email, email));
      }
      return false;
    }

    if (!await bcrypt.compare(otp, challenge.otpHash)) {
      await tx.update(emailSignupOtpsTable)
        .set({ attempts: sql`${emailSignupOtpsTable.attempts} + 1` })
        .where(eq(emailSignupOtpsTable.email, email));
      return false;
    }

    await tx.update(emailSignupOtpsTable)
      .set({ verifiedAt: new Date(), verificationTokenHash })
      .where(eq(emailSignupOtpsTable.email, email));
    return true;
  });

  if (!verified) {
    res.status(400).json({ error: "Invalid or expired email verification code" });
    return;
  }

  res.json({ success: true, verificationToken });
});

export default router;
