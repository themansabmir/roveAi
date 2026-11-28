# Phase A: Core Billing Refactor & Billing APIs — Implementation Guide

This document details all changes implemented in Phase A of the RoVe AI billing system on branch `feat/billingUsage`, preserving the existing `Repository → Service → Controller → Routes` architecture and integer-based resource pricing.

---

## 1. Summary of Architectural Changes

1. **No Overdraft / No Freeze Model:**
   - Removed `isFrozen` and `frozenAt` from `CreditAccount` (Prisma schema, SQL migration, repository, service, workspace provisioning, and tests).
   - Enforced database-level `CHECK` constraints (`balance >= 0`, `reserved >= 0`, `lifetimeGranted >= 0`, `estimated > 0`, `captured >= 0`, `uncovered >= 0`).
   - Added `NEEDS_RECONCILIATION` to `ReservationStatus` and an `uncovered` column to `CreditReservation` to track unpaid overconsumption explicitly without negative balances.

2. **`PaymentRequiredError` (HTTP 402):**
   - Added `PaymentRequiredError` (`statusCode = 402`, `code = "PAYMENT_REQUIRED"`) in `apps/api/src/core/errors.ts` with `{ required, available, shortfall }` details.
   - Replaced `ForbiddenError` / `BadRequestError` on insufficient balance or unresolved reconciliation in `CreditService.reserve()`.

3. **Grant-Based FIFO Reconciliation:**
   - When `CreditService.grant()` adds credits to an organization with `NEEDS_RECONCILIATION` reservations, it records the `GRANT`/`PURCHASE` ledger entry first and then settles uncovered amounts in FIFO (`createdAt ASC`) order within the same transaction, writing separate `ADJUST` ledger entries per settled reservation and updating `captured`, `uncovered`, and `status` (`CAPTURED` once `uncovered === 0`).

4. **Wallet-First Locking & Idempotency Ordering:**
   - Every transactional mutation (`reserve`, `commit`, `release`, `grant`, `settleStage1InTx`) acquires `SELECT ... FOR UPDATE` on `credit_account` **first** to prevent deadlocks.
   - In `reserve()`, under the wallet lock, the idempotency key is checked **before** checking `NEEDS_RECONCILIATION` or available balance, ensuring retries of existing `OPEN` or `CAPTURED` reservations succeed idempotently.

5. **Workspace Initialization & Missing-Wallet Safety:**
   - New workspaces created via `WorkspaceRepository.provisionAtomically()` acquire a user-level `FOR UPDATE` lock (`SELECT "id" FROM "user" WHERE "id" = $1 FOR UPDATE`) before creating the organization, wallet, and signup bonus ledger entry atomically.
   - If `SIGNUP_BONUS_CREDITS === 0`, the wallet is created with `balance: 0` without a zero-amount ledger entry.
   - No fallback `getOrCreateAccount()` is used: missing wallets for existing organizations throw `InternalServerError` (500).

6. **Customer-Facing Billing Read APIs:**
   - Mounted under `/api/organizations/:organizationId/billing` with `requireAuth()` and `requireOrgAccess()`:
     - `GET /balance` — returns `{ balance, reserved, lifetimeGranted }`
     - `GET /packs` — returns active `CreditPack` records sorted by `sortOrder ASC`
     - `GET /ledger` — returns paginated ledger history (`{ items, total, limit, offset }`) validated with Zod (`limit` 1..100, `offset` >= 0)

---

## 2. File-by-File Changes

