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
  /** 1 credit per website page crawled (HTML text extraction). */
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
// Stage 2 Estimation — AI Brief Generation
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
 * Estimates the total credit cost for a Stage 2 brief-generation batch.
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
