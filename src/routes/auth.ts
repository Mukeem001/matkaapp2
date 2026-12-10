import { Router, type IRouter, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, adminsTable, settingsTable, usersTable } from "@workspace/db";
import { AdminLoginBody } from "@workspace/api-zod";
import { authMiddleware, signToken, signUserToken, userAuthMiddleware, type AuthRequest } from "../middlewares/auth.js";

const router: IRouter = Router();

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
  phone: z.string().min(1),
  password: z.string().min(1),
});

router.post("/auth/user/login", async (req, res): Promise<void> => {
  try {
    const parsed = UserLoginBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }

    const { phone, password } = parsed.data;
    const [user] = await db.select().from(usersTable).where(eq(usersTable.phone, phone));

    if (!user || user.isBlocked) {
      res.status(401).json({ error: "Invalid phone or password" });
      return;
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      res.status(401).json({ error: "Invalid phone or password" });
      return;
    }

    const token = signUserToken(user.id);
    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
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

const SignupBody = z.object({
  name: z.string().min(1),
  phone: z.string().min(4),
  password: z.string().min(6),
  referralCode: z.string().trim().max(64).optional(),
});

class InvalidReferralCodeError extends Error {}

async function registerUser(req: Request, res: Response): Promise<void> {
  const parsed = SignupBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  const { name, phone, password } = parsed.data;
  const referralCode = parsed.data.referralCode?.trim().toUpperCase() || undefined;

  const [existing] = await db.select().from(usersTable).where(eq(usersTable.phone, phone));
  if (existing) {
    res.status(409).json({ error: "Phone already in use" });
    return;
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  let user: typeof usersTable.$inferSelect | undefined;
  try {
    user = await db.transaction(async (tx) => {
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

      const [createdUser] = await tx.insert(usersTable)
        .values({
          name,
          email: `user_${phone}@matka.local`,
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
        const [settings] = await tx.select({ referralBonusAmount: settingsTable.referralBonusAmount })
          .from(settingsTable)
          .limit(1);
        const referralBonusAmount = Number(settings?.referralBonusAmount ?? 0);
        await tx.update(usersTable)
          .set({
            totalReferrals: sql`${usersTable.totalReferrals} + 1`,
            walletBalance: sql`${usersTable.walletBalance} + ${referralBonusAmount.toFixed(2)}`,
            totalReferralEarnings: sql`${usersTable.totalReferralEarnings} + ${referralBonusAmount.toFixed(2)}`,
          })
          .where(eq(usersTable.id, referrer.id));
      }

      return createdUser;
    });
  } catch (error) {
    if (error instanceof InvalidReferralCodeError) {
      res.status(400).json({ error: error.message });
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
