import Link from "next/link";
import { PageShell } from "@/components/studio/composer";
import {
  FilterChip,
  FilterChips,
  NextStepCard,
  StudioToolbar,
  WorkSurface,
  moneyFill,
} from "@/components/studio/chrome";
import {
  DotStackChart,
  PillTrack,
  ProjectMoneyCurves,
  SoftStatCard,
} from "@/components/studio/charts";
import { MoneyDonut, MONEY_COLORS } from "@/components/studio/money-donut";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/studio/empty-state";
import { ArrowRight, Target, Users } from "lucide-react";
import { listClients, listOrgActivity } from "@/modules/clients/queries";
import { listLeads, listLeadStages } from "@/modules/crm/queries";
import {
  isClosedStage,
  openPipelineStages,
  stagesOrDefault,
} from "@/modules/crm/types";
import { projectMoneyStats } from "@/modules/delivery/board";
import { listProjectBoard } from "@/modules/delivery/queries";
import { clientMoneySnapshot, moneyLabel } from "@/modules/finance/ledger";
import { dueThisMonthMinor, groupChargesByClient } from "@/modules/finance/presentation";
import { loadMonthlyStatements, loadOrgDashboard, loadOrgFinance } from "@/modules/finance/queries";
import { requireOrg } from "@/modules/identity/org";
import { canAccessModule, canSeeMoney } from "@/modules/identity/permissions";
import { loadOpsQueue } from "@/modules/ops/queries";
import { loadPartnerBalances, loadUserPartnerEarnings } from "@/modules/partners/queries";
import { JOURNEY } from "@/shared/journey-copy";
import { asIsoCurrency, formatMoney, type IsoCurrency } from "@/shared/money";

function activityCopy(verb: string, clientName: string | null, entityType?: string) {
  const who = clientName ?? "a client";
  switch (verb) {
    case "created":
      return entityType === "project" ? "Created a project" : `Created ${who}`;
    case "updated":
      return entityType === "project" ? "Updated a project" : `Updated ${who}`;
    case "contact_added":
      return `Added a contact on ${who}`;
    case "archived":
      return `Archived ${who}`;
    case "charged":
      return `Posted a charge for ${who}`;
    case "paid":
      return `Recorded a payment from ${who}`;
    case "refunded":
      return `Recorded a refund for ${who}`;
    case "voided":
      return "Cancelled a ledger row";
    case "logged":
      return "Logged work";
    case "tasked":
      return "Added a task";
    case "lead_created":
      return "Added a lead";
    case "lead_won":
      return "Won a lead";
    case "invoice_issued":
      return "Issued an invoice";
    default:
      return verb.replaceAll("_", " ");
  }
}

function relativeDay(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
  }).format(date);
}

function monthKeys(count: number) {
  const keys: string[] = [];
  const now = new Date();
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return keys;
}

function monthShort(yearMonth: string) {
  const [y, m] = yearMonth.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { month: "short" }).format(
    new Date(Date.UTC(y, m - 1, 1)),
  );
}

function earningsLabel(
  totals: { currency: IsoCurrency; amountMinor: bigint }[],
  fallback: IsoCurrency,
) {
  if (totals.length === 0) return moneyLabel(BigInt(0), fallback);
  return totals
    .map((row) => `${moneyLabel(row.amountMinor, row.currency)} ${row.currency}`)
    .join(" · ");
}

