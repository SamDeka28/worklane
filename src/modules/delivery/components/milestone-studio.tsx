"use client";

import { CheckSquare, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useActionProgress as useTransition } from "@/components/studio/use-action-progress";
import { toast } from "sonner";
import { SoftDocField } from "@/components/editor/soft-doc-field";
import { ActionSheet } from "@/components/studio/action-sheet";
import { Field } from "@/components/studio/field";
import { StatusChip } from "@/components/studio/status-chip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import {
  addMilestoneItemAction,
  billMilestoneAction,
  createTaskFromMilestoneAction,
  createTaskFromMilestoneItemAction,
  deleteMilestoneItemAction,
  removeMilestoneBoardTaskAction,
  unlinkMilestoneItemTaskAction,
  updateMilestoneAction,
  updateMilestoneStatusAction,
} from "@/modules/delivery/actions";
import { allowsMilestoneBilling } from "@/modules/delivery/ledger";
import {
  MILESTONE_STATUS_LABEL,
  milestoneBillingLabel,
  milestoneBillingLife,
  type MilestoneBillingLife,
} from "@/modules/delivery/milestone-life";
import type {
  BillingMode,
  MilestoneItemRecord,
  MilestoneRecord,
  MilestoneStatus,
} from "@/modules/delivery/types";
import { formatDay } from "@/modules/finance/presentation";
import { moneyLabel, type ChargeView } from "@/modules/finance/ledger";
import { formatMajorInput, netFromGross, type IsoCurrency } from "@/shared/money";

const STATUS_OPTIONS: MilestoneStatus[] = [
  "planned",
  "in_progress",
  "completed",
  "cancelled",
];

function billingTone(life: MilestoneBillingLife): "due" | "overdue" | "paid" | "planning" | "active" {
  if (life === "paid") return "paid";
  if (life === "overdue") return "overdue";
  if (life === "due") return "due";
  if (life === "void") return "planning";
  return "active";
}

function milestoneCode(index: number) {
  return `M${index + 1}`;
}

