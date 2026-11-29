import { AlertTriangle, Coins, Lock, Sparkles, TrendingUp } from "lucide-react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rove/ui/components/card"
import { Badge } from "@rove/ui/components/badge"
import { Skeleton } from "@rove/ui/components/skeleton"
import { getErrorMessage } from "@/features/auth/domain/auth-error"
import type { CreditBalance, DiscoveryQuotaStatus } from "@/features/billing/domain/billing"

export function CreditBalanceCard({
  balance,
  quota,
  needsReconciliation,
  isLoading,
  error,
}: {
  balance?: CreditBalance
  quota?: DiscoveryQuotaStatus
  needsReconciliation?: boolean
  isLoading: boolean
  error?: unknown
}) {
  if (isLoading) {
    return (
      <div className="grid gap-4 sm:grid-cols-3">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    )
  }

  if (error) {
    return (
      <Card className="border-destructive/40">
        <CardContent className="pt-6 text-sm text-destructive">
          {getErrorMessage(error)}
        </CardContent>
      </Card>
    )
  }

  const available = balance?.balance ?? 0
  const reserved = balance?.reserved ?? 0
  const lifetime = balance?.lifetimeGranted ?? 0
  const quotaPct = quota && quota.limit > 0 ? Math.min(100, Math.round((quota.used / quota.limit) * 100)) : 0

  return (
    <div className="space-y-4">
      {needsReconciliation ? (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-semibold">Credit reconciliation required</p>
            <p className="text-xs leading-relaxed opacity-90">
              A previous operation consumed more credits than initially reserved, leaving an uncovered balance.
              New campaign runs and brief generation are paused until you purchase credits to settle the difference.
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardDescription>Available Credits</CardDescription>
              <Coins className="size-4 text-primary" />
            </div>
            <CardTitle className="text-3xl tabular-nums">{available.toLocaleString()}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">Ready to spend on runs &amp; AI briefs</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardDescription>Reserved (In-Flight)</CardDescription>
              <Lock className="size-4 text-muted-foreground" />
            </div>
            <CardTitle className="text-3xl tabular-nums">{reserved.toLocaleString()}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Held for active runs; unused credits are refunded upon completion
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardDescription>Lifetime Granted</CardDescription>
              <TrendingUp className="size-4 text-muted-foreground" />
            </div>
            <CardTitle className="text-3xl tabular-nums">{lifetime.toLocaleString()}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Total signup bonuses, grants, and credit packs added
            </p>
          </CardContent>
        </Card>
      </div>

      {quota ? (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="size-4 text-primary" />
                <CardTitle className="text-sm font-semibold">Monthly Maps Discovery Ceiling</CardTitle>
              </div>
              <Badge variant={quota.remaining === 0 ? "destructive" : "outline"} className="tabular-nums">
                {quota.used.toLocaleString()} / {quota.limit.toLocaleString()} records used
              </Badge>
            </div>
            <CardDescription className="text-xs">
              Calendar-month guardrail resetting on the 1st of each UTC month (independent from credit balance).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={
                  quotaPct >= 90
                    ? "h-full bg-destructive transition-all"
                    : quotaPct >= 75
                    ? "h-full bg-amber-500 transition-all"
                    : "h-full bg-primary transition-all"
                }
                style={{ width: `${quotaPct}%` }}
              />
            </div>
            <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
              <span>{quotaPct}% of monthly limit used</span>
              <span>{quota.remaining.toLocaleString()} remaining this month</span>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
