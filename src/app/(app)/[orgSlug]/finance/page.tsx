import Link from "next/link";
import { PageShell, Workbench } from "@/components/studio/composer";
import {
  AvatarMark,
  FilterChip,
  FilterChips,
  NextStepCard,
  SoftCard,
  Stat,
  StudioToolbar,
  TabNav,
  TabPanel,
  WorkSurface,
  moneyFill,
  type StatTone,
} from "@/components/studio/chrome";
import { DotStackChart } from "@/components/studio/charts";
import { MoneyDonut, MONEY_COLORS } from "@/components/studio/money-donut";
import { EmptyState } from "@/components/studio/empty-state";
import { CalendarClock, ChevronDown, HandCoins, Receipt } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ReactNode } from "react";
import { listClients } from "@/modules/clients/queries";
import { projectMoneyStats } from "@/modules/delivery/board";
import { listExpectedBillings, listProjectBoard, listProjects } from "@/modules/delivery/queries";
import {
  CollectComposer,
  CreateChargeDialog,
  PostMilestoneChargeButton,
} from "@/modules/finance/components/finance-forms";
import { ChargeSheet } from "@/modules/finance/components/charge-board";
import { PaymentSheet } from "@/modules/finance/components/payment-board";
import { clientMoneySnapshot, moneyLabel, type ChargeView } from "@/modules/finance/ledger";
import {
  collectTargets,
  dueThisMonthMinor,
  formatDay,
  groupChargesByClient,
} from "@/modules/finance/presentation";
import {
  loadMonthlyStatement,
  loadMonthlyStatements,
  loadOrgFinance,
} from "@/modules/finance/queries";
import { requireModuleAccess, requireOrg } from "@/modules/identity/org";
import { FinanceMonthPicker } from "@/modules/finance/components/finance-month-picker";
import { FinancePartnerSettlePanel } from "@/modules/finance/components/finance-partner-settle-panel";
import type { PartnerSharesChargeDetail } from "@/modules/finance/components/finance-partner-shares-dialog";
import { formatSplitVisualLines } from "@/modules/finance/components/partner-split-hint";
import {
  loadFinancePartnerFlow,
  loadMonthlyPartnerRegister,
  listPartners,
  type FinancePartnerShare,
} from "@/modules/partners/queries";
import { JOURNEY } from "@/shared/journey-copy";
import { asIsoCurrency, formatMoney } from "@/shared/money";
import type { IsoCurrency } from "@/shared/money";
import { cn } from "@/lib/utils";
import type { MonthlyRegisterRow } from "@/modules/partners/types";

function partnerShareChargeDetailsFrom(
  charges: ChargeView[],
  byChargeId: Record<string, FinancePartnerShare[]>,
  names: Map<string, string>,
): PartnerSharesChargeDetail[] {
  return charges.flatMap((charge) => {
    const lines = byChargeId[charge.id] ?? [];
    if (lines.length === 0) return [];
    return [
      {
        chargeId: charge.id,
        memo: charge.memo || "Untitled charge",
        clientName: names.get(charge.clientId) ?? "Client",
        grossLabel: moneyLabel(charge.grossMinor, charge.currency),
        lines: formatSplitVisualLines(lines),
      },
    ];
  });
}

