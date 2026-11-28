# Phase C — Discovery Quota & Calendar-Month Guardrails Implementation

## Overview

Phase C formalizes the **Discovery Quota & Usage Guardrails** for local business prospecting. Per project architecture decisions, RoVe AI maintains the **Calendar-Month** boundary model (`startOfUtcMonth`) for discovery quotas rather than an unanchored rolling window. This maintains clean alignment with monthly business accounting, workspace subscription cycles, and invoice periods, while decoupling discovery ceilings from purchased credit wallet balances.

Phase C introduces:
1. **Pre-flight Quota Visibility:** Integration of monthly Maps discovery limits into `POST /billing/estimate/stage1`.
2. **Structured Quota Errors:** Replaced generic HTTP 400 with `QuotaExceededError` (`QUOTA_EXCEEDED`) containing structured limit and usage payloads.
3. **Decoupled Billing & Operational Ceilings:** Distinct separation between what a user can afford (credit balance) and what infrastructure guardrails allow (monthly Maps discovery limits).

---

## 1. Calendar-Month Implementation Architecture

### Why Calendar-Month Alignment is Maintained
1. **Financial and Accounting Consistency:** Workspaces operate on monthly accounting boundaries. Resetting on UTC month boundaries (`00:00:00 UTC` on the 1st of each month) aligns with monthly credit invoices and reporting.
2. **Predictable User Experience:** Users have clear expectations of when their quota resets ("resets on the 1st of next month") without having to track when individual calls took place 30 days ago.
3. **Optimized Aggregation:** Queries against `UsageEvent` indexed by `(organizationId, kind, createdAt)` can cleanly filter on `createdAt >= startOfUtcMonth(now)`.

### Month Boundary Definition
```ts
export function startOfUtcMonth(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
```

---

## 2. Pre-flight Quota Visibility

### Service & Repository Changes
- **`CreditRepository.getMonthlyMapsQuota(organizationId, now, client)`**
  Aggregates billable `MAPS_RECORD` usage events from `startOfUtcMonth(now)` to the current timestamp and fetches `Organization.mapsRecordLimit` (default: 1,000):
  ```ts
  async getMonthlyMapsQuota(
    organizationId: string,
    now = new Date(),
    client: DbClient = this.prisma
  ): Promise<{ used: number; limit: number }> {
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [usageAgg, org] = await Promise.all([
      client.usageEvent.aggregate({
        where: {
          organizationId,
          kind: "MAPS_RECORD",
          createdAt: { gte: startOfMonth },
        },
        _sum: { quantity: true },
      }),
      client.organization.findUnique({
        where: { id: organizationId },
        select: { mapsRecordLimit: true },
      }),
    ]);

    return {
      used: usageAgg._sum.quantity ?? 0,
      limit: org?.mapsRecordLimit ?? 1000,
    };
  }
  ```

- **`CreditService.estimateStage1(organizationId, { maxLeads })`**
  Fetches both credit preflight sufficiency and calendar-month quota sufficiency in parallel:
  ```ts
  const [uncoveredCredits, quota] = await Promise.all([
    this.repository.sumUncoveredReconciliation(this.repository.prisma, organizationId),
    this.repository.getMonthlyMapsQuota(organizationId),
  ]);
  ```
  Returns:
  ```json
  {
    "estimation": {
      "totalCredits": 110,
      "breakdown": {
        "mapsRecords": 10,
        "mapsCredits": 10,
        "websitePages": 80,
        "crawlCredits": 80,
        "psiRuns": 10,
        "psiCredits": 20,
        "maxPagesPerLead": 8
      }
    },
    "preflight": {
      "estimatedCredits": 110,
      "availableCredits": 500,
      "remainingAfter": 390,
      "shortfall": 0,
      "sufficient": true,
      "needsReconciliation": false
    },
    "quota": {
      "limit": 1000,
      "used": 150,
      "remaining": 850,
      "requested": 10,
      "sufficient": true
    }
  }
  ```

If `quota.used + requested > quota.limit`, `quota.sufficient` is `false`, allowing the frontend to warn the user before launching the campaign.

---

## 3. Structured Error Handling

### `QuotaExceededError` (`apps/api/src/core/errors.ts`)
```ts
export class QuotaExceededError extends HttpError {
  constructor(
    message = "Quota exceeded",
    details?: unknown
  ) {
    super(400, "QUOTA_EXCEEDED", message, details);
  }
}
```

### Campaign Launch Guardrail (`apps/api/src/features/campaigns/campaign.service.ts`)
Before creating jobs or reserving credits, `CampaignService.run()` validates the quota:
```ts
const [used, limit] = await Promise.all([
  this.repository.mapsUsedThisMonth(organizationId),
  this.repository.mapsRecordLimit(organizationId),
]);
if (used + existing.maxLeads > limit) {
  await this.repository.setCampaignStatus(campaignId, existing.status);
  throw new QuotaExceededError(
    `This run would exceed the monthly Maps record ceiling (${used + existing.maxLeads} > ${limit}).`,
    {
      used,
      limit,
      requested: existing.maxLeads,
      remaining: Math.max(0, limit - used),
    }
  );
}
```

---

## 4. Verification & Test Coverage

- **`apps/api/src/features/billing/credit.routes.test.ts`**:
  - Validates that `POST /api/organizations/:id/billing/estimate/stage1` returns the full `quota` object along with `preflight` and `estimation`.
- **`apps/api/src/features/billing/credit.service.test.ts`**:
  - Tests `estimateStage1` quota calculations when `maxLeads` is within and exceeds the remaining monthly quota.
  - Tests that `CampaignService.run()` throws `QuotaExceededError` with code `"QUOTA_EXCEEDED"` when the monthly limit is exceeded, reverting campaign status cleanly without creating jobs or reserving credits.
