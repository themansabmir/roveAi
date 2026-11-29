# Phase D: Individual Lead-Level Stage 2 Settlement

> **Status:** Implemented & Verified  
> **Scope:** Per-lead Stage 2 brief reservation tracking (`CreditReservationItem`), immediate incremental settlement/release in `InterpretService`, stale item recovery, and backward-compatible batch fallback.

---

## 1. Objectives

Before Phase D, Stage 2 AI brief generation reserved credits as a single lump-sum `CreditReservation` per batch and waited for a batch-wide barrier (`pendingCount === 0` in `InterpretService.checkBatchCompletion`) before settling or refunding any credits. A single retrying or stalled job kept the entire batch's unused credits locked.

Phase D introduces **individual lead-level Stage 2 settlement**:
1. Track each lead's 5-credit brief reservation individually as a `CreditReservationItem` under the parent batch `CreditReservation`.
2. Immediately **capture** 5 credits when a lead's brief succeeds, or immediately **release** 5 credits back to available balance when a lead fails terminally or is cancelled.
3. Auto-finalize the parent `CreditReservation` (`CAPTURED` if any credits were captured, `RELEASED` if all items were released) when no `PENDING` items remain.
4. Preserve 100% backward compatibility with legacy pre-Phase-D `OPEN` batches, as well as all Phase A, B, C, and E invariants.

---

## 2. Database Schema & Migration

### Schema Additions (`apps/api/prisma/schema.prisma`)
- Added `CreditReservationItemStatus` enum: `PENDING`, `CAPTURED`, `RELEASED`.
- Added `CreditReservationItem` model (`credit_reservation_item` table):
  - `id`: CUID primary key
  - `reservationId`: FK to `CreditReservation.id` (`onDelete: Cascade`)
  - `leadId`: String
  - `jobId`: String (nullable)
  - `credits`: Int (`> 0` check constraint)
  - `status`: `CreditReservationItemStatus` (`@default(PENDING)`)
  - `settledAt`: `DateTime?` (`@db.Timestamptz`)
  - Constraints & indexes: `@@unique([reservationId, leadId])`, `@@index([reservationId, status])`, `@@index([leadId])`
- Added `items CreditReservationItem[]` relation on `CreditReservation`.

### Migration
- [`apps/api/prisma/migrations/20261128223000_phase_d_reservation_items/migration.sql`](../apps/api/prisma/migrations/20261128223000_phase_d_reservation_items/migration.sql)
- Applied cleanly to Neon PostgreSQL via `prisma db execute`.

---

## 3. Code Changes

### Billing Types & Repository
- **`apps/api/src/features/billing/credit.types.ts`**
  - Added `CreditReservationItemView`, `CreateReservationItemInput`, `Stage2ItemSettlementInput`, `Stage2ItemReleaseInput`, and `Stage2ItemSettlementResult`.
- **`apps/api/src/features/billing/credit.repository.ts`**
  - Added `createReservationItems(tx, items)` (uses `skipDuplicates: true`)
  - Added `findReservationItem(client, reservationId, leadId)`
  - Added `updateReservationItem(tx, itemId, data)`
  - Added `countPendingReservationItems(client, reservationId)`
  - Added `countReservationItems(client, reservationId)`
  - Added `findPendingReservationItems(client, reservationId)`

### Credit Service (`apps/api/src/features/billing/credit.service.ts`)
- Added `settleStage2Item(input)` and `releaseStage2Item(input)` backed by a shared private transaction helper `resolveStage2Item(mode, params)`:
  - Acquires `CreditAccount` row lock first (`getAccountForUpdate` / `FOR UPDATE`) to prevent deadlocks.
  - Enforces strict idempotency: if `item.status !== "PENDING"`, returns the existing state without mutating `balance`, `reserved`, or `CreditLedger`.
  - On `CAPTURED`: decrements `account.reserved` by `item.credits`, increments `reservation.captured` by `item.credits`, and appends a `-item.credits` `COMMIT` ledger entry referencing `leadId`.
  - On `RELEASED`: decrements `account.reserved` by `item.credits`, increments `account.balance` by `item.credits`, and appends a `RELEASE` ledger entry referencing `leadId`.
  - Checks `countPendingReservationItems`: when `0` remain, finalizes the parent `CreditReservation` to `CAPTURED` (if `captured > 0`) or `RELEASED` (if `captured === 0`).
  - Returns `null` if no `CreditReservationItem` exists for the batch/lead (triggering legacy batch fallback).
- Updated `recoverStaleReservations(olderThanHours)`:
  - When a stale `OPEN` reservation has `CreditReservationItem` rows, releases only the remaining `PENDING` items via `releaseStage2Item()` instead of calling full-batch `release()`, preventing double-refunds on already-captured leads.

### Campaign & Worker Wiring
- **`apps/api/src/features/campaigns/lead.service.ts`**
  - In `generateBriefs()`, inside the atomic `$transaction`: captures the `CreditReservation` returned by `reserveInTx()` and creates one `CreditReservationItem` (`CREDIT_RATES.BRIEF` = `5` credits) per eligible lead alongside `INTERPRET` job creation.
- **`apps/api/src/features/audits/interpret.service.ts`**
  - Replaced direct `checkBatchCompletion()` calls with `settleOrReleaseLeadItem(mode, payload, reason)`:
    - Calls `settleStage2Item()` immediately after `finishJob(jobId, "COMPLETED")`.
    - Calls `releaseStage2Item()` immediately on campaign cancellation (`CANCELLED`) or terminal failure (`meta.retrycount >= meta.retrylimit`).
    - Falls back to `checkBatchCompletion()` / `settleStage2()` if `settleOrReleaseLeadItem` receives `null` (legacy pre-Phase-D batches).

---

## 4. Verification

### Tests Added (`apps/api/src/features/billing/credit.service.test.ts`)
1. **Incremental partial batch settlement & immediate refund**: Reserves 4 leads (20 credits), settles 2 (`CAPTURED`), releases 1 (`balance` increases immediately while 1 remains `PENDING`), releases final lead (parent finalizes to `CAPTURED` with `captured = 10`), verifies retry idempotency and ledger invariant.
2. **Concurrent worker settlement & all-failed batch release**: Runs 2 concurrent `settleStage2Item` and 2 concurrent `releaseStage2Item` calls via `Promise.all` (verifying `FOR UPDATE` serialization), plus a single-lead failed batch verifying parent finalization to `RELEASED` (`captured = 0`) and full ledger invariant.

### Commands Executed
- `pnpm --filter @rove/api typecheck` — passed
- `pnpm --filter @rove/api build` — passed
- `pnpm --filter @rove/api exec vitest run src/features/billing/credit.service.test.ts src/features/audits/interpret.service.test.ts` — **31/31 tests passed** (`26/26` in `credit.service.test.ts`, `5/5` in `interpret.service.test.ts`)