function MilestoneItemsEditor({
  orgSlug,
  milestoneId,
  items,
  workHref,
  canWrite,
}: {
  orgSlug: string;
  milestoneId: string;
  items: MilestoneItemRecord[];
  workHref?: string;
  canWrite: boolean;
}) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [pending, start] = useTransition();

  return (
    <div className="space-y-3">
      <div>
        <p className="text-sm font-medium">Deliverables</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Concrete items that ship in this milestone. Each can become a board task.
        </p>
      </div>

      {items.length === 0 ? (
        <p className="rounded-2xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          No deliverables yet. Add the first slice of work below.
        </p>
      ) : (
        <ul className="divide-y divide-border/40 overflow-hidden rounded-2xl ring-1 ring-border/40">
          {items.map((item, index) => (
            <li key={item.id} className="flex items-center gap-2 bg-card px-3 py-2">
              <span className="text-xs tabular-nums text-muted-foreground">{index + 1}.</span>
              <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
              {canWrite ? (
                <div className="flex shrink-0 items-center gap-1">
                  {item.taskId ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        nativeButton={false}
                        render={<Link href={workHref ?? "#work"} />}
                      >
                        On board
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={pending}
                        onClick={() => {
                          start(async () => {
                            const result = await unlinkMilestoneItemTaskAction(orgSlug, item.id);
                            if (result.error) {
                              toast.error(result.error);
                              return;
                            }
                            toast.success("Removed from board");
                            router.refresh();
                          });
                        }}
                      >
                        Unlink
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="gap-1"
                      disabled={pending}
                      onClick={() => {
                        start(async () => {
                          const result = await createTaskFromMilestoneItemAction(orgSlug, item.id);
                          if (result.error) {
                            toast.error(result.error);
                            return;
                          }
                          toast.success("Deliverable added to the board");
                          router.refresh();
                        });
                      }}
                    >
                      <CheckSquare className="size-3.5" />
                      Task
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="px-2 text-muted-foreground"
                    disabled={pending}
                    aria-label={`Remove ${item.title}`}
                    onClick={() => {
                      start(async () => {
                        const result = await deleteMilestoneItemAction(orgSlug, item.id);
                        if (result.error) {
                          toast.error(result.error);
                          return;
                        }
                        router.refresh();
                      });
                    }}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ) : item.taskId ? (
                <StatusChip tone="planning">On board</StatusChip>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {canWrite ? (
        <div className="flex gap-2">
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="e.g. Content hierarchy map"
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (!title.trim() || pending) return;
              start(async () => {
                const result = await addMilestoneItemAction(orgSlug, milestoneId, title);
                if (result.error) {
                  toast.error(result.error);
                  return;
                }
                setTitle("");
                router.refresh();
              });
            }}
          />
          <Button
            type="button"
            variant="outline"
            className="shrink-0 gap-1"
            disabled={pending || !title.trim()}
            onClick={() => {
              start(async () => {
                const result = await addMilestoneItemAction(orgSlug, milestoneId, title);
                if (result.error) {
                  toast.error(result.error);
                  return;
                }
                setTitle("");
                router.refresh();
              });
            }}
          >
            <Plus className="size-3.5" />
            Add
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function EditMilestoneDialog({
  orgSlug,
  currency,
  milestone,
  items,
  code,
  billingMode,
  billed,
  workHref,
  open,
  onOpenChange,
  showTrigger = true,
}: {
  orgSlug: string;
  currency: IsoCurrency;
  milestone: MilestoneRecord;
  items: MilestoneItemRecord[];
  code: string;
  billingMode: BillingMode;
  billed: boolean;
  workHref?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  showTrigger?: boolean;
}) {
  const router = useRouter();
  const formId = `edit-milestone-${milestone.id}`;
  const [pending, start] = useTransition();
  const description = milestone.description ?? milestone.deliverables;
  const descriptionDoc = milestone.descriptionDoc ?? milestone.deliverablesDoc;

  return (
    <>
      {showTrigger ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="px-2"
          aria-label={`Edit ${code}`}
          onClick={(event) => {
            event.stopPropagation();
            onOpenChange(true);
          }}
        >
          <Pencil className="size-3.5" />
        </Button>
      ) : null}
      <ActionSheet
        title={`Edit ${code}`}
        description={
          billed
            ? "Description is narrative. Deliverables become board tasks. Amount is locked after charging."
            : "Description is narrative. Deliverables are checklist items you can turn into tasks."
        }
        hideTrigger
        side="right"
        open={open}
        onOpenChange={onOpenChange}
        footer={
          <Button type="submit" form={formId} size="lg" className="w-full" disabled={pending}>
            {pending ? "Saving…" : `Save ${code}`}
          </Button>
        }
      >
        <div className="space-y-6">
          <form
            id={formId}
            className="grid gap-4"
            action={(formData) => {
              start(async () => {
                const result = await updateMilestoneAction(orgSlug, milestone.id, formData);
                if (result.error) {
                  toast.error(result.error);
                  return;
                }
                toast.success(`${code} updated`);
                onOpenChange(false);
                router.refresh();
              });
            }}
          >
            <Field label="Name" htmlFor={`edit_name_${milestone.id}`}>
              <Input
                id={`edit_name_${milestone.id}`}
                name="name"
                required
                defaultValue={milestone.name}
              />
            </Field>
            <Field label="Delivery status" htmlFor={`edit_status_${milestone.id}`}>
              <NativeSelect
                id={`edit_status_${milestone.id}`}
                name="status"
                defaultValue={milestone.status}
              >
                <option value="planned">Planned</option>
                <option value="in_progress">In progress</option>
                <option value="completed">Done</option>
                <option value="cancelled">Cancelled</option>
              </NativeSelect>
            </Field>
            <div className="grid grid-cols-2 gap-4">
              <Field label="Amount" htmlFor={`edit_amount_${milestone.id}`}>
                <Input
                  id={`edit_amount_${milestone.id}`}
                  name="amount"
                  inputMode="decimal"
                  disabled={billed}
                  defaultValue={
                    milestone.amountMinor != null
                      ? formatMajorInput(milestone.amountMinor, currency)
                      : ""
                  }
                  placeholder="Optional"
                />
              </Field>
              <Field label="Due" htmlFor={`edit_due_${milestone.id}`}>
                <Input
                  id={`edit_due_${milestone.id}`}
                  name="due_on"
                  type="date"
                  defaultValue={milestone.dueOn ?? ""}
                />
              </Field>
            </div>
            <SoftDocField
              key={`description-${milestone.id}-${open}`}
              label="Description"
              name="description"
              orgSlug={orgSlug}
              entityType="milestone"
              entityId={milestone.id}
              initialDoc={descriptionDoc}
              initialPlain={description}
              placeholder="Context for this milestone…"
              hint="Narrative only: checklist items live under Deliverables"
              minHeightClassName="min-h-24"
            />
            {!allowsMilestoneBilling(billingMode) ? (
              <p className="text-xs text-muted-foreground">
                Charge posts on milestone or manual projects. Status stays delivery-only.
              </p>
            ) : null}
          </form>

          <MilestoneItemsEditor
            orgSlug={orgSlug}
            milestoneId={milestone.id}
            items={items}
            workHref={workHref}
            canWrite
          />
        </div>
      </ActionSheet>
    </>
  );
}

function MilestoneRow({
  orgSlug,
  projectId,
  billingMode,
  feeBps,
  currency,
  item,
  items,
  index,
  charge,
  linkedTaskId,
  canWrite,
  canBill,
  showMoney,
  showBillingActions,
  collectBaseHref,
  workHref,
  highlighted,
  pending,
  start,
}: {
  orgSlug: string;
  projectId: string;
  billingMode: BillingMode;
  feeBps: number;
  currency: IsoCurrency;
  item: MilestoneRecord;
  items: MilestoneItemRecord[];
  index: number;
  charge: ChargeView | null;
  linkedTaskId?: string;
  canWrite: boolean;
  canBill: boolean;
  showMoney: boolean;
  showBillingActions: boolean;
  collectBaseHref: string;
  workHref?: string;
  highlighted: boolean;
  pending: boolean;
  start: (fn: () => Promise<void>) => void;
}) {
  const router = useRouter();
  const code = milestoneCode(index);
  const billing = milestoneBillingLife(item, charge);
  const due = charge?.outstandingMinor ?? BigInt(0);
  const description = item.description ?? item.deliverables;
  const [editOpen, setEditOpen] = useState(false);
  const [chargeOpen, setChargeOpen] = useState(false);
  const [chargeDate, setChargeDate] = useState(() => new Date().toISOString().slice(0, 10));
  const taskedCount = items.filter((row) => row.taskId).length;

  function openEditor() {
    if (!canWrite) return;
    setEditOpen(true);
  }

  function postMilestoneCharge() {
    start(async () => {
      const result = await billMilestoneAction(orgSlug, item.id, chargeDate);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      setChargeOpen(false);
      toast.success("Charge posted: collect when paid");
      if (result.chargeId) {
        router.push(`/${orgSlug}/projects/${projectId}?tab=charges&collect=1&charge=${result.chargeId}`);
      }
      router.refresh();
    });
  }

  const metaBits = [
    MILESTONE_STATUS_LABEL[item.status],
    item.dueOn ? `Due ${formatDay(item.dueOn)}` : "No due date",
    items.length > 0
      ? `${items.length} deliverable${items.length === 1 ? "" : "s"}${
          taskedCount > 0 ? ` · ${taskedCount} on board` : ""
        }`
      : null,
    linkedTaskId ? "Milestone card" : null,
    showMoney && (billing === "due" || billing === "overdue") && charge
      ? `${moneyLabel(due, currency)} still due`
      : null,
  ].filter(Boolean) as string[];

  return (
    <li id={`milestone-${item.id}`} className={cn(highlighted && "bg-lane-blue/10")}>
      <div className="px-3 py-3.5 sm:px-4 sm:py-4">
        <div className="flex flex-wrap items-start gap-3 sm:flex-nowrap sm:items-center">
          <button
            type="button"
            className={cn(
              "min-w-0 flex-1 rounded-xl text-left transition-colors",
              canWrite &&
                "hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
            )}
            onClick={openEditor}
            disabled={!canWrite}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex h-7 min-w-8 shrink-0 items-center justify-center rounded-lg bg-muted px-2 text-xs font-semibold tabular-nums text-muted-foreground">
                {code}
              </span>
              <p className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight">
                {item.name}
              </p>
            </div>
            <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              {item.status !== "cancelled" ? (
                <StatusChip tone={billingTone(billing)}>
                  {milestoneBillingLabel(
                    billing,
                    item.amountMinor,
                    allowsMilestoneBilling(billingMode),
                  )}
                </StatusChip>
              ) : null}
              <p className="min-w-0 truncate text-xs text-muted-foreground">
                {metaBits.map((bit, i) => (
                  <span key={`${bit}-${i}`}>
                    {i > 0 ? <span aria-hidden> · </span> : null}
                    <span
                      className={
                        bit === "Milestone card"
                          ? "text-violet-700 dark:text-violet-300"
                          : undefined
                      }
                    >
                      {bit}
                    </span>
                  </span>
                ))}
              </p>
            </div>
            {description ? (
              <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-muted-foreground/90">
                {description}
              </p>
            ) : null}
          </button>

          <div
            className="flex w-full shrink-0 items-center justify-end gap-1 sm:w-auto"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
          {showMoney ? (
            item.status === "cancelled" &&
            (item.amountMinor == null || item.amountMinor <= BigInt(0)) ? (
              <span className="mr-1 shrink-0 text-sm text-muted-foreground">—</span>
            ) : (
              <button
                type="button"
                className={cn(
                  "mr-1 shrink-0 text-sm font-semibold tabular-nums tracking-tight",
                  canWrite && "rounded-lg px-1.5 py-0.5 hover:bg-muted/50",
                )}
                onClick={openEditor}
                disabled={!canWrite}
              >
                {item.amountMinor != null && item.amountMinor > BigInt(0)
                  ? moneyLabel(item.amountMinor, currency)
                  : "Add amount"}
              </button>
            )
          ) : null}

        {canWrite ? (
          <>
            <NativeSelect
              className="h-8 w-29 text-xs"
              value={item.status}
              disabled={pending}
              aria-label={`${code} status`}
              onChange={(event) => {
                const status = event.target.value as MilestoneStatus;
                start(async () => {
                  const result = await updateMilestoneStatusAction(orgSlug, item.id, status);
                  if (result.error) {
                    toast.error(result.error);
                    return;
                  }
                  router.refresh();
                });
              }}
            >
              {STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {MILESTONE_STATUS_LABEL[status]}
                </option>
              ))}
            </NativeSelect>

            <EditMilestoneDialog
              orgSlug={orgSlug}
              currency={currency}
              milestone={item}
              items={items}
              code={code}
              billingMode={billingMode}
              billed={Boolean(item.chargeId)}
              workHref={workHref}
              open={editOpen}
              onOpenChange={setEditOpen}
            />

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="px-2"
                    aria-label={`${code} more actions`}
                  />
                }
              >
                <MoreHorizontal className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {linkedTaskId ? (
                  <>
                    <DropdownMenuItem onClick={() => router.push(workHref ?? "#work")}>
                      Open on board
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={pending}
                      onClick={() => {
                        start(async () => {
                          const result = await removeMilestoneBoardTaskAction(orgSlug, item.id);
                          if (result.error) {
                            toast.error(result.error);
                            return;
                          }
                          toast.success(`${code} removed from the board`);
                          router.refresh();
                        });
                      }}
                    >
                      Remove from board
                    </DropdownMenuItem>
                  </>
                ) : (
                  <DropdownMenuItem
                    disabled={pending || item.status === "cancelled"}
                    onClick={() => {
                      start(async () => {
                        const result = await createTaskFromMilestoneAction(orgSlug, item.id);
                        if (result.error) {
                          toast.error(result.error);
                          return;
                        }
                        toast.success(`${code} added to the board`);
                        router.refresh();
                      });
                    }}
                  >
                    Add to board
                  </DropdownMenuItem>
                )}

                {showMoney && showBillingActions && billing === "unbilled" && canBill ? (
                  <DropdownMenuItem
                    disabled={pending || item.amountMinor == null || item.status === "cancelled"}
                    onClick={() => setChargeOpen(true)}
                  >
                    Charge
                  </DropdownMenuItem>
                ) : null}

                {showMoney && showBillingActions && (billing === "due" || billing === "overdue") && charge ? (
                  <DropdownMenuItem
                    onClick={() =>
                      router.push(
                        `${collectBaseHref}${collectBaseHref.includes("?") ? "&" : "?"}charge=${charge.id}`,
                      )
                    }
                  >
                    Collect
                  </DropdownMenuItem>
                ) : null}

                {showMoney && showBillingActions && billing === "paid" && charge ? (
                  <DropdownMenuItem
                    onClick={() =>
                      router.push(
                        `/${orgSlug}/projects/${projectId}?tab=charges&charge=${charge.id}`,
                      )
                    }
                  >
                    View charge
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            <ActionSheet
              title="Charge milestone"
              description="Choose the date this milestone was billed. This can be backdated for work billed before the project was added."
              hideTrigger
              open={chargeOpen}
              onOpenChange={setChargeOpen}
            >
              <form
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  postMilestoneCharge();
                }}
            >
              <div className="grid gap-4">
                <div className="rounded-2xl bg-muted/35 p-4 ring-1 ring-border/50">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                        Selected milestone · {code}
                      </p>
                      <p className="mt-1 text-sm font-semibold">{item.name}</p>
                      {description ? (
                        <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
                          {description}
                        </p>
                      ) : null}
                    </div>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-1 text-[10px] text-muted-foreground">
                      {MILESTONE_STATUS_LABEL[item.status]}
                    </span>
                  </div>
                  <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
                    <div>
                      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Total price</p>
                      <p className="mt-1 text-sm font-medium tabular-nums">
                        {item.amountMinor != null && item.amountMinor > BigInt(0)
                          ? moneyLabel(item.amountMinor, currency)
                          : "Amount needed"}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Fee deducted</p>
                      <p className="mt-1 text-sm font-medium tabular-nums">
                        {item.amountMinor != null && item.amountMinor > BigInt(0)
                          ? `−${moneyLabel(item.amountMinor - netFromGross(item.amountMinor, feeBps), currency)}`
                          : "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Distributable</p>
                      <p className="mt-1 text-sm font-medium tabular-nums">
                        {item.amountMinor != null && item.amountMinor > BigInt(0)
                          ? moneyLabel(netFromGross(item.amountMinor, feeBps), currency)
                          : "—"}
                      </p>
                    </div>
                  </div>
                </div>
                <Field label="Charged on" htmlFor={`milestone-charged-on-${item.id}`}>
                  <Input
                    id={`milestone-charged-on-${item.id}`}
                    type="date"
                    required
                    value={chargeDate}
                    onChange={(event) => setChargeDate(event.target.value)}
                  />
                </Field>
                <Button type="submit" size="lg" disabled={pending || !chargeDate}>
                  {pending ? "Posting charge…" : "Post charge"}
                </Button>
              </div>
              </form>
            </ActionSheet>
          </>
        ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}

export function MilestoneStudioList({
  orgSlug,
  projectId,
  billingMode,
  feeBps,
  currency,
  milestones,
  itemsByMilestone,
  chargeByMilestone,
  taskByMilestone,
  canWrite,
  showMoney = true,
  showBillingActions = true,
  collectBaseHref,
  workHref,
  highlightMilestoneId,
}: {
  orgSlug: string;
  projectId: string;
  billingMode: BillingMode;
  feeBps: number;
  currency: IsoCurrency;
  milestones: MilestoneRecord[];
  itemsByMilestone: Record<string, MilestoneItemRecord[]>;
  chargeByMilestone: Map<string, ChargeView>;
  taskByMilestone: Map<string, string>;
  canWrite: boolean;
  showMoney?: boolean;
  showBillingActions?: boolean;
  collectBaseHref: string;
  workHref?: string;
  highlightMilestoneId?: string;
}) {
  const [pending, start] = useTransition();
  const canBill = allowsMilestoneBilling(billingMode);

  return (
    <ol className="divide-y divide-border/40 overflow-hidden rounded-4xl bg-card ring-1 ring-border/30">
      {milestones.map((item, index) => (
        <MilestoneRow
          key={`${item.id}:${item.name}:${item.status}:${item.dueOn ?? ""}:${item.amountMinor?.toString() ?? ""}:${item.description ?? item.deliverables ?? ""}`}
          orgSlug={orgSlug}
          projectId={projectId}
          billingMode={billingMode}
          feeBps={feeBps}
          currency={currency}
          item={item}
          items={itemsByMilestone[item.id] ?? []}
          index={index}
          charge={chargeByMilestone.get(item.id) ?? null}
          linkedTaskId={taskByMilestone.get(item.id)}
          canWrite={canWrite}
          canBill={canBill}
          showMoney={showMoney}
          showBillingActions={showBillingActions}
          collectBaseHref={collectBaseHref}
          workHref={workHref}
          highlighted={highlightMilestoneId === item.id}
          pending={pending}
          start={start}
        />
      ))}
    </ol>
  );
}
