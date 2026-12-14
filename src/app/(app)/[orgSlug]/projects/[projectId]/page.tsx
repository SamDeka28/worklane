import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/studio/empty-state";
import { ArrowRight, CalendarClock, Coins, Flag, Handshake } from "lucide-react";
import {
  AvatarMark,
  EntityChrome,
  FilterChip,
  FilterChips,
  HubBody,
  HubSection,
  NextStepCard,
  SoftTab,
  TabNav,
  TabPanel,
  WorkSurface,
} from "@/components/studio/chrome";
import { StatusChip } from "@/components/studio/status-chip";
import { cn } from "@/lib/utils";
import { listClients, listContacts } from "@/modules/clients/queries";
import type { ClientRecord } from "@/modules/clients/types";
import { BILLING_MODE_LABEL, isOpenBoardColumn, projectMoneyStats } from "@/modules/delivery/board";
import {
  MilestoneForm,
  BillMilestoneButton,
  MilestoneAmountSheet,
  MilestoneAmountsSheet,
  ProjectOverflow,
  PostContractedChargeButton,
  WorkLogComposer,
} from "@/modules/delivery/components/delivery-forms";
import { KanbanBoard } from "@/modules/delivery/components/kanban-board";
import { MilestoneStudioList } from "@/modules/delivery/components/milestone-studio";
import { ProjectDocumentsHub } from "@/modules/delivery/components/project-docs";
import { MonthlyTimesheetExport } from "@/modules/delivery/components/monthly-timesheet-export";
import { ProjectOverviewRail } from "@/modules/delivery/components/project-overview-rail";
import { LogTimeRange, TaskClocks } from "@/modules/delivery/components/task-time";
import { allowsContractedProjectCharge, allowsMilestoneBilling, formatHoursMillis, projectTracksTime } from "@/modules/delivery/ledger";
import {
  chargeByMilestoneId,
  milestoneBillingLabel,
  milestoneBillingLife,
} from "@/modules/delivery/milestone-life";
import { projectNextStep } from "@/modules/delivery/next-step";
import {
  getProject,
  listMilestones,
  loadBoardSettings,
  listMilestoneItemsForProject,
  listProjectColumns,
  listTaskCommentsForProject,
  listTasks,
  listWorkLogs,
} from "@/modules/delivery/queries";
import { CredentialsVault } from "@/modules/credentials/components/credentials-vault";
import { listCredentialPeople, listProjectCredentials } from "@/modules/credentials/queries";
import { CreateDocumentDialog } from "@/modules/documents/components/document-forms";
import {
  listDocuments,
  listDocumentsForProjectSurface,
} from "@/modules/documents/queries";
import { CollectComposer } from "@/modules/finance/components/finance-forms";
import { ChargeRows } from "@/modules/finance/components/charge-board";
import { CreateInvoiceForChargeButton } from "@/modules/invoices/components/invoice-forms";
import { listProjectInvoiceLinks } from "@/modules/invoices/queries";
import { moneyLabel } from "@/modules/finance/ledger";
import { collectTargets, chargeTitle, formatDay } from "@/modules/finance/presentation";
import { grossFromHours } from "@/shared/money";
import { loadProjectFinance } from "@/modules/finance/queries";
import { listFilesForEntity } from "@/modules/files/queries";
import { requireOrg, listOrgMembers, requireModuleAccess } from "@/modules/identity/org";
import {
  canDeleteModule,
  canAccessProjectTab,
  canAccessModule,
  canWriteModule,
  canSeeMoney,
  firstAllowedProjectTab,
  type ProjectTabKey,
} from "@/modules/identity/permissions";
import {
  ManageProjectPartnersDialog,
  ManageProjectTeamDialog,
  ProjectSplitDialog,
} from "@/modules/partners/components/partner-forms";
import { SplitPartnerTable } from "@/modules/partners/components/split-partner-table";
import { formatPoolSplitSummary, allocateEarned } from "@/modules/partners/ledger";
import {
  listPartners,
  listProjectDistributions,
  listProjectMembers,
  listProjectPartners,
  loadProjectPartnerEarnings,
} from "@/modules/partners/queries";
import { isSecretsConfigured } from "@/shared/crypto/secrets";
import { netFromGross } from "@/shared/money";

const STATUS_LABEL: Record<string, string> = {
  planning: "Planning",
  active: "Active",
  on_hold: "On hold",
  completed: "Completed",
  cancelled: "Cancelled",
};

const PROJECT_TABS = [
  "overview",
  "milestones",
  "work",
  "charges",
  "split",
  "documents",
  "credentials",
] as const;
type ProjectTab = (typeof PROJECT_TABS)[number];

function resolveProjectTab(query: {
  tab?: string | string[];
  panel?: string | string[];
  collect?: string | string[];
  charge?: string | string[];
  bill?: string | string[];
  new?: string | string[];
  prices?: string | string[];
}): ProjectTab {
  const tab = typeof query.tab === "string" ? query.tab : undefined;
  if (tab === "money" || tab === "split") return "charges";
  if (tab && (PROJECT_TABS as readonly string[]).includes(tab)) {
    return tab as ProjectTab;
  }
  if (query.collect === "1" || typeof query.charge === "string") return "charges";
  if (query.bill || query.new === "milestone") return "milestones";
  if (query.panel === "log" || query.panel === "board") return "work";
  return "overview";
}

const emptyFinance = {
  charges: [],
  allocations: [],
  payments: [],
  snapshot: {
    currency: "USD" as const,
    contractedMinor: BigInt(0),
    billedMinor: BigInt(0),
    chargedMinor: BigInt(0),
    collectedMinor: BigInt(0),
    refundedMinor: BigInt(0),
    outstandingMinor: BigInt(0),
    remainingMinor: BigInt(0),
    unallocatedMinor: BigInt(0),
    overdueMinor: BigInt(0),
  },
} as Awaited<ReturnType<typeof loadProjectFinance>>;