### Database & Schema
- **[20261128140000_phase_a_no_overdraft/migration.sql](file:///Users/apple/Documents/roveAi/apps/api/prisma/migrations/20261128140000_phase_a_no_overdraft/migration.sql)** *(new)*
  - Adds `NEEDS_RECONCILIATION` to `"ReservationStatus"`.
  - Drops `credit_account_organizationId_isFrozen_idx`, `isFrozen`, and `frozenAt`.
  - Adds non-negative `CHECK` constraints on `credit_account` and `credit_reservation`.
  - Adds `uncovered INTEGER NOT NULL DEFAULT 0` to `credit_reservation`.
- **[schema.prisma](file:///Users/apple/Documents/roveAi/apps/api/prisma/schema.prisma)** *(modified)*
  - Updated `ReservationStatus`, `CreditAccount`, and `CreditReservation` to match the migration.

### Core Errors
- **[errors.ts](file:///Users/apple/Documents/roveAi/apps/api/src/core/errors.ts)** *(modified)*
  - Added `PaymentRequiredError` (402, `PAYMENT_REQUIRED`, optional `details`).

### Billing Feature (`apps/api/src/features/billing/`)
- **[credit.types.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.types.ts)** *(modified)*
  - Removed `isFrozen`/`frozenAt` from `CreditAccountView`; added `uncovered` to `CreditReservationView`.
  - Added `BalanceView`, `CreditPackView`, and `PaginatedLedgerView`.
  - Extended `Stage1SettlementResult` with `collectedCredits`, `uncoveredCredits`, and `needsReconciliation`.
- **[credit.repository.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.repository.ts)** *(modified)*
  - Removed `isFrozen`/`frozenAt` from `getAccountForUpdate()` and `updateAccount()`.
  - Added `uncovered` support to `updateReservation()`.
  - Added `findNeedsReconciliationReservations()`, `sumUncoveredReconciliation()`, `listActivePacks()`, and `listLedgerPaginated()`.
  - Moved `settleStage1InTx()` business logic out of the repository into `CreditService`.
- **[credit.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.service.ts)** *(modified)*
  - Added `getBalance()`, `listPacks()`, and `getLedger()`.
  - Updated `reserve()` with wallet-first locking, idempotency-before-reconciliation/balance ordering, `InternalServerError` for missing wallets, and `PaymentRequiredError` (402).
  - Updated `commit()` and `settleStage1InTx()` with three-case overconsumption handling (`<= estimated`, covered overage, `NEEDS_RECONCILIATION` uncovered overage), cross-tenant guard, and negative-reserved guard.
  - Updated `release()` with cross-tenant guard and negative-reserved guard.
  - Updated `grant()` with FIFO reconciliation of `NEEDS_RECONCILIATION` reservations and separate `ADJUST` ledger entries.
  - Updated `recoverStaleReservations()` to ignore `ConflictError` if a reservation was settled concurrently.
- **[credit.schemas.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.schemas.ts)** *(new)*
  - Added `LedgerQuerySchema` (`limit`: integer 1–100 default 20; `offset`: integer >= 0 default 0).
- **[credit.controller.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.controller.ts)** *(new)*
  - Added `createBillingController()` with `getBalance`, `listPacks`, and `getLedger` handlers.
- **[credit.routes.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.routes.ts)** *(new)*
  - Added `billingRouter()` protected by `requireAuth()` and `requireOrgAccess()`.

### Server, Workspaces & Pipeline Callers
- **[server.ts](file:///Users/apple/Documents/roveAi/apps/api/src/server.ts)** *(modified)*
  - Mounted `billingRouter({ prisma })` at `/api/organizations/:organizationId/billing`.
- **[workspace.repository.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/workspaces/workspace.repository.ts)** *(modified)*
  - Removed `isFrozen: false`; skipped zero-amount ledger entry when `SIGNUP_BONUS_CREDITS === 0`.
  - Added `lockUserForProvision()`, `findForUserInTx()`, and `provisionAtomically()`.
- **[workspace.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/workspaces/workspace.service.ts)** *(modified)*
  - Updated `provision()` to delegate to `repository.provisionAtomically()` for concurrency safety.
- **[audit-scheduler.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts)** & **[audit-join.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-join.ts)** *(modified)*
  - Switched `creditRepo.settleStage1InTx(...)` calls to `creditService.settleStage1InTx(...)`.

### Tests
- **[credit.service.test.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.service.test.ts)** *(modified)*
  - Updated existing tests for non-negative balances and added tests for 402 `PaymentRequiredError`, covered vs. uncovered overconsumption (`NEEDS_RECONCILIATION`), partial and full FIFO grant reconciliation, idempotency ordering under reconciliation, cross-tenant guards, missing-wallet 500, concurrent reservations, and billing read methods.
- **[credit.routes.test.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.routes.test.ts)** *(new)*
  - Added HTTP route tests for 401/403/400/402/500 responses and `/balance`, `/packs`, `/ledger` payloads.

---

## 3. Reconciliation & Invariant Lifecycle

```
  reserve() ──► OPEN (balance -= est, reserved += est)
                  │
                  ├─► release() ──► RELEASED (balance += est, reserved -= est)
                  │
                  └─► commit() / settleStage1InTx()
                        ├─ actual <= est ──► CAPTURED (refund unused)
                        ├─ overage <= balance ──► CAPTURED (debit extra)
                        └─ overage > balance ──► NEEDS_RECONCILIATION
                                                   (balance = 0,
                                                    captured = est + avail,
                                                    uncovered = overage - avail)
                                                     │
                                                     ▼
                                                  grant() (FIFO ADJUST entries)
                                                     ├─ partial ──► NEEDS_RECONCILIATION
                                                     └─ full    ──► CAPTURED (uncovered = 0)
```

Throughout all transitions, the accounting invariant holds:
`SUM(credit_ledger.amount) === credit_account.balance + credit_account.reserved`
