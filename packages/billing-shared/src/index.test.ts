import { describe, it, expect } from "vitest";
import {
  CREDIT_RATES,
  DEFAULT_CRAWL_MAX_PAGES,
  estimateStage1Cost,
  estimateStage2Cost,
  computePreflightStatus,
} from "./index";

// ---------------------------------------------------------------------------
// Stage 1 Estimation
// ---------------------------------------------------------------------------

describe("estimateStage1Cost", () => {
  it("uses default maxPages when not specified", () => {
    const result = estimateStage1Cost({ maxLeads: 10 });
    expect(result.breakdown.maxPagesPerLead).toBe(DEFAULT_CRAWL_MAX_PAGES);
    // 10 * (1 + 8 + 2) = 110
    expect(result.totalCredits).toBe(110);
  });

  it("honours explicit maxPages", () => {
    const result = estimateStage1Cost({ maxLeads: 5, maxPages: 3 });
    // 5 * (1 + 3 + 2) = 30
    expect(result.totalCredits).toBe(30);
    expect(result.breakdown.maxPagesPerLead).toBe(3);
    expect(result.breakdown.mapsRecords).toBe(5);
    expect(result.breakdown.websitePages).toBe(15);
    expect(result.breakdown.psiRuns).toBe(5);
  });

  it("returns correct individual credit amounts", () => {
    const result = estimateStage1Cost({ maxLeads: 1, maxPages: 1 });
    expect(result.breakdown.mapsCredits).toBe(CREDIT_RATES.MAPS_RECORD);
    expect(result.breakdown.crawlCredits).toBe(CREDIT_RATES.WEBSITE_PAGE);
    expect(result.breakdown.psiCredits).toBe(CREDIT_RATES.LIGHTHOUSE_RUN);
    expect(result.totalCredits).toBe(
      CREDIT_RATES.MAPS_RECORD + CREDIT_RATES.WEBSITE_PAGE + CREDIT_RATES.LIGHTHOUSE_RUN,
    );
  });

  it("matches the inline formula from campaign.service.ts", () => {
    // campaign.service.ts uses: maxLeads * (1 + effectiveMaxPages + 2)
    const maxLeads = 20;
    const maxPages = DEFAULT_CRAWL_MAX_PAGES;
    const inlineResult = maxLeads * (1 + maxPages + 2);
    const result = estimateStage1Cost({ maxLeads });
    expect(result.totalCredits).toBe(inlineResult);
  });
});

// ---------------------------------------------------------------------------
// Stage 2 Estimation
// ---------------------------------------------------------------------------

describe("estimateStage2Cost", () => {
  it("computes total credits from eligible lead count", () => {
    const result = estimateStage2Cost({ eligibleLeadCount: 7 });
    expect(result.totalCredits).toBe(7 * CREDIT_RATES.BRIEF);
    expect(result.eligibleLeadCount).toBe(7);
    expect(result.creditsPerBrief).toBe(CREDIT_RATES.BRIEF);
  });

  it("returns zero when no eligible leads", () => {
    const result = estimateStage2Cost({ eligibleLeadCount: 0 });
    expect(result.totalCredits).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Pre-flight Status
// ---------------------------------------------------------------------------

describe("computePreflightStatus", () => {
  it("reports sufficient when balance covers estimate", () => {
    const status = computePreflightStatus({
      estimatedCredits: 50,
      availableCredits: 100,
    });
    expect(status.sufficient).toBe(true);
    expect(status.shortfall).toBe(0);
    expect(status.remainingAfter).toBe(50);
    expect(status.needsReconciliation).toBe(false);
  });

  it("reports insufficient with correct shortfall", () => {
    const status = computePreflightStatus({
      estimatedCredits: 150,
      availableCredits: 100,
    });
    expect(status.sufficient).toBe(false);
    expect(status.shortfall).toBe(50);
    expect(status.remainingAfter).toBe(-50);
  });

  it("reports insufficient when needs reconciliation regardless of balance", () => {
    const status = computePreflightStatus({
      estimatedCredits: 10,
      availableCredits: 1000,
      uncoveredCredits: 20,
    });
    expect(status.sufficient).toBe(false);
    expect(status.needsReconciliation).toBe(true);
    // shortfall should be at least uncoveredCredits
    expect(status.shortfall).toBe(20);
  });

  it("shortfall favours larger of uncovered and balance deficit", () => {
    const status = computePreflightStatus({
      estimatedCredits: 200,
      availableCredits: 50,
      uncoveredCredits: 10,
    });
    expect(status.sufficient).toBe(false);
    expect(status.shortfall).toBe(150); // 200 - 50 > 10
  });

  it("exact balance is sufficient", () => {
    const status = computePreflightStatus({
      estimatedCredits: 100,
      availableCredits: 100,
    });
    expect(status.sufficient).toBe(true);
    expect(status.shortfall).toBe(0);
    expect(status.remainingAfter).toBe(0);
  });
});
