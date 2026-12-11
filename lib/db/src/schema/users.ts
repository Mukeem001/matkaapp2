import { pgTable, serial, text, timestamp, boolean, numeric, integer, unique } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { sql } from "drizzle-orm";
import { z } from "zod/v4";

export const usersTable = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").unique(),
  firebaseUid: text("firebase_uid").unique(),
  phone: text("phone"),
  password: text("password").notNull(),
  walletBalance: numeric("wallet_balance", { precision: 12, scale: 2 }).notNull().default("0"),
  bonusBalance: numeric("bonus_balance", { precision: 12, scale: 2 }).notNull().default("0"),
  isBlocked: boolean("is_blocked").notNull().default(false),
  referralCode: text("referral_code")
    .notNull()
    .default(sql`translate(substr(md5(random()::text || clock_timestamp()::text), 1, 8), '0123456789abcdef', 'ABCDEFGHIJKLMNOP')`),
  referredBy: text("referred_by"),
  totalReferrals: integer("total_referrals").notNull().default(0),
  totalReferralEarnings: numeric("total_referral_earnings", { precision: 12, scale: 2 }).notNull().default("0"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [unique("users_referral_code_unique").on(table.referralCode)]);

export const insertUserSchema = createInsertSchema(usersTable).omit({ id: true, createdAt: true });
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof usersTable.$inferSelect;
