import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { CreateCampaignInput } from "@/features/campaigns/domain/campaign"
import { isActiveRun } from "@/features/campaigns/domain/campaign"
import { billingBalanceKey, billingLedgerKey } from "@/features/billing/application/useBilling"
import {
  bulkUpdateLeads,
  cancelCampaign,
  createCampaign,
  createTag,
  deleteTag,
  downloadCampaignCsv,
  generateAiBriefs,
  generateBulkBriefs,
  generateLeadBrief,
  getCampaign,
  getCreditBalance,
  getCreditLedger,
  listAuditBatches,
  listCampaigns,
  listCreditPacks,
  listTags,
  refillCredits,
  runCampaign,
  runSelectiveAudit,
  updateLead,
  type BulkLeadsPayload,
  type GenerateBriefsPayload,
  type SelectiveAuditPayload,
  type UpdateLeadPayload,
} from "@/features/campaigns/infrastructure/campaignApi"

function listKey(organizationId: string) {
  return ["campaigns", organizationId] as const
}

function detailKey(organizationId: string, campaignId: string) {
  return ["campaign", organizationId, campaignId] as const
}

function tagsKey(organizationId: string) {
  return ["tags", organizationId] as const
}

export function useCampaignList(organizationId: string) {
  return useQuery({
    queryKey: listKey(organizationId),
    queryFn: () => listCampaigns(organizationId),
  })
}

export function useCampaign(organizationId: string, campaignId: string) {
  return useQuery({
    queryKey: detailKey(organizationId, campaignId),
    queryFn: () => getCampaign(organizationId, campaignId),
    enabled: organizationId.length > 0 && campaignId.length > 0,
    refetchInterval: (query) => {
      const data = query.state.data
      if (!data) return false
      if (isActiveRun(data.status)) return 2000
      const hasInFlightLeads = data.leads.some(
        (l) =>
          l.auditStatus === "PENDING" ||
          l.auditStatus === "QUEUED" ||
          l.auditStatus === "RUNNING" ||
          l.aiStatus === "PENDING" ||
          l.aiStatus === "QUEUED",
      )
      return hasInFlightLeads ? 2000 : false
    },
  })
}

export function useCreateCampaign(organizationId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateCampaignInput) => createCampaign(organizationId, input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: listKey(organizationId) })
    },
  })
}

export function useRunCampaign(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => runCampaign(organizationId, campaignId),
    onSuccess: async (campaign) => {
      queryClient.setQueryData(detailKey(organizationId, campaignId), campaign)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: listKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingBalanceKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingLedgerKey(organizationId) }),
      ])
    },
  })
}

export function useCancelCampaign(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => cancelCampaign(organizationId, campaignId),
    onSuccess: async (campaign) => {
      queryClient.setQueryData(detailKey(organizationId, campaignId), campaign)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: listKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingBalanceKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingLedgerKey(organizationId) }),
      ])
    },
  })
}

// ---------------------------------------------------------------------------
// Prospect Workspace Hooks
// ---------------------------------------------------------------------------

export function useUpdateLead(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ leadId, payload }: { leadId: string; payload: UpdateLeadPayload }) =>
      updateLead(organizationId, campaignId, leadId, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: detailKey(organizationId, campaignId) })
    },
  })
}

export function useBulkUpdateLeads(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (payload: BulkLeadsPayload) => bulkUpdateLeads(organizationId, campaignId, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: detailKey(organizationId, campaignId) })
    },
  })
}

export function useTags(organizationId: string) {
  return useQuery({
    queryKey: tagsKey(organizationId),
    queryFn: () => listTags(organizationId),
    enabled: organizationId.length > 0,
  })
}

export function useCreateTag(organizationId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => createTag(organizationId, name),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: tagsKey(organizationId) })
    },
  })
}

export function useDeleteTag(organizationId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (tagId: string) => deleteTag(organizationId, tagId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: tagsKey(organizationId) })
    },
  })
}

export function useDownloadCsv(organizationId: string, campaignId: string) {
  return useMutation({
    mutationFn: (args?: string[] | { leadIds?: string[]; reportType?: "audit" | "briefs" | "full" }) => {
      if (Array.isArray(args)) {
        return downloadCampaignCsv(organizationId, campaignId, args)
      }
      return downloadCampaignCsv(organizationId, campaignId, args?.leadIds, args?.reportType)
    },
  })
}

export function useGenerateLeadBrief(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ leadId }: { leadId: string }) =>
      generateLeadBrief(organizationId, campaignId, leadId),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: detailKey(organizationId, campaignId) }),
        queryClient.invalidateQueries({ queryKey: billingBalanceKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingLedgerKey(organizationId) }),
      ])
    },
  })
}

export function useGenerateBulkBriefs(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (leadIds: string[]) => generateBulkBriefs(organizationId, campaignId, leadIds),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: detailKey(organizationId, campaignId) }),
        queryClient.invalidateQueries({ queryKey: billingBalanceKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingLedgerKey(organizationId) }),
      ])
    },
  })
}

export function useSelectiveAudit(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (payload: SelectiveAuditPayload) => runSelectiveAudit(organizationId, campaignId, payload),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: detailKey(organizationId, campaignId) }),
        queryClient.invalidateQueries({ queryKey: ["audit-batches", organizationId, campaignId] }),
        queryClient.invalidateQueries({ queryKey: billingBalanceKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingLedgerKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: ["credit-balance", organizationId] }),
      ])
    },
  })
}

export function useGenerateBriefs(organizationId: string, campaignId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (payload: GenerateBriefsPayload) => generateAiBriefs(organizationId, campaignId, payload),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: detailKey(organizationId, campaignId) }),
        queryClient.invalidateQueries({ queryKey: ["audit-batches", organizationId, campaignId] }),
        queryClient.invalidateQueries({ queryKey: billingBalanceKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: billingLedgerKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: ["credit-balance", organizationId] }),
      ])
    },
  })
}

export function useAuditBatches(organizationId: string, campaignId: string) {
  return useQuery({
    queryKey: ["audit-batches", organizationId, campaignId],
    queryFn: () => listAuditBatches(organizationId, campaignId),
    enabled: organizationId.length > 0 && campaignId.length > 0,
    refetchInterval: (query) => {
      const batches = query.state.data
      if (!batches) return false
      const hasActive = batches.some((b) => b.status === "PROCESSING" || b.status === "PENDING")
      return hasActive ? 2000 : false
    },
  })
}

export function useCreditBalance(organizationId: string) {
  return useQuery({
    queryKey: ["credit-balance", organizationId],
    queryFn: () => getCreditBalance(organizationId),
    enabled: organizationId.length > 0,
    refetchInterval: 5000,
  })
}

export function useCreditPacks(organizationId: string) {
  return useQuery({
    queryKey: ["credit-packs", organizationId],
    queryFn: () => listCreditPacks(organizationId),
    enabled: organizationId.length > 0,
  })
}

export function useRefillCredits(organizationId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (packId: string) => refillCredits(organizationId, packId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["credit-balance", organizationId] })
      await queryClient.invalidateQueries({ queryKey: ["credit-ledger", organizationId] })
    },
  })
}

export function useCreditLedger(organizationId: string, limit = 50) {
  return useQuery({
    queryKey: ["credit-ledger", organizationId, limit],
    queryFn: () => getCreditLedger(organizationId, limit),
    enabled: organizationId.length > 0,
  })
}
