ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS bonus_balance numeric(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE public.bids
  ADD COLUMN IF NOT EXISTS bonus_amount numeric(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE public.bids2
  ADD COLUMN IF NOT EXISTS bonus_amount numeric(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE public.settings
  ADD COLUMN IF NOT EXISTS referral_bonus_amount numeric(12, 2) NOT NULL DEFAULT 0;
