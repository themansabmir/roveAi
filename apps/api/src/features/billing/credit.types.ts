import { CreditReservationItemStatus, CreditTxKind, ReservationStatus } from "@prisma/client";
import { BadRequestError } from "@core/errors";

// Re-export shared billing constants and estimation functions
// so API consumers import from one place.
export {
  CREDIT_RATES,
  DEFAULT_CRAWL_MAX_PAGES,
  estimateStage1Cost,
  estimateStage2Cost,
  computePreflightStatus,
} from "@rove/billing-shared";
export type {
  Stage1CostInput,
  Stage1CostResult,
  Stage2CostInput,
  Stage2CostResult,
  PreflightInput,
  PreflightStatus,
} from "@rove/billing-shared";

export interface CreditAccountView {
  id: string;
  organizationId: string;
  balance: number;
  reserved: number;
  lifetimeGranted: number;
  updatedAt: Date;
}

export interface CreditReservationView {
  id: string;
  organizationId: string;
  campaignId: string | null;
  jobId: string | null;
  runId: string | null;
  batchId: string | null;
  idempotencyKey: string;
  estimated: number;
  captured: number;
  uncovered: number;
  status: ReservationStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreditLedgerView {
  id: string;
  organizationId: string;
  kind: CreditTxKind;
  amount: number;
  balanceAfter: number;
  reservationId: string | null;
  usageEventId: string | null;
  paymentId: string | null;
  reason: string;
  createdAt: Date;
}

/** Balance summary returned by the billing API. */
export interface BalanceView {
  balance: number;
  reserved: number;
  lifetimeGranted: number;
}

/** Active credit pack for display. */
export interface CreditPackView {
  id: string;
  code: string;
  name: string;
  credits: number;
  priceCents: number;
  currency: string;
  sortOrder: number;
}

/** Paginated ledger response. */
export interface PaginatedLedgerView {
  items: CreditLedgerView[];
  total: number;
  limit: number;
  offset: number;
}

export interface ReserveCreditInput {
  organizationId: string;
  idempotencyKey: string;
  estimatedCredits: number;
  campaignId?: string;
  jobId?: string;
  runId?: string;
  batchId?: string;
}

export interface CommitCreditInput {
  organizationId: string;
  reservationId: string;
  actualCredits: number;
  reason: string;
  usageEventId?: string;
}

export interface ReleaseCreditInput {
  organizationId: string;
  reservationId: string;
  reason: string;
}

export interface GrantCreditInput {
  organizationId: string;
  amount: number;
  reason: string;
  paymentId?: string;
  isPurchase?: boolean;
}

export interface Stage1SettlementResult {
  reservation: CreditReservationView;
  actualCredits: number;
  breakdown: {
    mapsCount: number;
    crawlPageCount: number;
    psiRunCount: number;
  };
  refundedCredits: number;
  collectedCredits: number;
  uncoveredCredits: number;
  needsReconciliation: boolean;
}

export interface Stage2SettlementResult {
  reservation: CreditReservationView;
  actualCredits: number;
  successfulBriefs: number;
  refundedCredits: number;
}

export function validatePositiveInteger(value: number, fieldName: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new BadRequestError(`${fieldName} must be a positive integer greater than zero.`);
  }
}

export function validateNonNegativeInteger(value: number, fieldName: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new BadRequestError(`${fieldName} must be a non-negative integer.`);
  }
}

// ---------------------------------------------------------------------------
// Phase B — Pre-flight Estimation View Types
// ---------------------------------------------------------------------------

/** Response view for POST /billing/estimate/stage1. */
export interface Stage1EstimationView {
  estimation: {
    totalCredits: number;
    breakdown: {
      mapsRecords: number;
      mapsCredits: number;
      websitePages: number;
      crawlCredits: number;
      psiRuns: number;
      psiCredits: number;
      maxPagesPerLead: number;
    };
  };
  preflight: {
    estimatedCredits: number;
    availableCredits: number;
    remainingAfter: number;
    shortfall: number;
    sufficient: boolean;
    needsReconciliation: boolean;
  };
  quota: {
    limit: number;
    used: number;
    remaining: number;
    requested: number;
    sufficient: boolean;
  };
}

/** Response view for POST /billing/estimate/stage2. */
export interface Stage2EstimationView {
  estimation: {
    totalCredits: number;
    eligibleLeadCount: number;
    creditsPerBrief: number;
  };
  preflight: {
    estimatedCredits: number;
    availableCredits: number;
    remainingAfter: number;
    shortfall: number;
    sufficient: boolean;
    needsReconciliation: boolean;
  };
}

// ---------------------------------------------------------------------------
// Phase D — Individual Lead-Level Stage 2 Settlement Types
// ---------------------------------------------------------------------------

export interface CreditReservationItemView {
  id: string;
  reservationId: string;
  leadId: string;
  jobId: string | null;
  credits: number;
  status: CreditReservationItemStatus;
  settledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateReservationItemInput {
  reservationId: string;
  leadId: string;
  jobId?: string;
  credits: number;
}

export interface Stage2ItemSettlementInput {
  organizationId: string;
  campaignId: string;
  batchId: string;
  leadId: string;
  jobId?: string;
}

export interface Stage2ItemReleaseInput {
  organizationId: string;
  campaignId: string;
  batchId: string;
  leadId: string;
  jobId?: string;
  reason?: string;
}

export interface Stage2ItemSettlementResult {
  item: CreditReservationItemView;
  reservation: CreditReservationView;
  settledCredits: number;
  releasedCredits: number;
  parentFinalized: boolean;
}
