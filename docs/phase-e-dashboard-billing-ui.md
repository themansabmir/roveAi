# Phase E — Customer Dashboard & Frontend Billing UI Implementation

## Overview

Phase E brings real-time billing visibility, credit management, and pre-flight validation gates to the React dashboard (`apps/dashboard`), consuming the Phase A/B/C backend endpoints and sharing deterministic pricing calculations via `@rove/billing-shared`.

---

## 1. Billing Feature Architecture (`apps/dashboard/src/features/billing/`)

Following the dashboard's `domain → infrastructure → application → presentation` structure:

### Domain (`domain/billing.ts`)
- Defines TypeScript models mirroring the backend billing endpoints: `CreditBalance`, `CreditPack`, `CreditLedgerItem`, `PaginatedLedger`, `DiscoveryQuotaStatus`, `Stage1EstimationResponse`, and `Stage2EstimationResponse`.
- Provides formatting and badge helpers: `formatPackPrice()`, `formatUnitCost()`, `txKindLabel()`, and `txKindTone()`.

### Infrastructure (`infrastructure/billingApi.ts`)
- `getBillingBalance(organizationId)` → `GET /api/organizations/:id/billing/balance`
- `listBillingPacks(organizationId)` → `GET /api/organizations/:id/billing/packs`
- `getBillingLedger(organizationId, { limit, offset })` → `GET /api/organizations/:id/billing/ledger`
- `estimateStage1(organizationId, maxLeads)` → `POST /api/organizations/:id/billing/estimate/stage1`
- `estimateStage2(organizationId, { campaignId, leadIds, force })` → `POST /api/organizations/:id/billing/estimate/stage2`

### Application Hooks (`application/useBilling.ts` & `useCampaigns.ts`)
- `useBillingBalance(organizationId)` — polls every 30s and automatically invalidates whenever campaigns or brief generation mutations complete (`useRunCampaign`, `useCancelCampaign`, `useGenerateLeadBrief`, `useGenerateBulkBriefs`).
- `useBillingPacks(organizationId)` — fetches active credit packs.
- `useBillingLedger(organizationId, { limit, offset })` — paginated ledger query with `placeholderData` for smooth page transitions.
- `useEstimateStage1` & `useEstimateStage2` — live pre-flight calculation hooks (`staleTime: 0`) used by the confirmation modal and Billing page.

---

## 2. Dashboard Billing Experience (`presentation/`)

### Workspace Navigation & Header Pill (`DashboardLayout.tsx` & `App.tsx`)
- Added **`/billing`** route in `apps/dashboard/src/app/App.tsx` rendering `<BillingPage />`.
- Added **Billing** link to the sidebar navigation (`DashboardLayout.tsx`).
- Added a clickable real-time **Credit Balance Pill** in the top header displaying `{balance} credits` (and `({reserved} reserved)` when reservations are active), linking directly to `/billing`.

### Billing Page (`BillingPage.tsx`)
1. **`CreditBalanceCard.tsx`**:
   - Displays **Available Credits**, **Reserved (In-Flight)**, and **Lifetime Granted** KPI cards.
   - Displays a **Monthly Maps Discovery Ceiling** progress bar (`used / limit`) aligned with the calendar-month guardrail from Phase C.
   - Displays an actionable warning banner if `needsReconciliation` is detected.
2. **Resource Pricing Card**:
   - Dynamically renders rates from `CREDIT_RATES` and `DEFAULT_CRAWL_MAX_PAGES` (`@rove/billing-shared`): Maps Lookup (`1`), Website Crawl (`1/page`), PageSpeed (`2/run`), and AI Brief (`5/brief`).
3. **`CreditPackList.tsx`**:
   - Displays active credit packs (`Starter`, `Growth`, `Scale`) with total credits, formatted price, and unit cost per credit. Online checkout buttons note that Stripe Checkout arrives in Phase F.
4. **`LedgerHistoryTable.tsx`**:
   - Displays paginated append-only credit history (`20` entries per page) with transaction badges (`Grant`, `Purchase`, `Reserved`, `Charged`, `Released`, `Refund`, `Reconciled`), reason descriptions, signed credit deltas, and post-transaction balances.

---

## 3. Pre-Flight Estimation & Gating (`PreflightConfirmModal.tsx`)

### Two-Mode Confirmation Dialog
`PreflightConfirmModal` gates both Stage 1 and Stage 2 paid operations before calling the API:

1. **Stage 1 — Campaign Launch (`CampaignDetailPage.tsx`)**:
   - Triggered by clicking **Run**, **Run again**, or **Retry**.
   - Fetches `POST /billing/estimate/stage1` for the campaign's `maxLeads`.
   - Shows worst-case breakdown (Maps discovery + Crawl pages + PageSpeed runs), wallet balance check (`available` → `after`), and monthly Maps discovery quota check (`used + requested / limit`).
   - Blocks submission if credits are insufficient (displaying exact `shortfall` with a **Go to Billing & Credits** link), if `needsReconciliation` is true, or if the monthly Maps quota is exceeded.
2. **Stage 2 — AI Brief Generation (`CampaignDetailPage.tsx` & `LeadBriefDrawer.tsx`)**:
   - Triggered by clicking **Generate AI Briefs** (bulk action bar) or **Generate AI Brief** (individual lead drawer).
   - Fetches `POST /billing/estimate/stage2` with the selected `leadIds`.
   - Shows exact eligible vs. skipped lead count (`5 credits / brief`) and remaining balance after reserve.
   - Blocks submission if balance is insufficient, reconciliation is pending, or zero selected leads are eligible.

### Live Estimate in New Campaign Wizard (`NewRunWizard.tsx`)
- Replaced hardcoded placeholder heuristics with `estimateStage1Cost({ maxLeads })` from `@rove/billing-shared` and live `useBillingBalance(organizationId)`.
- Displays real worst-case credit cost (`totalCredits`), max businesses, max pages crawled, and an inline comparison against the user's current available credit balance (with a **Top up** link to `/billing` when short).
