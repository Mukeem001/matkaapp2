import { pgTable, serial, text, numeric } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const settingsTable = pgTable("settings", {
  id: serial("id").primaryKey(),
  appName: text("app_name").notNull().default("Matka Admin"),
  logoUrl: text("logo_url"),
  supportPhone: text("support_phone"),
  telegramLink: text("telegram_link"),
  downloadLink: text("download_link"),
  newVersionLink: text("new_version_link"),
  upiId: text("upi_id"),
  bankName: text("bank_name"),
  bankAccountNumber: text("bank_account_number"),
  bankIfscCode: text("bank_ifsc_code"),
  qrCodeUrl: text("qr_code_url"),
  referralBonusAmount: numeric("referral_bonus_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  referralJoiningBonusAmount: numeric("referral_joining_bonus_amount", { precision: 12, scale: 2 }).notNull().default("0"),
});

export const insertSettingsSchema = createInsertSchema(settingsTable).omit({ id: true });
export type InsertSettings = z.infer<typeof insertSettingsSchema>;
export type Settings = typeof settingsTable.$inferSelect;
