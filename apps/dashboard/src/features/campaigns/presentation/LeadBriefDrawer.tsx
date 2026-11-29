import { useState, useEffect } from "react"
import { useParams } from "react-router-dom"
import {
  Check,
  Copy,
  ExternalLink,
  Gauge,
  Sparkles,
  Play,
  RotateCcw,
  Loader2,
  AlertTriangle,
  Layers,
  Globe,
  FileText,
  Tag as TagIcon,
  Save,
  History,
  Info,
} from "lucide-react"
import { useAuth } from "@/features/auth/application/useAuth"
import {
  useGenerateLeadBrief,
  useSelectiveAudit,
  useUpdateLead,
} from "@/features/campaigns/application/useCampaigns"
import { getLeadActivity, type LeadActivityLogItem } from "@/features/campaigns/infrastructure/campaignApi"
import type { ProspectStatus } from "@/features/campaigns/domain/campaign"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@rove/ui/components/sheet"
import { Button } from "@rove/ui/components/button"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@rove/ui/components/card"
import { Badge } from "@rove/ui/components/badge"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rove/ui/components/tabs"
import type { CampaignLead } from "@/features/campaigns/domain/campaign"
import {
  auditStatusLabel,
  heuristicScore,
  primarySignal,
  qualificationLabel,
  scoreTone,
  websiteClassLabel,
} from "@/features/campaigns/domain/campaign"
import { ToneBadge } from "@/features/campaigns/presentation/ToneBadge"
import { PreflightConfirmModal } from "@/features/billing/presentation/PreflightConfirmModal"