export default async function ProjectDetailPage({
  params,
  searchParams,
}: PageProps<"/[orgSlug]/projects/[projectId]">) {
  const { orgSlug, projectId } = await params;
  const query = await searchParams;
  const ctx = await requireOrg(orgSlug);
  requireModuleAccess(ctx, "delivery");
  const seeMoney = canSeeMoney(ctx.permissions);

  const tab = resolveProjectTab(query);
  const canSeeSplit = canAccessProjectTab(ctx.permissions, "split");
  const canSeeProjectMoney =
    canAccessProjectTab(ctx.permissions, "charges") || canSeeSplit;
  if (
    tab === "charges"
      ? !canSeeProjectMoney
      : !canAccessProjectTab(ctx.permissions, tab as ProjectTabKey)
  ) {
    const allowed = firstAllowedProjectTab(ctx.permissions);
    redirect(`/${orgSlug}/projects/${projectId}?tab=${allowed}`);
  }
  const selectedChargeId = typeof query.charge === "string" ? query.charge : undefined;
  const billId = typeof query.bill === "string" ? query.bill : undefined;
  const base = `/${orgSlug}/projects/${projectId}`;
  const tabHref = (next: ProjectTab, extra = "") => {
    const params = new URLSearchParams();
    params.set("tab", next);
    if (extra) {
      for (const part of extra.replace(/^\?/, "").split("&")) {
        if (!part) continue;
        const [key, value = ""] = part.split("=");
        if (key) params.set(key, value);
      }
    }
    return `${base}?${params.toString()}`;
  };

  const needMilestones =
    tab === "overview" || tab === "milestones" || tab === "work" || tab === "charges";
  const needMilestoneItems = tab === "milestones" || tab === "work";
  const needTasks = tab === "overview" || tab === "milestones" || tab === "work";
  const needLogs = tab === "overview" || tab === "work";
  const needFinance =
    seeMoney &&
    (tab === "overview" || tab === "charges" || tab === "milestones" || tab === "split");
  const needColumns = tab === "work";
  const needDocs = tab === "documents";
  const needDocCount = tab === "overview" || tab === "documents";
  const needPartnerHints = tab === "overview";
  const needSplitFull = tab === "charges" && canSeeSplit;
  const needTeam = tab === "work" || needSplitFull;
  const needComments = tab === "work";
  const needCredentials = tab === "credentials";

  const projectPromise = getProject(orgSlug, projectId);
  const [
    milestones,
    milestoneItemsById,
    tasks,
    logs,
    finance,
    invoiceLinks,
    columns,
    documents,
    projectSurfaceDocs,
    partners,
    projectPartners,
    projectMembers,
    orgMembers,
    distributions,
    projectFiles,
    partnerEarnings,
    comments,
    credentials,
    credentialPeople,
    boardSettings,
  ] = await Promise.all([
    needMilestones
      ? listMilestones(orgSlug, projectId)
      : Promise.resolve([] as Awaited<ReturnType<typeof listMilestones>>),
    needMilestoneItems
      ? listMilestoneItemsForProject(orgSlug, projectId)
      : Promise.resolve(new Map() as Awaited<ReturnType<typeof listMilestoneItemsForProject>>),
    needTasks
      ? listTasks(orgSlug, projectId)
      : Promise.resolve([] as Awaited<ReturnType<typeof listTasks>>),
    needLogs
      ? listWorkLogs(orgSlug, projectId)
      : Promise.resolve([] as Awaited<ReturnType<typeof listWorkLogs>>),
    needFinance
      ? loadProjectFinance(orgSlug, projectId)
      : Promise.resolve(emptyFinance as Awaited<ReturnType<typeof loadProjectFinance>>),
    tab === "charges" && seeMoney
      ? listProjectInvoiceLinks(orgSlug, projectId).catch(() => ({}))
      : Promise.resolve({}),
    needColumns
      ? listProjectColumns(orgSlug, projectId)
      : Promise.resolve([] as Awaited<ReturnType<typeof listProjectColumns>>),
    needDocs ? listDocuments(orgSlug).catch(() => []) : Promise.resolve([]),
    needDocCount
      ? listDocumentsForProjectSurface(orgSlug, projectId, { excerpt: needDocs }).catch(() => [])
      : Promise.resolve([]),
    needPartnerHints || needSplitFull
      ? listPartners(orgSlug).catch(() => [])
      : Promise.resolve([]),
    needPartnerHints || needSplitFull || needTeam
      ? listProjectPartners(orgSlug, projectId).catch(() => [])
      : Promise.resolve([]),
    needTeam
      ? listProjectMembers(orgSlug, projectId).catch(() => [])
      : Promise.resolve([]),
    needTeam ? listOrgMembers(orgSlug).catch(() => []) : Promise.resolve([]),
    needPartnerHints || needSplitFull
      ? listProjectDistributions(orgSlug, projectId).catch(() => [])
      : Promise.resolve([]),
    needDocCount
      ? listFilesForEntity(orgSlug, "project", projectId).catch(() => [])
      : Promise.resolve([]),
    needPartnerHints || needSplitFull
      ? loadProjectPartnerEarnings(orgSlug, projectId).catch(() => ({
          rows: [],
          details: [],
          totalEarnedMinor: BigInt(0),
        }))
      : Promise.resolve({
          rows: [],
          details: [],
          totalEarnedMinor: BigInt(0),
        }),
    needComments
      ? listTaskCommentsForProject(orgSlug, projectId).catch(() => [])
      : Promise.resolve([] as Awaited<ReturnType<typeof listTaskCommentsForProject>>),
    needCredentials
      ? listProjectCredentials(orgSlug, projectId)
      : Promise.resolve([] as Awaited<ReturnType<typeof listProjectCredentials>>),
    needCredentials
      ? listCredentialPeople(orgSlug, projectId)
      : Promise.resolve({ team: [], always: [], all: [] } as Awaited<
          ReturnType<typeof listCredentialPeople>
        >),
    needColumns
      ? loadBoardSettings(orgSlug)
      : Promise.resolve({ shared: false, columns: [] }),
  ]);
  const project = await projectPromise;
  if (!project) notFound();
  const settingsClients = ctx.canWrite ? await listClients(orgSlug) : [];
  const timesheetContacts = tab === "work" && ctx.canWrite
    ? await listContacts(orgSlug, project.clientId)
    : [];
  const isHourly = project.billingMode === "hourly";
  const tracksTime = projectTracksTime(project.billingMode, project.retainerBasis);
  const panel =
    query.panel === "log" ? "log" : query.panel === "board" ? "board" : tracksTime ? "log" : "board";
  const clientDocs = documents.filter((doc) => doc.clientId === project.clientId);
  const projectDocs = projectSurfaceDocs;
  const attachableDocs = clientDocs.filter((doc) => !doc.projectId);
  const needsPartners =
    ctx.canWrite && projectPartners.filter((partner) => partner.active).length === 0;
  const needsSplit =
    ctx.canWrite &&
    projectPartners.some((partner) => partner.active) &&
    distributions.length === 0;


  const columnById = new Map(columns.map((column) => [column.id, column]));
  const openTasks = tasks.filter((task) => {
    const column = task.columnId ? columnById.get(task.columnId) : null;
    return column ? isOpenBoardColumn(column.systemKey) : task.status !== "done";
  }).length;
  const allUnbilledMilestones = allowsMilestoneBilling(project.billingMode)
    ? milestones.filter((item) => !item.chargeId && item.status !== "cancelled")
    : [];
  const unbilledMilestones = allUnbilledMilestones.filter(
    (item) => item.amountMinor != null && item.amountMinor > BigInt(0),
  );
  const milestonesNeedingAmount = allUnbilledMilestones.filter(
    (item) => item.amountMinor == null || item.amountMinor <= BigInt(0),
  );
  const money = projectMoneyStats(project, finance.charges, milestones);
  const unbilledMinor =
    money.totalPriceMinor > money.billedMinor
      ? money.totalPriceMinor - money.billedMinor
      : BigInt(0);
  const next = projectNextStep({
    billingMode: project.billingMode,
    logCount: logs.length,
    openTasks,
    unbilledMilestones: unbilledMilestones.length,
    milestonesNeedingAmount: milestonesNeedingAmount.length,
    outstandingMinor: seeMoney ? money.outstandingMinor : BigInt(0),
    milestoneCount: milestones.length,
    retainerBasis: project.retainerBasis,
    chargedThisMonth: finance.charges.some(
      (charge) =>
        charge.status !== "void" && charge.chargedOn.startsWith(new Date().toISOString().slice(0, 7)),
    ),
  });
  const nextHref =
    next.tab === "work"
      ? tabHref("work", `panel=${tracksTime ? "log" : "board"}`)
      : next.tab === "milestones"
        ? tabHref("milestones")
        : next.cta === "Set amounts"
          ? `${tabHref("charges", "prices=1")}#need-billing-amount`
          : next.cta === "Bill a milestone"
            ? `${tabHref("charges")}#ready-to-bill`
            : next.cta === "Post this month"
              ? `${tabHref("charges")}#charges`
              : tabHref("charges", "collect=1");
  const chargesByMilestone = chargeByMilestoneId(finance.charges);
  const itemTaskIds = new Set(
    [...milestoneItemsById.values()]
      .flat()
      .map((item) => item.taskId)
      .filter((id): id is string => Boolean(id)),
  );
  const boardTaskByMilestone = new Map<string, string>();
  for (const task of tasks) {
    if (!task.milestoneId || itemTaskIds.has(task.id)) continue;
    if (!boardTaskByMilestone.has(task.milestoneId)) {
      boardTaskByMilestone.set(task.milestoneId, task.id);
    }
  }
  const milestoneCodeById = new Map(
    milestones.map((item, index) => [item.id, `M${index + 1}`] as const),
  );
  const taskMilestoneRefs: Record<string, { code: string; label: string }> = {};
  for (const task of tasks) {
    if (!task.milestoneId) continue;
    const code = milestoneCodeById.get(task.milestoneId) ?? "M?";
    taskMilestoneRefs[task.id] = { code, label: code };
  }
  for (const [milestoneId, items] of milestoneItemsById) {
    const code = milestoneCodeById.get(milestoneId) ?? "M?";
    for (const item of items) {
      if (!item.taskId) continue;
      taskMilestoneRefs[item.taskId] = {
        code,
        label: `${code} · ${item.title}`,
      };
    }
  }
  const lastRate =
    [...logs].reverse().find((log) => log.hourlyRateMinor != null)?.hourlyRateMinor ?? null;
  const showMilestoneComposer = Boolean(ctx.canWrite);
  const docsCount = projectDocs.length + projectFiles.length;
  const overviewMilestones = milestones.filter((item) => item.status !== "cancelled");
  const splitSeed = distributions[0]
    ? {
        poolAmountMinor: (distributions[0].poolAmountMinor ?? BigInt(0)).toString(),
        label: distributions[0].label,
        lines: distributions[0].lines.map((line) => ({
          partnerId: line.partnerId,
          role: (line.role ?? "pool") as "pool" | "remainder",
          poolShareBps: line.poolShareBps ?? null,
          shareBps: line.shareBps,
        })),
      }
    : null;
  const chargeAction = !ctx.canWrite ? null : project.billingMode === "monthly" ? (
    <PostContractedChargeButton
      orgSlug={orgSlug}
      projectId={project.id}
      billingMode={project.billingMode}
    />
  ) : isHourly ? (
    <Button size="sm" nativeButton={false} render={<Link href={tabHref("work", "panel=log")} />}>
      Log work
    </Button>
  ) : allowsContractedProjectCharge(project.billingMode) ? (
    <PostContractedChargeButton
      orgSlug={orgSlug}
      projectId={project.id}
      billingMode={project.billingMode}
    />
  ) : null;
  const splitProjects = [
    {
      id: project.id,
      name: project.name,
      totalMinor: money.totalPriceMinor.toString(),
      feeBps: project.defaultFeeBps,
      billingMode: project.billingMode,
    },
  ];
  const feeBps = project.defaultFeeBps;
  const netTotalMinor =
    money.totalPriceMinor > BigInt(0)
      ? netFromGross(money.totalPriceMinor, feeBps)
      : BigInt(0);
  const feeMinor =
    money.totalPriceMinor > netTotalMinor
      ? money.totalPriceMinor - netTotalMinor
      : BigInt(0);
  const partnerCollectibles =
    distributions[0] && netTotalMinor > BigInt(0)
      ? allocateEarned(netTotalMinor, distributions[0].lines)
      : [];
  const poolAmountMinor = distributions[0]?.poolAmountMinor ?? null;
  const earnedByPartnerId = new Map(
    partnerEarnings.rows.map((row) => [row.partnerId, row.earnedMinor] as const),
  );
  const targetByPartnerId = new Map(
    partnerCollectibles.map((row) => [row.partnerId, row.earnedMinor] as const),
  );
  const chargeById = new Map(finance.charges.map((charge) => [charge.id, charge] as const));
  const milestoneNameById = new Map(milestones.map((item) => [item.id, item.name] as const));
  const chargesByPartnerId = (() => {
    const grouped = new Map<
      string,
      Map<string, { chargeId: string; earnedMinor: bigint; grossMinor: bigint; earnedOn: string }>
    >();
    for (const detail of partnerEarnings.details) {
      let byCharge = grouped.get(detail.partnerId);
      if (!byCharge) {
        byCharge = new Map();
        grouped.set(detail.partnerId, byCharge);
      }
      const existing = byCharge.get(detail.chargeId);
      if (existing) {
        existing.earnedMinor += detail.earnedMinor;
        existing.grossMinor += detail.grossMinor;
        if (detail.earnedOn > existing.earnedOn) existing.earnedOn = detail.earnedOn;
      } else {
        byCharge.set(detail.chargeId, {
          chargeId: detail.chargeId,
          earnedMinor: detail.earnedMinor,
          grossMinor: detail.grossMinor,
          earnedOn: detail.earnedOn,
        });
      }
    }
    return grouped;
  })();
  const splitPartnerRows = (() => {
    const ids = new Set<string>();
    for (const partner of projectPartners) ids.add(partner.id);
    for (const row of partnerCollectibles) ids.add(row.partnerId);
    for (const row of partnerEarnings.rows) ids.add(row.partnerId);
    return [...ids].map((partnerId) => {
      const partner = projectPartners.find((p) => p.id === partnerId);
      const line = distributions[0]?.lines.find((row) => row.partnerId === partnerId);
      const targetMinor = targetByPartnerId.get(partnerId) ?? BigInt(0);
      const earnedMinor = earnedByPartnerId.get(partnerId) ?? BigInt(0);
      const stillMinor =
        targetMinor > earnedMinor ? targetMinor - earnedMinor : BigInt(0);
      const shareLabel =
        line?.role === "remainder"
          ? "Remainder"
          : line?.poolShareBps != null
            ? `${(line.poolShareBps / 100).toFixed(0)}% of pool`
            : line
              ? `${(line.shareBps / 100).toFixed(1)}%`
              : "-";
      const effectiveLabel =
        line != null ? `${(line.shareBps / 100).toFixed(1)}% effective` : null;
      const chargeRows = [...(chargesByPartnerId.get(partnerId)?.values() ?? [])]
        .sort((a, b) => b.earnedOn.localeCompare(a.earnedOn))
        .map((item) => {
          const charge = chargeById.get(item.chargeId);
          const milestoneName = charge?.milestoneId
            ? milestoneNameById.get(charge.milestoneId)
            : null;
          const label =
            milestoneName ??
            (charge ? chargeTitle(charge) : "Charge");
          return {
            chargeId: item.chargeId,
            label,
            dateLabel: formatDay(item.earnedOn),
            grossAmountLabel: moneyLabel(item.grossMinor, project.currency),
            netAmountLabel: moneyLabel(item.earnedMinor, project.currency),
            href: tabHref("charges", `charge=${item.chargeId}`),
          };
        });
      return {
        partnerId,
        name: partner?.name ?? "Partner",
        shareLabel,
        effectiveLabel,
        targetLabel: moneyLabel(targetMinor, project.currency),
        grossEarnedLabel: moneyLabel(
          partnerEarnings.rows.find((row) => row.partnerId === partnerId)?.grossMinor ?? BigInt(0),
          project.currency,
        ),
        earnedLabel: moneyLabel(earnedMinor, project.currency),
        targetRemainingLabel: moneyLabel(stillMinor, project.currency),
        progress:
          targetMinor > BigInt(0)
            ? Number(earnedMinor) / Number(targetMinor)
            : null,
        earnedMinor,
        charges: chargeRows,
      };
    });
  })();
  const totalEarnedMinor = partnerEarnings.totalEarnedMinor;

  const primaryCta = !ctx.canWrite ? null : next.cta === "Add milestone" ? (
    <MilestoneForm
      key={`header-milestone-${String(query.new)}`}
      orgSlug={orgSlug}
      projectId={project.id}
      billingMode={project.billingMode}
      defaultOpen={query.new === "milestone"}
      returnHref={tabHref("milestones")}
      triggerSize="default"
      triggerLabel="Add milestone"
    />
  ) : next.cta === "Post this month" ? (
    <PostContractedChargeButton
      orgSlug={orgSlug}
      projectId={project.id}
      billingMode={project.billingMode}
    />
  ) : (
    <Button size="default" nativeButton={false} render={<Link href={nextHref} />}>
      {next.cta}
      <ArrowRight data-icon="inline-end" />
    </Button>
  );

  return (
    <WorkSurface variant="panel">
      <EntityChrome
        title={
          <span className="flex items-center gap-3">
            {project.logoUrl ? (
              <AvatarMark name={project.name} src={project.logoUrl} className="size-12 text-base" />
            ) : null}
            <span className="min-w-0 leading-none">{project.name}</span>
            <StatusChip tone={project.status === "active" ? "active" : "planning"}>
              {STATUS_LABEL[project.status]}
            </StatusChip>
          </span>
        }
        meta={
          <>
            <Link
              href={`/${orgSlug}/clients/${project.clientId}`}
              className="font-medium text-foreground hover:underline"
            >
              {project.clientName}
            </Link>
            <span aria-hidden>·</span>
            <span>{BILLING_MODE_LABEL[project.billingMode]}</span>
            {project.dueOn ? (
              <>
                <span aria-hidden>·</span>
                <span>Due {formatDay(project.dueOn)}</span>
              </>
            ) : null}
            {seeMoney ? (
              <>
                <span aria-hidden>·</span>
                <span className="tabular-nums font-semibold text-foreground">
                  {project.billingMode === "monthly" && project.retainerBasis === "hourly" && project.hourlyRateMinor != null
                    ? `${moneyLabel(project.hourlyRateMinor, project.currency)}/hr`
                    : project.billingMode === "monthly" && project.contractedAmountMinor != null
                    ? `${moneyLabel(project.contractedAmountMinor, project.currency)} / month`
                    : money.totalPriceMinor > BigInt(0)
                    ? `${moneyLabel(money.totalPriceMinor, project.currency)} total`
                    : `${moneyLabel(money.outstandingMinor, project.currency)} due`}
                </span>
              </>
            ) : null}
          </>
        }
        primaryAction={
          ctx.canWrite ? (
            <div className="flex items-center gap-2">
              {primaryCta}
              <ProjectOverflow
                orgSlug={orgSlug}
                project={project}
                clients={settingsClients}
                canDelete={canDeleteModule(ctx, "delivery")}
                settingsOpenInitially={query.settings === "1"}
                returnHref={tabHref(tab)}
                deductions={ctx.deductions}
              />
            </div>
          ) : null
        }
      />

      <TabNav>
      <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border/30 px-3 py-2 [-ms-overflow-style:none] [scrollbar-width:none] sm:px-5 [&::-webkit-scrollbar]:hidden">
        {canAccessProjectTab(ctx.permissions, "overview") ? (
          <SoftTab href={tabHref("overview")} active={tab === "overview"}>
            Overview
          </SoftTab>
        ) : null}
        {canAccessProjectTab(ctx.permissions, "milestones") ? (
          <SoftTab href={tabHref("milestones")} active={tab === "milestones"}>
            Milestones
            {milestones.length > 0 ? ` · ${milestones.length}` : ""}
          </SoftTab>
        ) : null}
        {canAccessProjectTab(ctx.permissions, "work") ? (
          <SoftTab
            href={tabHref("work", `panel=${tracksTime ? "log" : "board"}`)}
            active={tab === "work"}
          >
            Work
            {openTasks > 0 ? ` · ${openTasks}` : ""}
          </SoftTab>
        ) : null}
        {canSeeProjectMoney ? (
          <SoftTab href={tabHref("charges")} active={tab === "charges"}>
            Money
            {money.outstandingMinor > BigInt(0) ? (
              <span className="hidden sm:inline">
                {` · ${moneyLabel(money.outstandingMinor, project.currency)}`}
              </span>
            ) : null}
          </SoftTab>
        ) : null}
        {canAccessProjectTab(ctx.permissions, "documents") ? (
          <SoftTab href={tabHref("documents")} active={tab === "documents"}>
            Documents
            {docsCount > 0 ? ` · ${docsCount}` : ""}
          </SoftTab>
        ) : null}
        {canAccessProjectTab(ctx.permissions, "credentials") ? (
          <SoftTab href={tabHref("credentials")} active={tab === "credentials"}>
            Credentials
            {credentials.length > 0 ? ` · ${credentials.length}` : ""}
          </SoftTab>
        ) : null}
      </div>

      <TabPanel>
      <HubBody
        className={cn(
          "gap-4",
          tab === "work" && panel === "board" && "overflow-hidden",
        )}
      >
        {tab === "overview" ? (
          <div
            className={
              seeMoney
                ? "grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(22rem,26rem)] lg:items-start"
                : "grid gap-5 lg:items-start"
            }
          >
            <div className="min-w-0 space-y-4">
              <div className="flex flex-wrap gap-x-5 gap-y-2 rounded-3xl bg-muted/40 px-4 py-3 text-sm ring-1 ring-border/30">
                <Link
                  href={tabHref("work", `panel=${tracksTime ? "log" : "board"}`)}
                  className="hover:text-foreground"
                >
                  <span className="text-muted-foreground">Tasks </span>
                  <span className="font-semibold tabular-nums">{openTasks}</span>
                </Link>
                <Link href={tabHref("milestones")} className="hover:text-foreground">
                  <span className="text-muted-foreground">Ready </span>
                  <span className="font-semibold tabular-nums">{unbilledMilestones.length}</span>
                </Link>
                {seeMoney ? (
                  <Link href={tabHref("charges")} className="hover:text-foreground">
                    <span className="text-muted-foreground">Owed </span>
                    <span className="font-semibold tabular-nums">
                      {moneyLabel(money.outstandingMinor, project.currency)}
                    </span>
                  </Link>
                ) : null}
                <Link href={tabHref("documents")} className="hover:text-foreground">
                  <span className="text-muted-foreground">Docs </span>
                  <span className="font-semibold tabular-nums">{docsCount}</span>
                </Link>
                {seeMoney && money.totalPriceMinor > BigInt(0) ? (
                  <span className="ml-auto">
                    <span className="text-muted-foreground">Total </span>
                    <span className="font-semibold tabular-nums">
                      {moneyLabel(money.totalPriceMinor, project.currency)}
                    </span>
                  </span>
                ) : null}
              </div>

              <NextStepCard
                title={next.title}
                body={next.detail}
                action={
                  ctx.canWrite && next.cta !== "Add milestone" ? (
                    <Button size="sm" nativeButton={false} render={<Link href={nextHref} />}>
                      {next.cta}
                      <ArrowRight data-icon="inline-end" />
                    </Button>
                  ) : null
                }
              />

              {needsPartners ? (
                <NextStepCard
                  title="Add partners"
                  body="Who earns on this project"
                  action={
                    <ManageProjectPartnersDialog
                      orgSlug={orgSlug}
                      projectId={project.id}
                      assigned={projectPartners}
                      available={partners}
                      currentUserId={ctx.userId}
                      triggerLabel="Add"
                      triggerVariant="outline"
                    />
                  }
                />
              ) : null}

              {needsSplit ? (
                <NextStepCard
                  title="Set build pool"
                  body="Pool vs remainder split"
                  action={
                    <ProjectSplitDialog
                      orgSlug={orgSlug}
                      currency={project.currency}
                      projects={splitProjects}
                      partners={projectPartners}
                      initialSplit={splitSeed}
                      defaultProjectId={project.id}
                      triggerLabel="Set"
                      triggerVariant="outline"
                    />
                  }
                />
              ) : null}

              {(project.billingMode === "milestones" ||
                project.billingMode === "single_charge" ||
                milestones.length > 0) && (
                <HubSection
                  title="Milestones"
                  action={
                    <Button
                      size="sm"
                      variant="outline"
                      nativeButton={false}
                      render={<Link href={tabHref("milestones")} />}
                    >
                      View all
                    </Button>
                  }
                >
                  {overviewMilestones.length === 0 ? (
                    <EmptyState icon={Flag}
                      title="No milestones yet"
                      body="Add the first billable slice from the header or Milestones tab."
                    />
                  ) : (
                    <ul className="divide-y divide-border/35 overflow-hidden rounded-3xl bg-card/60 ring-1 ring-border/30">
                      {overviewMilestones.map((item, index) => {
                        const charge = chargesByMilestone.get(item.id);
                        const life = milestoneBillingLife(item, charge);
                        const tone =
                          life === "paid"
                            ? "paid"
                            : life === "overdue"
                              ? "overdue"
                              : life === "unbilled"
                                ? "planning"
                                : "due";
                        return (
                          <li key={item.id}>
                            <Link
                              href={tabHref("milestones")}
                              className="flex items-center justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-muted/50"
                            >
                              <div className="min-w-0">
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                  <p className="truncate text-sm font-medium">
                                    <span className="mr-1.5 text-muted-foreground">
                                      M{index + 1}
                                    </span>
                                    {item.name}
                                  </p>
                                  <StatusChip tone={tone}>
                                    {milestoneBillingLabel(
                                      life,
                                      item.amountMinor,
                                      allowsMilestoneBilling(project.billingMode),
                                    )}
                                  </StatusChip>
                                </div>
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {item.dueOn ? `Due ${formatDay(item.dueOn)}` : "No due date"}
                                </p>
                              </div>
                              {seeMoney ? (
                                <p className="shrink-0 text-sm font-semibold tabular-nums tracking-tight">
                                  {item.amountMinor != null && item.amountMinor > BigInt(0)
                                    ? moneyLabel(item.amountMinor, project.currency)
                                    : "Amount needed"}
                                </p>
                              ) : null}
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </HubSection>
              )}
            </div>

            {seeMoney ? (
              <ProjectOverviewRail
                currency={project.currency}
                money={money}
                feeBps={feeBps}
                feeMinor={feeMinor}
                netTotalMinor={netTotalMinor}
                poolAmountMinor={poolAmountMinor}
                totalEarnedMinor={totalEarnedMinor}
                splitRows={splitPartnerRows}
                splitHref={tabHref("charges")}
                perMonth={project.billingMode === "monthly" && project.retainerBasis !== "hourly"}
              />
            ) : null}
          </div>
        ) : null}

        {tab === "milestones" ? (
          <HubSection
            id="milestones"
            title="Milestones"
            action={
              showMilestoneComposer ? (
                <MilestoneForm
                  key="section-milestone"
                  orgSlug={orgSlug}
                  projectId={project.id}
                  billingMode={project.billingMode}
                  returnHref={tabHref("milestones")}
                  triggerVariant="outline"
                  triggerSize="default"
                />
              ) : null
            }
          >
            <p className="px-4 pb-3 text-sm text-muted-foreground sm:px-5">
              Track delivery here. Set amounts and manage billing from Money.
            </p>
            {milestones.length === 0 ? (
              <EmptyState icon={Flag}
                title="No milestones yet"
                body="Name a billable slice: amount optional until you’re ready to charge."
              />
            ) : (
              <MilestoneStudioList
                orgSlug={orgSlug}
                projectId={project.id}
                billingMode={project.billingMode}
                feeBps={project.defaultFeeBps}
                currency={project.currency}
                milestones={milestones}
                itemsByMilestone={Object.fromEntries(milestoneItemsById)}
                chargeByMilestone={chargesByMilestone}
                taskByMilestone={boardTaskByMilestone}
                canWrite={ctx.canWrite}
                showMoney={seeMoney}
                showBillingActions={false}
                collectBaseHref={tabHref("charges", "collect=1")}
                workHref={tabHref("work", "panel=board")}
                highlightMilestoneId={billId}
              />
            )}
          </HubSection>
        ) : null}

        {tab === "work" ? (
          <HubSection
            id="work"
            title="Work"
            className={
              panel === "board" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : undefined
            }
            action={
              <div className="flex flex-wrap items-center justify-between gap-3">
                <FilterChips className="px-0 py-0">
                  {tracksTime ? (
                    <FilterChip href={tabHref("work", "panel=log")} active={panel === "log"}>
                      Log
                    </FilterChip>
                  ) : null}
                  <FilterChip href={tabHref("work", "panel=board")} active={panel === "board"}>
                    Board · {openTasks}
                  </FilterChip>
                </FilterChips>
                <MonthlyTimesheetExport
                  orgSlug={orgSlug}
                  projectId={project.id}
                  projectName={project.name}
                  clientName={project.clientName}
                  currency={project.currency}
                  canEmail={ctx.canWrite}
                  contacts={timesheetContacts}
                  entries={logs.map((log) => ({
                    workedOn: log.workedOn,
                    task: log.taskId ? tasks.find((task) => task.id === log.taskId)?.title ?? "" : "",
                    description: log.description ?? "",
                    hoursMillis: log.hoursMillis,
                    hourlyRateMinor: log.hourlyRateMinor?.toString() ?? null,
                    fixedMinor: log.fixedMinor?.toString() ?? null,
                  }))}
                />
              </div>
            }
          >
            {panel === "board" ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden lane-inset">
                <KanbanBoard
                  orgSlug={orgSlug}
                  scope="project"
                  projectId={project.id}
                  columns={columns}
                  columnsLocked={boardSettings.shared}
                  columnsSettingsHref={
                    boardSettings.shared && (ctx.role === "owner" || ctx.role === "admin")
                      ? `/${orgSlug}/settings?tab=board`
                      : undefined
                  }
                  tasks={tasks}
                  milestones={milestones.flatMap((item, index) =>
                    item.projectId === project.id
                      ? [{ id: item.id, name: `M${index + 1} · ${item.name}` }]
                      : [],
                  )}
                  taskMilestoneRefs={taskMilestoneRefs}
                  comments={comments}
                  canWrite={ctx.canWrite}
                  currentUserId={ctx.userId}
                  assignees={orgMembers
                    .filter((member) => member.status === "active")
                    .map((member) => ({
                      userId: member.userId,
                      label: member.isYou
                        ? "You"
                        : member.displayName ||
                          member.email ||
                          `Member ${member.userId.slice(0, 8)}`,
                      avatarUrl: member.avatarUrl ?? null,
                    }))}
                  className="min-h-0 flex-1"
                />
              </div>
            ) : (
              <>
              <TaskClocks
                orgSlug={orgSlug}
                tasks={tasks}
                canWrite={ctx.canWrite}
                currency={project.currency}
                defaultRateMinor={project.hourlyRateMinor ?? lastRate}
              />
              {logs.length === 0 ? (
              <EmptyState icon={CalendarClock}
                title="Log the first hours"
                body="Move a card to Doing to start its clock and to Done to log it, or enter a start and end time below."
              />
            ) : (
              <ol className="space-y-2">
                {logs.map((log) => {
                  const logTask = log.taskId ? tasks.find((task) => task.id === log.taskId) : null;
                  const amount = log.fixedMinor != null
                    ? log.fixedMinor
                    : log.hoursMillis != null && log.hourlyRateMinor != null
                      ? grossFromHours(log.hoursMillis / 1000, log.hourlyRateMinor)
                      : null;
                  return (
                  <li
                    key={log.id}
                    className="grid gap-3 rounded-2xl bg-muted/30 px-4 py-3 ring-1 ring-border/40 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center sm:gap-6"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <p className="text-sm font-semibold">
                        {formatDay(log.workedOn)}
                        {log.startedAt && log.endedAt ? (
                          <LogTimeRange startedAt={log.startedAt} endedAt={log.endedAt} />
                        ) : null}
                        </p>
                        {logTask ? <span className="truncate text-xs text-muted-foreground">Task · {logTask.title}</span> : null}
                      </div>
                      <p className="mt-1 truncate text-sm">{log.description || "Work logged"}</p>
                    </div>
                    <div className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground sm:justify-end">
                      <span className="font-medium text-foreground">{log.fixedMinor != null ? "Fixed" : `${log.hoursMillis != null ? formatHoursMillis(log.hoursMillis) : "—"} h`}</span>
                      {log.hourlyRateMinor != null ? <span>× {moneyLabel(log.hourlyRateMinor, project.currency)}/h</span> : null}
                    </div>
                    <div className="flex items-center justify-between gap-4 sm:min-w-36 sm:justify-end">
                      <span className="text-sm font-semibold tabular-nums">{amount == null ? "—" : moneyLabel(amount, project.currency)}</span>
                      <StatusChip tone={log.chargeId ? "paid" : "due"}>{log.chargeId ? "Charged" : "Unbilled"}</StatusChip>
                    </div>
                  </li>
                  );
                })}
              </ol>
            )}
              </>
            )}
          </HubSection>
        ) : null}

        {tab === "charges" ? (
          <div className="space-y-4">
            <HubSection title="Project money">
              <div className="px-4 py-4 sm:px-5">
                <p className="mb-3 text-sm text-muted-foreground">
                  Billing and collections for this project
                </p>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
                  {[
                    { label: "Project value", amount: money.totalPriceMinor },
                    { label: "Billed", amount: money.billedMinor },
                    { label: "Unbilled", amount: unbilledMinor },
                    { label: "Collected", amount: money.collectedMinor },
                    { label: "Open balance", amount: money.outstandingMinor },
                  ].map((item) => (
                    <div key={item.label} className="rounded-2xl bg-muted/35 px-4 py-3 ring-1 ring-border/30">
                      <p className="text-xs text-muted-foreground">{item.label}</p>
                      <p className="mt-1 text-lg font-semibold tabular-nums">
                        {moneyLabel(item.amount, project.currency)}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            </HubSection>
            {milestonesNeedingAmount.length > 0 ? (
              <HubSection
                id="need-billing-amount"
                title="Need a billing amount"
                action={ctx.canWrite ? (
                  <MilestoneAmountsSheet
                    orgSlug={orgSlug}
                    projectId={project.id}
                    projectName={project.name}
                    currency={project.currency}
                    milestones={milestonesNeedingAmount.map((item) => ({
                      id: item.id,
                      name: item.name,
                      amountMinor: item.amountMinor,
                    }))}
                    defaultOpen={query.prices === "1"}
                    returnHref={tabHref("charges")}
                  />
                ) : undefined}
              >
                <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
                  Set a positive amount before these milestones can be charged.
                </p>
                <ul className="divide-y divide-border/20">
                  {milestonesNeedingAmount.map((item) => (
                    <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
                      <div>
                        <p className="text-sm font-medium">{item.name}</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {item.dueOn ? `Due ${formatDay(item.dueOn)}` : "No due date"}
                        </p>
                      </div>
                      <MilestoneAmountSheet
                        orgSlug={orgSlug}
                        milestoneId={item.id}
                        milestoneName={item.name}
                        currency={project.currency}
                        initialAmountMinor={item.amountMinor}
                      />
                    </li>
                  ))}
                </ul>
              </HubSection>
            ) : null}
            {unbilledMilestones.length > 0 ? (
              <HubSection id="ready-to-bill" title="Unbilled milestones">
                <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
                  Post a charge for a milestone here. It will appear in project activity and the studio ledger.
                </p>
                <ul className="divide-y divide-border/20">
                  {unbilledMilestones.map((item) => (
                    <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{item.name}</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {item.dueOn ? `Due ${formatDay(item.dueOn)}` : "No due date"}
                          {item.status === "completed" ? " · Delivery complete" : " · In delivery"}
                        </p>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="text-sm font-semibold tabular-nums">
                          {moneyLabel(item.amountMinor ?? BigInt(0), project.currency)}
                        </span>
                        {ctx.canWrite ? (
                          <BillMilestoneButton
                            orgSlug={orgSlug}
                            projectId={project.id}
                            milestoneId={item.id}
                            billingMode={project.billingMode}
                            label="Post charge"
                          />
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </HubSection>
            ) : null}
            {canAccessProjectTab(ctx.permissions, "charges") ? (
              <HubSection
                id="charges"
                title="Money activity"
                action={finance.charges.length > 0 ? chargeAction : undefined}
              >
                {finance.charges.length === 0 ? (
                  <EmptyState icon={Coins}
                    title="No charges yet"
                    body={
                      project.billingMode === "monthly" && project.retainerBasis === "hourly"
                        ? "Log the month's hours, then post one charge for them. Tax and deductions come off before the split."
                        : isHourly
                          ? "Every work log posts a charge. Log hours to post the first amount."
                          : project.billingMode === "monthly"
                            ? "Post the monthly amount. Tax and deductions come off before the split."
                            : allowsContractedProjectCharge(project.billingMode)
                              ? "Post the contracted amount, or charge a milestone, to post the first amount."
                              : "Post charges from Unbilled milestones above."
                    }
                    action={chargeAction}
                  />
                ) : (
                  <>
                    <ChargeRows
                      orgSlug={orgSlug}
                      charges={finance.charges}
                      canWrite={ctx.canWrite}
                      activeChargeId={selectedChargeId}
                      allocations={finance.allocations}
                      payments={finance.payments}
                      rowAction={ctx.canWrite && canWriteModule(ctx.permissions, "finance")
                        ? (charge) => (
                            <CreateInvoiceForChargeButton
                              orgSlug={orgSlug}
                              chargeId={charge.id}
                              invoice={(invoiceLinks as Awaited<ReturnType<typeof listProjectInvoiceLinks>>)[charge.id]}
                            />
                          )
                        : undefined}
                    />
                    {ctx.canWrite && money.outstandingMinor > BigInt(0) ? (
                      <div className="mt-4">
                        <CollectComposer
                          key={`${project.clientId}-${selectedChargeId ?? ""}`}
                          orgSlug={orgSlug}
                          clientId={project.clientId}
                          targets={collectTargets(finance.charges)}
                          defaultChargeId={selectedChargeId}
                        />
                      </div>
                    ) : null}
                  </>
                )}
              </HubSection>
            ) : null}
          </div>
        ) : null}

        {tab === "charges" && canSeeSplit ? (
          <div className="space-y-4">
            <HubSection
              title="Economics"
              action={
                ctx.canWrite ? (
                  <div
                    className={cn(
                      "grid w-full gap-1.5 sm:flex sm:w-auto sm:flex-wrap [&_button]:h-8 [&_button]:w-full [&_button]:px-2 [&_button]:text-xs sm:[&_button]:w-auto sm:[&_button]:px-3 sm:[&_button]:text-sm",
                      projectPartners.some((partner) => partner.active)
                        ? "grid-cols-3"
                        : "grid-cols-2",
                    )}
                  >
                    <ManageProjectTeamDialog
                      orgSlug={orgSlug}
                      projectId={project.id}
                      members={projectMembers}
                      orgMembers={orgMembers}
                      triggerLabel="Team"
                      triggerVariant="outline"
                    />
                    <ManageProjectPartnersDialog
                      orgSlug={orgSlug}
                      projectId={project.id}
                      assigned={projectPartners}
                      available={partners}
                      currentUserId={ctx.userId}
                      triggerLabel="Partners"
                      triggerVariant="outline"
                    />
                    {projectPartners.some((partner) => partner.active) ? (
                      <ProjectSplitDialog
                        orgSlug={orgSlug}
                        currency={project.currency}
                        projects={splitProjects}
                        partners={projectPartners}
                        initialSplit={splitSeed}
                        defaultProjectId={project.id}
                        triggerLabel={needsSplit ? "Set split" : "Edit split"}
                        triggerVariant={needsSplit ? "default" : "outline"}
                        triggerSize="sm"
                        triggerIcon={null}
                      />
                    ) : null}
                  </div>
                ) : null
              }
            >
              <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
                <div className="col-span-2 rounded-2xl bg-muted/40 px-4 py-3 ring-1 ring-border/30 sm:rounded-[1.5rem] sm:px-5 sm:py-4 lg:col-span-2">
                  <div className="flex flex-wrap items-end justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[10px] font-semibold tracking-[0.08em] text-muted-foreground uppercase sm:text-[11px]">
                        Distributable
                      </p>
                      <p className="mt-1 font-heading text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">
                        {netTotalMinor > BigInt(0)
                          ? moneyLabel(netTotalMinor, project.currency)
                          : "-"}
                      </p>
                      <p className="mt-1 text-[11px] text-muted-foreground sm:text-xs">
                        After{" "}
                        {feeBps > 0
                          ? `${(feeBps / 100).toFixed(feeBps % 100 === 0 ? 0 : 2)}% `
                          : ""}
                        platform fee
                        {feeMinor > BigInt(0)
                          ? ` (−${moneyLabel(feeMinor, project.currency)})`
                          : ""}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] font-semibold tracking-[0.08em] text-muted-foreground uppercase sm:text-[11px]">
                        Client total
                      </p>
                      <p className="mt-1 text-base font-semibold tabular-nums sm:text-lg">
                        {money.totalPriceMinor > BigInt(0)
                          ? moneyLabel(money.totalPriceMinor, project.currency)
                          : "-"}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="rounded-2xl bg-card px-3.5 py-3 ring-1 ring-border/30 sm:rounded-[1.35rem] sm:px-4">
                  <p className="text-[10px] font-semibold tracking-[0.08em] text-emerald-700 uppercase dark:text-emerald-300">
                    Earned
                  </p>
                  <p className="mt-1 font-heading text-lg font-semibold tracking-tight tabular-nums text-emerald-800 sm:text-xl dark:text-emerald-200">
                    {moneyLabel(totalEarnedMinor, project.currency)}
                  </p>
                  <p className="mt-1 truncate text-[10px] text-muted-foreground sm:text-[11px]">
                    Collected {moneyLabel(money.collectedMinor, project.currency)}
                  </p>
                </div>

                <div className="rounded-2xl bg-card px-3.5 py-3 ring-1 ring-border/30 sm:rounded-[1.35rem] sm:px-4">
                  <p className="text-[10px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                    Target pool
                  </p>
                  <p className="mt-1 text-lg font-semibold tabular-nums sm:text-xl">
                    {poolAmountMinor != null
                      ? moneyLabel(poolAmountMinor, project.currency)
                      : "-"}
                  </p>
                  <p className="mt-1 truncate text-[10px] text-muted-foreground sm:text-[11px]">
                    Remainder{" "}
                    {poolAmountMinor != null && netTotalMinor > BigInt(0)
                      ? moneyLabel(
                          netTotalMinor > poolAmountMinor
                            ? netTotalMinor - poolAmountMinor
                            : BigInt(0),
                          project.currency,
                        )
                      : "-"}
                  </p>
                </div>
              </div>

              {distributions[0] ? (
                <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                  {formatPoolSplitSummary({
                    poolAmountMinor: distributions[0].poolAmountMinor,
                    projectTotalMinor: netTotalMinor,
                    lines: distributions[0].lines,
                    partnerName: (id) =>
                      projectPartners.find((p) => p.id === id)?.name ?? "Partner",
                    money: (minor) => moneyLabel(minor, project.currency),
                  })}
                </p>
              ) : null}
            </HubSection>

            <HubSection title="Partners">
              {splitPartnerRows.length === 0 ? (
                <EmptyState icon={Handshake}
                  title={needsPartners ? "No partners yet" : "No split yet"}
                  body={
                    needsPartners
                      ? "Assign who earns on this project, then set the build pool."
                      : "Set a pool vs remainder split to see target collectibles."
                  }
                  action={
                    ctx.canWrite ? (
                      needsPartners ? (
                        <ManageProjectPartnersDialog
                          orgSlug={orgSlug}
                          projectId={project.id}
                          assigned={projectPartners}
                          available={partners}
                          currentUserId={ctx.userId}
                          triggerLabel="Add partners"
                        />
                      ) : (
                        <ProjectSplitDialog
                          orgSlug={orgSlug}
                          currency={project.currency}
                          projects={splitProjects}
                          partners={projectPartners}
                          initialSplit={splitSeed}
                          defaultProjectId={project.id}
                          triggerLabel="Set split"
                        />
                      )
                    ) : undefined
                  }
                />
              ) : (
                <>
                  <SplitPartnerTable rows={splitPartnerRows} />
                  <p className="mt-3 text-xs text-muted-foreground">
                    Gross earned is before the platform fee; net earned and target are after fees. Earned is posted from{" "}
                    {project.earnOn === "receipt"
                      ? "collections (earn on receipt)"
                      : "charges (earn on charge)"}
                    . Expand a partner to see the charges that built their earned total. Target remaining is unearned target, not an unpaid payout balance.
                  </p>
                  {canAccessModule(ctx.permissions, "partners") ? (
                    <Link
                      href={`/${orgSlug}/partners`}
                      className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      View partner balances and record payouts <ArrowRight className="size-3.5" />
                    </Link>
                  ) : null}
                </>
              )}
            </HubSection>

            {ctx.canWrite || projectMembers.length > 0 ? (
              <HubSection title="Access">
                {projectMembers.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    Owners & admins always have access. Add leads or members for scoped access.
                  </p>
                ) : (
                  <ul className="divide-y divide-border/35 overflow-hidden rounded-3xl ring-1 ring-border/30">
                    {projectMembers.map((member) => (
                      <li
                        key={member.id}
                        className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm"
                      >
                        <span>
                          {member.isYou ? "You" : `Member ${member.userId.slice(0, 8)}`}
                        </span>
                        <span className="text-[11px] capitalize text-muted-foreground">
                          {member.role}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </HubSection>
            ) : null}
          </div>
        ) : null}

        {tab === "documents" ? (
          <HubSection title="Documents" className="flex flex-1 flex-col">
            <ProjectDocumentsHub
              orgSlug={orgSlug}
              projectId={project.id}
              clientId={project.clientId}
              documents={projectDocs.map((doc) => ({
                id: doc.id,
                title: doc.title,
                kind: doc.kind,
                status: doc.status,
                projectId: doc.projectId,
                mentionCount: doc.mentionCount,
                mentionedVia: doc.mentionedVia,
                excerpt: doc.excerpt,
              }))}
              attachable={attachableDocs.map((doc) => ({
                id: doc.id,
                title: doc.title,
                kind: doc.kind,
                status: doc.status,
                projectId: doc.projectId,
              }))}
              files={projectFiles}
              canWrite={ctx.canWrite}
              createDocument={
                ctx.canWrite ? (
                  <CreateDocumentDialog
                    orgSlug={orgSlug}
                    triggerLabel="New in Docs"
                    triggerVariant="outline"
                    defaultClientId={project.clientId}
                    defaultProjectId={project.id}
                    clients={[{ id: project.clientId, name: project.clientName }]}
                    projects={[
                      {
                        id: project.id,
                        name: project.name,
                        clientId: project.clientId,
                      },
                    ]}
                  />
                ) : null
              }
            />
          </HubSection>
        ) : null}

        {tab === "credentials" ? (
          <HubSection title="Credentials">
            <CredentialsVault
              orgSlug={orgSlug}
              projectId={project.id}
              credentials={credentials}
              team={credentialPeople.team}
              always={credentialPeople.always}
              people={credentialPeople.all}
              canCreate={ctx.canWrite}
              configured={isSecretsConfigured()}
            />
          </HubSection>
        ) : null}
      </HubBody>

      {tab === "work" && tracksTime && panel === "log" && ctx.canWrite ? (
        <WorkLogComposer
          orgSlug={orgSlug}
          projectId={project.id}
          billingMode={project.billingMode}
          milestones={milestones}
          currency={project.currency}
          defaultFeeBps={project.defaultFeeBps}
          defaultHourlyRateMinor={project.hourlyRateMinor ?? lastRate}
          tasks={tasks.map((task) => ({ id: task.id, title: task.title }))}
        />
      ) : null}
      </TabPanel>
      </TabNav>
    </WorkSurface>
  );
}
