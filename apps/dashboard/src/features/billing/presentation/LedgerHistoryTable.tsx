import { ChevronLeft, ChevronRight, ReceiptText } from "lucide-react"
import { Button } from "@rove/ui/components/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rove/ui/components/card"
import { Badge } from "@rove/ui/components/badge"
import { Skeleton } from "@rove/ui/components/skeleton"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@rove/ui/components/table"
import { getErrorMessage } from "@/features/auth/domain/auth-error"
import {
  txKindLabel,
  txKindTone,
  type PaginatedLedger,
} from "@/features/billing/domain/billing"

const TONE_TO_VARIANT = {
  success: "success",
  primary: "secondary",
  warning: "warning",
  danger: "destructive",
  neutral: "outline",
} as const

export function LedgerHistoryTable({
  ledger,
  isLoading,
  isFetching,
  error,
  limit,
  offset,
  onPageChange,
}: {
  ledger?: PaginatedLedger
  isLoading: boolean
  isFetching?: boolean
  error?: unknown
  limit: number
  offset: number
  onPageChange: (nextOffset: number) => void
}) {
  const total = ledger?.total ?? 0
  const items = ledger?.items ?? []
  const hasPrev = offset > 0
  const hasNext = offset + limit < total
  const rangeStart = total === 0 ? 0 : offset + 1
  const rangeEnd = Math.min(offset + items.length, total)

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <ReceiptText className="size-4 text-primary" />
            <CardTitle>Credit Ledger</CardTitle>
          </div>
          <CardDescription>
            Append-only audit trail of every credit grant, reservation, settlement, and refund.
          </CardDescription>
        </div>
        {total > 0 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            Showing {rangeStart}–{rangeEnd} of {total} entries
          </span>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading ? (
          <Skeleton className="h-48 w-full" />
        ) : error ? (
          <p className="text-sm text-destructive">{getErrorMessage(error)}</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No ledger transactions recorded yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Details</TableHead>
                <TableHead className="text-right">Credits</TableHead>
                <TableHead className="text-right">Balance After</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => {
                const variant = TONE_TO_VARIANT[txKindTone(item.kind)]
                const formattedAmount =
                  item.amount > 0
                    ? `+${item.amount.toLocaleString()}`
                    : item.amount < 0
                    ? item.amount.toLocaleString()
                    : "0"
                const amountClass =
                  item.amount > 0
                    ? "font-semibold text-emerald-600 dark:text-emerald-400"
                    : item.amount < 0
                    ? "font-semibold text-destructive"
                    : "text-muted-foreground"

                return (
                  <TableRow key={item.id}>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {new Date(item.createdAt).toLocaleString()}
                    </TableCell>
                    <TableCell>
                      <Badge variant={variant}>{txKindLabel(item.kind)}</Badge>
                    </TableCell>
                    <TableCell className="max-w-md text-xs text-foreground">
                      {item.reason}
                    </TableCell>
                    <TableCell className={`text-right tabular-nums text-sm ${amountClass}`}>
                      {formattedAmount}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-sm font-medium">
                      {item.balanceAfter.toLocaleString()}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}

        {total > limit ? (
          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!hasPrev || isFetching}
              onClick={() => onPageChange(Math.max(0, offset - limit))}
              className="gap-1"
            >
              <ChevronLeft className="size-3.5" />
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!hasNext || isFetching}
              onClick={() => onPageChange(offset + limit)}
              className="gap-1"
            >
              Next
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
