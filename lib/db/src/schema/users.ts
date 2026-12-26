import { pgTable, serial, text, timestamp, boolean, numeric, integer, unique, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { sql } from "drizzle-orm";
import { z } from "zod/v4";

export const usersTable = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").unique(),
  phone: text("phone"),
  firebaseUid: text("firebase_uid").unique(),
  password: text("password").notNull(),
  walletBalance: numeric("wallet_balance", { precision: 12, scale: 2 }).notNull().default("0"),
  bonusBalance: numeric("bonus_balance", { precision: 12, scale: 2 }).notNull().default("0"),
  isBlocked: boolean("is_blocked").notNull().default(false),
  referralCode: text("referral_code")
    .notNull()
    .default(sql`'KALYAN' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 12))`),
  referredBy: text("referred_by"),
  totalReferrals: integer("total_referrals").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [unique("users_referral_code_unique").on(table.referralCode)]);

export const emailSignupOtpsTable = pgTable("email_signup_otps", {
  email: text("email").primaryKey(),
  otpHash: text("otp_hash").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  lastSentAt: timestamp("last_sent_at").notNull(),
  sendWindowStartedAt: timestamp("send_window_started_at").notNull(),
  sendsInWindow: integer("sends_in_window").notNull().default(1),
  verifiedAt: timestamp("verified_at"),
  verificationTokenHash: text("verification_token_hash"),
});

export const insertUserSchema = createInsertSchema(usersTable).omit({ id: true, createdAt: true });
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof usersTable.$inferSelect;

export const referralApplicationsTable = pgTable("referral_applications", {
  id: serial("id").primaryKey(),
  referredUserId: integer("referred_user_id").notNull(),
  referrerUserId: integer("referrer_user_id").notNull(),
  phoneFingerprint: text("phone_fingerprint"),
  ipFingerprint: text("ip_fingerprint"),
  deviceFingerprint: text("device_fingerprint"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  unique("referral_applications_referred_user_unique").on(table.referredUserId),
  index("referral_applications_phone_created_idx").on(table.phoneFingerprint, table.createdAt),
  index("referral_applications_ip_created_idx").on(table.ipFingerprint, table.createdAt),
  index("referral_applications_device_created_idx").on(table.deviceFingerprint, table.createdAt),
  index("referral_applications_created_idx").on(table.createdAt),
]);

export const walletTransactionsTable = pgTable("wallet_transactions", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  relatedUserId: integer("related_user_id").notNull(),
  amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  type: text("type").notNull(),
  wallet: text("wallet").notNull().default("bonus"),
  referenceKey: text("reference_key").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  unique("wallet_transactions_reference_key_unique").on(table.referenceKey),
  index("wallet_transactions_user_type_created_idx").on(table.userId, table.type, table.createdAt),
]);

export type ReferralApplication = typeof referralApplicationsTable.$inferSelect;
export type WalletTransaction = typeof walletTransactionsTable.$inferSelect;
