import { useState } from "react"
import { CREDIT_RATES, DEFAULT_CRAWL_MAX_PAGES } from "@rove/billing-shared"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rove/ui/components/card"
import { Skeleton } from "@rove/ui/components/skeleton"
import { PageHeader } from "@/shared/ui/PageHeader"
import { useAuth } from "@/features/auth/application/useAuth"
import {
  useBillingBalance,
  useBillingLedger,
  useBillingPacks,
  useEstimateStage1,
} from "@/features/billing/application/useBilling"
import { CreditBalanceCard } from "@/features/billing/presentation/CreditBalanceCard"
import { CreditPackList } from "@/features/billing/presentation/CreditPackList"
import { LedgerHistoryTable } from "@/features/billing/presentation/LedgerHistoryTable"

const LEDGER_PAGE_SIZE = 20

export function BillingPage() {
  const { me, isLoading: authLoading } = useAuth()
  const organizationId = me?.organization?.id ?? ""
  const [offset, setOffset] = useState(0)

  const balanceQuery = useBillingBalance(organizationId)
  const packsQuery = useBillingPacks(organizationId)
  const ledgerQuery = useBillingLedger(organizationId, { limit: LEDGER_PAGE_SIZE, offset })
  const stage1ProbeQuery = useEstimateStage1(organizationId, 1, organizationId.length > 0)

  if (authLoading) {
    return <Skeleton className="h-48 w-full" />
  }

  if (!organizationId) {
    return (
      <p className="text-sm text-muted-foreground">
        Select or create an agency workspace to view billing and credits.
      </p>
    )
  }

  return (
    <div className="space-y-8">
      <PageHeader
        title="Billing & Credits"
        description="Monitor your workspace credit balance, monthly discovery limits, and transaction ledger."
      />

      <CreditBalanceCard
        balance={balanceQuery.data}
        quota={stage1ProbeQuery.data?.quota}
        needsReconciliation={stage1ProbeQuery.data?.preflight.needsReconciliation}
        isLoading={balanceQuery.isPending}
        error={balanceQuery.error}
      />

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold">Credit Usage Rates</CardTitle>
          <CardDescription className="text-xs">
            Credits are reserved up front based on worst-case estimates and settled on actual completed work. Unused credits are refunded automatically.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 text-sm sm:grid-cols-4">
            <RateItem
              label="Google Maps Lookup"
              credits={CREDIT_RATES.MAPS_RECORD}
              unit="per business"
            />
            <RateItem
              label="Website Crawl"
              credits={CREDIT_RATES.WEBSITE_PAGE}
              unit={`per page (up to ${DEFAULT_CRAWL_MAX_PAGES}/lead)`}
            />
            <RateItem
              label="PageSpeed Audit"
              credits={CREDIT_RATES.LIGHTHOUSE_RUN}
              unit="per Lighthouse run"
            />
            <RateItem
              label="AI Opportunity Brief"
              credits={CREDIT_RATES.BRIEF}
              unit="per brief generated"
            />
          </div>
        </CardContent>
      </Card>

      <CreditPackList
        packs={packsQuery.data}
        isLoading={packsQuery.isPending}
        error={packsQuery.error}
      />

      <LedgerHistoryTable
        ledger={ledgerQuery.data}
        isLoading={ledgerQuery.isPending}
        isFetching={ledgerQuery.isFetching}
        error={ledgerQuery.error}
        limit={LEDGER_PAGE_SIZE}
        offset={offset}
        onPageChange={setOffset}
      />
    </div>
  )
}

function RateItem({ label, credits, unit }: { label: string; credits: number; unit: string }) {
  return (
    <div className="rounded-lg border bg-muted/30 p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-base font-semibold tabular-nums">
        {credits} {credits === 1 ? "credit" : "credits"}
      </p>
      <p className="text-[11px] text-muted-foreground">{unit}</p>
    </div>
  )
}
