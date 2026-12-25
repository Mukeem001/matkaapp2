ALTER TABLE "settings"
  ADD COLUMN IF NOT EXISTS "instant_deposit_min_amount" numeric(12, 2) NOT NULL DEFAULT '10.00',
  ADD COLUMN IF NOT EXISTS "instant_deposit_max_amount" numeric(12, 2) NOT NULL DEFAULT '99999.00',
  ADD COLUMN IF NOT EXISTS "instant_deposit_bonus_percent" numeric(5, 2) NOT NULL DEFAULT '5.00';

ALTER TABLE "deposits"
  ADD COLUMN IF NOT EXISTS "bonus_amount" numeric(12, 2) NOT NULL DEFAULT '0.00',
  ADD COLUMN IF NOT EXISTS "gateway_merchant_order_id" text,
  ADD COLUMN IF NOT EXISTS "gateway_order_id" text,
  ADD COLUMN IF NOT EXISTS "gateway_checkout_token_encrypted" text;

CREATE UNIQUE INDEX IF NOT EXISTS "deposits_gateway_merchant_order_id_unique"
  ON "deposits" ("gateway_merchant_order_id");

CREATE INDEX IF NOT EXISTS "deposits_gateway_sync_pending_idx"
  ON "deposits" ("status", "created_at");
