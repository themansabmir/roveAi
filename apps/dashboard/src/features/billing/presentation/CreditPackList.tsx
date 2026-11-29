import { Package, ShoppingBag } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@rove/ui/components/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rove/ui/components/card"
import { Badge } from "@rove/ui/components/badge"
import { Skeleton } from "@rove/ui/components/skeleton"
import { getErrorMessage } from "@/features/auth/domain/auth-error"
import { formatPackPrice, formatUnitCost, type CreditPack } from "@/features/billing/domain/billing"

export function CreditPackList({
  packs,
  isLoading,
  error,
}: {
  packs?: CreditPack[]
  isLoading: boolean
  error?: unknown
}) {
  const handleSelectPack = (pack: CreditPack) => {
    toast.info(
      `Stripe Checkout for the ${pack.name} pack (${pack.credits.toLocaleString()} credits for ${formatPackPrice(pack.priceCents, pack.currency)}) is scheduled for Phase F. Contact support or your admin to apply credits now.`,
    )
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <Package className="size-4 text-primary" />
          <CardTitle>Credit Packs</CardTitle>
        </div>
        <CardDescription>
          Top up your workspace wallet with one-time credit packs. Credits never expire and roll over indefinitely.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="grid gap-4 sm:grid-cols-3">
            <Skeleton className="h-44 w-full" />
            <Skeleton className="h-44 w-full" />
            <Skeleton className="h-44 w-full" />
          </div>
        ) : error ? (
          <p className="text-sm text-destructive">{getErrorMessage(error)}</p>
        ) : !packs || packs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No credit packs are currently available.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-3">
            {packs.map((pack, index) => {
              const isPopular = index === 1 || pack.code === "growth"
              return (
                <Card
                  key={pack.id}
                  className={isPopular ? "border-primary/60 bg-primary/[0.02]" : undefined}
                >
                  <CardHeader className="pb-3">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="text-base">{pack.name}</CardTitle>
                      {isPopular ? <Badge>Popular</Badge> : null}
                    </div>
                    <CardDescription className="tabular-nums">
                      {pack.credits.toLocaleString()} credits
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="space-y-1">
                      <div className="text-2xl font-bold tabular-nums">
                        {formatPackPrice(pack.priceCents, pack.currency)}
                      </div>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {formatUnitCost(pack.priceCents, pack.credits, pack.currency)} per credit
                      </p>
                    </div>
                    <Button
                      className="w-full gap-1.5"
                      variant={isPopular ? "default" : "outline"}
                      size="sm"
                      onClick={() => handleSelectPack(pack)}
                    >
                      <ShoppingBag className="size-3.5" />
                      Purchase {pack.name}
                    </Button>
                  </CardContent>
                </Card>
              )
            })}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