export function LeadBriefDrawer({
  lead,
  open,
  onOpenChange,
}: {
  lead: CampaignLead | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { campaignId } = useParams()
  const { me } = useAuth()
  const organizationId = me?.organization?.id ?? ""
  const updateMutation = useUpdateLead(organizationId, campaignId ?? "")
  const auditMutation = useSelectiveAudit(organizationId, campaignId ?? "")
  const generateBriefMutation = useGenerateLeadBrief(organizationId, campaignId ?? "")

  const [copiedEmail, setCopiedEmail] = useState(false)
  const [copiedScript, setCopiedScript] = useState(false)
  const [notesDraft, setNotesDraft] = useState<{ leadId: string; text: string } | null>(null)
  const [notesSavedLeadId, setNotesSavedLeadId] = useState<string | null>(null)
  const [preflightOpen, setPreflightOpen] = useState(false)
  const [activities, setActivities] = useState<LeadActivityLogItem[]>([])
  const [loadingActivity, setLoadingActivity] = useState(false)

  const notesText = lead && notesDraft?.leadId === lead.id ? notesDraft.text : (lead?.notes ?? "")
  const notesSaved = Boolean(lead && notesSavedLeadId === lead.id)

  const handleConfirmGenerateBrief = async () => {
    if (!lead) return
    await generateBriefMutation.mutateAsync({ leadId: lead.id })
  }

  useEffect(() => {
    if (!open || !lead || !organizationId || !campaignId) return
    setLoadingActivity(true)
    getLeadActivity(organizationId, campaignId, lead.id)
      .then(setActivities)
      .catch(() => setActivities([]))
      .finally(() => setLoadingActivity(false))
  }, [open, lead?.id, organizationId, campaignId])

  const score = lead ? (lead.opportunityScore ?? heuristicScore(lead)) : null
  const seoAudit = lead?.audits?.find((a) => a.module === "TECHNICAL_SEO")
  const expAudit = lead?.audits?.find((a) => a.module === "WEBSITE_EXPERIENCE")
  const perfAudit = lead?.audits?.find((a) => a.module === "PERFORMANCE")
  const crawlFailed = !seoAudit || !expAudit || seoAudit.status !== "COMPLETED" || expAudit.status !== "COMPLETED"
  const psiFailed = !perfAudit || perfAudit.status !== "COMPLETED"
  const isAuditFailedOrPartial = Boolean(
    lead && ["FAILED", "PARTIALLY_COMPLETED", "UNREACHABLE", "BLOCKED"].includes(lead.auditStatus)
  )
  const isAuditInProgress = Boolean(
    lead && ["PENDING", "QUEUED", "RUNNING"].includes(lead.auditStatus)
  )
  const isBriefInProgress = Boolean(
    lead && ["PENDING", "QUEUED"].includes(lead.aiStatus ?? "")
  )
  const isBusy = auditMutation.isPending || generateBriefMutation.isPending || isAuditInProgress || isBriefInProgress
  const perfMetrics = (perfAudit?.metrics as Record<string, unknown>) ?? null
  const lcpMs = typeof perfMetrics?.lcp_ms === "number" ? perfMetrics.lcp_ms : null
  const lcpSec = lcpMs ? (lcpMs / 1000).toFixed(1) : null
  const clsVal = perfMetrics?.cls != null ? Number(perfMetrics.cls).toFixed(2) : null
  const techStack = (lead?.brief?.content?.metricsSummary?.techStack as string[]) ?? []

  const allFindings = (lead?.audits ?? []).flatMap((a) =>
    a.findings.map((f) => ({ ...f, moduleName: a.module }))
  )

  const copyToClipboard = async (text: string, type: "email" | "script") => {
    try {
      await navigator.clipboard.writeText(text)
      if (type === "email") {
        setCopiedEmail(true)
        setTimeout(() => setCopiedEmail(false), 2000)
      } else {
        setCopiedScript(true)
        setTimeout(() => setCopiedScript(false), 2000)
      }
    } catch {
      // fallback
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
        {lead ? (
          <>
            <SheetHeader>
              <div className="flex items-start justify-between gap-4 pr-6">
                <div>
                  <div className="flex items-center gap-2">
                    <SheetTitle>{lead.business.name}</SheetTitle>
                    {lead.brief && (
                      <Badge variant="outline" className="gap-1 border-primary/40 text-primary">
                        <Sparkles className="size-3" /> Brief Ready
                      </Badge>
                    )}
                  </div>
                  <SheetDescription>
                    {[
                      lead.business.city,
                      lead.business.rating != null ? `${lead.business.rating}★` : null,
                      lead.business.reviewCount != null ? `${lead.business.reviewCount} reviews` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </SheetDescription>
                </div>
                <div className="text-right">
                  <ToneBadge tone={scoreTone(score)}>
                    {score == null ? "—" : `${score} / 100`}
                  </ToneBadge>
                  <p className="mt-1 text-[11px] text-muted-foreground font-medium">
                    {lead.scoreBreakdown?.priorityRank != null ? "Priority Rank" : "Estimated Rank"}
                  </p>
                </div>
              </div>
            </SheetHeader>

            {/* Decomposed Lead Score (3D) & Disclaimer */}
            {lead.scoreBreakdown && (
              <div className="mt-4 rounded-lg border bg-muted/30 p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Decomposed Lead Score
                  </span>
                  {lead.scoreBreakdown.evidenceFreshness && (
                    <Badge
                      variant={lead.scoreBreakdown.evidenceFreshness === "FRESH" ? "outline" : "secondary"}
                      className="text-[10px] uppercase font-mono px-1.5 py-0"
                    >
                      {lead.scoreBreakdown.evidenceFreshness}
                    </Badge>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="rounded border bg-background/80 p-2">
                    <span className="text-[10px] text-muted-foreground uppercase font-medium block">Gap Index</span>
                    <span className="text-sm font-bold text-amber-600 dark:text-amber-400">
                      {lead.scoreBreakdown.gapIndex != null ? `${lead.scoreBreakdown.gapIndex}/100` : "—"}
                    </span>
                  </div>
                  <div className="rounded border bg-background/80 p-2">
                    <span className="text-[10px] text-muted-foreground uppercase font-medium block">Agency Fit</span>
                    <span className="text-sm font-bold text-sky-600 dark:text-sky-400">
                      {lead.scoreBreakdown.agencyFitScore != null ? `${lead.scoreBreakdown.agencyFitScore}/100` : "—"}
                    </span>
                  </div>
                  <div className="rounded border bg-background/80 p-2">
                    <span className="text-[10px] text-muted-foreground uppercase font-medium block">Viability</span>
                    <span className="text-sm font-bold text-emerald-600 dark:text-emerald-400">
                      {lead.scoreBreakdown.commercialViability != null ? `${lead.scoreBreakdown.commercialViability}/100` : "—"}
                    </span>
                  </div>
                </div>

                <div className="flex items-start gap-1.5 pt-0.5 text-[11px] text-muted-foreground/80 leading-normal">
                  <Info className="size-3.5 shrink-0 mt-0.5 text-muted-foreground" />
                  <span>
                    {lead.scoreBreakdown.disclaimer ||
                      "Gap Index reflects technical deficiencies and potential service need. It is NOT a predictive probability of purchase."}
                  </span>
                </div>
              </div>
            )}

            <Tabs defaultValue="brief" className="mt-6 w-full">
              <TabsList className="grid w-full grid-cols-4">
                <TabsTrigger value="brief" className="gap-1.5">
                  <Sparkles className="size-3.5" /> Brief
                </TabsTrigger>
                <TabsTrigger value="findings" className="gap-1.5">
                  <Gauge className="size-3.5" /> Findings
                </TabsTrigger>
                <TabsTrigger value="notes" className="gap-1.5">
                  <FileText className="size-3.5" /> Notes
                </TabsTrigger>
                <TabsTrigger value="activity" className="gap-1.5">
                  <History className="size-3.5" /> Activity
                </TabsTrigger>
              </TabsList>

              {/* ─── TAB 1: OPPORTUNITY BRIEF ─────────────────────────── */}
              <TabsContent value="brief" className="mt-4 space-y-4">
                {lead.brief ? (
                  <>
                    <Card>
                      <CardHeader className="pb-3">
                        <div className="flex items-center justify-between gap-2">
                          <Badge variant="secondary" className="font-semibold text-xs">
                            {lead.brief.suggestedService || "Recommended Service"}
                          </Badge>
                          <Badge
                            variant={
                              lead.brief.confidence === "HIGH"
                                ? "default"
                                : "outline"
                            }
                            className="text-[11px]"
                          >
                            {lead.brief.confidence} Confidence
                          </Badge>
                        </div>
                        <CardTitle className="text-base font-semibold leading-snug mt-2">
                          {lead.brief.headlineOpportunity}
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-3 text-sm">
                        {lead.brief.valueProposition && (
                          <div className="rounded-md bg-muted/50 p-3">
                            <span className="font-semibold text-xs uppercase tracking-wider text-muted-foreground block mb-1">
                              Value Proposition
                            </span>
                            <p className="text-foreground leading-relaxed">
                              {lead.brief.valueProposition}
                            </p>
                          </div>
                        )}
                        {lead.brief.outreachAngle && (
                          <div className="rounded-md border border-primary/20 bg-primary/5 p-3">
                            <span className="font-semibold text-xs uppercase tracking-wider text-primary block mb-1">
                              Strategic Outreach Angle
                            </span>
                            <p className="text-foreground leading-relaxed text-xs">
                              {lead.brief.outreachAngle}
                            </p>
                          </div>
                        )}
                      </CardContent>
                    </Card>

                    {lead.brief.coldEmailDraft && (
                      <Card>
                        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                          <div>
                            <CardTitle className="text-sm font-semibold">Cold Email Draft</CardTitle>
                            <CardDescription className="text-xs">
                              Tailored to their real audit metrics and Google reviews
                            </CardDescription>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 gap-1.5 text-xs"
                            onClick={() => copyToClipboard(lead.brief?.coldEmailDraft || "", "email")}
                          >
                            {copiedEmail ? (
                              <>
                                <Check className="size-3.5 text-green-500" /> Copied!
                              </>
                            ) : (
                              <>
                                <Copy className="size-3.5" /> Copy Email
                              </>
                            )}
                          </Button>
                        </CardHeader>
                        <CardContent>
                          <pre className="whitespace-pre-wrap rounded-md bg-muted/40 p-3 font-sans text-xs leading-relaxed text-foreground border">
                            {lead.brief.coldEmailDraft}
                          </pre>
                        </CardContent>
                      </Card>
                    )}

                    {lead.brief.callScriptDraft && (
                      <Card>
                        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                          <div>
                            <CardTitle className="text-sm font-semibold">Phone Outreach Script</CardTitle>
                            <CardDescription className="text-xs">
                              Consultative opening for SDRs and Account Executives
                            </CardDescription>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 gap-1.5 text-xs"
                            onClick={() => copyToClipboard(lead.brief?.callScriptDraft || "", "script")}
                          >
                            {copiedScript ? (
                              <>
                                <Check className="size-3.5 text-green-500" /> Copied!
                              </>
                            ) : (
                              <>
                                <Copy className="size-3.5" /> Copy Script
                              </>
                            )}
                          </Button>
                        </CardHeader>
                        <CardContent>
                          <div className="whitespace-pre-wrap rounded-md bg-muted/40 p-3 font-sans text-xs leading-relaxed text-foreground border">
                            {lead.brief.callScriptDraft}
                          </div>
                        </CardContent>
                      </Card>
                    )}
                  </>
                ) : lead.auditStatus === "NOT_AUDITED" ? (
                  <Card>
                    <CardHeader>
                      <div className="flex items-center justify-between">
                        <CardTitle className="text-sm">Prospect Not Audited</CardTitle>
                        <Badge variant="outline">Discovered only</Badge>
                      </div>
                      <CardDescription className="text-xs">
                        This business was discovered via Google Maps. Run website crawl and PageSpeed audits to inspect Core Web Vitals, metadata, and tech stack.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          disabled={isBusy}
                          onClick={() =>
                            auditMutation.mutate({
                              leadIds: [lead.id],
                              tools: ["CRAWL", "PERFORMANCE"],
                              generateAiBrief: false,
                            })
                          }
                          className="gap-1.5 font-semibold"
                        >
                          <Play className="size-3.5 fill-current" />
                          {auditMutation.isPending ? "Starting Audit..." : "Run Technical Audit (3 cr)"}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={isBusy}
                          onClick={() =>
                            auditMutation.mutate({
                              leadIds: [lead.id],
                              tools: ["CRAWL", "PERFORMANCE"],
                              generateAiBrief: true,
                            })
                          }
                          className="gap-1.5 font-semibold"
                        >
                          <Sparkles className="size-3.5" />
                          Audit + Generate Brief (8 cr)
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                ) : lead.aiStatus === "NOT_REQUESTED" ? (
                  <Card>
                    <CardHeader>
                      <div className="flex items-center justify-between">
                        <CardTitle className="text-sm">Generate AI Opportunity Brief</CardTitle>
                        <Badge variant="secondary">Audited & Ready</Badge>
                      </div>
                      <CardDescription className="text-xs">
                        Technical audit data is ready. Synthesize a customized sales pitch, value proposition headline, outreach angles, cold email draft, and phone script.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <Button
                        size="sm"
                        disabled={isBusy}
                        onClick={() => setPreflightOpen(true)}
                        className="gap-1.5 font-semibold"
                      >
                        <Sparkles className="size-3.5" />
                        {generateBriefMutation.isPending ? "Queuing Brief..." : "Generate AI Sales Brief (5 credits)"}
                      </Button>
                    </CardContent>
                  </Card>
                ) : isAuditFailedOrPartial ? (
                  <Card>
                    <CardHeader>
                      <div className="flex items-center justify-between">
                        <CardTitle className="text-sm">
                          {lead.auditStatus === "PARTIALLY_COMPLETED"
                            ? "Technical Audit Partially Completed"
                            : "Technical Audit Failed"}
                        </CardTitle>
                        <Badge variant="outline">{auditStatusLabel(lead.auditStatus)}</Badge>
                      </div>
                      <CardDescription className="text-xs">
                        {lead.auditStatus === "PARTIALLY_COMPLETED"
                          ? "One audit tool succeeded while another failed or has not been run yet. You can retry only the failed/missing tool(s)."
                          : "One or more audit modules failed or could not reach the website. Retry only the failed tool(s) — completed tools are never re-charged."}
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="rounded-md border p-3 text-xs space-y-1.5 bg-muted/20">
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Website Crawl:</span>
                          <span className="font-medium">
                            {crawlFailed ? (seoAudit?.status ?? expAudit?.status ?? "NOT RUN / FAILED") : "COMPLETED"}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">PageSpeed (PSI):</span>
                          <span className="font-medium">
                            {psiFailed ? (perfAudit?.status ?? "NOT RUN / FAILED") : "COMPLETED"}
                          </span>
                        </div>
                      </div>
                      {lead.business.websiteUrl && (
                        <div className="flex flex-wrap gap-2">
                          <Button
                            size="sm"
                            disabled={isBusy}
                            onClick={() =>
                              auditMutation.mutate({
                                leadIds: [lead.id],
                                tools: ["CRAWL", "PERFORMANCE"],
                                retryFailedOnly: true,
                                generateAiBrief: false,
                              })
                            }
                            className="gap-1.5 font-semibold"
                          >
                            <RotateCcw className="size-3.5" />
                            {auditMutation.isPending ? "Retrying..." : "Retry Failed Audits"}
                          </Button>
                          {crawlFailed && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() =>
                                auditMutation.mutate({
                                  leadIds: [lead.id],
                                  tools: ["CRAWL"],
                                  retryFailedOnly: true,
                                  generateAiBrief: false,
                                })
                              }
                              className="gap-1.5"
                            >
                              <RotateCcw className="size-3.5" />
                              Retry Crawl (1 cr)
                            </Button>
                          )}
                          {psiFailed && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() =>
                                auditMutation.mutate({
                                  leadIds: [lead.id],
                                  tools: ["PERFORMANCE"],
                                  retryFailedOnly: true,
                                  generateAiBrief: false,
                                })
                              }
                              className="gap-1.5"
                            >
                              <RotateCcw className="size-3.5" />
                              Retry PSI (2 cr)
                            </Button>
                          )}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <CardHeader>
                      <div className="flex items-center justify-between">
                        <CardTitle className="flex items-center gap-2 text-sm">
                          <Loader2 className="size-4 animate-spin text-primary" />
                          {isBriefInProgress && !isAuditInProgress
                            ? "AI Brief in Progress"
                            : "Auditing Website"}
                        </CardTitle>
                        <Badge variant="outline" className="gap-1 border-primary/40 text-primary">
                          {isBriefInProgress && !isAuditInProgress
                            ? "Synthesizing..."
                            : "Live tracking"}
                        </Badge>
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <p className="text-sm text-muted-foreground">
                        {isBriefInProgress && !isAuditInProgress
                          ? "The technical audits have finished. The Interpret Worker is synthesizing the structured sales opportunity brief — results will appear automatically."
                          : "Audit modules (Google PageSpeed and website crawl) are running in the background — results will appear automatically."}
                      </p>
                      <div className="rounded-md border p-3 text-xs space-y-1.5 bg-muted/20">
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Audit Status:</span>
                          <span className="font-medium">{auditStatusLabel(lead.auditStatus)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">AI Reasoning Status:</span>
                          <span className="font-medium">{lead.aiStatus || "SKIPPED_GATE"}</span>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                )}
              </TabsContent>

              {/* ─── TAB 2: AUDIT FINDINGS ────────────────────────────── */}
              <TabsContent value="findings" className="mt-4 space-y-4">
                {/* 1. Core Web Vitals & Performance Card */}
                <Card>
                  <CardHeader className="pb-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Gauge className="size-4 text-primary" />
                        <CardTitle className="text-sm">Mobile Performance (Google PageSpeed)</CardTitle>
                      </div>
                      <div className="flex items-center gap-2">
                        {perfAudit?.score != null && (
                          <ToneBadge
                            tone={
                              perfAudit.score >= 90
                                ? "success"
                                : perfAudit.score >= 50
                                  ? "warning"
                                  : "danger"
                            }
                          >
                            {perfAudit.score}/100
                          </ToneBadge>
                        )}
                        {psiFailed && isAuditFailedOrPartial && lead.business.websiteUrl && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() =>
                              auditMutation.mutate({
                                leadIds: [lead.id],
                                tools: ["PERFORMANCE"],
                                retryFailedOnly: true,
                                generateAiBrief: false,
                              })
                            }
                            className="h-7 gap-1 px-2 text-xs"
                          >
                            <RotateCcw className="size-3" />
                            Retry PSI (2 cr)
                          </Button>
                        )}
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent>
                    {perfAudit ? (
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="rounded-md bg-muted/40 p-2.5 border">
                          <div className="text-lg font-bold">
                            {perfAudit.score != null ? perfAudit.score : "—"}
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-0.5">Lighthouse</div>
                        </div>
                        <div className="rounded-md bg-muted/40 p-2.5 border">
                          <div className="text-lg font-bold text-amber-600 dark:text-amber-400">
                            {lcpSec ? `${lcpSec}s` : "—"}
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-0.5">LCP (Mobile)</div>
                        </div>
                        <div className="rounded-md bg-muted/40 p-2.5 border">
                          <div className="text-lg font-bold">
                            {clsVal != null ? clsVal : "—"}
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-0.5">CLS</div>
                        </div>
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {lead.business.websiteUrl
                          ? "Performance audit pending or in queue."
                          : "No website available for mobile performance audit."}
                      </p>
                    )}
                  </CardContent>
                </Card>

                {/* 2. Detected Tech Stack & CMS */}
                {techStack.length > 0 && (
                  <Card>
                    <CardHeader className="pb-2">
                      <div className="flex items-center gap-2">
                        <Layers className="size-4 text-primary" />
                        <CardTitle className="text-sm">Detected Technologies</CardTitle>
                      </div>
                    </CardHeader>
                    <CardContent>
                      <div className="flex flex-wrap gap-1.5">
                        {techStack.map((tech, idx) => (
                          <Badge key={idx} variant="secondary" className="text-xs">
                            {tech}
                          </Badge>
                        ))}
                      </div>
                    </CardContent>
                  </Card>
                )}

                {/* 3. Findings List */}
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm">Technical Issues & Opportunities</CardTitle>
                    <CardDescription className="text-xs">
                      Observable evidence collected during crawl and mobile audits
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {allFindings.length > 0 ? (
                      allFindings.map((finding, idx) => (
                        <div
                          key={idx}
                          className="flex items-start gap-2.5 rounded-md border p-2.5 text-xs bg-card"
                        >
                          <AlertTriangle
                            className={[
                              "size-4 shrink-0 mt-0.5",
                              finding.severity === "HIGH"
                                ? "text-destructive"
                                : finding.severity === "MEDIUM"
                                  ? "text-amber-500"
                                  : "text-blue-500",
                            ].join(" ")}
                          />
                          <div className="flex-1 space-y-0.5">
                            <div className="flex items-center justify-between">
                              <span className="font-semibold text-foreground">
                                {finding.code.replace(/_/g, " ")}
                              </span>
                              <Badge variant="outline" className="text-[10px] uppercase">
                                {finding.severity}
                              </Badge>
                            </div>
                            <p className="text-muted-foreground leading-relaxed">{finding.message}</p>
                          </div>
                        </div>
                      ))
                    ) : (
                      <p className="text-xs text-muted-foreground py-2">
                        {lead.auditStatus === "COMPLETED"
                          ? "No technical severity findings triggered."
                          : "Audits are still processing or pending."}
                      </p>
                    )}
                  </CardContent>
                </Card>

                {/* 4. Business & Web Presence Overview */}
                <Card>
                  <CardHeader className="pb-3">
                    <div className="flex items-center gap-2">
                      <Globe className="size-4 text-primary" />
                      <CardTitle className="text-sm">Business Identity</CardTitle>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm">
                    <EvidenceRow label="Primary Signal" value={primarySignal(lead)} emphasize />
                    <EvidenceRow label="Web Presence" value={websiteClassLabel(lead.business.websiteClass)} />
                    <EvidenceRow label="Qualification" value={qualificationLabel(lead.qualificationStatus)} />
                    <EvidenceRow label="Audit Status" value={auditStatusLabel(lead.auditStatus)} />
                    <EvidenceRow
                      label="Rating"
                      value={lead.business.rating != null ? `${lead.business.rating}★` : "—"}
                    />
                    <EvidenceRow
                      label="Reviews"
                      value={lead.business.reviewCount != null ? String(lead.business.reviewCount) : "—"}
                    />
                    <div className="flex items-center justify-between gap-4 py-1 text-sm">
                      <span className="text-muted-foreground">Website</span>
                      {lead.business.websiteUrl ? (
                        <a
                          href={lead.business.websiteUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-medium hover:underline text-primary"
                        >
                          Visit <ExternalLink className="size-3.5" />
                        </a>
                      ) : (
                        <span className="font-medium text-muted-foreground">None</span>
                      )}
                    </div>
                  </CardContent>
                </Card>
              </TabsContent>

              {/* ─── TAB 3: NOTES & CONTEXT ───────────────────────────── */}
              <TabsContent value="notes" className="mt-4 space-y-4">
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base font-semibold">Sales Notes &amp; Internal Context</CardTitle>
                    <CardDescription>
                      Record outreach outcomes, client objections, or specific discovery insights.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <textarea
                      value={notesText}
                      onChange={(e) => {
                        setNotesDraft({ leadId: lead.id, text: e.target.value })
                        setNotesSavedLeadId(null)
                      }}
                      placeholder="Add personal sales notes, callback times, decision-maker names..."
                      rows={5}
                      className="w-full rounded-md border border-input bg-background p-3 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-ring"
                    />

                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-muted-foreground">Prospect Status:</span>
                        <select
                          value={lead.prospectStatus ?? "NEW"}
                          onChange={(e) => {
                            updateMutation.mutate({
                              leadId: lead.id,
                              payload: { prospectStatus: e.target.value as ProspectStatus },
                            })
                          }}
                          className="h-8 rounded-md border border-input bg-background px-2 text-xs font-medium"
                        >
                          <option value="NEW">New</option>
                          <option value="RESEARCHED">Researched</option>
                          <option value="QUALIFIED">Qualified</option>
                          <option value="CONTACTED">Contacted</option>
                          <option value="DISMISSED">Dismissed</option>
                        </select>
                      </div>

                      <Button
                        size="sm"
                        disabled={updateMutation.isPending}
                        onClick={() => {
                          updateMutation.mutate(
                            {
                              leadId: lead.id,
                              payload: { notes: notesText },
                            },
                            {
                              onSuccess: () => {
                                setNotesSavedLeadId(lead.id)
                                setTimeout(() => setNotesSavedLeadId(null), 2500)
                              },
                            }
                          )
                        }}
                        className="gap-1.5"
                      >
                        {notesSaved ? <Check className="size-3.5 text-emerald-400" /> : <Save className="size-3.5" />}
                        {notesSaved ? "Saved" : updateMutation.isPending ? "Saving..." : "Save Notes"}
                      </Button>
                    </div>
                  </CardContent>
                </Card>

                {/* Tags Management */}
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm font-semibold flex items-center gap-1.5">
                      <TagIcon className="size-3.5 text-muted-foreground" />
                      Assigned Tags
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(lead.tags ?? []).length === 0 ? (
                        <p className="text-xs text-muted-foreground">No tags assigned yet.</p>
                      ) : (
                        (lead.tags ?? []).map((t) => (
                          <Badge key={t.id} variant="secondary" className="gap-1">
                            {t.name}
                          </Badge>
                        ))
                      )}
                    </div>
                  </CardContent>
                </Card>
              </TabsContent>

              {/* ─── TAB 4: ACTIVITY HISTORY ──────────────────────────── */}
              <TabsContent value="activity" className="mt-4 space-y-3">
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm font-semibold flex items-center gap-1.5">
                      <History className="size-3.5 text-muted-foreground" />
                      Prospect Activity Trail
                    </CardTitle>
                    <CardDescription className="text-xs">
                      Immutable audit history of status updates, notes, and tags
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {loadingActivity ? (
                      <p className="text-xs text-muted-foreground py-4 text-center">Loading activity trail...</p>
                    ) : activities.length === 0 ? (
                      <p className="text-xs text-muted-foreground py-4 text-center">No recorded activity yet.</p>
                    ) : (
                      <div className="relative pl-4 space-y-3 before:absolute before:left-1 before:top-2 before:bottom-2 before:w-0.5 before:bg-border">
                        {activities.map((act) => (
                          <div key={act.id} className="relative text-xs">
                            <div className="absolute -left-4 top-1 size-2 rounded-full bg-primary" />
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-foreground">
                                {act.action.replace(/_/g, " ")}
                              </span>
                              <span className="text-[10px] text-muted-foreground font-mono">
                                {new Date(act.createdAt).toLocaleString()}
                              </span>
                            </div>
                            <p className="text-muted-foreground text-[11px] mt-0.5">
                              {act.userName ? `by ${act.userName}` : "by system"}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </TabsContent>
            </Tabs>

            <div className="mt-6 flex items-center justify-end gap-2">
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button variant="secondary" disabled title="Available once CRM export lands">
                Approve &amp; Hand Off
              </Button>
            </div>

            {organizationId && campaignId ? (
              <PreflightConfirmModal
                organizationId={organizationId}
                target={{
                  mode: "stage2",
                  campaignId,
                  leadIds: [lead.id],
                }}
                open={preflightOpen}
                onOpenChange={setPreflightOpen}
                onConfirm={handleConfirmGenerateBrief}
                isSubmitting={generateBriefMutation.isPending}
              />
            ) : null}
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function EvidenceRow({
  label,
  value,
  emphasize,
}: {
  label: string
  value: string
  emphasize?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className={emphasize ? "font-semibold" : "font-medium"}>{value}</span>
    </div>
  )
}
