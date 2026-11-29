import { useState } from "react"
import { Link } from "react-router-dom"
import { AlertTriangle, Coins, Gauge, Sparkles } from "lucide-react"
import { Button } from "@rove/ui/components/button"
import { Badge } from "@rove/ui/components/badge"
import { Skeleton } from "@rove/ui/components/skeleton"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rove/ui/components/dialog"
import { getErrorMessage } from "@/features/auth/domain/auth-error"
import { useEstimateStage1, useEstimateStage2 } from "@/features/billing/application/useBilling"

export type PreflightModalTarget =
  | {
      mode: "stage1"
      campaignId: string
      campaignName?: string
      maxLeads: number
    }
  | {
      mode: "stage2"
      campaignId: string
      leadIds: string[]
      force?: boolean
    }

export function PreflightConfirmModal({
  organizationId,
  target,
  open,
  onOpenChange,
  onConfirm,
  isSubmitting,
}: {
  organizationId: string
  target: PreflightModalTarget | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => Promise<void>
  isSubmitting?: boolean
}) {
  const [submitError, setSubmitError] = useState<string | null>(null)

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setSubmitError(null)
    }
    onOpenChange(nextOpen)
  }

  const isStage1 = target?.mode === "stage1"
  const isStage2 = target?.mode === "stage2"

  const stage1Query = useEstimateStage1(
    organizationId,
    isStage1 ? target.maxLeads : 0,
    open && isStage1,
  )

  const stage2Query = useEstimateStage2(
    organizationId,
    isStage2
      ? { campaignId: target.campaignId, leadIds: target.leadIds, force: target.force }
      : { campaignId: "", leadIds: [] },
    open && isStage2,
  )

  const activeQuery = isStage1 ? stage1Query : stage2Query
  const preflight = activeQuery.data?.preflight
  const stage1Data = stage1Query.data
  const stage2Data = stage2Query.data

  const quotaBlocked = Boolean(isStage1 && stage1Data && !stage1Data.quota.sufficient)
  const noEligibleBriefs = Boolean(
    isStage2 && stage2Data && stage2Data.estimation.eligibleLeadCount === 0,
  )
  const creditsBlocked = Boolean(preflight && !preflight.sufficient)

  const canConfirm =
    !activeQuery.isPending &&
    !activeQuery.isError &&
    Boolean(preflight?.sufficient) &&
    !quotaBlocked &&
    !noEligibleBriefs &&
    !isSubmitting

  const handleConfirm = async () => {
    setSubmitError(null)
    try {
      await onConfirm()
      onOpenChange(false)
    } catch (err) {
      setSubmitError(getErrorMessage(err))
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isStage1 ? <Gauge className="size-4 text-primary" /> : <Sparkles className="size-4 text-primary" />}
            {isStage1 ? "Confirm Campaign Launch" : "Confirm AI Brief Generation"}
          </DialogTitle>
          <DialogDescription>
            {isStage1
              ? `Review the estimated credit reservation for "${target?.campaignName ?? "this run"}" (up to ${target?.maxLeads ?? 0} leads).`
              : `Review credits required to generate AI opportunity briefs for ${isStage2 ? target.leadIds.length : 0} selected ${isStage2 && target.leadIds.length === 1 ? "lead" : "leads"}.`}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-1">
          {activeQuery.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : activeQuery.isError ? (
            <p className="text-sm text-destructive">{getErrorMessage(activeQuery.error)}</p>
          ) : activeQuery.data ? (
            <>
              {/* Cost breakdown */}
              {isStage1 && stage1Data ? (
                <div className="rounded-lg border bg-muted/30 p-3.5 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-foreground">Stage 1 Worst-Case Breakdown</span>
                    <Badge variant="outline">Unused refunded</Badge>
                  </div>
                  <div className="space-y-1 text-muted-foreground">
                    <Row
                      label={`Maps discovery (${stage1Data.estimation.breakdown.mapsRecords} leads × 1)`}
                      value={`${stage1Data.estimation.breakdown.mapsCredits} cr`}
                    />
                    <Row
                      label={`Website crawl (up to ${stage1Data.estimation.breakdown.websitePages} pages × 1)`}
                      value={`${stage1Data.estimation.breakdown.crawlCredits} cr`}
                    />
                    <Row
                      label={`PageSpeed audits (${stage1Data.estimation.breakdown.psiRuns} runs × 2)`}
                      value={`${stage1Data.estimation.breakdown.psiCredits} cr`}
                    />
                  </div>
                  <div className="flex items-center justify-between border-t pt-2 text-sm font-semibold text-foreground">
                    <span>Maximum Reservation</span>
                    <span className="tabular-nums">{stage1Data.estimation.totalCredits.toLocaleString()} credits</span>
                  </div>
                </div>
              ) : null}

              {isStage2 && stage2Data ? (
                <div className="rounded-lg border bg-muted/30 p-3.5 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-foreground">Stage 2 Brief Estimation</span>
                    <Badge variant="outline">{stage2Data.estimation.creditsPerBrief} cr / brief</Badge>
                  </div>
                  <div className="space-y-1 text-muted-foreground">
                    <Row
                      label="Eligible leads (audited, no brief yet)"
                      value={String(stage2Data.estimation.eligibleLeadCount)}
                    />
                    {isStage2 && target.leadIds.length > stage2Data.estimation.eligibleLeadCount ? (
                      <Row
                        label="Skipped (already completed or audit pending)"
                        value={String(target.leadIds.length - stage2Data.estimation.eligibleLeadCount)}
                      />
                    ) : null}
                  </div>
                  <div className="flex items-center justify-between border-t pt-2 text-sm font-semibold text-foreground">
                    <span>Estimated Reservation</span>
                    <span className="tabular-nums">{stage2Data.estimation.totalCredits.toLocaleString()} credits</span>
                  </div>
                </div>
              ) : null}

              {/* Wallet check */}
              {preflight ? (
                <div className="rounded-lg border p-3.5 text-xs space-y-1.5">
                  <div className="flex items-center gap-1.5 font-semibold text-foreground mb-1">
                    <Coins className="size-3.5 text-primary" />
                    Workspace Credit Check
                  </div>
                  <Row
                    label="Available balance"
                    value={`${preflight.availableCredits.toLocaleString()} credits`}
                  />
                  <Row
                    label="Credits to reserve"
                    value={`−${preflight.estimatedCredits.toLocaleString()} credits`}
                  />
                  <div className="flex items-center justify-between border-t pt-1.5 font-semibold">
                    <span>Balance after reserve</span>
                    <span
                      className={
                        preflight.remainingAfter < 0
                          ? "tabular-nums text-destructive"
                          : "tabular-nums text-emerald-600 dark:text-emerald-400"
                      }
                    >
                      {preflight.remainingAfter.toLocaleString()} credits
                    </span>
                  </div>
                </div>
              ) : null}

              {/* Stage 1 Monthly Quota check */}
              {isStage1 && stage1Data ? (
                <div className="rounded-lg border p-3 text-xs space-y-1">
                  <div className="flex items-center justify-between font-medium">
                    <span className="text-muted-foreground">Monthly Maps Discovery Quota</span>
                    <span
                      className={
                        stage1Data.quota.sufficient
                          ? "tabular-nums text-foreground"
                          : "tabular-nums font-semibold text-destructive"
                      }
                    >
                      {stage1Data.quota.used.toLocaleString()} + {stage1Data.quota.requested} /{" "}
                      {stage1Data.quota.limit.toLocaleString()}
                    </span>
                  </div>
                </div>
              ) : null}

              {/* Blocking warnings */}
              {preflight?.needsReconciliation ? (
                <BlockingAlert
                  title="Reconciliation required before launching"
                  message={`You have ${preflight.shortfall.toLocaleString()} uncovered credits from an earlier run. Top up credits in Billing to unlock new reservations.`}
                  showBillingLink
                  onNavigate={() => onOpenChange(false)}
                />
              ) : creditsBlocked && preflight ? (
                <BlockingAlert
                  title="Insufficient credit balance"
                  message={`You need ${preflight.shortfall.toLocaleString()} more credits to start this operation.`}
                  showBillingLink
                  onNavigate={() => onOpenChange(false)}
                />
              ) : quotaBlocked && stage1Data ? (
                <BlockingAlert
                  title="Monthly Maps ceiling exceeded"
                  message={`This run requests ${stage1Data.quota.requested} leads, but only ${stage1Data.quota.remaining} remain in this month's ${stage1Data.quota.limit.toLocaleString()} Maps record ceiling.`}
                />
              ) : noEligibleBriefs ? (
                <BlockingAlert
                  title="No eligible leads selected"
                  message="Selected leads must have a completed website audit and no existing brief."
                />
              ) : null}

              {submitError ? <p className="text-sm text-destructive">{submitError}</p> : null}
            </>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button onClick={handleConfirm} disabled={!canConfirm}>
            {isSubmitting
              ? "Reserving…"
              : `Confirm & Reserve (${preflight?.estimatedCredits.toLocaleString() ?? "…"} cr)`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums text-foreground">{value}</span>
    </div>
  )
}

function BlockingAlert({
  title,
  message,
  showBillingLink,
  onNavigate,
}: {
  title: string
  message: string
  showBillingLink?: boolean
  onNavigate?: () => void
}) {
  return (
    <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive space-y-2">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <div className="space-y-0.5">
          <p className="font-semibold">{title}</p>
          <p className="opacity-90 leading-relaxed">{message}</p>
        </div>
      </div>
      {showBillingLink ? (
        <div>
          <Button asChild size="sm" variant="destructive" className="h-7 text-xs" onClick={onNavigate}>
            <Link to="/billing">Go to Billing &amp; Credits</Link>
          </Button>
        </div>
      ) : null}
    </div>
  )
}
