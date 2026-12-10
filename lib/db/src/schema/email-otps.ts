import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const emailOtpsTable = pgTable("email_otps", {
  email: text("email").primaryKey(),
  otpHash: text("otp_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  lastSentAt: timestamp("last_sent_at", { withTimezone: true }).notNull(),
  sendWindowStartedAt: timestamp("send_window_started_at", { withTimezone: true }).notNull(),
  sendCount: integer("send_count").notNull().default(1),
});
