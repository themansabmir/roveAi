# Billing, Credits & Usage Metering Architecture

> **Scope**: This document outlines the end-to-end architecture for usage tracking, metrics calculation, credit reservations, and payment processing for Rove AI. It documents all current functions metering resource consumption, provides minimal code implementations for the target billing functions, and defines the phased implementation roadmap.

---

## Table of Contents

1. [High-Level Architectural Model](#1-high-level-architectural-model)
2. [Current Usage & Metrics Calculation Functions](#2-current-usage--metrics-calculation-functions)
   - [2.1 Google Maps Lead Ingestion (`MAPS_RECORD`)](#21-google-maps-lead-ingestion-maps_record)
   - [2.2 Website Page Crawling (`WEBSITE_PAGE`)](#22-website-page-crawling-website_page)
   - [2.3 Lighthouse Performance Audits (`LIGHTHOUSE_RUN`)](#23-lighthouse-performance-audits-lighthouse_run)
   - [2.4 LLM Token Extraction from AI Providers](#24-llm-token-extraction-from-ai-providers)
   - [2.5 LLM Token Ingestion (`LLM_INPUT_TOKEN` & `LLM_OUTPUT_TOKEN`)](#25-llm-token-ingestion-llm_input_token--llm_output_token)
   - [2.6 Monthly Ceiling Guardrails & Budget Checks](#26-monthly-ceiling-guardrails--budget-checks)
3. [Credit Economy & Conversion Rates](#3-credit-economy--conversion-rates)
4. [Target Billing & Credit Functions (Minimal Code)](#4-target-billing--credit-functions-minimal-code)
   - [4.1 `CreditService.reserve`: Pre-flight Credit Lock](#41-creditservicereserve-pre-flight-credit-lock)
   - [4.2 `CreditService.commit`: Settling Incurred Usage](#42-creditservicecommit-settling-incurred-usage)
   - [4.3 `CreditService.release`: Releasing Failed/Cancelled Jobs](#43-creditservicerelease-releasing-failedcancelled-jobs)
   - [4.4 `CreditService.grant`: Credit Purchases & Bonus Allocations](#44-creditservicegrant-credit-purchases--bonus-allocations)
   - [4.5 `StripeBillingService.createCheckoutSession`: Stripe Hosted Checkout](#45-stripebillingservicecreatecheckoutsession-stripe-hosted-checkout)
   - [4.6 `StripeBillingService.handleWebhook`: Idempotent Fulfillment](#46-stripebillingservicehandlewebhook-idempotent-fulfillment)
   - [4.7 Pipeline Integration Hooks](#47-pipeline-integration-hooks)
5. [Next Phase of Implementation (Action Plan)](#5-next-phase-of-implementation-action-plan)

---

## 1. High-Level Architectural Model

Rove operates a **Two-Tier Consumption & Guardrail Architecture**:
1. **Tier 1 (Usage Units & Ceilings)**: High-resolution metering via `UsageEvent` (`MAPS_RECORD`, `WEBSITE_PAGE`, `LIGHTHOUSE_RUN`, `LLM_INPUT_TOKEN`, `LLM_OUTPUT_TOKEN`, `FILE_STORED`). Hard monthly ceiling limits live on `Organization` to prevent runaway infrastructure bills.
2. **Tier 2 (Credit Packs & Ledger)**: Purchasable currency (`CreditAccount`, `CreditReservation`, `CreditLedger`, `CreditPack`, `Payment`). Follows a two-phase **Reserve → Commit / Release** financial pattern.

```
┌────────────────────────────────────────────────────────────────────────┐
│                        Campaign / Brief Trigger                        │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                       1. Pre-flight Estimation
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│              CreditService.reserve() (CreditReservation)               │
│ - Verifies CreditAccount.balance >= estimated                          │
│ - balance -= estimated, reserved += estimated                          │
│ - CreditLedger appends kind: "RESERVE"                                 │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                       2. Enqueue Work (pg-boss)
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                 Worker Execution & Usage Metering                      │
│ - DiscoverWorker   ──> UsageEvent.create(MAPS_RECORD)                  │
│ - CrawlWorker      ──> UsageEvent.create(WEBSITE_PAGE)                 │
│ - PsiWorker        ──> UsageEvent.create(LIGHTHOUSE_RUN)               │
│ - InterpretWorker  ──> UsageEvent.create(LLM_INPUT / OUTPUT_TOKEN)     │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                       3. Settle or Abort
                                    │
           ┌────────────────────────┴────────────────────────┐
           ▼                                                 ▼
     [Job Success]                                   [Job Failure / Cancel]
┌─────────────────────────────────────────┐   ┌─────────────────────────────────────────┐
│ CreditService.commit()                  │   │ CreditService.release()                 │
│ - Actual credits calculated from events │   │ - reserved -= estimated                 │
│ - reserved -= estimated                 │   │ - balance += estimated                  │
│ - CreditLedger appends kind: "COMMIT"   │   │ - CreditLedger appends kind: "RELEASE"  │
│ - Excess credits refunded to balance    │   │ - Reservation status -> "RELEASED"      │
│ - Reservation status -> "CAPTURED"      │   └─────────────────────────────────────────┘
└─────────────────────────────────────────┘
```

---

## 2. Current Usage & Metrics Calculation Functions

The following functions are currently executing in the codebase to measure resource consumption and enforce monthly ceilings.

### 2.1 Google Maps Lead Ingestion (`MAPS_RECORD`)
- **Location**: [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts#L506-L513)
- **Function**: `CampaignRepository.ingestLead`
```ts
// apps/api/src/features/campaigns/campaign.repository.ts
await this.prisma.usageEvent.create({
  data: {
    organizationId: input.organizationId,
    campaignId: input.campaignId,
    kind: "MAPS_RECORD",
    quantity: 1,
  },
});
```

### 2.2 Website Page Crawling (`WEBSITE_PAGE`)
- **Location**: [`apps/api/src/features/audits/crawl.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.repository.ts#L156-L169)
- **Function**: `CrawlRepository.recordPageUsage`
```ts
// apps/api/src/features/audits/crawl.repository.ts
async recordPageUsage(organizationId: string, campaignId: string, quantity: number): Promise<void> {
  await this.prisma.usageEvent.create({
    data: {
      organizationId,
      campaignId,
      kind: "WEBSITE_PAGE",
      quantity,
    },
  });
}
```

### 2.3 Lighthouse Performance Audits (`LIGHTHOUSE_RUN`)
- **Location**: [`apps/api/src/features/audits/psi.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.repository.ts#L68-L77)
- **Function**: `PsiRepository.recordLighthouseUsage`
```ts
// apps/api/src/features/audits/psi.repository.ts
async recordLighthouseUsage(organizationId: string, campaignId: string): Promise<void> {
  await this.prisma.usageEvent.create({
    data: {
      organizationId,
      campaignId,
      kind: "LIGHTHOUSE_RUN",
      quantity: 1,
    },
  });
}
```

### 2.4 LLM Token Extraction from AI Providers
Tokens are returned in provider payloads and normalized into `AiBriefResult.tokenUsage`.

- **Google Gemini** ([`apps/api/src/plugins/ai/gemini.provider.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/gemini.provider.ts#L61-L65)):
```ts
// plugins/ai/gemini.provider.ts
tokenUsage: {
  inputTokens: data?.usageMetadata?.promptTokenCount ?? 0,
  outputTokens: data?.usageMetadata?.candidatesTokenCount ?? 0,
}
```

- **OpenAI** ([`apps/api/src/plugins/ai/openai.provider.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/openai.provider.ts#L69-L73)):
```ts
// plugins/ai/openai.provider.ts
tokenUsage: {
  inputTokens: data?.usage?.prompt_tokens ?? 0,
  outputTokens: data?.usage?.completion_tokens ?? 0,
}
```

### 2.5 LLM Token Ingestion (`LLM_INPUT_TOKEN` & `LLM_OUTPUT_TOKEN`)
- **Location**: [`apps/api/src/features/audits/interpret.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.repository.ts#L128-L147)
- **Function**: `InterpretRepository.saveInterpretation`
```ts
// apps/api/src/features/audits/interpret.repository.ts
if (input.tokenUsage?.inputTokens) {
  await tx.usageEvent.create({
    data: {
      organizationId: input.organizationId,
      campaignId: input.campaignId,
      kind: "LLM_INPUT_TOKEN",
      quantity: input.tokenUsage.inputTokens,
    },
  });
}
if (input.tokenUsage?.outputTokens) {
  await tx.usageEvent.create({
    data: {
      organizationId: input.organizationId,
      campaignId: input.campaignId,
      kind: "LLM_OUTPUT_TOKEN",
      quantity: input.tokenUsage.outputTokens,
    },
  });
}
```

### 2.6 Monthly Ceiling Guardrails & Budget Checks
Current monthly usage is aggregated from `UsageEvent` since the start of the UTC month and compared against `Organization` ceilings:

- **Ceiling evaluator** ([`apps/api/src/features/audits/budget.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/budget.ts#L1-L3)):
```ts
export function exceedsCeiling(used: number, nextUnit: number, limit: number): boolean {
  return used + nextUnit > limit;
}
```

- **Maps monthly check** ([`apps/api/src/features/campaigns/campaign.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.service.ts#L57-L65)):
```ts
const [used, limit] = await Promise.all([
  this.repository.mapsUsedThisMonth(organizationId),
  this.repository.mapsRecordLimit(organizationId),
]);
if (used + existing.maxLeads > limit) {
  throw new BadRequestError("This run would exceed the monthly Maps record ceiling.");
}
```

- **Audit pages & Lighthouse check** ([`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts#L78-L88)):
```ts
if (
  exceedsCeiling(pagesUsed, this.maxPages, limits.pageFetchLimit) ||
  exceedsCeiling(psiUsed, 1, limits.lighthouseRunLimit)
) {
  await this.prisma.campaignLead.update({
    where: { id: lead.id },
    data: { auditStatus: "SKIPPED_BUDGET" },
  });
  continue;
}
```

---

## 3. Credit Economy & Conversion Rates

The recommended credit economy assigns discrete credit costs per operation:

| Resource Operation | Metered `UsageKind` | Credit Cost | Notes |
| :--- | :--- | :--- | :--- |
| **Maps Lead Discovered** | `MAPS_RECORD` | `1 credit` | Incurred per unique lead ingested. |
| **Page Crawled** | `WEBSITE_PAGE` | `0.5 credits` | Average 3 pages per lead (~1.5 credits). |
| **Lighthouse Audit** | `LIGHTHOUSE_RUN` | `2 credits` | Mobile performance audit run. |
| **AI Brief Synthesis** | `LLM_INPUT_TOKEN` + `LLM_OUTPUT_TOKEN` | `5 credits` | Fixed per brief (covers ~2k–4k tokens). |

> **Simplified Agency Unit Pricing**:
> - **Full Lead Discovery + Audit**: ~`5 credits` / lead.
> - **AI Opportunity Brief**: `5 credits` / brief.
> - **Complete Pipeline End-to-End**: `10 credits` / fully researched lead with brief.

---

## 4. Target Billing & Credit Functions (Minimal Code)

These functions implement the credit reservation, commit, release, and Stripe checkout logic using the existing Prisma models (`CreditAccount`, `CreditReservation`, `CreditLedger`, `CreditPack`, `Payment`).

### 4.1 `CreditService.reserve`: Pre-flight Credit Lock
Deducts estimated credits from `balance` and places them in `reserved`.
```ts
// apps/api/src/features/billing/credit.service.ts
import { PrismaClient, CreditReservation } from "@prisma/client";
import { BadRequestError } from "@core/errors";

export class CreditService {
  constructor(private readonly prisma: PrismaClient) {}

  async reserve(input: {
    organizationId: string;
    campaignId?: string;
    jobId?: string;
    estimatedCredits: number;
  }): Promise<CreditReservation> {
    return this.prisma.$transaction(async (tx) => {
      const account = await tx.creditAccount.findUnique({
        where: { organizationId: input.organizationId },
      });

      if (!account || account.balance < input.estimatedCredits) {
        throw new BadRequestError("Insufficient credit balance. Please top up credits.");
      }

      const balanceAfter = account.balance - input.estimatedCredits;

      await tx.creditAccount.update({
        where: { organizationId: input.organizationId },
        data: {
          balance: balanceAfter,
          reserved: account.reserved + input.estimatedCredits,
        },
      });

      const reservation = await tx.creditReservation.create({
        data: {
          organizationId: input.organizationId,
          campaignId: input.campaignId,
          jobId: input.jobId,
          estimated: input.estimatedCredits,
          status: "OPEN",
        },
      });

      await tx.creditLedger.create({
        data: {
          organizationId: input.organizationId,
          kind: "RESERVE",
          amount: -input.estimatedCredits,
          balanceAfter,
          reservationId: reservation.id,
          reason: `Reservation for campaign/job ${input.campaignId ?? input.jobId ?? ""}`.trim(),
        },
      });

      return reservation;
    });
  }
```

### 4.2 `CreditService.commit`: Settling Incurred Usage
Finalizes the reservation with actual credits consumed and adjusts balance for any delta.
```ts
  async commit(input: {
    reservationId: string;
    actualCreditsUsed: number;
    usageEventId?: string;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const reservation = await tx.creditReservation.findUniqueOrThrow({
        where: { id: input.reservationId },
      });
      if (reservation.status !== "OPEN") return;

      const account = await tx.creditAccount.findUniqueOrThrow({
        where: { organizationId: reservation.organizationId },
      });

      // Release the reserved hold; settle the difference back to balance
      const delta = reservation.estimated - input.actualCreditsUsed;
      const newBalance = account.balance + delta;
      const newReserved = Math.max(0, account.reserved - reservation.estimated);

      await tx.creditAccount.update({
        where: { organizationId: reservation.organizationId },
        data: { balance: newBalance, reserved: newReserved },
      });

      await tx.creditReservation.update({
        where: { id: reservation.id },
        data: { captured: input.actualCreditsUsed, status: "CAPTURED" },
      });

      await tx.creditLedger.create({
        data: {
          organizationId: reservation.organizationId,
          kind: "COMMIT",
          amount: -input.actualCreditsUsed,
          balanceAfter: newBalance,
          reservationId: reservation.id,
          usageEventId: input.usageEventId,
          reason: `Settled ${input.actualCreditsUsed} credits (held ${reservation.estimated})`,
        },
      });
    });
  }
```

### 4.3 `CreditService.release`: Releasing Failed/Cancelled Jobs
Releases all reserved credits back to the available balance.
```ts
  async release(reservationId: string, reason = "Job cancelled or failed"): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const reservation = await tx.creditReservation.findUniqueOrThrow({
        where: { id: reservationId },
      });
      if (reservation.status !== "OPEN") return;

      const account = await tx.creditAccount.findUniqueOrThrow({
        where: { organizationId: reservation.organizationId },
      });

      const newBalance = account.balance + reservation.estimated;
      const newReserved = Math.max(0, account.reserved - reservation.estimated);

      await tx.creditAccount.update({
        where: { organizationId: reservation.organizationId },
        data: { balance: newBalance, reserved: newReserved },
      });

      await tx.creditReservation.update({
        where: { id: reservation.id },
        data: { status: "RELEASED" },
      });

      await tx.creditLedger.create({
        data: {
          organizationId: reservation.organizationId,
          kind: "RELEASE",
          amount: reservation.estimated,
          balanceAfter: newBalance,
          reservationId: reservation.id,
          reason,
        },
      });
    });
  }
```

### 4.4 `CreditService.grant`: Credit Purchases & Bonus Allocations
Increments `balance` and `lifetimeGranted` and records the transaction.
```ts
  async grant(input: {
    organizationId: string;
    amount: number;
    kind?: "PURCHASE" | "GRANT";
    paymentId?: string;
    reason: string;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const account = await tx.creditAccount.upsert({
        where: { organizationId: input.organizationId },
        create: {
          organizationId: input.organizationId,
          balance: input.amount,
          lifetimeGranted: input.amount,
        },
        update: {
          balance: { increment: input.amount },
          lifetimeGranted: { increment: input.amount },
        },
      });

      await tx.creditLedger.create({
        data: {
          organizationId: input.organizationId,
          kind: input.kind ?? "GRANT",
          amount: input.amount,
          balanceAfter: account.balance,
          paymentId: input.paymentId,
          reason: input.reason,
        },
      });
    });
  }
}
```

### 4.5 `StripeBillingService.createCheckoutSession`: Stripe Hosted Checkout
- **Dependencies**: `pnpm --filter @rove/api add stripe`
```ts
// apps/api/src/features/billing/stripe.service.ts
import Stripe from "stripe";
import { PrismaClient } from "@prisma/client";
import { BadRequestError } from "@core/errors";

export class StripeBillingService {
  private readonly stripe: Stripe;

  constructor(private readonly prisma: PrismaClient, apiKey: string) {
    this.stripe = new Stripe(apiKey, { apiVersion: "2024-06-20" });
  }

  async createCheckoutSession(input: {
    organizationId: string;
    packId: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ url: string }> {
    const pack = await this.prisma.creditPack.findUniqueOrThrow({
      where: { id: input.packId, active: true },
    });

    const session = await this.stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: pack.currency,
            product_data: { name: pack.name, description: `${pack.credits} Rove research credits` },
            unit_amount: pack.priceCents,
          },
          quantity: 1,
        },
      ],
      metadata: {
        organizationId: input.organizationId,
        packId: pack.id,
        credits: pack.credits.toString(),
      },
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    });

    return { url: session.url! };
  }
```

### 4.6 `StripeBillingService.handleWebhook`: Idempotent Fulfillment
Handles the `checkout.session.completed` event and credits the user's account safely.
```ts
  async handleWebhook(rawBody: Buffer, signature: string, secret: string, creditService: CreditService): Promise<void> {
    const event = this.stripe.webhooks.constructEvent(rawBody, signature, secret);

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      const organizationId = session.metadata?.organizationId;
      const packId = session.metadata?.packId;
      const credits = Number(session.metadata?.credits ?? 0);

      if (!organizationId || !credits) return;

      // Idempotency check via unique providerRef
      const existing = await this.prisma.payment.findUnique({
        where: { providerRef: session.id },
      });
      if (existing) return;

      const payment = await this.prisma.payment.create({
        data: {
          organizationId,
          packId,
          provider: "stripe",
          providerRef: session.id,
          amountCents: session.amount_total ?? 0,
          currency: session.currency ?? "usd",
          creditsGranted: credits,
          status: "SUCCEEDED",
          raw: session as unknown as object,
        },
      });

      await creditService.grant({
        organizationId,
        amount: credits,
        kind: "PURCHASE",
        paymentId: payment.id,
        reason: `Stripe purchase of pack ${packId}`,
      });
    }
  }
}
```

### 4.7 Pipeline Integration Hooks

1. **Pre-flight in `CampaignService.run`** ([`campaign.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.service.ts#L46-L73)):
```ts
// Calculate estimate and reserve credits before creating DISCOVER job
const estimatedCredits = existing.maxLeads * 5; // 5 credits per lead (discovery + audit)
await this.creditService.reserve({
  organizationId,
  campaignId,
  estimatedCredits,
});
```

2. **Pre-flight in `LeadService.generateBriefs`** ([`lead.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.service.ts#L205-L230)):
```ts
// Reserve 5 credits per requested AI brief
const estimatedCredits = eligible.length * 5;
await this.creditService.reserve({
  organizationId,
  campaignId,
  estimatedCredits,
});
```

3. **Release on Campaign Cancellation / Terminal Failure** ([`campaign.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.service.ts#L75-L79)):
```ts
const openReservation = await this.prisma.creditReservation.findFirst({
  where: { campaignId, status: "OPEN" },
});
if (openReservation) {
  await this.creditService.release(openReservation.id, "Campaign cancelled by operator");
}
```

---

## 5. Next Phase of Implementation (Action Plan)

A 5-phase plan to roll out billing:

```mermaid
flowchart TD
    P1[Phase 1: Core Credit Engine] --> P2[Phase 2: Pipeline Hooks & Ceilings]
    P2 --> P3[Phase 3: Stripe Checkout & Webhooks]
    P3 --> P4[Phase 4: Low-Credit Alerts]
    P4 --> P5[Phase 5: Dashboard Frontend UI]
```

### Phase 1: Core Credit & Ledger Engine (`apps/api`)
- [ ] Create `apps/api/src/features/billing/credit.service.ts` with `reserve`, `commit`, `release`, and `grant`.
- [ ] Write unit tests in `credit.service.test.ts` verifying concurrent reservation locks, balance updates, and ledger immutability.
- [ ] Seed default `CreditPack` options in `apps/api/prisma/seed.ts` (e.g. *Starter 500 Credits / $49*, *Pro 2,500 Credits / $199*, *Agency 10,000 Credits / $699*).
- [ ] In `apps/api/src/features/workspaces/workspace.service.ts`, auto-create a `CreditAccount` with initial signup bonus credits (e.g., 50 credits) when a new organization is provisioned.

### Phase 2: Pipeline Hooks & Ceilings Enforcement
- [ ] Hook `CreditService.reserve()` into `CampaignService.run()` prior to `DISCOVER` job creation.
- [ ] Hook `CreditService.commit()` into `JoinBarrier.publishIfReady()` when audits finish.
- [ ] Hook `CreditService.reserve()` into `LeadService.generateBriefs()` prior to `INTERPRET` job creation.
- [ ] Enforce `llmTokenLimit` ceiling check on `Organization` before dispatching `INTERPRET` jobs.

### Phase 3: Stripe Checkout & Webhooks
- [ ] Install Stripe SDK: `pnpm --filter @rove/api add stripe`.
- [ ] Create `apps/api/src/features/billing/stripe.service.ts` and `billing.routes.ts`.
- [ ] Mount endpoints:
  - `GET /api/organizations/:organizationId/billing`: Credit balance, reserved amount, and usage aggregates.
  - `GET /api/billing/packs`: Lists active credit bundles.
  - `POST /api/organizations/:organizationId/billing/checkout`: Starts Stripe Checkout session.
  - `POST /api/webhooks/stripe`: Raw-body webhook listener verifying HMAC signature and fulfilling `checkout.session.completed`.

### Phase 4: Low-Credit Alerts & Notifications
- [ ] Trigger a `Notification` with `kind: "CREDITS_LOW"` when `CreditAccount.balance` drops below a configurable threshold (e.g., 50 credits).
- [ ] If balance reaches 0, reject new campaign launches and brief requests with a standard `402 Payment Required` payload.

### Phase 5: Dashboard Frontend UI (`apps/dashboard`)
- [ ] **Top Navbar**: Add a credit balance badge (`⚡ 450 credits`) linking to the billing settings in `apps/dashboard/src/layout/DashboardLayout.tsx`.
- [ ] **Billing Page**: Build `BillingPage.tsx` under `apps/dashboard/src/features/billing/` with:
  - Available vs. Reserved credit breakdown card.
  - Progress gauges comparing monthly consumption against `Organization` ceilings.
  - Credit Pack purchase cards triggering Stripe Checkout redirects.
  - Credit ledger transaction table (Date, Type, Description, Delta, Balance).
- [ ] **Run Creation Warning**: In `NewRunWizard.tsx`, compute expected credit cost for `maxLeads` and block launch with a "Top up credits" modal if balance is insufficient.
