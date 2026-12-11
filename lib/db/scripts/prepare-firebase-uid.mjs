import pg from "pg";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set before preparing the Firebase UID constraint");
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

let client;
let transactionStarted = false;

try {
  client = await pool.connect();
  const { rows } = await client.query("SELECT to_regclass('public.users') AS users_table");
  if (!rows[0]?.users_table) {
    console.log("[DB] users table does not exist yet; Drizzle will create it");
  } else {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query("ALTER TABLE public.users ADD COLUMN IF NOT EXISTS firebase_uid text");

    const duplicates = await client.query(`
      SELECT firebase_uid
      FROM public.users
      WHERE firebase_uid IS NOT NULL
      GROUP BY firebase_uid
      HAVING count(*) > 1
      LIMIT 1
    `);
    if (duplicates.rowCount) {
      throw new Error("Duplicate non-null firebase_uid values exist; no table data was changed");
    }

    const constraint = await client.query(`
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.users'::regclass
        AND conname = 'users_firebase_uid_unique'
        AND contype = 'u'
    `);
    if (!constraint.rowCount) {
      await client.query(`
        ALTER TABLE public.users
        ADD CONSTRAINT users_firebase_uid_unique UNIQUE (firebase_uid)
      `);
    }

    await client.query("COMMIT");
    transactionStarted = false;
    console.log("[DB] Firebase UID column and unique constraint are ready");
  }
} catch (error) {
  if (transactionStarted) {
    await client.query("ROLLBACK");
  }
  console.error("[DB] Could not safely prepare the Firebase UID constraint", error);
  process.exitCode = 1;
} finally {
  client?.release();
  await pool.end();
}
