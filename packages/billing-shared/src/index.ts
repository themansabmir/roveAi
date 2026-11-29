/**
 * @rove/billing-shared — Shared credit estimation logic.
 *
 * This package centralises all billing rate constants and pre-flight estimation
 * functions so they are reused identically by both the API and the dashboard.
 *
 * All credit amounts are positive integers (never fractional).
 */

// ---------------------------------------------------------------------------
// Credit rate constants (integer credits per resource unit)
// ---------------------------------------------------------------------------

export const CREDIT_RATES = {
  /** 1 credit per Google Maps record retrieved. */
  MAPS_RECORD: 1,
  /** Fixed 1 credit per website crawl (regardless of pages crawled). */
  CRAWL: 1,
  /** @deprecated Kept for legacy Stage 1 & UsageEvent telemetry compatibility. */
  WEBSITE_PAGE: 1,
  /** 2 credits per PageSpeed Insights (Lighthouse) run. */
  LIGHTHOUSE_RUN: 2,
  /** 5 credits per AI opportunity brief generated. */
  BRIEF: 5,
} as const;

/** Default maximum pages crawled per lead when the caller doesn't specify. */
export const DEFAULT_CRAWL_MAX_PAGES = 8;

// ---------------------------------------------------------------------------
// Stage 1 Estimation — Campaign Discovery + Audit
// ---------------------------------------------------------------------------

export interface Stage1CostInput {
  /** Number of leads requested in the campaign (1–100). */
  maxLeads: number;
  /** Max pages to crawl per lead. Defaults to `DEFAULT_CRAWL_MAX_PAGES`. */
  maxPages?: number;
}

export interface Stage1CostResult {
  /** Total estimated credits for the entire Stage 1 run. */
  totalCredits: number;
  breakdown: {
    /** Number of Maps record lookups (= maxLeads). */
    mapsRecords: number;
    /** Credits consumed by Maps lookups. */
    mapsCredits: number;
    /** Total website pages to crawl (maxLeads × maxPages). */
    websitePages: number;
    /** Credits consumed by website crawls. */
    crawlCredits: number;
    /** Total PSI (Lighthouse) runs (= maxLeads). */
    psiRuns: number;
    /** Credits consumed by PSI runs. */
    psiCredits: number;
    /** Effective maxPages per lead used in the estimate. */
    maxPagesPerLead: number;
  };
}

/**
 * Estimates the total credit cost for a Stage 1 campaign run.
 *
 * Formula per lead:
 *   1 × MAPS_RECORD  +  maxPages × WEBSITE_PAGE  +  1 × LIGHTHOUSE_RUN
 *
 * Returns the total and a detailed breakdown.
 */
export function estimateStage1Cost(input: Stage1CostInput): Stage1CostResult {
  const maxPages = input.maxPages ?? DEFAULT_CRAWL_MAX_PAGES;
  const { maxLeads } = input;

  const mapsRecords = maxLeads;
  const mapsCredits = mapsRecords * CREDIT_RATES.MAPS_RECORD;

  const websitePages = maxLeads * maxPages;
  const crawlCredits = websitePages * CREDIT_RATES.WEBSITE_PAGE;

  const psiRuns = maxLeads;
  const psiCredits = psiRuns * CREDIT_RATES.LIGHTHOUSE_RUN;

  const totalCredits = mapsCredits + crawlCredits + psiCredits;

  return {
    totalCredits,
    breakdown: {
      mapsRecords,
      mapsCredits,
      websitePages,
      crawlCredits,
      psiRuns,
      psiCredits,
      maxPagesPerLead: maxPages,
    },
  };
}

// ---------------------------------------------------------------------------
// Level 1 Estimation — Campaign Discovery Only
// ---------------------------------------------------------------------------

export interface DiscoveryCostInput {
  /** Number of leads requested in the campaign (1–100). */
  maxLeads: number;
}

export interface DiscoveryCostResult {
  /** Total estimated credits for discovery (maxLeads × MAPS_RECORD). */
  totalCredits: number;
  breakdown: {
    mapsRecords: number;
    mapsCredits: number;
    creditsPerLead: number;
  };
}

/**
 * Estimates credit cost for Level 1 (Discovery only).
 * Formula: maxLeads × CREDIT_RATES.MAPS_RECORD (1 credit/lead).
 */
export function estimateDiscoveryCost(input: DiscoveryCostInput): DiscoveryCostResult {
  const { maxLeads } = input;
  const mapsCredits = maxLeads * CREDIT_RATES.MAPS_RECORD;
  return {
    totalCredits: mapsCredits,
    breakdown: {
      mapsRecords: maxLeads,
      mapsCredits,
      creditsPerLead: CREDIT_RATES.MAPS_RECORD,
    },
  };
}

// ---------------------------------------------------------------------------
// Level 2 Estimation — Selective Technical Audit (Crawl &/or PSI)
// ---------------------------------------------------------------------------

export type AuditToolKind = "CRAWL" | "PERFORMANCE";

export interface AuditCostInput {
  /** Number of eligible leads to audit. */
  leadCount: number;
  /** Tools selected for this audit (defaults to both CRAWL and PERFORMANCE). */
  tools?: AuditToolKind[];
  /** Explicit per-tool lead counts (used when retryFailedOnly filters out completed tools). */
  crawlCount?: number;
  psiCount?: number;
  /** Optional number of AI briefs to generate alongside the audit (0 if none). */
  aiBriefCount?: number;
}

