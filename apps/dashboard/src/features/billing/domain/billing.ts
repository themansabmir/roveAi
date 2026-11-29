import type {
  AuditCostResult,
  DiscoveryCostResult,
  PreflightStatus,
  Stage1CostResult,
  Stage2CostResult,
} from "@rove/billing-shared"

export type CreditTxKind =
  | "GRANT"
  | "PURCHASE"
  | "RESERVE"
  | "COMMIT"
  | "RELEASE"
  | "REFUND"
  | "ADJUST"

export interface CreditBalance {
  balance: number
  reserved: number
  lifetimeGranted: number
}

export interface CreditPack {
  id: string
  code: string
  name: string
  credits: number
  priceCents: number
  currency: string
  sortOrder: number
}

export interface CreditLedgerItem {
  id: string
  organizationId: string
  kind: CreditTxKind
  amount: number
  balanceAfter: number
  reservationId: string | null
  usageEventId: string | null
  paymentId: string | null
  reason: string
  createdAt: string
}

export interface PaginatedLedger {
  items: CreditLedgerItem[]
  total: number
  limit: number
  offset: number
}

export interface DiscoveryQuotaStatus {
  limit: number
  used: number
  remaining: number
  requested: number
  sufficient: boolean
}

export interface Stage1EstimationResponse {
  estimation: Stage1CostResult
  preflight: PreflightStatus
  quota: DiscoveryQuotaStatus
}

export interface Stage2EstimationResponse {
  estimation: Stage2CostResult
  preflight: PreflightStatus
}

export interface DiscoveryEstimationResponse {
  estimation: DiscoveryCostResult
  preflight: PreflightStatus
  quota: DiscoveryQuotaStatus
}

export interface AuditEstimationResponse {
  estimation: AuditCostResult
  preflight: PreflightStatus
}

export function formatPackPrice(priceCents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: priceCents % 100 === 0 ? 0 : 2,
  }).format(priceCents / 100)
}

export function formatUnitCost(priceCents: number, credits: number, currency: string): string {
  if (credits <= 0) return "—"
  const centsPerCredit = priceCents / credits
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  }).format(centsPerCredit / 100)
}

export function txKindLabel(kind: CreditTxKind): string {
  switch (kind) {
    case "GRANT":
      return "Grant"
    case "PURCHASE":
      return "Purchase"
    case "RESERVE":
      return "Reserved"
    case "COMMIT":
      return "Charged"
    case "RELEASE":
      return "Released"
    case "REFUND":
      return "Refund"
    case "ADJUST":
      return "Reconciled"
  }
}

export function txKindTone(kind: CreditTxKind): "success" | "primary" | "warning" | "danger" | "neutral" {
  switch (kind) {
    case "GRANT":
    case "PURCHASE":
    case "REFUND":
      return "success"
    case "RESERVE":
      return "primary"
    case "RELEASE":
      return "neutral"
    case "COMMIT":
      return "warning"
    case "ADJUST":
      return "danger"
  }
}
