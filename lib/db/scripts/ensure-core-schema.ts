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

const [phoneColumn, firebaseColumn] = await Promise.all([
  pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'phone'`,
  ),
  pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'firebase_uid'`,
  ),
]);
if (phoneColumn.rowCount !== 1 || firebaseColumn.rowCount !== 1) {
  throw new Error("Core users schema verification failed");
}
console.log("[Schema ensure] users.phone and users.firebase_uid are ready");

await pool.end();
