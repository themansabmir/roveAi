-- 3-Level Billing: Add expiresAt TTL on credit_reservation and kind discriminator on credit_reservation_item.

-- 1. Add expiresAt column to credit_reservation
ALTER TABLE "credit_reservation"
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS "credit_reservation_status_expiresAt_idx"
  ON "credit_reservation"("status", "expiresAt");

-- 2. Add kind column to credit_reservation_item and update unique constraint
ALTER TABLE "credit_reservation_item"
  ADD COLUMN IF NOT EXISTS "kind" "JobKind" NOT NULL DEFAULT 'INTERPRET';

DROP INDEX IF EXISTS "credit_reservation_item_reservationId_leadId_key";

CREATE UNIQUE INDEX IF NOT EXISTS "credit_reservation_item_reservationId_leadId_kind_key"
  ON "credit_reservation_item"("reservationId", "leadId", "kind");
