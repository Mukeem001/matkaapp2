import pg from "pg";

const migrationKey = "transfer-existing-bonus-balances-to-wallet";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set");
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

async function transferExistingBonusBalances() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.referral_bonus_wallet_migrations (
        migration_key text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const migration = await client.query(
      `INSERT INTO public.referral_bonus_wallet_migrations (migration_key)
       VALUES ($1)
       ON CONFLICT DO NOTHING
       RETURNING migration_key`,
      [migrationKey],
    );

    if (migration.rowCount === 0) {
      await client.query("COMMIT");
      console.log("[Migration] Existing bonus balances were already transferred.");
      return;
    }

    const result = await client.query(`
      UPDATE public.users
      SET wallet_balance = wallet_balance + bonus_balance,
          bonus_balance = 0
      WHERE bonus_balance <> 0
    `);

    await client.query("COMMIT");
    console.log(`[Migration] Transferred bonus balances for ${result.rowCount ?? 0} users.`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

try {
  await transferExistingBonusBalances();
} finally {
  await pool.end();
}
