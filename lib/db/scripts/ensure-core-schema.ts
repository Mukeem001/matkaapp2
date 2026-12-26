import pg from "pg";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

await pool.query(`
  ALTER TABLE "users" ALTER COLUMN "phone" DROP NOT NULL;
  ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "firebase_uid" text;
  CREATE UNIQUE INDEX IF NOT EXISTS "users_firebase_uid_unique"
  ON "users" ("firebase_uid") WHERE "firebase_uid" IS NOT NULL;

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
`);

await pool.end();
