import { axiosInstance } from "@/shared/api/axiosInstance"
import type {
  AuditEstimationResponse,
  CreditBalance,
  CreditPack,
  DiscoveryEstimationResponse,
  PaginatedLedger,
  Stage1EstimationResponse,
  Stage2EstimationResponse,
} from "@/features/billing/domain/billing"

function billingPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/billing`
}

interface ApiEnvelope<T> {
  data: T
}

export async function getBillingBalance(organizationId: string): Promise<CreditBalance> {
  const response = await axiosInstance.get<ApiEnvelope<CreditBalance>>(
    `${billingPath(organizationId)}/balance`,
  )
  return response.data.data
}

export async function listBillingPacks(organizationId: string): Promise<CreditPack[]> {
  const response = await axiosInstance.get<ApiEnvelope<CreditPack[]>>(
    `${billingPath(organizationId)}/packs`,
  )
  return response.data.data
}

export async function getBillingLedger(
  organizationId: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<PaginatedLedger> {
  const params = new URLSearchParams()
  if (opts.limit != null) params.set("limit", String(opts.limit))
  if (opts.offset != null) params.set("offset", String(opts.offset))
  const query = params.toString() ? `?${params.toString()}` : ""
  const response = await axiosInstance.get<ApiEnvelope<PaginatedLedger>>(
    `${billingPath(organizationId)}/ledger${query}`,
  )
  return response.data.data
}

export async function estimateStage1(
  organizationId: string,
  maxLeads: number,
): Promise<Stage1EstimationResponse> {
  const response = await axiosInstance.post<ApiEnvelope<Stage1EstimationResponse>>(
    `${billingPath(organizationId)}/estimate/stage1`,
    { maxLeads },
  )
  return response.data.data
}

export async function estimateStage2(
  organizationId: string,
  input: { campaignId: string; leadIds: string[]; force?: boolean },
): Promise<Stage2EstimationResponse> {
  const response = await axiosInstance.post<ApiEnvelope<Stage2EstimationResponse>>(
    `${billingPath(organizationId)}/estimate/stage2`,
    input,
  )
  return response.data.data
}

export async function estimateDiscovery(
  organizationId: string,
  maxLeads: number,
): Promise<DiscoveryEstimationResponse> {
  const response = await axiosInstance.post<ApiEnvelope<DiscoveryEstimationResponse>>(
    `${billingPath(organizationId)}/estimate/discovery`,
    { maxLeads },
  )
  return response.data.data
}

export async function estimateAudit(
  organizationId: string,
  input: {
    campaignId: string
    leadIds: string[]
    tools?: ("CRAWL" | "PERFORMANCE")[]
    retryFailedOnly?: boolean
    generateAiBrief?: boolean
    topNBriefsCount?: number
  },
): Promise<AuditEstimationResponse> {
  const response = await axiosInstance.post<ApiEnvelope<AuditEstimationResponse>>(
    `${billingPath(organizationId)}/estimate/audit`,
    input,
  )
  return response.data.data
}