function PartnerEarningsCard({
  orgSlug,
  month,
  monthLabel,
  rows,
}: {
  orgSlug: string;
  month: string;
  monthLabel: string;
  rows: MonthlyRegisterRow[];
}) {
  const money = (amountMinor: bigint, currency: IsoCurrency) => moneyLabel(amountMinor, currency);

  return (
    <SoftCard className="shrink-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/20 px-4 py-4 sm:px-5">
        <div>
          <h3 className="font-heading text-base font-semibold tracking-tight">Who earned what</h3>
          <p className="mt-1 text-xs text-muted-foreground">Gross share less fee shows each partner’s net earnings for {monthLabel}. Expand a row to see its sources.</p>
        </div>
        <Button size="sm" variant="outline" nativeButton={false} render={<Link href={`/${orgSlug}/partners?view=month&month=${month}`} />}>
          Partner register
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="px-5 py-8 text-sm text-muted-foreground">No partner earnings or settlements recorded this month.</p>
      ) : (
        <div className="overflow-x-auto">
          <div className="min-w-[68rem]">
            <div className="grid grid-cols-[minmax(14rem,1.5fr)_repeat(5,minmax(7rem,1fr))] border-b border-border/20 px-4 py-3 text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase sm:px-5">
              <span>Partner</span>
              <span className="text-right">Gross share</span>
              <span className="text-right">Fee deducted</span>
              <span className="text-right">Net earned</span>
              <span className="text-right">Settled this month</span>
              <span className="text-right">Unsettled</span>
            </div>
            {rows.map((row) => (
              <details key={`${row.partnerId}-${row.currency}`} className="group border-b border-border/15 last:border-0">
                <summary className="grid cursor-pointer list-none grid-cols-[minmax(14rem,1.5fr)_repeat(5,minmax(7rem,1fr))] items-center gap-2 px-4 py-3.5 text-sm hover:bg-muted/20 sm:px-5 [&::-webkit-details-marker]:hidden">
                  <span className="flex min-w-0 items-center gap-3 font-medium">
                    <AvatarMark name={row.partnerName} src={row.partnerAvatarUrl} size="sm" />
                    <span className="truncate">{row.partnerName}</span>
                    <ChevronDown className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden="true" />
                  </span>
                  <span className="text-right tabular-nums">{money(row.grossMinor, row.currency)}</span>
                  <span className="text-right tabular-nums text-muted-foreground">
                    {row.deductionMinor > BigInt(0) ? `−${money(row.deductionMinor, row.currency)}` : money(BigInt(0), row.currency)}
                  </span>
                  <span className="text-right font-medium tabular-nums">{money(row.earnedMinor, row.currency)}</span>
                  <span className="text-right tabular-nums">{money(row.settledMinor, row.currency)}</span>
                  <span className="text-right font-semibold tabular-nums">{money(row.pendingMinor, row.currency)}</span>
                </summary>
                <div className="space-y-5 border-t border-border/15 bg-muted/10 px-4 py-4 sm:px-5">
                  <section>
                    <h4 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Earned from</h4>
                    {row.sources.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No earnings recorded in {monthLabel}.</p>
                    ) : (
                      <div className="space-y-2">
                        <div className="hidden px-3 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase sm:grid sm:grid-cols-[minmax(18rem,1.5fr)_repeat(4,minmax(7rem,1fr))]">
                          <span>Charge</span><span className="text-right">Charge logged</span><span className="text-right">Gross share</span><span className="text-right">Fee deducted</span><span className="text-right">Net earned</span>
                        </div>
                        {row.sources.map((source) => (
                          <div key={source.id} className="grid gap-2 rounded-xl bg-card/70 px-3 py-3 sm:grid-cols-[minmax(18rem,1.5fr)_repeat(4,minmax(7rem,1fr))] sm:items-center">
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium">{source.projectName} · {source.chargeName}</p>
                              <p className="mt-0.5 text-xs text-muted-foreground">{source.dateLabel} {formatDay(source.date)}</p>
                            </div>
                            <p className="text-sm tabular-nums sm:text-right"><span className="mr-2 text-xs text-muted-foreground sm:hidden">Charge logged</span>{money(source.chargeGrossMinor, source.currency)}</p>
                            <p className="text-sm tabular-nums sm:text-right"><span className="mr-2 text-xs text-muted-foreground sm:hidden">Gross</span>{money(source.grossMinor, source.currency)}</p>
                            <p className="text-sm tabular-nums text-muted-foreground sm:text-right"><span className="mr-2 text-xs sm:hidden">Fee</span>{source.deductionMinor > BigInt(0) ? `−${money(source.deductionMinor, source.currency)}` : money(BigInt(0), source.currency)}</p>
                            <p className="text-sm font-medium tabular-nums sm:text-right"><span className="mr-2 text-xs text-muted-foreground sm:hidden">Net earned</span>{money(source.earnedMinor, source.currency)}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                  {row.settlements.length > 0 ? (
                    <section>
                      <h4 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Settlements</h4>
                      <div className="space-y-2">
                        {row.settlements.map((settlement) => (
                          <div key={settlement.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-card/70 px-3 py-3 text-sm">
                            <span>{formatDay(settlement.settledOn)} · {settlement.method}{settlement.memo ? ` · ${settlement.memo}` : ""}</span>
                            <span className="font-medium tabular-nums">{money(settlement.amountMinor, settlement.currency)}</span>
                          </div>
                        ))}
                      </div>
                    </section>
                  ) : null}
                </div>
              </details>
            ))}
          </div>
        </div>
      )}
    </SoftCard>
  );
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

function nextMonthKey(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthShort(yearMonth: string) {
  const [y, m] = yearMonth.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { month: "short" }).format(
    new Date(Date.UTC(y, m - 1, 1)),
  );
}

function inMonth(isoDay: string, month: string) {
  return isoDay.slice(0, 7) === month;
}

function moneyTotals(
  entries: { amountMinor: bigint; currency: IsoCurrency }[],
  fallback: IsoCurrency,
) {
  const totals = new Map<IsoCurrency, bigint>();
  for (const entry of entries) {
    totals.set(entry.currency, (totals.get(entry.currency) ?? BigInt(0)) + entry.amountMinor);
  }
  if (totals.size === 0) return moneyLabel(BigInt(0), fallback);
  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amountMinor]) => moneyLabel(amountMinor, currency))
    .join(" · ");
}

function resolveFinanceView(
  raw: string | undefined,
): "overview" | "ledger" | "receipts" | "month" | "upcoming" {
  if (raw === "overview") return "overview";
  if (raw === "receipts" || raw === "month" || raw === "upcoming") return raw;
  if (raw === "ledger") return "ledger";
  return "overview";
}

function FinanceHero({
  label,
  value,
  hint,
  footnote,
  doNext,
}: {
  label: string;
  value: string;
  hint?: string;
  footnote?: string;
  doNext?: ReactNode;
}) {
  return (
    <div className="shrink-0 space-y-3">
      <SoftCard className="px-4 py-4 sm:px-5 sm:py-4">
        <p className="text-[11px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
          {label}
        </p>
        <p className="mt-1.5 font-heading text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">
          {value}
        </p>
        {hint ? <p className="mt-1.5 text-sm text-muted-foreground">{hint}</p> : null}
        {footnote ? (
          <p className="mt-1 text-xs text-muted-foreground/90">{footnote}</p>
        ) : null}
      </SoftCard>
      {doNext}
    </div>
  );
}

function FinanceSecondary({
  items,
}: {
  items: {
    label: string;
    value: string;
    hint?: string;
    tone?: StatTone;
    fill?: number;
    badge?: string;
  }[];
}) {
  if (items.length === 0) return null;
  return (
    <div
      className={cn(
        "grid shrink-0 gap-3",
        items.length === 1 ? "max-w-sm" : "sm:grid-cols-2",
      )}
    >
      {items.map((item) => (
        <Stat
          key={item.label}
          label={item.label}
          value={item.value}
          hint={item.hint}
          tone={item.tone}
          fill={item.fill}
          badge={item.badge}
          variant="strip"
        />
      ))}
    </div>
  );
}

export default async function FinancePage({
  params,
  searchParams,
}: PageProps<"/[orgSlug]/finance">) {
  const { orgSlug } = await params;
  const query = await searchParams;
  const ctx = await requireOrg(orgSlug);
  requireModuleAccess(ctx, "finance");
  const view = resolveFinanceView(typeof query.view === "string" ? query.view : undefined);
  const overdueOnly = query.filter === "overdue";
  const showCancelled = query.show === "cancelled";
  const month =
    typeof query.month === "string" && /^\d{4}-\d{2}$/.test(query.month)
      ? query.month
      : new Date().toISOString().slice(0, 7);
  const trendMonths = monthKeys(6);
  const expectedBaseMonth = view === "month" || view === "overview" ? month : new Date().toISOString().slice(0, 7);
  const upcomingMonth = nextMonthKey(new Date(`${expectedBaseMonth}-01T00:00:00Z`));
  const expectedEndMonth = nextMonthKey(new Date(`${upcomingMonth}-01T00:00:00Z`));
  const needBoard = view === "ledger";
  const needTrends = view === "ledger";
  const needStatement = view === "month" || view === "overview";
  /** Ledger insight + upcoming table + month wrap “ready to bill”. Not receipts. */
  const needExpected = view === "ledger" || view === "upcoming" || view === "month" || view === "overview";
  const needPartners =
    Boolean(ctx.org.modules.partners) &&
    (view === "ledger" || view === "month" || view === "receipts" || view === "overview");
  const needPartnerRegister =
    needPartners && (view === "overview" || view === "month" || view === "receipts");

  const financeAll = await loadOrgFinance(orgSlug);
  const currencyOptions: IsoCurrency[] = [...new Set<IsoCurrency>([
    ctx.org.defaultCurrency,
    ...financeAll.charges.map((row) => row.currency),
    ...financeAll.payments.map((row) => row.currency),
  ])].sort();
  const requestedCurrency = typeof query.currency === "string" ? query.currency : "";
  const parsedCurrency = asIsoCurrency(requestedCurrency, ctx.org.defaultCurrency);
  const currency = currencyOptions.includes(parsedCurrency)
    ? parsedCurrency
    : ctx.org.defaultCurrency;
  const financeCharges = financeAll.charges.filter((row) => row.currency === currency);
  const financePayments = financeAll.payments.filter((row) => row.currency === currency);
  const financeChargeIds = new Set(financeCharges.map((row) => row.id));
  const finance = {
    ...financeAll,
    charges: financeCharges,
    payments: financePayments,
    allocations: financeAll.allocations.filter((row) => financeChargeIds.has(row.chargeId)),
    snapshot: clientMoneySnapshot(
      financeCharges,
      financePayments,
      financeAll.allocations.filter((row) => financeChargeIds.has(row.chargeId)),
    ),
  };

  const [clients, board, expectedBillingsAll, trendStatements, statement, partnerMonthRowsAll] =
    await Promise.all([
      listClients(orgSlug),
      needBoard
        ? listProjectBoard(orgSlug)
        : Promise.resolve([] as Awaited<ReturnType<typeof listProjectBoard>>),
      needExpected
        ? listExpectedBillings(
            orgSlug,
            `${expectedBaseMonth}-01`,
            `${expectedEndMonth}-01`,
          ).catch(() => [])
        : Promise.resolve([] as Awaited<ReturnType<typeof listExpectedBillings>>),
      needTrends
        ? loadMonthlyStatements(orgSlug, trendMonths, undefined, currency)
        : Promise.resolve(
            [] as Awaited<ReturnType<typeof loadMonthlyStatements>>,
          ),
      needStatement
        ? loadMonthlyStatement(orgSlug, month, undefined, currency)
        : Promise.resolve(null),
      needPartnerRegister
        ? loadMonthlyPartnerRegister(orgSlug, month).catch(() => [])
        : Promise.resolve([] as Awaited<ReturnType<typeof loadMonthlyPartnerRegister>>),
    ]);

  const expectedBillings = expectedBillingsAll.filter((row) => row.currency === currency);
  const partnerMonthRows = partnerMonthRowsAll.filter((row) => row.currency === currency);

  const clientName = new Map(clients.map((client) => [client.id, client.name]));
  const clientOptions = clients.filter((client) => client.currency === currency).map((client) => ({
    id: client.id,
    name: client.name,
    currency: client.currency,
  }));
  const projectOptions = (await listProjects(orgSlug))
    .filter((project) => project.currency === currency)
    .map((project) => ({
    id: project.id,
    clientId: project.clientId,
    name: project.name,
  }));

  const liveCharges = finance.charges.filter((charge) => charge.status !== "void");
  const owingSource = overdueOnly
    ? liveCharges.filter((charge) => charge.overdue && charge.outstandingMinor > BigInt(0))
    : liveCharges.filter((charge) => charge.outstandingMinor > BigInt(0));
  const owingGroups = groupChargesByClient(owingSource, clientName);
  const selectedId =
    (typeof query.client === "string" &&
    owingGroups.some((group) => group.clientId === query.client)
      ? query.client
      : null) ??
    owingGroups[0]?.clientId ??
    (typeof query.client === "string" ? query.client : undefined);
  const selectedGroup = owingGroups.find((group) => group.clientId === selectedId);
  const selectedCharges = selectedId
    ? finance.charges.filter((charge) => {
        if (charge.clientId !== selectedId) return false;
        if (showCancelled) return true;
        return charge.status !== "void" && charge.outstandingMinor > BigInt(0);
      })
    : [];
  const postedPayments = finance.payments.filter((row) => row.status === "posted");
  const selectedClient = clients.find((client) => client.id === selectedId);
  const selectedChargeId = typeof query.charge === "string" ? query.charge : undefined;
  const collectItems = collectTargets(
    selectedId
      ? finance.charges.filter((charge) => charge.clientId === selectedId)
      : [],
  );
  const returnHref = selectedId
    ? `/${orgSlug}/finance?client=${selectedId}&currency=${currency}${overdueOnly ? "&filter=overdue" : ""}`
    : `/${orgSlug}/finance?currency=${currency}`;
  const monthLabel = formatDay(`${month}-01`).replace(/ \d+,/, "");
  const monthDueMinor = dueThisMonthMinor(liveCharges);

  const projectRows = board
    .filter((row) => row.project.currency === currency)
    .map((row) => {
      const projectCharges = finance.charges.filter(
        (charge) => charge.projectId === row.project.id,
      );
      const money = projectMoneyStats(row.project, projectCharges);
      return { project: row.project, money };
    })
    .filter(
      (row) =>
        row.money.totalPriceMinor > BigInt(0) ||
        row.money.outstandingMinor > BigInt(0) ||
        row.money.collectedMinor > BigInt(0),
    );

  const orgRemaining = projectRows.reduce(
    (sum, row) => sum + row.money.remainingMinor,
    BigInt(0),
  );
  const unbilledMinor =
    orgRemaining > finance.snapshot.outstandingMinor
      ? orgRemaining - finance.snapshot.outstandingMinor
      : BigInt(0);

  const monthCharges = liveCharges
    .filter((charge) => inMonth(charge.chargedOn, month))
    .sort((a, b) => b.chargedOn.localeCompare(a.chargedOn));
  const recordedMonthCharges = liveCharges
    .filter((charge) => inMonth(charge.createdAt.slice(0, 10), month))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const monthPayments = postedPayments
    .filter((payment) => inMonth(payment.paidOn, month))
    .sort((a, b) => b.paidOn.localeCompare(a.paidOn));
  const monthChargeTotal = moneyTotals(
    recordedMonthCharges.map((charge) => ({ amountMinor: charge.grossMinor, currency: charge.currency })),
    currency,
  );
  const monthDistributableTotal = moneyTotals(
    recordedMonthCharges.map((charge) => ({ amountMinor: charge.netMinor, currency: charge.currency })),
    currency,
  );
  const monthFeeTotal = moneyTotals(
    recordedMonthCharges.map((charge) => ({
      amountMinor: charge.grossMinor - charge.netMinor,
      currency: charge.currency,
    })),
    currency,
  );
  const monthCollectionTotal = moneyTotals(
    monthPayments.map((payment) => ({
      amountMinor: payment.kind === "refund" ? -payment.amountMinor : payment.amountMinor,
      currency: payment.currency,
    })),
    currency,
  );
  const currentOutstandingTotal = moneyTotals(
    liveCharges
      .filter((charge) => charge.outstandingMinor > BigInt(0))
      .map((charge) => ({ amountMinor: charge.outstandingMinor, currency: charge.currency })),
    currency,
  );

  const expectedThisMonth = expectedBillings.filter((row) => inMonth(row.dueOn, month));
  const expectedNextMonth = expectedBillings.filter((row) =>
    inMonth(row.dueOn, upcomingMonth),
  );
  const expectedThisMonthMinor = expectedThisMonth.reduce(
    (sum, row) => sum + row.amountMinor,
    BigInt(0),
  );
  const expectedNextMonthMinor = expectedNextMonth.reduce(
    (sum, row) => sum + row.amountMinor,
    BigInt(0),
  );

  const chargesDueNextMonth = liveCharges
    .filter(
      (charge) =>
        charge.outstandingMinor > BigInt(0) &&
        charge.dueOn != null &&
        inMonth(charge.dueOn, upcomingMonth),
    )
    .sort((a, b) => (a.dueOn ?? "").localeCompare(b.dueOn ?? ""));

  const cycleExpectedMinor = expectedThisMonthMinor + expectedNextMonthMinor;
  const cyclePostedDueMinor =
    monthDueMinor +
    chargesDueNextMonth.reduce((sum, row) => sum + row.outstandingMinor, BigInt(0));
  const cycleTotalMinor = cycleExpectedMinor + cyclePostedDueMinor;
  const upcomingMonthLabel = monthShort(upcomingMonth);

  const tabs = [
    { id: "overview", href: `/${orgSlug}/finance?view=overview&month=${month}&currency=${currency}`, label: "Overview", active: view === "overview" },
    { id: "ledger", href: `/${orgSlug}/finance?view=ledger&currency=${currency}`, label: "Collect", active: view === "ledger" },
    {
      id: "upcoming",
      href: `/${orgSlug}/finance?view=upcoming&currency=${currency}`,
      label: "Billable",
      active: view === "upcoming",
    },
    {
      id: "month",
      href: `/${orgSlug}/finance?view=month&month=${month}&currency=${currency}`,
      label: "History",
      active: view === "month",
    },
  ] as const;

  const emptyPartnerFlow = {
    byChargeId: {} as Record<string, FinancePartnerShare[]>,
    byPaymentId: {} as Record<string, FinancePartnerShare[]>,
    month: null as Awaited<ReturnType<typeof loadFinancePartnerFlow>>["month"],
    payables: [] as Awaited<ReturnType<typeof loadFinancePartnerFlow>>["payables"],
  };

  const [partnerFlow, partnerRoster] = needPartners
    ? await Promise.all([
        loadFinancePartnerFlow(orgSlug, {
          chargeIds:
            view === "ledger" || view === "month"
              ? (view === "month" ? monthCharges : liveCharges).map((charge) => charge.id)
              : [],
          paymentIds:
            view === "receipts" || view === "month"
              ? (view === "month" ? monthPayments : postedPayments).map((payment) => payment.id)
              : [],
          month: view === "month" ? month : undefined,
          includePayables: view !== "overview",
        }).catch(() => emptyPartnerFlow),
        view === "overview"
          ? Promise.resolve([] as Awaited<ReturnType<typeof listPartners>>)
          : listPartners(orgSlug).catch(() => []),
      ])
    : [emptyPartnerFlow, [] as Awaited<ReturnType<typeof listPartners>>];

  const partnerEarnedTotal = moneyTotals(
    partnerMonthRows.map((row) => ({ amountMinor: row.earnedMinor, currency: row.currency })),
    currency,
  );
  const partnerGrossTotal = moneyTotals(
    partnerMonthRows.map((row) => ({ amountMinor: row.grossMinor, currency: row.currency })),
    currency,
  );
  const partnerDeductionTotal = moneyTotals(
    partnerMonthRows.map((row) => ({ amountMinor: row.deductionMinor, currency: row.currency })),
    currency,
  );

  const partnerShareChargeDetails = partnerShareChargeDetailsFrom(
    view === "month" ? monthCharges : liveCharges,
    partnerFlow.byChargeId,
    clientName,
  );

  const overdueMinor = finance.snapshot.overdueMinor;
  const dueMinor = finance.snapshot.outstandingMinor;
  const hasOverdue = overdueMinor > BigInt(0);
  const ledgerHeroLabel = hasOverdue ? "Past due" : "Clients owe";
  const ledgerHeroValue = moneyLabel(hasOverdue ? overdueMinor : dueMinor, currency);
  const ledgerHeroHint = hasOverdue
    ? "Past due. Record payment first"
    : "Open charges waiting for payment";

  const ledgerDoNext = (() => {
    if (hasOverdue) {
      return (
        <NextStepCard
          title={`Collect past due · ${moneyLabel(overdueMinor, currency)}`}
          body="Past-due charges need attention before anything else."
          action={
            <Button
              size="sm"
              nativeButton={false}
              render={<Link href={`/${orgSlug}/finance?filter=overdue&currency=${currency}`} />}
            >
              <HandCoins />
              Collect
            </Button>
          }
        />
      );
    }
    if (dueMinor > BigInt(0)) {
      return (
        <NextStepCard
          title={`Collect · ${moneyLabel(dueMinor, currency)}`}
          body="Pick someone who owes you and record a payment."
          action={
            <Button size="sm" nativeButton={false} render={<Link href={`/${orgSlug}/finance?currency=${currency}`} />}>
              <HandCoins />
              Collect
            </Button>
          }
        />
      );
    }
    if (finance.snapshot.unallocatedMinor > BigInt(0)) {
      return (
        <NextStepCard
          title={`Apply leftover · ${moneyLabel(finance.snapshot.unallocatedMinor, currency)}`}
          body="Payment not applied yet. Open Money in or apply it on Collect."
          action={
            <Button
              size="sm"
              nativeButton={false}
              render={<Link href={`/${orgSlug}/finance?view=receipts&currency=${currency}`} />}
            >
              Money in
            </Button>
          }
        />
      );
    }
    if (expectedBillings.length > 0) {
      return (
        <NextStepCard
          title={`Bill next · ${expectedBillings.length} milestones`}
          body="Nothing to collect. Turn milestones into charges on To bill."
          action={
            <Button
              size="sm"
              nativeButton={false}
              render={<Link href={`/${orgSlug}/finance?view=upcoming&currency=${currency}`} />}
            >
              To bill
            </Button>
          }
        />
      );
    }
    if (partnerFlow.payables.length > 0) {
      const totalPayable = partnerFlow.payables.reduce(
        (sum, row) => sum + row.payableMinor,
        BigInt(0),
      );
      const currencyForPay = partnerFlow.payables[0]?.currency ?? currency;
      return (
        <NextStepCard
          title={`Settle partners · ${moneyLabel(totalPayable, currencyForPay)}`}
          body="Clients are caught up. Pay out partner shares below."
          action={
            <Button size="sm" nativeButton={false} render={<Link href="#partner-settle" />}>
              Settle
            </Button>
          }
        />
      );
    }
    return null;
  })();

  const insightBand = (
    <div className="grid shrink-0 gap-4 lg:grid-cols-2">
      <SoftCard className="p-5">
        <p className="text-sm font-semibold tracking-tight">Money mix</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Paid to you vs clients owe vs still unbilled on contracts
        </p>
        <div className="mt-4">
          <MoneyDonut
            size="md"
            centerLabel="Booked"
            centerValue={moneyLabel(
              finance.snapshot.collectedMinor + orgRemaining,
              currency,
            )}
            slices={[
              {
                key: "collected",
                label: `Paid to you · ${moneyLabel(finance.snapshot.collectedMinor, currency)}`,
                value: Number(finance.snapshot.collectedMinor),
                color: MONEY_COLORS.collected,
              },
              {
                key: "due",
                label: `Clients owe · ${moneyLabel(finance.snapshot.outstandingMinor, currency)}`,
                value: Number(finance.snapshot.outstandingMinor),
                color: MONEY_COLORS.due,
              },
              {
                key: "unbilled",
                label: `Unbilled · ${moneyLabel(unbilledMinor, currency)}`,
                value: Number(unbilledMinor),
                color: MONEY_COLORS.remaining,
              },
            ]}
          />
        </div>
      </SoftCard>
      <SoftCard className="flex flex-col p-5">
        <p className="text-sm font-semibold tracking-tight">Collections</p>
        <p className="mt-0.5 text-xs text-muted-foreground">Net receipts by month</p>
        <div className="mt-4 flex-1">
          <DotStackChart
            rows={trendMonths.map((key) => {
              const row = trendStatements.find((item) => item.yearMonth === key);
              const collected = row?.payments ?? BigInt(0);
              return {
                id: key,
                label: monthShort(key),
                value: Number(collected),
                meta:
                  collected > BigInt(0)
                    ? formatMoney({ amountMinor: collected, currency })
                    : undefined,
              };
            })}
          />
        </div>
      </SoftCard>
    </div>
  );

  return (
    <WorkSurface>
      <StudioToolbar
        purpose={JOURNEY.finance.purpose}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              nativeButton={false}
              render={<Link href={`/${orgSlug}/invoices`} />}
            >
              <Receipt />
              Invoices
            </Button>
            {ctx.canWrite ? (
              <CreateChargeDialog
                key={String(query.new)}
                orgSlug={orgSlug}
                clients={clientOptions}
                projects={projectOptions}
                defaultClientId={selectedId}
                defaultOpen={query.new === "charge"}
                deductions={ctx.deductions}
                returnHref={returnHref}
                triggerLabel="Add charge"
                triggerVariant="default"
              />
            ) : null}
          </div>
        }
      />

      <TabNav>
        <FilterChips className="border-b border-border/40">
          {currencyOptions.length > 1 ? currencyOptions.map((code) => (
            <FilterChip
              key={`currency-${code}`}
              href={`/${orgSlug}/finance?view=${view}&month=${month}&currency=${code}`}
              active={currency === code}
            >
              {code}
            </FilterChip>
          )) : null}
          {tabs.map((item) => (
            <FilterChip key={item.id} href={item.href} active={item.active}>
              {item.label}
            </FilterChip>
          ))}
        </FilterChips>

      <TabPanel>

      {view === "overview" && statement ? (
        <PageShell className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:gap-5 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-heading text-xl font-semibold tracking-tight">Finance overview</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {monthLabel} · charges, client payments, and partner earnings
              </p>
            </div>
            <FinanceMonthPicker orgSlug={orgSlug} value={month} view="overview" currency={currency} />
          </div>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
            <Stat label="Charges recorded this month" value={monthChargeTotal} hint={`${recordedMonthCharges.length} charges`} variant="strip" />
            <Stat label="Collected this month" value={monthCollectionTotal} hint={`${monthPayments.length} payments`} tone="emerald" variant="strip" />
            <Stat label="Clients still owe" value={currentOutstandingTotal} hint="Current open balance" tone="amber" variant="strip" />
            <Stat label="Distributable after fees" value={monthDistributableTotal} hint={`${monthChargeTotal} total · ${monthFeeTotal} fees`} tone="sky" variant="strip" />
            <Stat label="Partners earned after fees" value={partnerEarnedTotal} hint={`${partnerGrossTotal} gross · ${partnerDeductionTotal} fees`} tone="violet" variant="strip" />
          </div>

          <PartnerEarningsCard orgSlug={orgSlug} month={month} monthLabel={monthLabel} rows={partnerMonthRows} />

          <SoftCard className="shrink-0 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/20 px-4 py-3.5 sm:px-5">
              <div>
                <h3 className="font-heading text-base font-semibold tracking-tight">Ready to bill this month</h3>
                <p className="mt-1 text-xs text-muted-foreground">Unbilled milestones due in {monthLabel}</p>
              </div>
              <p className="text-sm font-semibold tabular-nums">{moneyLabel(expectedThisMonthMinor, currency)}</p>
            </div>
            {expectedThisMonth.length === 0 ? (
              <p className="px-5 py-5 text-sm text-muted-foreground">No unbilled milestones due this month.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[40rem] border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-border/20 text-left text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                      <th className="px-4 py-2.5 font-semibold sm:px-5">Due</th>
                      <th className="px-4 py-2.5 font-semibold sm:px-5">Client</th>
                      <th className="px-4 py-2.5 font-semibold sm:px-5">Milestone</th>
                      <th className="px-4 py-2.5 text-right font-semibold sm:px-5">Amount</th>
                      {ctx.canWrite ? <th className="px-4 py-2.5 text-right font-semibold sm:px-5" /> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {expectedThisMonth.slice(0, 8).map((row) => (
                      <tr key={row.milestoneId} className="border-b border-border/15 last:border-0">
                        <td className="whitespace-nowrap px-4 py-3 text-muted-foreground sm:px-5">{formatDay(row.dueOn)}</td>
                        <td className="px-4 py-3 text-muted-foreground sm:px-5">{row.clientName}</td>
                        <td className="px-4 py-3 font-medium sm:px-5">{row.name}<span className="ml-1 text-xs text-muted-foreground">· {row.projectName}</span></td>
                        <td className="whitespace-nowrap px-4 py-3 text-right tabular-nums sm:px-5">{moneyLabel(row.amountMinor, row.currency)}</td>
                        {ctx.canWrite ? (
                          <td className="px-4 py-3 text-right sm:px-5">
                            <PostMilestoneChargeButton orgSlug={orgSlug} milestoneId={row.milestoneId} />
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {expectedThisMonth.length > 8 ? <Link className="block px-5 py-3 text-sm text-primary hover:underline" href={`/${orgSlug}/finance?view=upcoming`}>See all {expectedThisMonth.length} billable milestones</Link> : null}
              </div>
            )}
          </SoftCard>

          <div className="grid shrink-0 gap-4 xl:grid-cols-2">
            <SoftCard className="overflow-hidden">
              <div className="border-b border-border/20 px-4 py-3.5 sm:px-5">
                <h3 className="font-heading text-base font-semibold tracking-tight">Charges recorded this month</h3>
                <p className="mt-1 text-xs text-muted-foreground">Grouped by when the charge was recorded. Charged date may be backdated.</p>
              </div>
              <ChargeSheet orgSlug={orgSlug} charges={recordedMonthCharges.slice(0, 8)} canWrite={ctx.canWrite} clientName={(id) => clientName.get(id) ?? "Client"} showRecorded />
              {recordedMonthCharges.length > 8 ? <Link className="block px-5 pb-4 text-sm text-primary hover:underline" href={`/${orgSlug}/finance?view=ledger`}>See all charges</Link> : null}
            </SoftCard>
            <SoftCard className="overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-border/20 px-4 py-3.5 sm:px-5">
                <h3 className="font-heading text-base font-semibold tracking-tight">Payments this month</h3>
                <Link className="text-xs text-primary hover:underline" href={`/${orgSlug}/finance?view=receipts&month=${month}`}>All payments</Link>
              </div>
              <PaymentSheet orgSlug={orgSlug} payments={monthPayments.slice(0, 8)} names={clientName} canWrite={ctx.canWrite} allocations={finance.allocations} charges={finance.charges} />
              {monthPayments.length > 8 ? <Link className="block px-5 pb-4 text-sm text-primary hover:underline" href={`/${orgSlug}/finance?view=month&month=${month}`}>See all {monthPayments.length} payments</Link> : null}
            </SoftCard>
          </div>
        </PageShell>
      ) : null}

      {view === "ledger" ? (
        <PageShell className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
          <FinanceHero
            label={ledgerHeroLabel}
            value={ledgerHeroValue}
            hint={ledgerHeroHint}
            doNext={ledgerDoNext}
          />
          <FinanceSecondary
            items={[
              {
                label: "Paid to you",
                value: moneyLabel(finance.snapshot.collectedMinor, currency),
                hint: "Payments applied to charges",
                tone: "emerald",
                fill: moneyFill(
                  finance.snapshot.collectedMinor,
                  finance.snapshot.billedMinor,
                ),
              },
              {
                label: "Payment not applied",
                value: moneyLabel(finance.snapshot.unallocatedMinor, currency),
                hint: "Leftover credit waiting to apply",
                tone: "slate",
                fill: moneyFill(
                  finance.snapshot.unallocatedMinor,
                  finance.snapshot.collectedMinor + finance.snapshot.unallocatedMinor,
                ),
              },
            ]}
          />

          <Workbench className="min-h-[min(70vh,42rem)] flex-col gap-3 md:flex-row">
            <SoftCard className="flex max-h-52 w-full shrink-0 flex-col md:max-h-none md:w-72">
              <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-2">
                <div>
                  <p className="text-sm font-semibold tracking-tight">Who owes you</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {owingGroups.length} open
                  </p>
                </div>
                <div className="flex gap-1">
                  <FilterChip href={`/${orgSlug}/finance`} active={!overdueOnly}>
                    All
                  </FilterChip>
                  <FilterChip href={`/${orgSlug}/finance?filter=overdue`} active={overdueOnly}>
                    Past due
                  </FilterChip>
                </div>
              </div>
              <ul className="min-h-0 flex-1 overflow-y-auto p-2">
                {owingGroups.length === 0 ? (
                  <li className="px-3 py-8 text-sm text-muted-foreground">
                    {overdueOnly ? "Nothing past due." : "Caught up."}
                  </li>
                ) : (
                  owingGroups.map((group) => {
                    const href = `/${orgSlug}/finance?client=${group.clientId}${
                      overdueOnly ? "&filter=overdue" : ""
                    }`;
                    const active = group.clientId === selectedId;
                    return (
                      <li key={group.clientId}>
                        <Link
                          href={href}
                          className={cn(
                            "flex items-center gap-3 rounded-2xl px-3 py-2.5 text-sm transition-colors",
                            active ? "bg-muted" : "hover:bg-muted/60",
                          )}
                        >
                          <AvatarMark name={group.name} size="sm" />
                          <span className="min-w-0 flex-1 truncate font-medium">{group.name}</span>
                          <span className="shrink-0 text-sm font-semibold tabular-nums">
                            {moneyLabel(group.outstandingMinor, group.currency)}
                          </span>
                        </Link>
                      </li>
                    );
                  })
                )}
              </ul>
            </SoftCard>

            <SoftCard className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/40 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate font-heading text-lg font-semibold tracking-tight">
                    {selectedGroup?.name ?? selectedClient?.name ?? "Pick someone who owes you"}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {selectedGroup
                      ? `${moneyLabel(selectedGroup.outstandingMinor, selectedGroup.currency)} still to collect`
                      : "Pick someone who owes you, then record a payment"}
                  </p>
                </div>
                <Link
                  href={
                    showCancelled
                      ? returnHref
                      : returnHref.includes("?")
                        ? `${returnHref}&show=cancelled`
                        : `${returnHref}?show=cancelled`
                  }
                  className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
                >
                  {showCancelled ? "Hide cancelled" : "Show cancelled"}
                </Link>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto">
                {owingGroups.length === 0 && !selectedId ? (
                  <EmptyState icon={HandCoins}
                    fill
                    title={JOURNEY.finance.emptyCollectTitle}
                    body={
                      expectedBillings.length > 0
                        ? "Nothing to collect. Bill upcoming milestones when ready."
                        : JOURNEY.finance.emptyCollectBody
                    }
                    actionHref={
                      expectedBillings.length > 0
                        ? `/${orgSlug}/finance?view=upcoming`
                        : ctx.canWrite
                          ? `/${orgSlug}/finance?new=charge`
                          : undefined
                    }
                    actionLabel={
                      expectedBillings.length > 0
                        ? "To bill"
                        : ctx.canWrite
                          ? "Add charge"
                          : undefined
                    }
                  />
                ) : (
                  <ChargeSheet
                    orgSlug={orgSlug}
                    charges={selectedCharges}
                    canWrite={ctx.canWrite}
                    showCancelled={showCancelled}
                    activeChargeId={selectedChargeId}
                    collectHref={
                      selectedId
                        ? (chargeId) => {
                            const params = new URLSearchParams();
                            params.set("client", selectedId);
                            if (overdueOnly) params.set("filter", "overdue");
                            if (showCancelled) params.set("show", "cancelled");
                            params.set("charge", chargeId);
                            return `/${orgSlug}/finance?${params.toString()}#collect`;
                          }
                        : undefined
                    }
                  />
                )}
              </div>

              {ctx.canWrite ? (
                <CollectComposer
                  orgSlug={orgSlug}
                  clientId={selectedId}
                  disabled={!selectedId}
                  targets={collectItems}
                  defaultChargeId={selectedChargeId}
                />
              ) : null}
            </SoftCard>
          </Workbench>

          {partnerFlow.payables.length > 0 ? (
            <FinancePartnerSettlePanel
              orgSlug={orgSlug}
              partners={partnerRoster}
              payables={partnerFlow.payables}
              canWrite={ctx.canWrite}
              shareCharges={partnerShareChargeDetails}
            />
          ) : null}

          {insightBand}
        </PageShell>
      ) : null}

      {view === "receipts" ? (
        <PageShell className="flex min-h-0 flex-1 flex-col gap-5 overflow-hidden">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-heading text-xl font-semibold tracking-tight">Money in</h2>
              <p className="mt-1 text-sm text-muted-foreground">Receipts, refunds, and unapplied client credit</p>
            </div>
            <FinanceMonthPicker orgSlug={orgSlug} value={month} view="receipts" currency={currency} />
          </div>
          <FinanceSecondary
            items={[
              {
                label: "Paid to you",
                value: moneyLabel(finance.snapshot.collectedMinor, currency),
                hint: "Payments applied to charges",
                tone: "emerald",
                fill: moneyFill(finance.snapshot.collectedMinor, finance.snapshot.billedMinor),
              },
              {
                label: "Payment not applied",
                value: moneyLabel(finance.snapshot.unallocatedMinor, currency),
                hint: "Leftover credit waiting to apply",
                tone: "slate",
                fill: moneyFill(
                  finance.snapshot.unallocatedMinor,
                  finance.snapshot.collectedMinor + finance.snapshot.unallocatedMinor,
                ),
              },
            ]}
          />
          {ctx.org.modules.partners ? (
            <PartnerEarningsCard orgSlug={orgSlug} month={month} monthLabel={monthLabel} rows={partnerMonthRows} />
          ) : null}
          <SoftCard className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 border-b border-border/20 px-5 py-3.5">
              <p className="font-heading text-lg font-semibold tracking-tight">Money in</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Payments and refunds · {postedPayments.length} rows
                {finance.snapshot.unallocatedMinor > BigInt(0)
                  ? ` · ${moneyLabel(finance.snapshot.unallocatedMinor, currency)} not applied`
                  : ""}
              </p>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {postedPayments.length === 0 ? (
                <EmptyState icon={Receipt}
                  fill
                  title={JOURNEY.finance.emptyReceiptsTitle}
                  body={JOURNEY.finance.emptyReceiptsBody}
                  actionHref={`/${orgSlug}/finance`}
                  actionLabel={JOURNEY.finance.emptyReceiptsCta}
                />
              ) : (
                <PaymentSheet
                  orgSlug={orgSlug}
                  payments={finance.payments}
                  names={clientName}
                  canWrite={ctx.canWrite}
                  allocations={finance.allocations}
                  charges={finance.charges}
                />
              )}
            </div>
          </SoftCard>
        </PageShell>
      ) : null}

      {view === "upcoming" ? (
        <PageShell className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden">
          <div className="flex shrink-0 flex-col gap-3 lg:flex-row lg:items-stretch">
            <SoftCard className="flex min-w-0 flex-1 items-center gap-4 px-5 py-3.5">
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                  Ready to bill · {upcomingMonthLabel}
                </p>
                <p className="mt-1 font-heading text-2xl leading-none font-semibold tracking-tight tabular-nums">
                  {moneyLabel(expectedNextMonthMinor, currency)}
                </p>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Unbilled milestones due next month · {expectedBillings.length} rows
                </p>
              </div>
              <div className="hidden h-10 w-px bg-border/40 sm:block" />
              <div className="hidden min-w-38 sm:block">
                <p className="text-[11px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                  Next 2 months
                </p>
                <p className="mt-1 font-heading text-lg leading-none font-semibold tabular-nums tracking-tight">
                  {moneyLabel(cycleTotalMinor, currency)}
                </p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {monthLabel} + {upcomingMonthLabel}
                </p>
              </div>
              {expectedBillings.length > 0 && ctx.canWrite ? (
                <PostMilestoneChargeButton
                  orgSlug={orgSlug}
                  milestoneId={expectedBillings[0].milestoneId}
                />
              ) : null}
            </SoftCard>
          </div>

          <SoftCard className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex shrink-0 flex-wrap items-baseline justify-between gap-2 border-b border-border/20 px-5 py-3">
              <div className="min-w-0">
                <p className="font-heading text-base font-semibold tracking-tight">To bill</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Post the charge here. It will appear in this project’s money activity and the finance ledger.
                </p>
              </div>
              <p className="text-xs tabular-nums text-muted-foreground">
                {expectedBillings.length} milestones
              </p>
            </div>
            <div className="min-h-0 flex-1 overflow-x-auto">
              {expectedBillings.length === 0 ? (
                <EmptyState icon={CalendarClock}
                  fill
                  title={JOURNEY.finance.emptyUpcomingTitle}
                  body={JOURNEY.finance.emptyUpcomingBody}
                  actionHref={`/${orgSlug}/projects`}
                  actionLabel={JOURNEY.finance.emptyUpcomingCta}
                />
              ) : (
                <table className="w-full min-w-[44rem] border-collapse text-sm">
                  <thead className="sticky top-0 z-10 bg-card">
                    <tr className="border-b border-border/20 text-left text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                      <th className="whitespace-nowrap px-4 py-4 font-semibold sm:px-5">Due</th>
                      <th className="whitespace-nowrap px-4 py-4 font-semibold sm:px-5">Client</th>
                      <th className="whitespace-nowrap px-4 py-4 font-semibold sm:px-5">Project</th>
                      <th className="whitespace-nowrap px-4 py-4 font-semibold sm:px-5">Milestone</th>
                      <th className="whitespace-nowrap px-4 py-4 text-right font-semibold sm:px-5">Expected</th>
                      <th className="whitespace-nowrap px-4 py-4 text-right font-semibold sm:px-5"> </th>
                    </tr>
                  </thead>
                  <tbody>
                    {expectedBillings.map((row) => (
                      <tr key={row.milestoneId} className="border-b border-border/15">
                        <td className="whitespace-nowrap px-4 py-4 text-muted-foreground sm:px-5 sm:py-5">
                          {formatDay(row.dueOn)}
                          {inMonth(row.dueOn, upcomingMonth) ? (
                            <span className="ml-2 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                              next month
                            </span>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-4 py-4 text-muted-foreground sm:px-5 sm:py-5">
                          <Link
                            href={`/${orgSlug}/clients/${row.clientId}`}
                            className="hover:underline"
                          >
                            {row.clientName}
                          </Link>
                        </td>
                        <td className="whitespace-nowrap px-4 py-4 text-muted-foreground sm:px-5 sm:py-5">
                          <Link
                            href={`/${orgSlug}/projects/${row.projectId}`}
                            className="hover:underline"
                          >
                            {row.projectName}
                          </Link>
                        </td>
                        <td className="whitespace-nowrap px-4 py-4 text-muted-foreground sm:px-5 sm:py-5">
                          {row.name}
                        </td>
                        <td className="whitespace-nowrap px-4 py-4 text-right text-base font-semibold tabular-nums tracking-tight sm:px-5 sm:py-5">
                          {moneyLabel(row.amountMinor, row.currency)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-4 text-right sm:px-5 sm:py-5">
                          {ctx.canWrite ? <PostMilestoneChargeButton orgSlug={orgSlug} milestoneId={row.milestoneId} /> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </SoftCard>
        </PageShell>
      ) : null}

      {view === "month" && statement ? (
        <PageShell className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-heading text-lg font-semibold tracking-tight">
                {monthLabel}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Closing picture · started at{" "}
                {moneyLabel(statement.opening, statement.currency)}
              </p>
            </div>
            <FinanceMonthPicker orgSlug={orgSlug} value={month} currency={currency} />
          </div>

          <SoftCard>
            <div className="grid divide-y divide-border/20 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <div className="px-5 py-5">
                <p className="text-[11px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                  Still open at month end
                </p>
                <p className="mt-2 font-heading text-3xl leading-none font-semibold tracking-tight tabular-nums">
                  {moneyLabel(statement.closing, statement.currency)}
                </p>
                <p className="mt-2 text-xs text-muted-foreground">
                  Ready to bill {moneyLabel(expectedThisMonthMinor, currency)}
                </p>
              </div>
              <div className="px-5 py-5">
                <p className="text-[11px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                  Charged
                </p>
                <p className="mt-2 font-heading text-3xl leading-none font-semibold tracking-tight tabular-nums">
                  {moneyLabel(statement.newCharges, statement.currency)}
                </p>
                <p className="mt-2 text-xs text-muted-foreground">
                  {monthCharges.length} posted this month
                </p>
              </div>
              <div className="px-5 py-5">
                <p className="text-[11px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                  Paid to you
                </p>
                <p className="mt-2 font-heading text-3xl leading-none font-semibold tracking-tight tabular-nums">
                  {moneyLabel(statement.payments, statement.currency)}
                </p>
                <p className="mt-2 text-xs text-muted-foreground">
                  {monthPayments.length} payments in
                </p>
              </div>
            </div>
          </SoftCard>

          {partnerFlow.month || partnerFlow.payables.length > 0 ? (
            <FinancePartnerSettlePanel
              orgSlug={orgSlug}
              partners={partnerRoster}
              payables={partnerFlow.payables}
              canWrite={ctx.canWrite}
              month={partnerFlow.month}
              shareCharges={partnerShareChargeDetails}
            />
          ) : null}

          {expectedThisMonth.length > 0 ? (
            <SoftCard className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/20 px-5 py-3.5">
                <div>
                  <p className="font-heading text-base font-semibold tracking-tight">
                    Ready to bill
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Unbilled milestones: Bill posts them to Collect
                  </p>
                </div>
                <p className="font-heading text-lg font-semibold tabular-nums tracking-tight">
                  {moneyLabel(expectedThisMonthMinor, currency)}
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[36rem] border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-border/20 text-left text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                      <th className="px-4 py-3 font-semibold">Due</th>
                      <th className="px-4 py-3 font-semibold">Client</th>
                      <th className="px-4 py-3 font-semibold">Milestone</th>
                      <th className="px-4 py-3 text-right font-semibold">Expected</th>
                      <th className="px-4 py-3 text-right font-semibold"> </th>
                    </tr>
                  </thead>
                  <tbody>
                    {expectedThisMonth.map((row) => (
                      <tr key={row.milestoneId} className="border-b border-border/15">
                        <td className="whitespace-nowrap px-4 py-3.5 text-muted-foreground">
                          {formatDay(row.dueOn)}
                        </td>
                        <td className="px-4 py-3.5 text-muted-foreground">{row.clientName}</td>
                        <td className="px-4 py-3.5 text-muted-foreground">
                          <span>{row.name}</span>
                          <span className="ml-1 text-xs">· {row.projectName}</span>
                        </td>
                        <td className="px-4 py-3.5 text-right text-base font-semibold tabular-nums">
                          {moneyLabel(row.amountMinor, row.currency)}
                        </td>
                        <td className="px-4 py-3.5 text-right">
                          {ctx.canWrite ? (
                            <PostMilestoneChargeButton orgSlug={orgSlug} milestoneId={row.milestoneId} />
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SoftCard>
          ) : null}

          <div className="grid items-start gap-5 xl:grid-cols-2">
            <SoftCard className="overflow-hidden">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/20 px-5 py-3.5">
                <div>
                  <p className="font-heading text-base font-semibold tracking-tight">
                    Charges
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {monthCharges.length} posted
                  </p>
                </div>
                <p className="font-heading text-lg font-semibold tabular-nums tracking-tight">
                  {moneyLabel(statement.newCharges, currency)}
                </p>
              </div>
              <ChargeSheet
                orgSlug={orgSlug}
                charges={monthCharges}
                canWrite={ctx.canWrite}
                clientName={(id) => clientName.get(id) ?? "Client"}
              />
            </SoftCard>
            <SoftCard className="overflow-hidden">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/20 px-5 py-3.5">
                <div>
                  <p className="font-heading text-base font-semibold tracking-tight">
                    Money in
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {monthPayments.length} posted
                  </p>
                </div>
                <p className="font-heading text-lg font-semibold tabular-nums tracking-tight">
                  {moneyLabel(statement.payments, currency)}
                </p>
              </div>
              <PaymentSheet
                orgSlug={orgSlug}
                payments={monthPayments}
                names={clientName}
                canWrite={ctx.canWrite}
                allocations={finance.allocations}
                charges={finance.charges}
              />
            </SoftCard>
          </div>
        </PageShell>
      ) : null}
      </TabPanel>
      </TabNav>
    </WorkSurface>
  );
}