export default async function DashboardPage({
  params,
  searchParams,
}: PageProps<"/[orgSlug]">) {
  const { orgSlug } = await params;
  const query = await searchParams;
  const ctx = await requireOrg(orgSlug);
  const seeMoney = canSeeMoney(ctx.permissions);
  const seePartners = canAccessModule(ctx.permissions, "partners");
  const seeCrm = ctx.org.modules.crm && canAccessModule(ctx.permissions, "crm");
  const months = monthKeys(6);
  const currentMonth = months[months.length - 1] ?? new Date().toISOString().slice(0, 7);

  const [
    dashLoaded,
    finance,
    board,
    clients,
    balances,
    leads,
    leadStages,
    opsQueueRaw,
    defaultStatements,
    activityRows,
    myEarnings,
  ] = await Promise.all([
    seeMoney ? loadOrgDashboard(orgSlug) : Promise.resolve(null),
    seeMoney ? loadOrgFinance(orgSlug) : Promise.resolve(null),
    listProjectBoard(orgSlug),
    listClients(orgSlug),
    seeMoney && seePartners
      ? loadPartnerBalances(orgSlug).catch(() => [])
      : Promise.resolve([]),
    seeCrm ? listLeads(orgSlug).catch(() => []) : Promise.resolve([]),
    seeCrm ? listLeadStages(orgSlug).catch(() => []) : Promise.resolve([]),
    loadOpsQueue(orgSlug).catch(() => []),
    seeMoney ? loadMonthlyStatements(orgSlug, months) : Promise.resolve([]),
    seeMoney ? Promise.resolve([]) : listOrgActivity(orgSlug, 30).catch(() => []),
    seeMoney && seePartners
      ? loadUserPartnerEarnings(orgSlug, ctx.userId, currentMonth).catch(() => ({ total: [], thisMonth: [] }))
      : Promise.resolve({ total: [], thisMonth: [] }),
  ]);

  const names = new Map(clients.map((client) => [client.id, client.name]));
  const dash = dashLoaded ?? {
    currency: ctx.org.defaultCurrency,
    outstandingMinor: BigInt(0),
    overdueMinor: BigInt(0),
    billedMinor: BigInt(0),
    collectedMinor: BigInt(0),
    clientCount: clients.length,
    projectCount: 0,
    openChargeCount: 0,
    paymentCount: 0,
    recentClients: [],
    activities: activityRows.map((row) => ({
      ...row,
      clientName: row.entityId ? (names.get(row.entityId) ?? null) : null,
    })),
  };

  let opsQueue = opsQueueRaw;
  if (!seeMoney) {
    opsQueue = opsQueue.filter(
      (item) =>
        item.amountMinor == null &&
        item.verb !== "collect" &&
        item.verb !== "bill" &&
        item.verb !== "settle",
    );
  } else if (!seePartners) {
    opsQueue = opsQueue.filter((item) => item.verb !== "settle");
  }

  const stages = stagesOrDefault(leadStages);
  const emptyStudio = clients.length === 0;
  const availableCurrencies = [...new Set([
    ctx.org.defaultCurrency,
    ...board.map((row) => row.project.currency),
    ...(finance?.charges.map((charge) => charge.currency) ?? []),
    ...(finance?.payments.map((payment) => payment.currency) ?? []),
  ])].sort() as IsoCurrency[];
  const requestedCurrency = asIsoCurrency(typeof query.currency === "string" ? query.currency : "", ctx.org.defaultCurrency);
  const currency = seeMoney && ctx.org.features.multiCurrency && availableCurrencies.includes(requestedCurrency)
    ? requestedCurrency
    : ctx.org.defaultCurrency;
  const doNext = opsQueue.find((item) => !item.currency || item.currency === currency) ?? null;
  const selectedCharges = finance?.charges.filter((charge) => charge.currency === currency) ?? [];
  const selectedChargeIds = new Set(selectedCharges.map((charge) => charge.id));
  const selectedPayments = finance?.payments.filter((payment) => payment.currency === currency) ?? [];
  const selectedAllocations = finance?.allocations.filter((allocation) => selectedChargeIds.has(allocation.chargeId)) ?? [];
  const moneySnapshot = finance
    ? clientMoneySnapshot(selectedCharges, selectedPayments, selectedAllocations)
    : null;
  const monthDueMinor = dueThisMonthMinor(selectedCharges.filter((charge) => charge.status !== "void"));
  const statements = currency === ctx.org.defaultCurrency
    ? defaultStatements
    : seeMoney ? await loadMonthlyStatements(orgSlug, months, undefined, currency) : [];


  const projectRows =
    finance != null
      ? board
          .map((row) => {
            const projectCharges = finance.charges.filter(
              (charge) => charge.projectId === row.project.id,
            );
            const money = projectMoneyStats(row.project, projectCharges);
            return { project: row.project, money, openTasks: row.openTasks };
          })
          .filter(
            (row) =>
              row.money.totalPriceMinor > BigInt(0) ||
              row.money.outstandingMinor > BigInt(0) ||
              row.money.collectedMinor > BigInt(0),
          )
          .sort((a, b) => Number(b.money.remainingMinor - a.money.remainingMinor))
      : [];

  const orgRemaining = projectRows
    .filter((row) => row.project.currency === currency)
    .reduce((sum, row) => sum + row.money.remainingMinor, BigInt(0));
  const unbilledMinor =
    finance != null && orgRemaining > (moneySnapshot?.outstandingMinor ?? BigInt(0))
      ? orgRemaining - (moneySnapshot?.outstandingMinor ?? BigInt(0))
      : BigInt(0);

  const activeProjects = board.filter(
    (row) => row.project.status === "active" || row.project.status === "planning",
  ).length;
  const openTasks = board.reduce((sum, row) => sum + row.openTasks, 0);
  const partnerPayableByCurrency = new Map<IsoCurrency, bigint>();
  if (seeMoney && seePartners) {
    for (const row of balances) {
      if (!row.active) continue;
      partnerPayableByCurrency.set(
        row.currency,
        (partnerPayableByCurrency.get(row.currency) ?? BigInt(0)) + row.payableMinor,
      );
    }
  }
  const partnerPayableRows = [...partnerPayableByCurrency]
    .filter(([code]) => code === currency)
    .map(([code, amountMinor]) => ({ currency: code, amountMinor }));
  if (seeMoney && seePartners && partnerPayableRows.length === 0) {
    partnerPayableRows.push({ currency, amountMinor: BigInt(0) });
  }

  const owingGroups =
    finance != null
      ? groupChargesByClient(
          selectedCharges.filter(
            (charge) => charge.status !== "void" && charge.outstandingMinor > BigInt(0),
          ),
          names,
        ).slice(0, 6)
      : [];

  const pipelineStages = openPipelineStages(stages);
  const openLeads = leads.filter((lead) => !isClosedStage(lead.stage, stages));
  const pipelineValue = openLeads.filter((lead) => lead.currency === currency).reduce(
    (sum, lead) => sum + (lead.estimatedValueMinor ?? BigInt(0)),
    BigInt(0),
  );
  const stageCounts = pipelineStages.map((stage) => ({
    stage: stage.slug,
    label: stage.name,
    count: leads.filter((lead) => lead.stage === stage.slug).length,
  }));
  const maxStage = Math.max(1, ...stageCounts.map((row) => row.count));

  const collectionTrend = months.map((month) => {
    const statement = statements.find((row) => row.yearMonth === month);
    const collected = statement?.payments ?? BigInt(0);
    return { month, collected };
  });

  const moneyActivityVerbs = new Set([
    "charged",
    "paid",
    "refunded",
    "voided",
    "invoice_issued",
  ]);
  const recentActivities = seeMoney
    ? dash.activities
    : dash.activities.filter((row) => !moneyActivityVerbs.has(row.verb));

  return (
    <WorkSurface variant="panel">
      <StudioToolbar purpose={JOURNEY.home.purpose} />
      <PageShell className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-5 pt-1 sm:gap-5 sm:px-6 sm:pb-6">
      {seeMoney && ctx.org.features.multiCurrency && availableCurrencies.length > 1 ? (
        <FilterChips className="px-4 pb-2 sm:px-6">
          {availableCurrencies.map((code) => (
            <FilterChip key={code} href={`/${orgSlug}?currency=${code}`} active={currency === code}>{code}</FilterChip>
          ))}
        </FilterChips>
      ) : null}
      {emptyStudio ? (
        <EmptyState icon={seeCrm ? Target : Users}
          fill
          title={
            seeCrm ? JOURNEY.leads.emptyTitle : JOURNEY.clients.emptyTitle
          }
          body={
            seeCrm
              ? "Start with a lead. Win it, become a client, then deliver and collect without retyping."
              : "Money, delivery, and pipeline roll up here once work starts."
          }
          actionHref={
            ctx.canWrite
              ? seeCrm
                ? `/${orgSlug}/crm?new=1`
                : `/${orgSlug}/clients?new=1`
              : undefined
          }
          actionLabel={
            ctx.canWrite
              ? seeCrm
                ? JOURNEY.leads.primaryCta
                : JOURNEY.clients.primaryCta
              : undefined
          }
        />
      ) : (
        <>
          {doNext ? (
            <NextStepCard
              title={`Do next · ${doNext.title}`}
              body={`${doNext.subtitle}. ${doNext.why}`}
              action={
                <Button
                  size="lg"
                  nativeButton={false}
                  render={<Link href={doNext.href} />}
                >
                  {doNext.cta}
                  {seeMoney && doNext.amountMinor != null && doNext.currency
                    ? ` · ${moneyLabel(doNext.amountMinor, doNext.currency)}`
                    : ""}
                  <ArrowRight data-icon="inline-end" />
                </Button>
              }
            />
          ) : null}
          {seeMoney ? (
            <div className={`lane-stagger grid grid-cols-2 gap-2 sm:gap-3 ${seePartners ? "xl:grid-cols-6" : "xl:grid-cols-4"}`}>
              <Link href={`/${orgSlug}/finance?currency=${currency}`} className="block">
                <SoftStatCard
                  label="Outstanding"
                  value={moneyLabel(moneySnapshot?.outstandingMinor ?? BigInt(0), currency)}
                  hint={`Open on the ${currency} ledger`}
                  tone="sky"
                  fill={moneyFill(moneySnapshot?.outstandingMinor ?? BigInt(0), moneySnapshot?.billedMinor ?? BigInt(0))}
                />
              </Link>
              <Link href={`/${orgSlug}/finance?filter=overdue&currency=${currency}`} className="block">
                <SoftStatCard
                  label="Overdue"
                  value={moneyLabel(moneySnapshot?.overdueMinor ?? BigInt(0), currency)}
                  hint="Past due date"
                  tone="amber"
                  badge={(moneySnapshot?.overdueMinor ?? BigInt(0)) > BigInt(0) ? "Needs collect" : undefined}
                  fill={moneyFill(moneySnapshot?.overdueMinor ?? BigInt(0), moneySnapshot?.outstandingMinor ?? BigInt(0))}
                />
              </Link>
              <Link href={`/${orgSlug}/finance?view=overview&currency=${currency}`} className="block">
                <SoftStatCard
                  label="Collected"
                  value={moneyLabel(moneySnapshot?.collectedMinor ?? BigInt(0), currency)}
                  hint="Receipts allocated"
                  tone="emerald"
                  fill={moneyFill(moneySnapshot?.collectedMinor ?? BigInt(0), moneySnapshot?.billedMinor ?? BigInt(0))}
                />
              </Link>
              <Link href={`/${orgSlug}/finance?currency=${currency}`} className="block">
                <SoftStatCard
                  label="Due this month"
                  value={moneyLabel(monthDueMinor, currency)}
                  hint="Charges with due dates this month"
                  tone="violet"
                  fill={moneyFill(monthDueMinor, moneySnapshot?.outstandingMinor ?? BigInt(0))}
                />
              </Link>
              {seePartners ? (
                <Link href={`/${orgSlug}/partners`} className="block">
                  <SoftStatCard
                    label="My total earned"
                    value={moneyLabel(myEarnings.total.find((row) => row.currency === currency)?.amountMinor ?? BigInt(0), currency)}
                    hint={`Partner earnings · ${currency}`}
                    tone="emerald"
                  />
                </Link>
              ) : null}
              {seePartners ? (
                <Link href={`/${orgSlug}/partners`} className="block">
                  <SoftStatCard
                    label="My earned this month"
                    value={moneyLabel(myEarnings.thisMonth.find((row) => row.currency === currency)?.amountMinor ?? BigInt(0), currency)}
                    hint={monthShort(currentMonth)}
                    tone="violet"
                  />
                </Link>
              ) : null}
            </div>
          ) : null}

          {seeMoney && finance != null ? (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
            <div className="rounded-2xl lane-inset p-5">
              <div className="mb-5 flex items-start justify-between gap-3">
                <div>
                  <p className="text-base font-semibold tracking-tight">Money mix</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Collected vs owed vs still unbilled · {currency} contracts.
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={<Link href={`/${orgSlug}/finance?view=overview&currency=${currency}`} />}
                >
                  Finance
                </Button>
              </div>
              <MoneyDonut
                size="lg"
                centerLabel="Booked"
                centerValue={moneyLabel(
                  (moneySnapshot?.collectedMinor ?? BigInt(0)) + orgRemaining,
                  currency,
                )}
                slices={[
                  {
                    key: "collected",
                    label: `Collected · ${moneyLabel((moneySnapshot?.collectedMinor ?? BigInt(0)), currency)}`,
                    value: Number((moneySnapshot?.collectedMinor ?? BigInt(0))),
                    color: MONEY_COLORS.collected,
                  },
                  {
                    key: "due",
                    label: `Due · ${moneyLabel((moneySnapshot?.outstandingMinor ?? BigInt(0)), currency)}`,
                    value: Number((moneySnapshot?.outstandingMinor ?? BigInt(0))),
                    color: MONEY_COLORS.due,
                  },
                  {
                    key: "remaining",
                    label: `Unbilled · ${moneyLabel(unbilledMinor, currency)}`,
                    value: Number(unbilledMinor),
                    color: MONEY_COLORS.remaining,
                  },
                ]}
              />
              <div className="mt-5 rounded-xl bg-status-due px-4 py-3 text-sm text-status-due-fg">
                Collecting on time keeps partner payables honest and projects funded.
              </div>
            </div>

            <div className="flex flex-col rounded-2xl lane-inset p-5">
              <div className="mb-1 flex items-start justify-between gap-3">
                <div>
                  <p className="text-base font-semibold tracking-tight">Collections</p>
                  <p className="mt-1 text-sm text-muted-foreground">Receipts posted by month · {currency}</p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={<Link href={`/${orgSlug}/finance?currency=${currency}`} />}
                >
                  Collect
                </Button>
              </div>
              <div className="mt-6 flex-1">
                <DotStackChart
                  rows={collectionTrend.map((row) => ({
                    id: row.month,
                    label: monthShort(row.month),
                    value: Number(row.collected),
                    meta:
                      row.collected > BigInt(0)
                        ? formatMoney({ amountMinor: row.collected, currency })
                        : undefined,
                  }))}
                />
              </div>
            </div>
          </div>
          ) : null}

          <div className="lane-stagger grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
            <Link href={`/${orgSlug}/clients`} className="block">
              <SoftStatCard
                label="Clients"
                value={String(clients.length)}
                hint="Who you bill"
                tone="slate"
              />
            </Link>
            <Link href={`/${orgSlug}/projects`} className="block">
              <SoftStatCard
                label="Active projects"
                value={String(activeProjects)}
                hint={`${openTasks} open board cards`}
                tone="sky"
                badge={openTasks > 0 ? `${openTasks} tasks` : undefined}
              />
            </Link>
            {seeMoney && seePartners ? (
              <Link href={`/${orgSlug}/partners`} className="block">
                <SoftStatCard
                  label="Partner payable"
                  value={earningsLabel(partnerPayableRows, currency)}
                  hint="Earned minus settled · grouped by currency"
                  tone={partnerPayableRows.some((row) => row.amountMinor > BigInt(0)) ? "amber" : "emerald"}
                />
              </Link>
            ) : null}
            {seeCrm ? (
              <Link href={`/${orgSlug}/crm`} className="block">
                <SoftStatCard
                  label="Pipeline"
                  value={
                    seeMoney
                      ? moneyLabel(pipelineValue, currency)
                      : String(openLeads.length)
                  }
                  hint={
                    seeMoney
                      ? `${openLeads.length} open leads`
                      : openLeads.length === 1
                        ? "Open lead"
                        : "Open leads"
                  }
                  tone="violet"
                  badge={openLeads.length ? `${openLeads.length} open` : undefined}
                />
              </Link>
            ) : seeMoney ? (
              <Link href={`/${orgSlug}/finance?currency=${currency}`} className="block">
                <SoftStatCard
                  label="Open charges"
                  value={String(dash.openChargeCount)}
                  hint="Still outstanding"
                  tone="violet"
                />
              </Link>
            ) : null}
          </div>

          {seeMoney && finance != null ? (
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl lane-inset p-5">
              <div className="mb-5 flex items-start justify-between gap-3">
                <div>
                  <p className="text-base font-semibold tracking-tight">Projects</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Collected, due, and unbilled by project
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={<Link href={`/${orgSlug}/projects`} />}
                >
                  All
                </Button>
              </div>
              {projectRows.length === 0 ? (
                <p className="py-10 text-sm text-muted-foreground">No project money yet.</p>
              ) : (
                <ProjectMoneyCurves
                  currency={currency}
                  rows={projectRows.filter((row) => row.project.currency === currency).slice(0, 8).map(({ project, money }) => {
                    const remainingMinor =
                      money.remainingMinor > money.outstandingMinor
                        ? money.remainingMinor - money.outstandingMinor
                        : BigInt(0);
                    return {
                      id: project.id,
                      label: project.name,
                      href: `/${orgSlug}/projects/${project.id}`,
                      meta: moneyLabel(money.outstandingMinor, project.currency),
                      collected: Number(money.collectedMinor),
                      due: Number(money.outstandingMinor),
                      remaining: Number(remainingMinor),
                      collectedLabel: moneyLabel(money.collectedMinor, project.currency),
                      dueLabel: moneyLabel(money.outstandingMinor, project.currency),
                      remainingLabel: moneyLabel(remainingMinor, project.currency),
                    };
                  })}
                />
              )}
            </div>

            <div className="flex min-h-0 flex-col rounded-2xl lane-inset p-5">
              <div className="mb-5 flex items-start justify-between gap-3">
                <div>
                  <p className="text-base font-semibold tracking-tight">Who owes</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Clients with open ledger balance
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={<Link href={`/${orgSlug}/finance?currency=${currency}`} />}
                >
                  Collect
                </Button>
              </div>
              {owingGroups.length === 0 ? (
                <p className="py-10 text-sm text-muted-foreground">Nothing outstanding.</p>
              ) : (
                <ul className="space-y-1.5">
                  {owingGroups.map((group) => (
                    <li key={group.clientId}>
                      <Link
                        href={`/${orgSlug}/clients/${group.clientId}?collect=1#collect`}
                        className="flex items-center justify-between gap-3 rounded-xl px-3.5 py-3 text-sm transition-colors duration-150 hover:bg-muted/70"
                      >
                        <span className="truncate font-medium">{group.name}</span>
                        <span className="shrink-0 tabular-nums font-medium text-foreground">
                          {moneyLabel(group.outstandingMinor, group.currency)}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          ) : null}

          {seeCrm && openLeads.length > 0 ? (
            <div className="rounded-2xl lane-inset p-5">
              <div className="mb-5 flex items-start justify-between gap-3">
                <div>
                  <p className="text-base font-semibold tracking-tight">Lead pipeline</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Open stages: not including won or lost
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={<Link href={`/${orgSlug}/crm`} />}
                >
                  CRM
                </Button>
              </div>
              <ul className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                {stageCounts.map((row) => (
                  <li
                    key={row.stage}
                    className="rounded-xl bg-card px-3.5 py-3.5 ring-1 ring-foreground/10"
                  >
                    <p className="text-[11px] text-muted-foreground">{row.label}</p>
                    <p className="mt-1.5 text-2xl font-semibold tabular-nums">{row.count}</p>
                    <PillTrack
                      className="mt-3"
                      value={row.count}
                      max={maxStage}
                      tone="sky"
                    />
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {(seeMoney || recentActivities.length > 0) ? (
          <div className="rounded-2xl lane-inset p-5">
            <p className="text-base font-semibold tracking-tight">Recent activity</p>
            {recentActivities.length === 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">
                {seeMoney
                  ? "Charges and receipts land here."
                  : "Client and project updates land here."}
              </p>
            ) : (
              <ul className="mt-4 max-h-64 space-y-1 overflow-y-auto overscroll-contain pr-1 sm:max-h-72">
                {recentActivities.map((row) => (
                  <li
                    key={row.id}
                    className="flex items-baseline justify-between gap-3 rounded-2xl px-2.5 py-2.5 text-sm transition-colors hover:bg-muted/50"
                  >
                    <span className="text-muted-foreground">
                      {activityCopy(row.verb, row.clientName, row.entityType)}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {relativeDay(row.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          ) : null}
        </>
      )}
      </PageShell>
    </WorkSurface>
  );
}