export interface AuditCostResult {
  /** Total estimated credits for the technical audit (+ optional briefs). */
  totalCredits: number;
  breakdown: {
    leadCount: number;
    crawlRuns: number;
    crawlCredits: number;
    psiRuns: number;
    psiCredits: number;
    aiBriefCount: number;
    aiBriefCredits: number;
    /** Effective cost per lead when all selected tools run on every lead. */
    creditsPerLead: number;
  };
}

/**
 * Estimates credit cost for Level 2 (Selective Technical Audit).
 * Fixed rates: CRAWL = 1 credit/lead, PERFORMANCE (PSI) = 2 credits/lead, optional BRIEF = 5 credits/lead.
 */
export function estimateAuditCost(input: AuditCostInput): AuditCostResult {
  const tools = input.tools ?? ["CRAWL", "PERFORMANCE"];
  const crawlRuns = input.crawlCount ?? (tools.includes("CRAWL") ? input.leadCount : 0);
  const psiRuns = input.psiCount ?? (tools.includes("PERFORMANCE") ? input.leadCount : 0);
  const aiBriefCount = input.aiBriefCount ?? 0;

  const crawlCredits = crawlRuns * CREDIT_RATES.CRAWL;
  const psiCredits = psiRuns * CREDIT_RATES.LIGHTHOUSE_RUN;
  const aiBriefCredits = aiBriefCount * CREDIT_RATES.BRIEF;

  const creditsPerLead =
    (tools.includes("CRAWL") ? CREDIT_RATES.CRAWL : 0) +
    (tools.includes("PERFORMANCE") ? CREDIT_RATES.LIGHTHOUSE_RUN : 0);

  return {
    totalCredits: crawlCredits + psiCredits + aiBriefCredits,
    breakdown: {
      leadCount: input.leadCount,
      crawlRuns,
      crawlCredits,
      psiRuns,
      psiCredits,
      aiBriefCount,
      aiBriefCredits,
      creditsPerLead,
    },
  };
}

// ---------------------------------------------------------------------------
// Stage 2 / Level 3 Estimation — AI Brief Generation
// ---------------------------------------------------------------------------

export interface Stage2CostInput {
  /** Number of eligible leads that will receive a brief. */
  eligibleLeadCount: number;
}

export interface Stage2CostResult {
  /** Total estimated credits for the brief-generation batch. */
  totalCredits: number;
  /** Number of briefs that will be generated. */
  eligibleLeadCount: number;
  /** Credits per single brief (= CREDIT_RATES.BRIEF). */
  creditsPerBrief: number;
}

/**
 * Estimates the total credit cost for a Stage 2 / Level 3 brief-generation batch.
 *
 * Formula: eligibleLeadCount × CREDIT_RATES.BRIEF
 */
export function estimateStage2Cost(input: Stage2CostInput): Stage2CostResult {
  const { eligibleLeadCount } = input;
  return {
    totalCredits: eligibleLeadCount * CREDIT_RATES.BRIEF,
    eligibleLeadCount,
    creditsPerBrief: CREDIT_RATES.BRIEF,
  };
}

/** Alias for Level 3 brief estimation. */
export const estimateBriefCost = estimateStage2Cost;

// ---------------------------------------------------------------------------
// Pre-flight Status — Checks sufficiency before committing
// ---------------------------------------------------------------------------

export interface PreflightInput {
  /** Credits this operation will consume. */
  estimatedCredits: number;
  /** Credits currently available in the wallet. */
  availableCredits: number;
  /** Outstanding uncovered credits from NEEDS_RECONCILIATION reservations (default 0). */
  uncoveredCredits?: number;
}

export interface PreflightStatus {
  /** Credits the operation requires. */
  estimatedCredits: number;
  /** Credits currently available. */
  availableCredits: number;
  /** Credits remaining after the operation (may be negative if insufficient). */
  remainingAfter: number;
  /** Positive shortfall when insufficient, 0 otherwise. */
  shortfall: number;
  /** `true` when the wallet has enough credits to proceed. */
  sufficient: boolean;
  /** `true` when there are unresolved NEEDS_RECONCILIATION reservations. */
  needsReconciliation: boolean;
}

/**
 * Computes a pre-flight sufficiency check for a billing operation.
 *
 * Rules:
 * - If `uncoveredCredits > 0`, the operation is insufficient regardless of balance
 *   (the user must purchase credits to clear the reconciliation backlog first).
 * - Otherwise, `sufficient = availableCredits >= estimatedCredits`.
 */
export function computePreflightStatus(input: PreflightInput): PreflightStatus {
  const { estimatedCredits, availableCredits, uncoveredCredits = 0 } = input;
  const needsReconciliation = uncoveredCredits > 0;
  const remainingAfter = availableCredits - estimatedCredits;
  const shortfall = needsReconciliation
    ? Math.max(uncoveredCredits, estimatedCredits - availableCredits, 0)
    : Math.max(estimatedCredits - availableCredits, 0);
  const sufficient = !needsReconciliation && availableCredits >= estimatedCredits;

  return {
    estimatedCredits,
    availableCredits,
    remainingAfter,
    shortfall,
    sufficient,
    needsReconciliation,
  };
}
