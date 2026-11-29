import { useQuery } from "@tanstack/react-query"
import {
  estimateAudit,
  estimateDiscovery,
  estimateStage1,
  estimateStage2,
  getBillingBalance,
  getBillingLedger,
  listBillingPacks,
} from "@/features/billing/infrastructure/billingApi"

export function billingBalanceKey(organizationId: string) {
  return ["billing", "balance", organizationId] as const
}

export function billingPacksKey(organizationId: string) {
  return ["billing", "packs", organizationId] as const
}

export function billingLedgerKey(organizationId: string, limit?: number, offset?: number) {
  return limit != null && offset != null
    ? (["billing", "ledger", organizationId, limit, offset] as const)
    : (["billing", "ledger", organizationId] as const)
}

export function useBillingBalance(organizationId: string) {
  return useQuery({
    queryKey: billingBalanceKey(organizationId),
    queryFn: () => getBillingBalance(organizationId),
    enabled: organizationId.length > 0,
    refetchInterval: 30_000,
  })
}

export function useBillingPacks(organizationId: string) {
  return useQuery({
    queryKey: billingPacksKey(organizationId),
    queryFn: () => listBillingPacks(organizationId),
    enabled: organizationId.length > 0,
    staleTime: 5 * 60_000,
  })
}

export function useBillingLedger(
  organizationId: string,
  opts: { limit: number; offset: number } = { limit: 20, offset: 0 },
) {
  return useQuery({
    queryKey: billingLedgerKey(organizationId, opts.limit, opts.offset),
    queryFn: () => getBillingLedger(organizationId, opts),
    enabled: organizationId.length > 0,
    placeholderData: (previous) => previous,
  })
}

export function useEstimateStage1(
  organizationId: string,
  maxLeads: number,
  enabled = true,
) {
  return useQuery({
    queryKey: ["billing", "estimate", "stage1", organizationId, maxLeads] as const,
    queryFn: () => estimateStage1(organizationId, maxLeads),
    enabled: enabled && organizationId.length > 0 && maxLeads >= 1,
    staleTime: 0,
    gcTime: 0,
  })
}

export function useEstimateStage2(
  organizationId: string,
  input: { campaignId: string; leadIds: string[]; force?: boolean },
  enabled = true,
) {
  const leadIdsKey = input.leadIds.join(",")
  return useQuery({
    queryKey: [
      "billing",
      "estimate",
      "stage2",
      organizationId,
      input.campaignId,
      leadIdsKey,
      Boolean(input.force),
    ] as const,
    queryFn: () => estimateStage2(organizationId, input),
    enabled:
      enabled &&
      organizationId.length > 0 &&
      input.campaignId.length > 0 &&
      input.leadIds.length > 0,
    staleTime: 0,
    gcTime: 0,
  })
}

export function useEstimateDiscovery(
  organizationId: string,
  maxLeads: number,
  enabled = true,
) {
  return useQuery({
    queryKey: ["billing", "estimate", "discovery", organizationId, maxLeads] as const,
    queryFn: () => estimateDiscovery(organizationId, maxLeads),
    enabled: enabled && organizationId.length > 0 && maxLeads >= 1,
    staleTime: 0,
    gcTime: 0,
  })
}

export function useEstimateAudit(
  organizationId: string,
  input: {
    campaignId: string
    leadIds: string[]
    tools?: ("CRAWL" | "PERFORMANCE")[]
    retryFailedOnly?: boolean
    generateAiBrief?: boolean
    topNBriefsCount?: number
  },
  enabled = true,
) {
  const leadIdsKey = input.leadIds.join(",")
  const toolsKey = (input.tools ?? ["CRAWL", "PERFORMANCE"]).join(",")
  return useQuery({
    queryKey: [
      "billing",
      "estimate",
      "audit",
      organizationId,
      input.campaignId,
      leadIdsKey,
      toolsKey,
      Boolean(input.retryFailedOnly),
      Boolean(input.generateAiBrief),
      input.topNBriefsCount ?? null,
    ] as const,
    queryFn: () => estimateAudit(organizationId, input),
    enabled:
      enabled &&
      organizationId.length > 0 &&
      input.campaignId.length > 0 &&
      input.leadIds.length > 0,
    staleTime: 0,
    gcTime: 0,
  })
}
