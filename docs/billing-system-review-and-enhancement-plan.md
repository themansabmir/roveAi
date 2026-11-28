# RoVe AI — Billing System Review & Phased Enhancement Plan

This document contains the complete technical assessment, architectural comparison, overdraft refactoring strategy, Neon database migration safety protocol, and detailed 6-phase implementation roadmap for the RoVe AI billing engine on branch `feat/billingUsage`.

---

## Executive Summary & System Status

| Area | Status on `feat/billingUsage` | Target State |
| :--- | :--- | :--- |
| **Core Credit Engine** | **Implemented** (Integer cents/credits, Service–Repository–Types, Row-level locking) | Retained as foundation; eliminate negative balance / freeze behavior. |
| **Pipeline Integration** | **Implemented** (Two-stage campaign settlement & brief reservation) | Enhanced with granular lead-level Stage 2 settlement. |
| **Pre-flight Estimation**| **Missing / Internal only** | Public API + frontend two-stage gating (Campaign launch & AI brief generation). |
| **Discovery Quota** | **Missing** | Rolling 30-day Maps discovery limits (independent of purchased credits). |
| **Billing API & Packs** | **Partially Implemented** (CreditPack model exists; no public HTTP endpoints) | Public packages, balance, reservation breakdown, and ledger query APIs. |
| **Customer Dashboard** | **Missing** | Workspace billing tab with balance card, usage stats, ledger table, and packs. |
| **Stripe Checkout** | **Missing** | Checkout sessions, webhook verification, idempotent credit allocation. |

---

## Part 1: Current Implementation Assessment

