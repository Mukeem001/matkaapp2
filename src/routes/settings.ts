import { Router, type IRouter } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, settingsTable } from "@workspace/db";
import { UpdateSettingsBody } from "@workspace/api-zod";
import { authMiddleware, userAuthMiddleware } from "../middlewares/auth.js";
import multer from "multer";
import path from "path";
import fs from "fs";

const router: IRouter = Router();
const ReferralBonusAmount = z.number().finite().min(0).max(9999999999.99);
const ReferralBonusBody = z.object({
  referralBonusAmount: ReferralBonusAmount.optional(),
  referralJoiningBonusAmount: ReferralBonusAmount.optional(),
}).refine((body) => body.referralBonusAmount !== undefined || body.referralJoiningBonusAmount !== undefined, {
  message: "At least one referral bonus amount must be provided",
});
const MAX_INSTANT_DEPOSIT_AMOUNT = 1_000_000;
const SettingsUpdateBody = UpdateSettingsBody.extend({
  instantDepositMinAmount: z.number().finite().min(0.01).max(MAX_INSTANT_DEPOSIT_AMOUNT).optional(),
  instantDepositMaxAmount: z.number().finite().min(0.01).max(MAX_INSTANT_DEPOSIT_AMOUNT).optional(),
  instantDepositBonusPercent: z.number().finite().min(0).max(100).optional(),
});

function isValidMoneyAmount(amount: number): boolean {
  return Number.isFinite(amount) && Math.abs(amount * 100 - Math.round(amount * 100)) < 0.000001;
}

// Setup multer for QR code image upload
const qrDownloadDir = path.join(process.cwd(), "downloads", "qr-codes");
if (!fs.existsSync(qrDownloadDir)) {
  fs.mkdirSync(qrDownloadDir, { recursive: true });
}

const qrStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, qrDownloadDir);
  },
  filename: (req, file, cb) => {
    const timestamp = Date.now();
    const filename = `qr_${timestamp}${path.extname(file.originalname)}`;
    cb(null, filename);
  },
});

const qrUpload = multer({
  storage: qrStorage,
  fileFilter: (_req, file, cb) => {
    const allowedMimes = ["image/png", "image/jpeg", "image/jpg"];
    const allowedExts = [".png", ".jpg", ".jpeg"];
    const ext = path.extname(file.originalname).toLowerCase();

    if (allowedMimes.includes(file.mimetype) && allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error("Only PNG and JPEG images are allowed for QR code"));
    }
  },
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
});

router.get("/settings", authMiddleware, async (_req, res): Promise<void> => {
  let [settings] = await db.select().from(settingsTable);
  if (!settings) {
    [settings] = await db.insert(settingsTable).values({ appName: "Matka Admin" }).returning();
  }
  res.json({
    appName: settings.appName,
    logoUrl: settings.logoUrl,
    supportPhone: settings.supportPhone,
    telegramLink: settings.telegramLink,
    downloadLink: settings.downloadLink,
    newVersionLink: settings.newVersionLink,
    upiId: settings.upiId,
    bankName: settings.bankName,
    bankAccountNumber: settings.bankAccountNumber,
    bankIfscCode: settings.bankIfscCode,
    qrCodeUrl: settings.qrCodeUrl,
    instantDepositMinAmount: Number(settings.instantDepositMinAmount),
    instantDepositMaxAmount: Number(settings.instantDepositMaxAmount),
    instantDepositBonusPercent: Number(settings.instantDepositBonusPercent),
  });
});

router.put("/settings", authMiddleware, async (req, res): Promise<void> => {
  const body = SettingsUpdateBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  let [settings] = await db.select().from(settingsTable);
  if (!settings) {
    [settings] = await db.insert(settingsTable).values({ appName: "Matka Admin" }).returning();
  }

  const minAmount = body.data.instantDepositMinAmount ?? Number(settings.instantDepositMinAmount);
  const maxAmount = body.data.instantDepositMaxAmount ?? Number(settings.instantDepositMaxAmount);
  const bonusPercent = body.data.instantDepositBonusPercent ?? Number(settings.instantDepositBonusPercent);
  if (
    !Number.isFinite(minAmount) ||
    !Number.isFinite(maxAmount) ||
    !Number.isFinite(bonusPercent) ||
    !isValidMoneyAmount(minAmount) ||
    !isValidMoneyAmount(maxAmount) ||
    Math.abs(bonusPercent * 100 - Math.round(bonusPercent * 100)) >= 0.000001 ||
    minAmount <= 0 ||
    maxAmount < minAmount ||
    maxAmount > MAX_INSTANT_DEPOSIT_AMOUNT ||
    bonusPercent < 0 ||
    bonusPercent > 100
  ) {
    res.status(400).json({
      error: `Instant deposit limits must be positive, maximum cannot exceed ${MAX_INSTANT_DEPOSIT_AMOUNT}, and bonus must be between 0 and 100 percent`,
    });
    return;
  }

  const [updated] = await db.update(settingsTable)
    .set({
      ...body.data,
      ...(body.data.instantDepositMinAmount !== undefined
        ? { instantDepositMinAmount: minAmount.toFixed(2) }
        : {}),
      ...(body.data.instantDepositMaxAmount !== undefined
        ? { instantDepositMaxAmount: maxAmount.toFixed(2) }
        : {}),
      ...(body.data.instantDepositBonusPercent !== undefined
        ? { instantDepositBonusPercent: bonusPercent.toFixed(2) }
        : {}),
    })
    .where(eq(settingsTable.id, settings.id))
    .returning();
  res.json({
    appName: updated.appName,
    logoUrl: updated.logoUrl,
    supportPhone: updated.supportPhone,
    telegramLink: updated.telegramLink,
    downloadLink: updated.downloadLink,
    newVersionLink: updated.newVersionLink,
    upiId: updated.upiId,
    bankName: updated.bankName,
    bankAccountNumber: updated.bankAccountNumber,
    bankIfscCode: updated.bankIfscCode,
    qrCodeUrl: updated.qrCodeUrl,
    instantDepositMinAmount: Number(updated.instantDepositMinAmount),
    instantDepositMaxAmount: Number(updated.instantDepositMaxAmount),
    instantDepositBonusPercent: Number(updated.instantDepositBonusPercent),
  });
});

