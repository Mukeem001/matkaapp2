import { integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const passwordResetOtpsTable = pgTable("password_reset_otps", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  otpHash: text("otp_hash").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  lastSentAt: timestamp("last_sent_at").notNull(),
  sendWindowStartedAt: timestamp("send_window_started_at").notNull(),
  sendsInWindow: integer("sends_in_window").notNull().default(1),
});
