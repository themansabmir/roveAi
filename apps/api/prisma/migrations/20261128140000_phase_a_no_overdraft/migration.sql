-- Phase A: Remove overdraft/freeze logic, add NEEDS_RECONCILIATION, enforce non-negative invariants.
-- DDL-only migration; safe against Neon production data.

-- 1. Add new reservation status value
ALTER TYPE "ReservationStatus" ADD VALUE IF NOT EXISTS 'NEEDS_RECONCILIATION';

-- 2. Drop the freeze-related index
DROP INDEX IF EXISTS "credit_account_organizationId_isFrozen_idx";

-- 3. Remove isFrozen and frozenAt columns from credit_account
ALTER TABLE "credit_account" DROP COLUMN IF EXISTS "isFrozen";
ALTER TABLE "credit_account" DROP COLUMN IF EXISTS "frozenAt";

-- 4. Add non-negative CHECK constraints to credit_account
ALTER TABLE "credit_account"
  ADD CONSTRAINT "credit_account_balance_non_negative" CHECK ("balance" >= 0),
  ADD CONSTRAINT "credit_account_reserved_non_negative" CHECK ("reserved" >= 0),
  ADD CONSTRAINT "credit_account_lifetimeGranted_non_negative" CHECK ("lifetimeGranted" >= 0);

-- 5. Add uncovered column and CHECK constraints to credit_reservation
ALTER TABLE "credit_reservation"
  ADD COLUMN "uncovered" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "credit_reservation"
  ADD CONSTRAINT "credit_reservation_estimated_positive" CHECK ("estimated" > 0),
  ADD CONSTRAINT "credit_reservation_captured_non_negative" CHECK ("captured" >= 0),
  ADD CONSTRAINT "credit_reservation_uncovered_non_negative" CHECK ("uncovered" >= 0);
