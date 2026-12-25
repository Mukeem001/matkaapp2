ALTER TABLE "results"
  ADD COLUMN IF NOT EXISTS "is_final" boolean NOT NULL DEFAULT false;
