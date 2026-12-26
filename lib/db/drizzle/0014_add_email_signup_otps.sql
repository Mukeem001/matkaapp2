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
);