router.get("/user/instant-deposit-settings", userAuthMiddleware, async (_req, res): Promise<void> => {
  let [settings] = await db.select({
    instantDepositMinAmount: settingsTable.instantDepositMinAmount,
    instantDepositMaxAmount: settingsTable.instantDepositMaxAmount,
    instantDepositBonusPercent: settingsTable.instantDepositBonusPercent,
  }).from(settingsTable).limit(1);

  if (!settings) {
    [settings] = await db.insert(settingsTable)
      .values({ appName: "Matka Admin" })
      .returning({
        instantDepositMinAmount: settingsTable.instantDepositMinAmount,
        instantDepositMaxAmount: settingsTable.instantDepositMaxAmount,
        instantDepositBonusPercent: settingsTable.instantDepositBonusPercent,
      });
  }

  res.json({
    minAmount: Number(settings.instantDepositMinAmount),
    maxAmount: Number(settings.instantDepositMaxAmount),
    bonusPercent: Number(settings.instantDepositBonusPercent),
  });
});

router.get("/settings/referral-bonus", authMiddleware, async (_req, res): Promise<void> => {
  let [settings] = await db.select().from(settingsTable).limit(1);
  if (!settings) {
    [settings] = await db.insert(settingsTable).values({ appName: "Matka Admin" }).returning();
  }
  res.json({
    referralBonusAmount: Number(settings.referralBonusAmount),
    referralJoiningBonusAmount: Number(settings.referralJoiningBonusAmount),
  });
});

router.put("/settings/referral-bonus", authMiddleware, async (req, res): Promise<void> => {
  const body = ReferralBonusBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Referral bonus amount must be a non-negative number" });
    return;
  }

  let [settings] = await db.select().from(settingsTable).limit(1);
  if (!settings) {
    [settings] = await db.insert(settingsTable).values({ appName: "Matka Admin" }).returning();
  }

  const [updated] = await db.update(settingsTable)
    .set({
      ...(body.data.referralBonusAmount !== undefined
        ? { referralBonusAmount: body.data.referralBonusAmount.toFixed(2) }
        : {}),
      ...(body.data.referralJoiningBonusAmount !== undefined
        ? { referralJoiningBonusAmount: body.data.referralJoiningBonusAmount.toFixed(2) }
        : {}),
    })
    .where(eq(settingsTable.id, settings.id))
    .returning();
  res.json({
    referralBonusAmount: Number(updated.referralBonusAmount),
    referralJoiningBonusAmount: Number(updated.referralJoiningBonusAmount),
  });
});

// Upload QR code endpoint
router.post("/settings/upload-qr", authMiddleware, qrUpload.single("qrCode"), async (req, res): Promise<void> => {
  try {
    if (!req.file) {
      res.status(400).json({ error: "No QR code image uploaded" });
      return;
    }

    const qrCodeUrl = `/downloads/qr-codes/${req.file.filename}`;

    // Update settings with new QR code URL
    let [settings] = await db.select().from(settingsTable);
    if (!settings) {
      [settings] = await db.insert(settingsTable).values({ appName: "Matka Admin", qrCodeUrl }).returning();
    } else {
      [settings] = await db.update(settingsTable)
        .set({ qrCodeUrl })
        .returning();
    }

    res.status(201).json({
      message: "QR code uploaded successfully",
      qrCodeUrl: qrCodeUrl,
      settings: {
        appName: settings.appName,
        qrCodeUrl: settings.qrCodeUrl,
      },
    });
  } catch (error) {
    console.error("Error uploading QR code:", error);
    res.status(500).json({ error: "Failed to upload QR code", details: (error as Error).message });
  }
});

export default router;