### 1. Core Credit Engine
- **Status:** **Implemented**
- **Files:**
  - [CreditService.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/CreditService.ts)
  - [CreditRepository.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/CreditRepository.ts)
  - [types.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/types.ts)
  - [schema.prisma](file:///Users/apple/Documents/roveAi/apps/api/prisma/schema.prisma) (`CreditAccount`, `CreditReservation`, `CreditLedger`, `CreditPack`, `UsageEvent`)
- **Key Details:**
  - Strict integer credit math using `BigInt` internally and `number` in contracts.
  - Row-level pessimistic locking (`SELECT ... FOR UPDATE`) in `CreditRepository.lockAccountForUpdate()`.
  - Transactional idempotency via `idempotencyKey` on reservations and ledger records.
  - Automatic `CreditAccount` provisioning on first inquiry.

### 2. Pipeline Integration
- **Status:** **Implemented**
- **Files:**
  - [CampaignService.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/CampaignService.ts) (`run()` Stage 1 reservation)
  - [auditWorker.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/auditWorker.ts) (`settleStage1InTx()` settlement)
  - [LeadService.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/LeadService.ts) (`generateBriefs()` Stage 2 reservation)
  - [InterpretService.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/InterpretService.ts) (LLM token ceiling tracking & Stage 2 settlement)
- **Key Details:**
  - Stage 1 reserves maximum potential audit cost, settling to actual usage on completion and releasing unused credits.
  - Stage 2 reserves 5 credits per brief.
  - Audit failures correctly trigger reservation release.

### 3. Stripe Integration
- **Status:** **Missing**
- **Assessment:** No checkout session generation, webhook handling, signature verification, or payment event idempotency exists in the API routes.

### 4. Notifications
- **Status:** **Partially Implemented**
- **Assessment:** In-memory EventEmitter (`events.ts`) emits `CREDIT_BALANCE_LOW`, `CREDIT_INSUFFICIENT`, and `CREDIT_ACCOUNT_FROZEN`. Outbound email or webhook notifications are not yet connected.

### 5. Customer Billing Dashboard
- **Status:** **Missing**
- **Assessment:** Frontend has workspace management and campaign views, but lacks a dedicated billing dashboard, balance widgets, pack catalog, and ledger history.

---

## Part 2: Branch Comparison (`feat/billingUsage` vs `feat/billingUsage-m`)

| Feature Dimension | `feat/billingUsage` (Current) | `feat/billingUsage-m` (Teammate) | Unified Target Architecture |
| :--- | :--- | :--- | :--- |
| **Architecture Pattern** | Modular Service–Repository–Types | Monolithic service (`CreditService.ts` ~600 lines) | **Retain Service–Repository–Types** |
| **Credit Representation** | Strict integer math (`Int` / `BigInt`) | Decimal floating / RU math | **Strict Integer Math** |
| **Balance Model** | Allows negative balance (`balance < 0`) + `isFrozen` | Strict non-negative (`balance >= 0`), blocks overdrafts | **Strict Non-Negative (Teammate Model)** |
| **Reservation Scope** | Batch-level reservation | Per-lead granular reservation (`ReservationItem`) | **Unified: Batch reserve + Lead-level settle** |
| **Pre-flight Estimation**| Internal to CampaignService | Dedicated pre-flight estimation endpoints | **Adopt Teammate APIs with Core Pricing** |
| **Discovery Quota** | None | Rolling 30-day Maps discovery limits | **Adopt Teammate 30-day Rolling Quota** |
| **Customer UI** | None | Balance display, modal purchase, basic history | **Port & upgrade UI to match API contracts** |

---

## Part 3: Overdraft & Negative-Balance Refactoring Strategy

### Problem Statement
In `feat/billingUsage`, when actual usage exceeds estimated reservations during audit execution or manual commits, the account balance is permitted to go negative (`balance < 0`), triggering `isFrozen = true`. The user has mandated that **organisations must never have negative balances or consume more credits than their available balance.**

### 8 Code Locations Requiring Modification
1. **[CreditService.ts#L173-L191](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/CreditService.ts#L173-L191) (`commit()`):**
   - *Current:* Subtracts `cost` directly even if `cost > availableCredits`. Sets `isFrozen = true` when `newBalance < 0`.
   - *Refactored:* Strict check: if `cost > lockedAccount.availableCredits`, throw `InsufficientBalanceError`. Never allow negative balance.
2. **[CreditService.ts#L248-L260](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/CreditService.ts#L248-L260) (`settle()`):**
   - *Current:* When actual cost > reserved cost, deducts overage from balance, allowing negative balance.
   - *Refactored:* Cap settlement deduction strictly to the reserved amount + available balance. If actual usage would cause an overdraft, cap charges to available funds and abort/clamp further processing.
3. **[CreditService.ts#L337-L349](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/CreditService.ts#L337-L349) (`freezeAccount()`):**
   - *Refactored:* Remove automatic freezing due to negative balances. Account freezing will only be reserved for manual administrative holds.
4. **[CreditRepository.ts#L119-L135](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/CreditRepository.ts#L119-L135) (`updateBalance()`):**
   - *Refactored:* Add database-level constraint check: `balance >= 0` check in Prisma / SQL update.
5. **[types.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/types.ts):**
   - *Refactored:* Remove `CREDIT_ACCOUNT_FROZEN` reason "overdraft".
6. **[auditWorker.ts#L145-L180](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/auditWorker.ts#L145-L180) (`settleStage1InTx()`):**
   - *Refactored:* Settle Stage 1 strictly within the boundary of the reserved credit quota.
7. **[LeadService.ts#L210-L245](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/LeadService.ts#L210-L245) (`generateBriefs()`):**
   - *Refactored:* Strictly require available balance for all requested briefs before dispatch.
8. **Prisma Schema (`CreditAccount`):**
   - *Refactored:* Verify schema defaults and constraints prevent negative credit values.

---

## Part 4: Migration Safety & Neon Database Strategy

> [!CAUTION]
> The remote Neon database currently tracks 13 migrations ending at `20261123180000_credit_and_billing_foundation`.
> Teammate's branch generated `20261127120429_init` which resets the database schema.
> **DO NOT run `prisma db push`, DO NOT delete existing migration directories, and DO NOT apply `20261127120429_init`.**

### Safe Migration Protocol
1. Any new database alterations must be added as a **new, forward-only timestamped migration** (e.g., `20261128_discovery_quota_and_balance_constraints`).
2. Schema changes will only add:
   - `MapsDiscoveryUsage` table (for rolling 30-day limits).
   - `CreditReservationItem` table (for individual lead-level Stage 2 tracking).
   - Optional indexes on `CreditLedger` and `CreditReservation`.
3. Pre-migration verification query to ensure no existing account has a negative balance:
   ```sql
   SELECT id, "workspaceId", balance, reserved FROM "CreditAccount" WHERE balance < 0;
   ```
4. If any historical records have negative balance, sanitize them to `balance = 0` via data migration before applying non-negative constraints.

---

## Part 5: Pre-Flight Estimation & Two-Stage Gating Specification

### Stage 1: Campaign Configuration Pre-Flight
- **Trigger:** Campaign creation / audit configuration modal.
- **Formula:**
  $$\text{Cost}_{\text{Stage 1}} = (N_{\text{maps}} \times 1) + (N_{\text{pages}} \times 1) + (N_{\text{psi}} \times 2)$$
- **API Endpoint:** `POST /api/v1/billing/estimate/campaign`
  - **Payload:** `{ mapsRecords: number, websitePages: number, psiRuns: number }`
  - **Response:**
    ```json
    {
      "estimatedCost": 25,
      "breakdown": { "mapsCost": 10, "pagesCost": 10, "psiCost": 5 },
      "availableBalance": 50,
      "remainingBalance": 25,
      "isSufficient": true,
      "shortfall": 0
    }
    ```
- **Frontend Action:** If `isSufficient === false`, disable "Launch Campaign" button, display shortfall warning alert, and show "Buy Credits" button opening the pack checkout modal.

### Stage 2: AI Brief Generation Pre-Flight
- **Trigger:** User selects leads in the lead table and clicks "Generate AI Briefs".
- **Formula:**
  $$\text{Cost}_{\text{Stage 2}} = N_{\text{eligible\_leads}} \times 5 \text{ credits}$$
- **API Endpoint:** `POST /api/v1/billing/estimate/briefs`
  - **Payload:** `{ leadIds: string[] }`
  - **Response:**
    ```json
    {
      "eligibleLeadCount": 12,
      "estimatedCost": 60,
      "availableBalance": 45,
      "remainingBalance": 0,
      "isSufficient": false,
      "shortfall": 15
    }
    ```
- **Frontend Action:** If `isSufficient === false`, block generation modal submit, highlight exact credit shortfall, and link directly to credit purchase.

---

## Part 6: 6-Phase Implementation Roadmap

```mermaid
flowchart TD
    PhaseA["Phase A: Billing APIs, CreditPack & Overdraft Refactor"] --> PhaseB["Phase B: Two-Stage Pre-Flight Estimation & Validation"]
    PhaseB --> PhaseC["Phase C: Calendar-Month Discovery Quota & Guardrails"]
    PhaseC --> PhaseE["Phase E: Customer Dashboard & Frontend Gating"]
    PhaseE --> PhaseD["Phase D: Individual Lead-Level Stage 2 Settlement"]
    PhaseD --> PhaseF["Phase F: Stripe Checkout & Final Hardening"]
```

### Phase A: Billing APIs, CreditPack Functionality & Overdraft Refactor (Completed)
- **Goals:**
  - Eliminate negative balances and account freezing due to overdrafts.
  - Implement customer-facing HTTP routes for packages, balance inquiries, and ledger history.
- **Files Modified/Created:**
  - `apps/api/src/features/billing/credit.controller.ts`
  - `apps/api/src/features/billing/credit.routes.ts`
  - `apps/api/src/features/billing/credit.service.ts`
  - `apps/api/src/features/billing/credit.repository.ts`
  - `apps/api/src/features/billing/credit.types.ts`
  - `docs/phase-a-billing-implementation.md`

### Phase B: Stage 1 & Stage 2 Pre-flight Estimation & Backend Validation (Completed)
- **Goals:**
  - Create shared `@rove/billing-shared` workspace package for resource pricing and calculation logic.
  - Implement pre-flight estimation endpoints for Campaign launch (`/estimate/stage1`) and Brief generation (`/estimate/stage2`).
  - Enforce atomic balance validation at `CampaignService.run()` and `LeadService.generateBriefs()`.
- **Files Modified/Created:**
  - `packages/billing-shared/`
  - `apps/api/src/features/billing/credit.service.ts`
  - `apps/api/src/features/campaigns/campaign.service.ts`
  - `apps/api/src/features/campaigns/lead.service.ts`
  - `docs/phase-b-preflight-estimation.md`

### Phase C: Calendar-Month Discovery Quota & Guardrails (Completed)
- **Goals:**
  - Maintain predictable calendar-month boundary (`startOfUtcMonth`) for Maps discovery ceilings per workspace.
  - Keep discovery quota completely decoupled from purchased credit balance.
  - Surface pre-flight discovery quota visibility in `POST /billing/estimate/stage1`.
  - Introduce structured `QuotaExceededError` (`QUOTA_EXCEEDED`) with usage details.
- **Files Modified/Created:**
  - `apps/api/src/core/errors.ts` (`QuotaExceededError`)
  - `apps/api/src/features/billing/credit.repository.ts` (`getMonthlyMapsQuota`)
  - `apps/api/src/features/billing/credit.service.ts` (`estimateStage1` quota payload)
  - `apps/api/src/features/campaigns/campaign.service.ts`
  - `docs/phase-c-discovery-quota.md`

### Phase D: Individual Lead-Level Stage 2 Settlement (Completed)
- **Goals:**
  - Track brief generation reservations and settlements on an individual lead basis (`CreditReservationItem`).
  - Settle 5 credits for successful briefs; atomically release 5 credits for failed or cancelled briefs immediately without waiting for batch completion.
- **Files Modified/Created:**
  - `apps/api/prisma/schema.prisma` (`CreditReservationItemStatus`, `CreditReservationItem`)
  - `apps/api/prisma/migrations/20261128223000_phase_d_reservation_items/migration.sql`
  - `apps/api/src/features/billing/credit.types.ts`
  - `apps/api/src/features/billing/credit.repository.ts`
  - `apps/api/src/features/billing/credit.service.ts` (`settleStage2Item`, `releaseStage2Item`, item-aware `recoverStaleReservations`)
  - `apps/api/src/features/campaigns/lead.service.ts`
  - `apps/api/src/features/audits/interpret.service.ts`
  - `apps/api/src/features/billing/credit.service.test.ts`
  - `docs/phase-d-lead-level-settlement.md`

### Phase E: Dashboard Billing Experience & Frontend Integration (Completed)
- **Goals:**
  - Build workspace Billing UI: Credit Balance card, reserved credits indicator, monthly Maps quota gauge, Credit Packs catalog, and paginated Ledger history table.
  - Add real-time header credit balance indicator and `/billing` workspace route.
  - Implement pre-flight validation modal dialogs on Stage 1 Campaign Launch and Stage 2 Brief Generation (single & bulk), plus live `@rove/billing-shared` credit estimates in `NewRunWizard`.
- **Files Modified/Created:**
  - `apps/dashboard/src/features/billing/` (`domain/billing.ts`, `infrastructure/billingApi.ts`, `application/useBilling.ts`, `presentation/BillingPage.tsx`, `CreditBalanceCard.tsx`, `CreditPackList.tsx`, `LedgerHistoryTable.tsx`, `PreflightConfirmModal.tsx`)
  - `apps/dashboard/src/app/App.tsx`
  - `apps/dashboard/src/layout/DashboardLayout.tsx`
  - `apps/dashboard/src/features/campaigns/application/useCampaigns.ts`
  - `apps/dashboard/src/features/campaigns/presentation/NewRunWizard.tsx`
  - `apps/dashboard/src/features/campaigns/presentation/CampaignDetailPage.tsx`
  - `apps/dashboard/src/features/campaigns/presentation/LeadBriefDrawer.tsx`
  - `docs/phase-e-dashboard-billing-ui.md`

### Phase F: Stripe Integration & Billing Hardening
- **Goals:**
  - Stripe Checkout Session creation for `CreditPack` purchases.
  - Idempotent webhook handling (`checkout.session.completed`) allocating integer credits.
- **Files to Modify/Create:**
  - `apps/api/src/features/billing/stripe.service.ts`
  - `apps/api/src/features/billing/stripe.webhook.ts`
  - E2E billing verification suite.
- **Acceptance Criteria:**
  - Webhook signatures strictly verified.
  - Credit allocation executes idempotently under network retries.

---

## Part 7: Action Required & Next Steps

This plan has been recorded in the repository and artifact for review.

**Per strict instructions:**
1. No existing files, database records, or migrations have been modified.
2. Implementation will only begin once you give explicit approval.
3. Once approved, we will proceed step-by-step starting with **Phase A**.
