"use server";

import { revalidatePath } from "next/cache";
import {
  allowsContractedProjectCharge,
  chargeFromWorkLog,
  guardContractedCharge,
  guardMilestoneBilling,
  hoursToMillis,
  parseHours,
} from "@/modules/delivery/ledger";
import { statusForColumn } from "@/modules/delivery/board";
import { milestoneColumnPatch, planTaskMilestoneLink } from "@/modules/delivery/task-milestone";
import { createWorkLogRecord, isWriteError } from "@/modules/records/mutate";
import {
  BILLING_MODES,
  MILESTONE_STATUSES,
  PROJECT_STATUSES,
  TASK_KINDS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type BillingMode,
  type MilestoneStatus,
  type TaskKind,
  type TaskPriority,
  type TaskStatus,
} from "@/modules/delivery/types";
import { parseCustomDeductions, parseDeductionBps } from "@/modules/delivery/deductions";
import { requireWritableOrg } from "@/modules/identity/org";
import { canDeleteModule } from "@/modules/identity/permissions";
import { notifyMentions } from "@/modules/mentions/notify";
import { notify, notifyOwners, userLabel } from "@/modules/notifications/service";
import {
  allocatePartnersForCharge,
} from "@/modules/partners/allocate";
import { asIsoCurrency, netFromGross, parseMajorToMinor, grossFromHours, type IsoCurrency } from "@/shared/money";

async function recordActivity(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  verb: string,
  entityType: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
) {
  await ctx.supabase.from("activities").insert({
    organization_id: ctx.org.id,
    actor_id: ctx.userId,
    verb,
    entity_type: entityType,
    entity_id: entityId,
    metadata,
  });
}

function asCurrency(value: string, fallback: IsoCurrency): IsoCurrency {
  return asIsoCurrency(value, fallback);
}

function parseEnum<T extends string>(
  value: string,
  allowed: readonly T[],
  fallback: T,
): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function normalizeTaskLabels(raw: FormDataEntryValue | null): string[] {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  let parts: string[] = [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) parts = parsed.map((item) => String(item ?? ""));
    } catch {
      parts = text.split(/[,|\n]/);
    }
  } else {
    parts = text.split(/[,|\n]/);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const label = part.trim().replace(/\s+/g, " ").slice(0, 24);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= 12) break;
  }
  return out;
}

function parseInstant(raw: FormDataEntryValue | null): Date | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The project's rate per hour from its form; blank clears it. */
function parseHourlyRate(
  formData: FormData,
  currency: IsoCurrency,
): { minor: string | null } | { error: string } {
  const raw = String(formData.get("hourly_rate") ?? "").trim();
  if (!raw) return { minor: null };
  try {
    const minor = parseMajorToMinor(raw, currency);
    if (minor < BigInt(0)) return { error: "Rate per hour cannot be negative" };
    return { minor: minor.toString() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Enter a valid rate per hour" };
  }
}

async function loadProjectRow(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  projectId: string,
) {
  const { data, error } = await ctx.supabase
    .from("projects")
    .select("id, client_id, name, billing_mode, default_fee_bps, earn_on, hourly_rate_minor")
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (error || !data) {
    return null;
  }
  return data;
}

const BILLING_MODE_LABEL: Record<BillingMode, string> = {
  none: "No billing",
  single_charge: "Single charge",
  milestones: "Milestones",
  hourly: "Hourly",
  manual: "Manual billing",
  monthly: "Monthly",
};

function listNames(names: string[]) {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

async function notifyTaskAssignees(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  orgSlug: string,
  task: {
    id: string;
    title: string;
    projectId: string;
    projectName?: string | null;
  },
  userIds: string[],
  options: { created?: boolean } = {},
) {
  if (userIds.length === 0 && !options.created) return;
  const [actor, ...names] = await Promise.all([
    userLabel(ctx.userId),
    ...userIds.map((id) => (id === ctx.userId ? Promise.resolve("themselves") : userLabel(id))),
  ]);
  const body = task.projectName ? `${task.title} · ${task.projectName}` : task.title;
  await notify({
    recipients: userIds,
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    category: "tasks",
    title: `${actor} assigned you a task`,
    body,
    ownerCopy: {
      title:
        names.length > 0
          ? `${actor} assigned ${listNames(names)} to ${task.title}`
          : `${actor} created ${task.title}`,
      body,
    },
    href: `/${orgSlug}/projects/${task.projectId}?tab=work&panel=board&task=${task.id}`,
    actorId: ctx.userId,
    entity: { type: "task", id: task.id },
    actionLabel: "Open task",
  });
}

async function loadClientCurrency(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  clientId: string,
) {
  const { data } = await ctx.supabase
    .from("clients")
    .select("id, currency")
    .eq("id", clientId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  return data ? asCurrency(data.currency, ctx.org.defaultCurrency) : null;
}

export async function createProjectAction(orgSlug: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  const name = String(formData.get("name") ?? "").trim();
  const clientId = String(formData.get("client_id") ?? "");
  const status = parseEnum(String(formData.get("status") ?? "active"), PROJECT_STATUSES, "active");
  const billingMode = parseEnum(
    String(formData.get("billing_mode") ?? "hourly"),
    BILLING_MODES,
    "hourly",
  );
  const parsedFee = parseDeductionBps(formData.get("default_fee_bps") ?? "500");
  if (typeof parsedFee !== "number") return parsedFee;
  const feeBps = parsedFee;
  const earnOn = String(formData.get("earn_on") ?? "charge") === "receipt" ? "receipt" : "charge";
  const retainerBasis =
    billingMode === "monthly" ? (formData.get("retainer_basis") === "hourly" ? "hourly" : "fixed") : null;
  const scope = String(formData.get("scope") ?? "").trim() || null;
  let scopeDoc: unknown = null;
  const scopeDocRaw = String(formData.get("scope_doc") ?? "").trim();
  if (scopeDocRaw) {
    try {
      scopeDoc = JSON.parse(scopeDocRaw);
    } catch {
      return { error: "Invalid scope document" };
    }
  }
  const startsOn = String(formData.get("starts_on") ?? "").trim() || null;
  const dueOn = String(formData.get("due_on") ?? "").trim() || null;

  if (!name) return { error: "Project name is required" };
  if (!clientId) return { error: "Choose a client" };
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    return { error: "Fee must be between 0 and 10000 bps" };
  }

  const currency = await loadClientCurrency(ctx, clientId);
  if (!currency) return { error: "Client not found" };

  let contractedAmountMinor: string | null = null;
  const contractedRaw = String(formData.get("contracted_amount") ?? "").trim();
  if (contractedRaw) {
    try {
      const minor = parseMajorToMinor(contractedRaw, currency);
      if (minor < BigInt(0)) return { error: "Contracted amount cannot be negative" };
      contractedAmountMinor = minor.toString();
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Enter a valid amount" };
    }
  }
  const rate = parseHourlyRate(formData, currency);
  if ("error" in rate) return { error: rate.error };

  // Reading the row back in the insert fails projects_read: can_access_project can't see it yet.
  const project = { id: crypto.randomUUID() };
  const { error } = await ctx.supabase.from("projects").insert({
    id: project.id,
    organization_id: ctx.org.id,
    client_id: clientId,
    name,
    status,
    billing_mode: billingMode,
    default_fee_bps: feeBps,
    earn_on: earnOn,
    retainer_basis: retainerBasis,
    contracted_amount_minor: contractedAmountMinor,
    ...(rate.minor != null ? { hourly_rate_minor: rate.minor } : {}),
    scope,
    scope_doc: scopeDoc,
    starts_on: startsOn,
    due_on: dueOn,
    created_by: ctx.userId,
  });

  if (error) {
    return { error: error.message };
  }

  await ctx.supabase.from("project_members").upsert(
    {
      organization_id: ctx.org.id,
      project_id: project.id,
      user_id: ctx.userId,
      role: "lead",
    },
    { onConflict: "project_id,user_id" },
  );

  await recordActivity(ctx, "created", "project", project.id, { name, client_id: clientId });
  const { data: projectClient } = await ctx.supabase
    .from("clients")
    .select("name")
    .eq("id", clientId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  await notifyOwners({
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    actorId: ctx.userId,
    category: "projects",
    title: (actor) => `${actor} created project ${name}`,
    body: `${(projectClient?.name as string | undefined) ?? "Client"} · ${BILLING_MODE_LABEL[billingMode]}`,
    href: `/${orgSlug}/projects/${project.id}`,
    entity: { type: "project", id: project.id as string },
    actionLabel: "Open project",
  });

  const documentIds = formData
    .getAll("document_id")
    .map((value) => String(value).trim())
    .filter(Boolean);
  if (documentIds.length > 0) {
    const unique = [...new Set(documentIds)];
    const { data: docs } = await ctx.supabase
      .from("documents")
      .select("id, client_id, project_id")
      .eq("organization_id", ctx.org.id)
      .in("id", unique);
    const okIds = (docs ?? [])
      .filter(
        (doc) =>
          !doc.project_id &&
          (!doc.client_id || doc.client_id === clientId),
      )
      .map((doc) => doc.id as string);
    if (okIds.length > 0) {
      await ctx.supabase
        .from("documents")
        .update({ project_id: project.id, client_id: clientId })
        .eq("organization_id", ctx.org.id)
        .in("id", okIds);
    }
  }

  revalidatePath(`/${orgSlug}`);
  return { id: project.id as string };
}

export async function deleteProjectAction(
  orgSlug: string,
  projectId: string,
  confirmName: string,
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!canDeleteModule(ctx, "delivery")) {
    return { error: "You don’t have permission to delete projects" };
  }
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  if (confirmName.trim() !== String(project.name).trim()) {
    return { error: "Project name doesn’t match" };
  }

  const { data: taskRows } = await ctx.supabase
    .from("tasks")
    .select("id")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId);
  const taskIds = (taskRows ?? []).map((row) => row.id as string);

  const { error, count } = await ctx.supabase
    .from("projects")
    .delete({ count: "exact" })
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id);
  if (error) {
    if (error.code === "23503") {
      return {
        error: "Partner payouts are recorded against this project’s split, so it can’t be deleted.",
      };
    }
    return { error: error.message };
  }
  if (!count) return { error: "You don’t have permission to delete this project" };

  const deletedAt = new Date().toISOString();
  await ctx.supabase
    .from("files")
    .update({ deleted_at: deletedAt })
    .eq("organization_id", ctx.org.id)
    .eq("entity_type", "project")
    .eq("entity_id", projectId);
  if (taskIds.length > 0) {
    await ctx.supabase
      .from("files")
      .update({ deleted_at: deletedAt })
      .eq("organization_id", ctx.org.id)
      .eq("entity_type", "task")
      .in("entity_id", taskIds);
  }

  await notifyOwners({
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    actorId: ctx.userId,
    category: "projects",
    title: (actor) => `${actor} deleted project ${project.name as string}`,
    body: `The project and its ${taskIds.length} task${taskIds.length === 1 ? "" : "s"} were permanently removed.`,
    href: `/${orgSlug}/projects`,
    actionLabel: "View projects",
  });

  revalidatePath(`/${orgSlug}/projects`);
  revalidatePath(`/${orgSlug}/board`);
  revalidatePath(`/${orgSlug}`);
  return { ok: true as const };
}

export async function updateProjectAction(
  orgSlug: string,
  projectId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };

  const name = String(formData.get("name") ?? "").trim();
  const clientId = String(formData.get("client_id") ?? project.client_id).trim();
  const status = parseEnum(String(formData.get("status") ?? "active"), PROJECT_STATUSES, "active");
  const billingMode = parseEnum(
    String(formData.get("billing_mode") ?? project.billing_mode),
    BILLING_MODES,
    "hourly",
  );
  const parsedFee = parseDeductionBps(
    formData.get("default_fee_bps") ?? String(project.default_fee_bps),
  );
  if (typeof parsedFee !== "number") return parsedFee;
  const feeBps = parsedFee;
  const earnOn = String(formData.get("earn_on") ?? project.earn_on) === "receipt" ? "receipt" : "charge";
  const retainerBasis =
    billingMode === "monthly" ? (formData.get("retainer_basis") === "hourly" ? "hourly" : "fixed") : null;
  const scope = String(formData.get("scope") ?? "").trim() || null;
  let scopeDoc: unknown = null;
  const scopeDocRaw = String(formData.get("scope_doc") ?? "").trim();
  if (scopeDocRaw) {
    try {
      scopeDoc = JSON.parse(scopeDocRaw);
    } catch {
      return { error: "Invalid scope document" };
    }
  }
  const startsOn = String(formData.get("starts_on") ?? "").trim() || null;
  const dueOn = String(formData.get("due_on") ?? "").trim() || null;

  if (!name) return { error: "Project name is required" };
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    return { error: "Fee must be between 0 and 10000 bps" };
  }

  const [currentCurrency, currency] = await Promise.all([
    loadClientCurrency(ctx, project.client_id),
    loadClientCurrency(ctx, clientId),
  ]);
  if (!currency) return { error: "Client not found" };
  if (!currentCurrency || currency !== currentCurrency) {
    return { error: "Choose a client with the same currency as this project" };
  }

  const changingClient = clientId !== project.client_id;
  let projectChargeIds: string[] = [];
  let invoiceIds: string[] = [];
  let paymentIds: string[] = [];
  if (changingClient) {
    const { data: charges, error: chargesError } = await ctx.supabase
      .from("charges")
      .select("id")
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId);
    if (chargesError) return { error: chargesError.message };
    projectChargeIds = (charges ?? []).map((row) => row.id as string);

    const [projectInvoices, invoiceLines, allocations] = await Promise.all([
      ctx.supabase
        .from("invoices")
        .select("id")
        .eq("organization_id", ctx.org.id)
        .eq("project_id", projectId),
      projectChargeIds.length > 0
        ? ctx.supabase
            .from("invoice_lines")
            .select("id, invoice_id, charge_id")
            .eq("organization_id", ctx.org.id)
            .in("charge_id", projectChargeIds)
        : Promise.resolve({ data: [], error: null }),
      projectChargeIds.length > 0
        ? ctx.supabase
            .from("payment_allocations")
            .select("id, payment_id, charge_id")
            .eq("organization_id", ctx.org.id)
            .in("charge_id", projectChargeIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (projectInvoices.error) return { error: projectInvoices.error.message };
    if (invoiceLines.error) return { error: invoiceLines.error.message };
    if (allocations.error) return { error: allocations.error.message };
    invoiceIds = [...new Set([
      ...(projectInvoices.data ?? []).map((row) => row.id as string),
      ...(invoiceLines.data ?? []).map((row) => row.invoice_id as string),
    ])];
    paymentIds = [...new Set((allocations.data ?? []).map((row) => row.payment_id as string))];

    // Invoices/payments can be shared across charges. Only transfer those whose linked
    // charges all belong to this project, so the ledger never spans two client records.
    if (invoiceIds.length > 0) {
      const { data: allInvoiceLines, error: allInvoiceLinesError } = await ctx.supabase
        .from("invoice_lines")
        .select("charge_id")
        .eq("organization_id", ctx.org.id)
        .in("invoice_id", invoiceIds);
      if (allInvoiceLinesError) return { error: allInvoiceLinesError.message };
      if ((allInvoiceLines ?? []).some((line) => line.charge_id && !projectChargeIds.includes(line.charge_id))) {
        return { error: "An invoice includes charges from another project. Split that invoice before transferring this project to a different client." };
      }
    }
    if (paymentIds.length > 0) {
      const { data: allAllocations, error: allAllocationsError } = await ctx.supabase
        .from("payment_allocations")
        .select("charge_id")
        .eq("organization_id", ctx.org.id)
        .in("payment_id", paymentIds);
      if (allAllocationsError) return { error: allAllocationsError.message };
      if ((allAllocations ?? []).some((allocation) => !projectChargeIds.includes(allocation.charge_id))) {
        return { error: "A payment is allocated to charges from another project. Reallocate or split that payment before transferring this project." };
      }
    }
    if (String(formData.get("confirm_financial_transfer") ?? "") !== "yes") {
      return { error: "Confirm the transfer of this project’s finance records to change its client." };
    }
  }

  let contractedAmountMinor: string | null = null;
  const contractedRaw = String(formData.get("contracted_amount") ?? "").trim();
  if (contractedRaw) {
    try {
      contractedAmountMinor = parseMajorToMinor(contractedRaw, currency).toString();
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Enter a valid amount" };
    }
  }
  const rate = parseHourlyRate(formData, currency);
  if ("error" in rate) return { error: rate.error };

  const changedInvoiceIds: string[] = [];
  const changedPaymentIds: string[] = [];
  if (changingClient && invoiceIds.length > 0) {
    const { error: invoiceClientError } = await ctx.supabase
      .from("invoices")
      .update({ client_id: clientId })
      .eq("organization_id", ctx.org.id)
      .in("id", invoiceIds);
    if (invoiceClientError) return { error: invoiceClientError.message };
    changedInvoiceIds.push(...invoiceIds);
  }
  if (changingClient && paymentIds.length > 0) {
    const { error: paymentClientError } = await ctx.supabase
      .from("payments")
      .update({ client_id: clientId })
      .eq("organization_id", ctx.org.id)
      .in("id", paymentIds);
    if (paymentClientError) {
      if (changedInvoiceIds.length > 0) {
        await ctx.supabase.from("invoices").update({ client_id: project.client_id }).eq("organization_id", ctx.org.id).in("id", changedInvoiceIds);
      }
      return { error: paymentClientError.message };
    }
    changedPaymentIds.push(...paymentIds);
  }

  if (changingClient && projectChargeIds.length > 0) {
    const { error: chargeClientError } = await ctx.supabase
      .from("charges")
      .update({ client_id: clientId })
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId);
    if (chargeClientError) {
      if (changedPaymentIds.length > 0) await ctx.supabase.from("payments").update({ client_id: project.client_id }).eq("organization_id", ctx.org.id).in("id", changedPaymentIds);
      if (changedInvoiceIds.length > 0) await ctx.supabase.from("invoices").update({ client_id: project.client_id }).eq("organization_id", ctx.org.id).in("id", changedInvoiceIds);
      return { error: chargeClientError.message };
    }
  }

  const { error } = await ctx.supabase
    .from("projects")
    .update({
      name,
      client_id: clientId,
      status,
      billing_mode: billingMode,
      default_fee_bps: feeBps,
      earn_on: earnOn,
      retainer_basis: retainerBasis,
      contracted_amount_minor: contractedAmountMinor,
      ...(formData.has("hourly_rate") ? { hourly_rate_minor: rate.minor } : {}),
      scope,
      scope_doc: scopeDoc,
      starts_on: startsOn,
      due_on: dueOn,
    })
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id);

  if (error) {
    if (changingClient && projectChargeIds.length > 0) {
      await ctx.supabase
        .from("charges")
        .update({ client_id: project.client_id })
        .eq("organization_id", ctx.org.id)
        .eq("project_id", projectId);
    }
    if (changedPaymentIds.length > 0) await ctx.supabase.from("payments").update({ client_id: project.client_id }).eq("organization_id", ctx.org.id).in("id", changedPaymentIds);
    if (changedInvoiceIds.length > 0) await ctx.supabase.from("invoices").update({ client_id: project.client_id }).eq("organization_id", ctx.org.id).in("id", changedInvoiceIds);
    return { error: error.message };
  }

  await recordActivity(ctx, "updated", "project", projectId, { name });
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/projects`);
  if (changingClient) revalidatePath(`/${orgSlug}/finance`);
  return { ok: true as const };
}

const LOGO_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function logoExtension(type: string) {
  if (type === "image/png") return "png";
  if (type === "image/webp") return "webp";
  if (type === "image/gif") return "gif";
  return "jpg";
}

export async function uploadProjectLogoAction(orgSlug: string, projectId: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  const file = formData.get("file");
  if (!(file instanceof File)) return { error: "Choose an image" };
  if (file.size <= 0 || file.size > 5 * 1024 * 1024) return { error: "Image must be under 5 MB" };
  if (file.type && !LOGO_TYPES.has(file.type)) return { error: "Use PNG, JPEG, WebP, or GIF" };

  const ext = logoExtension(file.type);
  const path = `${ctx.org.id}/${projectId}.${ext}`;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { error: uploadError } = await ctx.supabase.storage.from("project-logos").upload(path, bytes, {
    contentType: file.type || "image/jpeg",
    upsert: true,
  });
  if (uploadError) return { error: uploadError.message };

  const { data: pub } = ctx.supabase.storage.from("project-logos").getPublicUrl(path);
  const logoUrl = `${pub.publicUrl}?v=${Date.now()}`;
  const { error } = await ctx.supabase
    .from("projects")
    .update({ logo_url: logoUrl })
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/projects`);
  revalidatePath(`/${orgSlug}/clients/${project.client_id}`);
  return { ok: true as const, logoUrl };
}

export async function removeProjectLogoAction(orgSlug: string, projectId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  const { error } = await ctx.supabase
    .from("projects")
    .update({ logo_url: null })
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };
  await ctx.supabase.storage
    .from("project-logos")
    .remove(["png", "jpg", "webp", "gif"].map((ext) => `${ctx.org.id}/${projectId}.${ext}`));
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/projects`);
  revalidatePath(`/${orgSlug}/clients/${project.client_id}`);
  return { ok: true as const };
}

export async function setProjectStatusAction(
  orgSlug: string,
  projectId: string,
  status: string,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  const next = parseEnum(status, PROJECT_STATUSES, "active");
  const { error } = await ctx.supabase
    .from("projects")
    .update({ status: next })
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };
  revalidatePath(`/${orgSlug}/projects`);
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  return { ok: true as const };
}

export async function createWorkLogAction(
  orgSlug: string,
  projectId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };

  const currency = await loadClientCurrency(ctx, project.client_id);
  if (!currency) return { error: "Client not found" };

  const workedOn =
    String(formData.get("worked_on") ?? "") || new Date().toISOString().slice(0, 10);
  let description = String(formData.get("description") ?? "").trim() || null;
  const milestoneId = String(formData.get("milestone_id") ?? "").trim() || null;
  const taskId = String(formData.get("task_id") ?? "").trim() || null;
  const startedAt = parseInstant(formData.get("started_at"));
  const endedAt = parseInstant(formData.get("ended_at"));
  if (startedAt && endedAt && endedAt <= startedAt) {
    return { error: "End time must be after the start time" };
  }
  type LogTask = { id: string; title: string; time_stopped_at: string | null };
  let task: LogTask | null = null;
  if (taskId) {
    const { data } = await ctx.supabase
      .from("tasks")
      .select("id, title, time_stopped_at")
      .eq("id", taskId)
      .eq("project_id", projectId)
      .eq("organization_id", ctx.org.id)
      .maybeSingle();
    if (!data) return { error: "That task isn't on this project" };
    task = data as LogTask;
    description ??= task.title;
  }
  let hoursRaw = String(formData.get("hours") ?? "").trim();
  if (!hoursRaw && startedAt && endedAt) {
    hoursRaw = String(Math.max(0.001, Math.round((endedAt.getTime() - startedAt.getTime()) / 3_600) / 1000));
  }
  const rateRaw = String(formData.get("hourly_rate") ?? "").trim();
  const fixedRaw = String(formData.get("fixed_amount") ?? "").trim();

  let hours: number | null = null;
  let hourlyRateMinor: bigint | null = null;
  let fixedMinor: bigint | null = null;
  let hoursMillis: number | null = null;

  try {
    if (fixedRaw) {
      fixedMinor = parseMajorToMinor(fixedRaw, currency);
      if (fixedMinor <= BigInt(0)) return { error: "Fixed amount must be greater than zero" };
    }
    if (hoursRaw) {
      hours = parseHours(hoursRaw);
      hoursMillis = hoursToMillis(hours);
    }
    if (rateRaw) {
      hourlyRateMinor = parseMajorToMinor(rateRaw, currency);
    } else if (hours != null && !fixedMinor && project.hourly_rate_minor != null) {
      hourlyRateMinor = BigInt(project.hourly_rate_minor);
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Enter a valid amount" };
  }

  const saved = await createWorkLogRecord(ctx, {
    projectId,
    workedOn,
    hours,
    hoursMillis,
    description,
    milestoneId,
    taskId,
    startedAt: startedAt?.toISOString() ?? null,
    endedAt: endedAt?.toISOString() ?? null,
    hourlyRateMinor,
    fixedMinor,
    clearTaskClock: Boolean(task?.time_stopped_at),
  });
  if (isWriteError(saved)) return { error: saved.error };

  await recordActivity(ctx, "logged", "project", projectId, {
    work_log_id: saved.id,
    charged: saved.charged,
  });

  revalidatePath(`/${orgSlug}`);
  return { id: saved.id as string, charged: Boolean(saved.charged) };
}

async function syncProjectContractedFromMilestones(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  projectId: string,
) {
  const { data: rows, error } = await ctx.supabase
    .from("milestones")
    .select("amount_minor, status")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId);
  if (error) return;

  let total = BigInt(0);
  let hasPriced = false;
  for (const row of rows ?? []) {
    if (row.status === "cancelled") continue;
    if (row.amount_minor == null) continue;
    hasPriced = true;
    total += BigInt(row.amount_minor);
  }

  await ctx.supabase
    .from("projects")
    .update({
      contracted_amount_minor: hasPriced ? total.toString() : null,
    })
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id);
}

export async function createMilestoneAction(
  orgSlug: string,
  projectId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };

  const name = String(formData.get("name") ?? "").trim();
  const dueOn = String(formData.get("due_on") ?? "").trim() || null;
  const description =
    String(formData.get("description") ?? formData.get("deliverables") ?? "").trim() || null;
  let descriptionDoc: unknown = null;
  const descriptionDocRaw = String(
    formData.get("description_doc") ?? formData.get("deliverables_doc") ?? "",
  ).trim();
  if (descriptionDocRaw) {
    try {
      descriptionDoc = JSON.parse(descriptionDocRaw);
    } catch {
      descriptionDoc = null;
    }
  }
  const status = parseEnum(
    String(formData.get("status") ?? "planned"),
    MILESTONE_STATUSES,
    "planned",
  ) satisfies MilestoneStatus;
  if (!name) return { error: "Milestone name is required" };

  const currency = await loadClientCurrency(ctx, project.client_id);
  if (!currency) return { error: "Client not found" };

  let amountMinor: string | null = null;
  const amountRaw = String(formData.get("amount") ?? "").trim();
  if (amountRaw) {
    try {
      amountMinor = parseMajorToMinor(amountRaw, currency).toString();
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Enter a valid amount" };
    }
  }

  const insertModern = {
    organization_id: ctx.org.id,
    project_id: projectId,
    name,
    status,
    amount_minor: amountMinor,
    due_on: dueOn,
    description,
    description_doc: descriptionDoc,
  };
  const insertLegacy = {
    organization_id: ctx.org.id,
    project_id: projectId,
    name,
    status,
    amount_minor: amountMinor,
    due_on: dueOn,
    deliverables: description,
    deliverables_doc: descriptionDoc,
  };

  let milestone: { id: string } | null = null;
  let errorMessage: string | null = null;
  for (const payload of [insertModern, insertLegacy] as Record<string, unknown>[]) {
    const { data, error } = await ctx.supabase
      .from("milestones")
      .insert(payload)
      .select("id")
      .single();
    if (!error && data) {
      milestone = data as { id: string };
      break;
    }
    errorMessage = error?.message ?? "Could not create milestone";
  }

  if (!milestone) {
    return { error: errorMessage ?? "Could not create milestone" };
  }

  await syncProjectContractedFromMilestones(ctx, projectId);

  await recordActivity(ctx, "created", "project", projectId, {
    milestone_id: milestone.id,
    name,
  });
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  return { id: milestone.id as string, name };
}

export async function updateMilestoneStatusAction(
  orgSlug: string,
  milestoneId: string,
  status: MilestoneStatus,
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!MILESTONE_STATUSES.includes(status)) return { error: "Unknown milestone status" };

  const { data: milestone, error } = await ctx.supabase
    .from("milestones")
    .update({ status })
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .select("project_id")
    .maybeSingle();

  if (error) return { error: error.message };
  if (!milestone) return { error: "Milestone not found" };

  revalidatePath(`/${orgSlug}/projects/${milestone.project_id}`);
  return { ok: true as const };
}

export async function updateMilestoneAction(
  orgSlug: string,
  milestoneId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: existing } = await ctx.supabase
    .from("milestones")
    .select("id, project_id, charge_id")
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (!existing) return { error: "Milestone not found" };

  const project = await loadProjectRow(ctx, existing.project_id);
  if (!project) return { error: "Project not found" };

  const name = String(formData.get("name") ?? "").trim();
  const dueOn = String(formData.get("due_on") ?? "").trim() || null;
  const description =
    String(formData.get("description") ?? formData.get("deliverables") ?? "").trim() || null;
  let descriptionDoc: unknown = null;
  const descriptionDocRaw = String(
    formData.get("description_doc") ?? formData.get("deliverables_doc") ?? "",
  ).trim();
  if (descriptionDocRaw) {
    try {
      descriptionDoc = JSON.parse(descriptionDocRaw);
    } catch {
      descriptionDoc = null;
    }
  }
  const status = parseEnum(
    String(formData.get("status") ?? "planned"),
    MILESTONE_STATUSES,
    "planned",
  ) satisfies MilestoneStatus;
  if (!name) return { error: "Milestone name is required" };

  const patchModern: Record<string, unknown> = {
    name,
    status,
    due_on: dueOn,
    description,
    description_doc: descriptionDoc,
  };
  const patchLegacy: Record<string, unknown> = {
    name,
    status,
    due_on: dueOn,
    deliverables: description,
    deliverables_doc: descriptionDoc,
  };

  if (!existing.charge_id) {
    const currency = await loadClientCurrency(ctx, project.client_id);
    if (!currency) return { error: "Client not found" };
    const amountRaw = String(formData.get("amount") ?? "").trim();
    if (!amountRaw) {
      patchModern.amount_minor = null;
      patchLegacy.amount_minor = null;
    } else {
      try {
        const amountMinor = parseMajorToMinor(amountRaw, currency).toString();
        patchModern.amount_minor = amountMinor;
        patchLegacy.amount_minor = amountMinor;
      } catch (error) {
        return { error: error instanceof Error ? error.message : "Enter a valid amount" };
      }
    }
  }

  let errorMessage: string | null = null;
  for (const patch of [patchModern, patchLegacy]) {
    const { error } = await ctx.supabase
      .from("milestones")
      .update(patch)
      .eq("id", milestoneId)
      .eq("organization_id", ctx.org.id);
    if (!error) {
      errorMessage = null;
      break;
    }
    errorMessage = error.message;
  }

  if (errorMessage) return { error: errorMessage };

  await syncProjectContractedFromMilestones(ctx, existing.project_id);

  await recordActivity(ctx, "updated", "project", existing.project_id, {
    milestone_id: milestoneId,
    name,
  });
  revalidatePath(`/${orgSlug}/projects/${existing.project_id}`);
  revalidatePath(`/${orgSlug}/projects/${existing.project_id}`, "page");
  return { ok: true as const };
}

export async function setMilestoneAmountAction(
  orgSlug: string,
  milestoneId: string,
  amount: string,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: milestone, error: milestoneError } = await ctx.supabase
    .from("milestones")
    .select("id, project_id, charge_id")
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (milestoneError) return { error: milestoneError.message };
  if (!milestone) return { error: "Milestone not found" };
  if (milestone.charge_id) return { error: "This milestone is already billed" };

  const project = await loadProjectRow(ctx, milestone.project_id);
  if (!project) return { error: "Project not found" };
  const currency = await loadClientCurrency(ctx, project.client_id);
  if (!currency) return { error: "Client not found" };

  let amountMinor: bigint;
  try {
    amountMinor = parseMajorToMinor(amount, currency);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Enter a valid amount" };
  }
  if (amountMinor <= BigInt(0)) return { error: "Amount must be greater than zero" };

  const { data: updated, error } = await ctx.supabase
    .from("milestones")
    .update({ amount_minor: amountMinor.toString() })
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .is("charge_id", null)
    .select("id")
    .maybeSingle();
  if (error) return { error: error.message };
  if (!updated) return { error: "This milestone was billed while you were editing it" };

  revalidatePath(`/${orgSlug}/projects/${project.id}`);
  revalidatePath(`/${orgSlug}/finance`);
  return { ok: true as const };
}

export async function setMilestoneAmountsAction(
  orgSlug: string,
  projectId: string,
  entries: { milestoneId: string; amount: string }[],
) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  const currency = await loadClientCurrency(ctx, project.client_id);
  if (!currency) return { error: "Client not found" };
  const uniqueIds = new Set(entries.map((entry) => entry.milestoneId));
  if (entries.length === 0 || uniqueIds.size !== entries.length) {
    return { error: "Choose at least one unique milestone" };
  }

  const prepared: { milestoneId: string; amountMinor: bigint; previousMinor: string | number | null }[] = [];
  for (const entry of entries) {
    let amountMinor: bigint;
    try {
      amountMinor = parseMajorToMinor(entry.amount, currency);
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Enter a valid amount" };
    }
    if (amountMinor <= BigInt(0)) return { error: "Each amount must be greater than zero" };
    const { data: milestone, error } = await ctx.supabase
      .from("milestones")
      .select("id, amount_minor, charge_id, status")
      .eq("id", entry.milestoneId)
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId)
      .maybeSingle();
    if (error) return { error: error.message };
    if (!milestone) return { error: "A milestone was not found in this project" };
    if (milestone.charge_id || milestone.status === "cancelled") {
      return { error: "One milestone is billed or cancelled. Refresh and review the list." };
    }
    prepared.push({
      milestoneId: milestone.id as string,
      amountMinor,
      previousMinor: milestone.amount_minor as string | number | null,
    });
  }

  const updated: typeof prepared = [];
  for (const item of prepared) {
    const { data, error } = await ctx.supabase
      .from("milestones")
      .update({ amount_minor: item.amountMinor.toString() })
      .eq("id", item.milestoneId)
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId)
      .is("charge_id", null)
      .neq("status", "cancelled")
      .select("id")
      .maybeSingle();
    if (error || !data) {
      let rollbackFailed = false;
      for (const prior of updated) {
        const { error: rollbackError } = await ctx.supabase
          .from("milestones")
          .update({ amount_minor: prior.previousMinor })
          .eq("id", prior.milestoneId)
          .eq("organization_id", ctx.org.id)
          .eq("project_id", projectId)
          .is("charge_id", null);
        if (rollbackError) rollbackFailed = true;
      }
      return {
        error: rollbackFailed
          ? "Some amounts saved but could not all be restored. Review the milestone list before continuing."
          : "No amounts saved. A milestone changed while you were editing; refresh and try again.",
      };
    }
    updated.push(item);
  }

  await recordActivity(ctx, "priced", "project", projectId, {
    milestone_ids: updated.map((item) => item.milestoneId),
  });
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/finance`);
  return { ok: true as const, updated: updated.length };
}

export async function createTaskFromMilestoneAction(orgSlug: string, milestoneId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: milestone, error: milestoneError } = await ctx.supabase
    .from("milestones")
    .select("id, project_id, name, due_on, description, description_doc, status")
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (milestoneError) return { error: milestoneError.message };
  if (!milestone) return { error: "Milestone not found" };
  if (milestone.status === "cancelled") {
    return { error: "Cancelled milestones can’t become tasks" };
  }

  const description = milestone.description ?? null;
  const descriptionDoc = milestone.description_doc ?? null;

  const { data: existingTask } = await ctx.supabase
    .from("tasks")
    .select("id")
    .eq("organization_id", ctx.org.id)
    .eq("milestone_id", milestoneId)
    .limit(1)
    .maybeSingle();

  if (existingTask) {
    return { error: "This milestone already has a board task", taskId: existingTask.id as string };
  }

  const { data: columns } = await ctx.supabase
    .from("project_columns")
    .select("id, system_key, position")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", milestone.project_id)
    .order("position");

  const column =
    columns?.find((row) => row.system_key === "todo") ?? columns?.[0] ?? null;
  if (!column) return { error: "Add a board column first" };

  const { data: last } = await ctx.supabase
    .from("tasks")
    .select("position")
    .eq("organization_id", ctx.org.id)
    .eq("column_id", column.id)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data: task, error } = await ctx.supabase
    .from("tasks")
    .insert({
      organization_id: ctx.org.id,
      project_id: milestone.project_id,
      milestone_id: milestone.id,
      column_id: column.id,
      title: milestone.name,
      description,
      description_doc: descriptionDoc,
      due_on: milestone.due_on,
      priority: "medium",
      status: statusForColumn(
        column.system_key === "todo" || column.system_key === "doing" || column.system_key === "done"
          ? column.system_key
          : null,
      ),
      position: (last?.position ?? -1) + 1,
    })
    .select("id")
    .single();

  if (error || !task) return { error: error?.message ?? "Could not create task" };

  await recordActivity(ctx, "tasked", "project", milestone.project_id, {
    milestone_id: milestone.id,
    title: milestone.name,
  });
  revalidatePath(`/${orgSlug}/projects/${milestone.project_id}`);
  return {
    ok: true as const,
    taskId: task.id as string,
    milestone_id: milestone.id as string,
    milestoneId: milestone.id as string,
    milestone: {
      id: milestone.id as string,
      name: milestone.name as string,
      projectId: milestone.project_id as string,
      status: milestone.status as string,
    },
  };
}

export async function addMilestoneItemAction(
  orgSlug: string,
  milestoneId: string,
  title: string,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const trimmed = title.trim();
  if (!trimmed) return { error: "Deliverable title is required" };

  const { data: milestone } = await ctx.supabase
    .from("milestones")
    .select("id, project_id")
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!milestone) return { error: "Milestone not found" };

  const { data: last } = await ctx.supabase
    .from("milestone_items")
    .select("position")
    .eq("organization_id", ctx.org.id)
    .eq("milestone_id", milestoneId)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data, error } = await ctx.supabase
    .from("milestone_items")
    .insert({
      organization_id: ctx.org.id,
      milestone_id: milestoneId,
      title: trimmed,
      position: (last?.position ?? -1) + 1,
    })
    .select("id")
    .single();

  if (error) {
    if (/milestone_items|does not exist|schema cache/i.test(error.message)) {
      return { error: "Apply the milestone_items migration, then try again" };
    }
    return { error: error.message };
  }

  revalidatePath(`/${orgSlug}/projects/${milestone.project_id}`);
  return { ok: true as const, id: data.id as string };
}

export async function deleteMilestoneItemAction(orgSlug: string, itemId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: item, error } = await ctx.supabase
    .from("milestone_items")
    .delete()
    .eq("id", itemId)
    .eq("organization_id", ctx.org.id)
    .select("milestone_id")
    .maybeSingle();

  if (error) return { error: error.message };
  if (!item) return { error: "Deliverable not found" };

  const { data: milestone } = await ctx.supabase
    .from("milestones")
    .select("project_id")
    .eq("id", item.milestone_id)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (milestone) revalidatePath(`/${orgSlug}/projects/${milestone.project_id}`);
  return { ok: true as const };
}

export async function createTaskFromMilestoneItemAction(orgSlug: string, itemId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: item } = await ctx.supabase
    .from("milestone_items")
    .select("id, milestone_id, title, task_id")
    .eq("id", itemId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (!item) return { error: "Deliverable not found" };
  if (item.task_id) return { error: "This deliverable already has a board task", taskId: item.task_id as string };

  const { data: milestone } = await ctx.supabase
    .from("milestones")
    .select("id, name, project_id, due_on, status")
    .eq("id", item.milestone_id)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!milestone) return { error: "Milestone not found" };
  if (milestone.status === "cancelled") {
    return { error: "Cancelled milestones can’t create tasks" };
  }

  const { data: columns } = await ctx.supabase
    .from("project_columns")
    .select("id, system_key, position")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", milestone.project_id)
    .order("position");

  const column =
    columns?.find((row) => row.system_key === "todo") ?? columns?.[0] ?? null;
  if (!column) return { error: "Add a board column first" };

  const { data: last } = await ctx.supabase
    .from("tasks")
    .select("position")
    .eq("organization_id", ctx.org.id)
    .eq("column_id", column.id)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data: task, error } = await ctx.supabase
    .from("tasks")
    .insert({
      organization_id: ctx.org.id,
      project_id: milestone.project_id,
      milestone_id: milestone.id,
      column_id: column.id,
      title: item.title,
      due_on: milestone.due_on,
      priority: "medium",
      status: statusForColumn(
        column.system_key === "todo" || column.system_key === "doing" || column.system_key === "done"
          ? column.system_key
          : null,
      ),
      position: (last?.position ?? -1) + 1,
    })
    .select("id")
    .single();

  if (error || !task) return { error: error?.message ?? "Could not create task" };

  const { error: linkError } = await ctx.supabase
    .from("milestone_items")
    .update({ task_id: task.id })
    .eq("id", item.id)
    .eq("organization_id", ctx.org.id);

  if (linkError) return { error: linkError.message };

  await recordActivity(ctx, "tasked", "project", milestone.project_id, {
    milestone_id: milestone.id,
    milestone_item_id: item.id,
    title: item.title,
  });
  revalidatePath(`/${orgSlug}/projects/${milestone.project_id}`);
  return {
    ok: true as const,
    taskId: task.id as string,
    milestone_id: milestone.id as string,
    milestoneId: milestone.id as string,
    milestone: {
      id: milestone.id as string,
      name: (milestone.name as string) ?? "",
      projectId: milestone.project_id as string,
      status: milestone.status as string,
    },
  };
}

export async function removeMilestoneBoardTaskAction(orgSlug: string, milestoneId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: milestone } = await ctx.supabase
    .from("milestones")
    .select("id, project_id")
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!milestone) return { error: "Milestone not found" };

  const { data: itemRows } = await ctx.supabase
    .from("milestone_items")
    .select("task_id")
    .eq("organization_id", ctx.org.id)
    .eq("milestone_id", milestoneId)
    .not("task_id", "is", null);

  const itemTaskIds = new Set(
    (itemRows ?? []).map((row) => row.task_id as string).filter(Boolean),
  );

  const { data: tasks } = await ctx.supabase
    .from("tasks")
    .select("id")
    .eq("organization_id", ctx.org.id)
    .eq("milestone_id", milestoneId);

  const boardTask = (tasks ?? []).find((task) => !itemTaskIds.has(task.id as string));
  if (!boardTask) return { error: "No milestone board card to remove" };

  const { error } = await ctx.supabase
    .from("tasks")
    .delete()
    .eq("id", boardTask.id)
    .eq("organization_id", ctx.org.id);

  if (error) return { error: error.message };
  revalidatePath(`/${orgSlug}/projects/${milestone.project_id}`);
  return { ok: true as const };
}

export async function unlinkMilestoneItemTaskAction(orgSlug: string, itemId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: item } = await ctx.supabase
    .from("milestone_items")
    .select("id, milestone_id, task_id")
    .eq("id", itemId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (!item) return { error: "Deliverable not found" };
  if (!item.task_id) return { error: "This deliverable is not on the board" };

  const { data: milestone } = await ctx.supabase
    .from("milestones")
    .select("project_id")
    .eq("id", item.milestone_id)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  const { error } = await ctx.supabase
    .from("tasks")
    .delete()
    .eq("id", item.task_id)
    .eq("organization_id", ctx.org.id);

  if (error) return { error: error.message };

  // Clear link even if FK already nulled.
  await ctx.supabase
    .from("milestone_items")
    .update({ task_id: null })
    .eq("id", item.id)
    .eq("organization_id", ctx.org.id);

  if (milestone) revalidatePath(`/${orgSlug}/projects/${milestone.project_id}`);
  return { ok: true as const };
}

export async function billMilestoneForContext(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  milestoneId: string,
  chargedOn = new Date().toISOString().slice(0, 10),
) {
  const orgSlug = ctx.org.slug;
  const parsedChargedOn = new Date(`${chargedOn}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(chargedOn) ||
    Number.isNaN(parsedChargedOn.getTime()) ||
    parsedChargedOn.toISOString().slice(0, 10) !== chargedOn
  ) {
    return { error: "Choose a valid charge date" };
  }
  const { data: milestone } = await ctx.supabase
    .from("milestones")
    .select("id, project_id, name, amount_minor, charge_id, status")
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (!milestone) return { error: "Milestone not found" };
  if (milestone.charge_id) return { error: "This milestone is already billed" };
  if (milestone.status === "cancelled") return { error: "Cancelled milestones cannot be billed" };
  if (milestone.amount_minor == null) {
    return { error: "Set an amount before billing this milestone" };
  }

  const project = await loadProjectRow(ctx, milestone.project_id);
  if (!project) return { error: "Project not found" };

  try {
    guardMilestoneBilling(project.billing_mode as BillingMode);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Cannot bill this milestone" };
  }

  const currency = await loadClientCurrency(ctx, project.client_id);
  if (!currency) return { error: "Client not found" };

  const grossMinor = BigInt(milestone.amount_minor);
  if (grossMinor <= BigInt(0)) return { error: "Milestone amount must be greater than zero" };
  const netMinor = netFromGross(grossMinor, project.default_fee_bps);

  const { data: charge, error } = await ctx.supabase
    .from("charges")
    .insert({
      organization_id: ctx.org.id,
      client_id: project.client_id,
      project_id: project.id,
      milestone_id: milestone.id,
      gross_minor: grossMinor.toString(),
      fee_bps: project.default_fee_bps,
      net_minor: netMinor.toString(),
      currency,
      charged_on: chargedOn,
      source: "milestone",
      status: "open",
      memo: milestone.name,
      created_by: ctx.userId,
    })
    .select("id")
    .single();

  if (error || !charge) {
    return { error: error?.message ?? "Could not post the milestone charge" };
  }

  const { data: linkedMilestone, error: updateError } = await ctx.supabase
    .from("milestones")
    .update({
      charge_id: charge.id,
      billed_at: new Date().toISOString(),
    })
    .eq("id", milestone.id)
    .eq("organization_id", ctx.org.id)
    .is("charge_id", null)
    .neq("status", "cancelled")
    .select("id")
    .maybeSingle();

  let warning: string | undefined;
  if (updateError || !linkedMilestone) {
    const { error: rollbackError } = await ctx.supabase
      .from("charges")
      .delete()
      .eq("id", charge.id)
      .eq("organization_id", ctx.org.id);
    if (!rollbackError) {
      return { error: "This milestone changed before billing finished. No charge was saved; refresh and try again." };
    }
    warning = "The charge was posted, but the milestone link needs attention. Open project Money to review it.";
  }

  try {
    await allocatePartnersForCharge(ctx, {
      chargeId: charge.id,
      projectId: project.id,
      netMinor: netMinor,
      currency,
      earnedOn: chargedOn,
      earnOn: project.earn_on === "receipt" ? "receipt" : "charge",
    });
  } catch (allocError) {
    const allocationWarning = `Charge posted, but partner earnings need review: ${
      allocError instanceof Error ? allocError.message : "allocation failed"
    }`;
    warning = warning ? `${warning} ${allocationWarning}` : allocationWarning;
  }

  await recordActivity(ctx, "charged", "client", project.client_id, {
    charge_id: charge.id,
    milestone_id: milestone.id,
    project_id: project.id,
  });
  revalidatePath(`/${orgSlug}`);
  revalidatePath(`/${orgSlug}/finance`);
  revalidatePath(`/${orgSlug}/projects/${project.id}`);
  return {
    ok: true as const,
    chargeId: charge.id as string,
    projectId: project.id as string,
    warning,
  };
}

export async function billMilestoneAction(
  orgSlug: string,
  milestoneId: string,
  chargedOn = new Date().toISOString().slice(0, 10),
) {
  const ctx = await requireWritableOrg(orgSlug);
  return billMilestoneForContext(ctx, milestoneId, chargedOn);
}

export async function createMilestoneForContext(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  projectId: string,
  input: { name: string; amount?: string; dueOn?: string; description?: string; status?: string },
) {
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  const name = input.name.trim();
  if (!name) return { error: "Milestone name is required" };
  const status = parseEnum(input.status ?? "planned", MILESTONE_STATUSES, "planned");
  const currency = await loadClientCurrency(ctx, project.client_id);
  if (!currency) return { error: "Client not found" };
  let amountMinor: string | null = null;
  if (input.amount?.trim()) {
    try {
      amountMinor = parseMajorToMinor(input.amount, currency).toString();
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Enter a valid amount" };
    }
  }
  const description = input.description?.trim() || null;
  const dueOn = input.dueOn?.trim() || null;
  let milestone: { id: string } | null = null;
  let errorMessage: string | null = null;
  for (const payload of [
    { organization_id: ctx.org.id, project_id: projectId, name, status, amount_minor: amountMinor, due_on: dueOn, description },
    { organization_id: ctx.org.id, project_id: projectId, name, status, amount_minor: amountMinor, due_on: dueOn, deliverables: description },
  ] as Record<string, unknown>[]) {
    const { data, error } = await ctx.supabase.from("milestones").insert(payload).select("id").single();
    if (!error && data) {
      milestone = data as { id: string };
      break;
    }
    errorMessage = error?.message ?? "Could not create milestone";
  }
  if (!milestone) return { error: errorMessage ?? "Could not create milestone" };
  await syncProjectContractedFromMilestones(ctx, projectId);
  await recordActivity(ctx, "created", "project", projectId, { milestone_id: milestone.id, name });
  return { id: milestone.id, name, status };
}

export async function setMilestoneStatusForContext(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  milestoneId: string,
  status: string,
) {
  if (!MILESTONE_STATUSES.includes(status as (typeof MILESTONE_STATUSES)[number])) {
    return { error: "Unknown milestone status" };
  }
  const { data: milestone, error } = await ctx.supabase
    .from("milestones")
    .update({ status })
    .eq("id", milestoneId)
    .eq("organization_id", ctx.org.id)
    .select("project_id")
    .maybeSingle();
  if (error) return { error: error.message };
  if (!milestone) return { error: "Milestone not found" };
  return { ok: true as const, projectId: milestone.project_id as string, status };
}

export async function addProjectDeductionAction(orgSlug: string, name: string, percent: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const label = name.trim().slice(0, 40);
  const pct = Number(String(percent).trim().replace(",", "."));
  if (!label) return { error: "Name the deduction" };
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    return { error: "Percent must be between 0 and 100" };
  }
  const bps = Math.round(pct * 100);

  const { data: orgRow, error: loadError } = await ctx.supabase
    .from("organizations")
    .select("settings")
    .eq("id", ctx.org.id)
    .single();
  if (loadError) return { error: loadError.message };

  const existing =
    orgRow?.settings && typeof orgRow.settings === "object"
      ? (orgRow.settings as Record<string, unknown>)
      : {};
  const current = parseCustomDeductions(existing);
  if (current.some((option) => option.name.toLowerCase() === label.toLowerCase())) {
    return { error: "A deduction with that name already exists" };
  }
  const deduction = { id: crypto.randomUUID(), name: label, bps };
  const { error } = await ctx.supabase
    .from("organizations")
    .update({ settings: { ...existing, deductions: [...current, deduction] } })
    .eq("id", ctx.org.id);
  if (error) return { error: error.message };
  revalidatePath(`/${orgSlug}`);
  return { ok: true as const, deduction };
}

export async function postContractedChargeAction(orgSlug: string, projectId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: project } = await ctx.supabase
    .from("projects")
    .select("id, client_id, name, billing_mode, default_fee_bps, earn_on, contracted_amount_minor, retainer_basis, hourly_rate_minor")
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (!project) return { error: "Project not found" };

  const mode = project.billing_mode as BillingMode;
  try {
    guardContractedCharge(mode);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Cannot post this charge" };
  }

  if (!allowsContractedProjectCharge(mode)) {
    return { error: "This billing mode does not post a contracted project charge" };
  }
  const hourlyRetainer = mode === "monthly" && project.retainer_basis === "hourly";
  if (!hourlyRetainer && project.contracted_amount_minor == null) {
    return {
      error:
        mode === "monthly"
          ? "Set the monthly amount on the project first"
          : "Set a contracted amount on the project first",
    };
  }

  if (mode === "monthly") {
    const monthStart = new Date().toISOString().slice(0, 7) + "-01";
    const { data: thisMonth } = await ctx.supabase
      .from("charges")
      .select("id")
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId)
      .eq("source", "manual")
      .neq("status", "void")
      .gte("charged_on", monthStart)
      .limit(1);
    if (thisMonth && thisMonth.length > 0) {
      return { error: "This month is already charged" };
    }
  } else {
    const { data: existing } = await ctx.supabase
      .from("charges")
      .select("id")
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId)
      .eq("source", "manual")
      .eq("status", "open")
      .limit(1);

    if (existing && existing.length > 0) {
      return { error: "A contracted charge already exists for this project" };
    }
  }

  const currency = await loadClientCurrency(ctx, project.client_id);
  if (!currency) return { error: "Client not found" };

  let grossMinor: bigint;
  let monthLogIds: string[] = [];
  if (hourlyRetainer) {
    if (project.hourly_rate_minor == null) {
      return { error: "Set a rate per hour on the project first" };
    }
    const monthStart = new Date().toISOString().slice(0, 7) + "-01";
    const start = new Date(`${monthStart}T00:00:00.000Z`);
    const monthEnd = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 10);
    const { data: logs, error: logsError } = await ctx.supabase
      .from("work_logs")
      .select("id, hours_millis, hourly_rate_minor, fixed_minor")
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId)
      .is("charge_id", null)
      .gte("worked_on", monthStart)
      .lt("worked_on", monthEnd);
    if (logsError) return { error: logsError.message };
    if (!logs || logs.length === 0) {
      return { error: "Log this month's hours before posting the charge" };
    }
    const projectRate = BigInt(project.hourly_rate_minor);
    grossMinor = BigInt(0);
    for (const log of logs) {
      const fixed = log.fixed_minor == null ? null : BigInt(log.fixed_minor);
      if (fixed != null && fixed > BigInt(0)) {
        grossMinor += fixed;
        continue;
      }
      const rate = log.hourly_rate_minor == null ? projectRate : BigInt(log.hourly_rate_minor);
      const hours = Number(log.hours_millis ?? 0) / 1000;
      if (hours > 0 && rate > BigInt(0)) grossMinor += grossFromHours(hours, rate);
    }
    if (grossMinor <= BigInt(0)) {
      return { error: "This month's logs don't add up to an amount yet" };
    }
    monthLogIds = logs.map((log) => log.id as string);
  } else {
    grossMinor = BigInt(project.contracted_amount_minor);
    if (grossMinor <= BigInt(0)) return { error: "Contracted amount must be greater than zero" };
  }
  const netMinor = netFromGross(grossMinor, project.default_fee_bps);

  const { data: charge, error } = await ctx.supabase
    .from("charges")
    .insert({
      organization_id: ctx.org.id,
      client_id: project.client_id,
      project_id: projectId,
      gross_minor: grossMinor.toString(),
      fee_bps: project.default_fee_bps,
      net_minor: netMinor.toString(),
      currency,
      charged_on: new Date().toISOString().slice(0, 10),
      source: "manual",
      status: "open",
      memo: hourlyRetainer
        ? `Hourly retainer · ${project.name} · ${new Date().toLocaleDateString("en-US", { month: "short", year: "numeric" })}`
        : mode === "monthly"
          ? `Monthly · ${project.name} · ${new Date().toLocaleDateString("en-US", { month: "short", year: "numeric" })}`
          : `Contracted · ${project.name}`,
      created_by: ctx.userId,
    })
    .select("id")
    .single();

  if (error || !charge) {
    return { error: error?.message ?? "Could not post contracted charge" };
  }

  if (monthLogIds.length > 0) {
    const { error: linkError } = await ctx.supabase
      .from("work_logs")
      .update({ charge_id: charge.id })
      .eq("organization_id", ctx.org.id)
      .in("id", monthLogIds);
    if (linkError) return { error: linkError.message };
  }

  try {
    await allocatePartnersForCharge(ctx, {
      chargeId: charge.id,
      projectId,
      netMinor,
      currency,
      earnedOn: new Date().toISOString().slice(0, 10),
      earnOn: project.earn_on === "receipt" ? "receipt" : "charge",
    });
  } catch (allocError) {
    return {
      error:
        allocError instanceof Error
          ? allocError.message
          : "Charged, but partner earnings failed",
    };
  }

  await recordActivity(ctx, "charged", "client", project.client_id, {
    charge_id: charge.id,
    project_id: projectId,
  });
  revalidatePath(`/${orgSlug}`);
  return { ok: true as const };
}

async function resolveProjectAssignees(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  projectId: string,
  formData: FormData,
) {
  const raw = String(formData.get("assignee_user_ids") ?? formData.get("assignee_user_id") ?? "").trim();
  let ids: string[] = [];
  if (!raw) {
    return { assigneeUserIds: [] as string[], assigneeUserId: null as string | null };
  }
  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) ids = parsed.map((item) => String(item ?? "").trim()).filter(Boolean);
    } catch {
      ids = raw.split(",").map((item) => item.trim()).filter(Boolean);
    }
  } else {
    ids = raw.split(",").map((item) => item.trim()).filter(Boolean);
  }
  ids = [...new Set(ids)].slice(0, 8);
  if (ids.length === 0) {
    return { assigneeUserIds: [] as string[], assigneeUserId: null as string | null };
  }

  const { data: members, error } = await ctx.supabase
    .from("project_members")
    .select("user_id")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId)
    .in("user_id", ids);
  if (error) return { error: error.message };
  const allowed = new Set((members ?? []).map((row) => row.user_id as string));
  const assigneeUserIds = ids.filter((id) => allowed.has(id));
  if (assigneeUserIds.length !== ids.length) {
    return { error: "Assignees must be project members" };
  }
  return {
    assigneeUserIds,
    assigneeUserId: assigneeUserIds[0] ?? null,
  };
}

async function resolveTaskMilestone(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  input: {
    mode: "create" | "update";
    requestedId: string | null | undefined;
    taskProjectId: string;
    currentMilestoneId?: string | null;
  },
) {
  return planTaskMilestoneLink({
    ...input,
    loadMilestone: async (id) => {
      const { data } = await ctx.supabase
        .from("milestones")
        .select("id, name, project_id, status")
        .eq("id", id)
        .eq("organization_id", ctx.org.id)
        .maybeSingle();
      if (!data) return null;
      return {
        id: data.id as string,
        name: (data.name as string) ?? "",
        projectId: data.project_id as string,
        status: data.status as string,
      };
    },
  });
}

export async function createTaskAction(
  orgSlug: string,
  projectId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };

  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim() || null;
  let descriptionDoc: unknown = null;
  const descriptionDocRaw = String(formData.get("description_doc") ?? "").trim();
  if (descriptionDocRaw) {
    try {
      descriptionDoc = JSON.parse(descriptionDocRaw);
    } catch {
      return { error: "Invalid description document" };
    }
  }
  const priority = parseEnum(
    String(formData.get("priority") ?? "medium"),
    TASK_PRIORITIES,
    "medium",
  ) satisfies TaskPriority;
  const kind = parseEnum(
    String(formData.get("kind") ?? "task"),
    TASK_KINDS,
    "task",
  ) satisfies TaskKind;
  const labels = normalizeTaskLabels(formData.get("labels"));
  const dueOn = String(formData.get("due_on") ?? "").trim() || null;
  const milestoneRaw = formData.get("milestone_id");
  const milestonePlan = await resolveTaskMilestone(ctx, {
    mode: "create",
    requestedId: milestoneRaw == null ? null : String(milestoneRaw),
    taskProjectId: projectId,
  });
  if ("error" in milestonePlan) return milestonePlan;
  const columnId = String(formData.get("column_id") ?? "").trim() || null;
  const assignee = await resolveProjectAssignees(ctx, projectId, formData);
  if ("error" in assignee && assignee.error) return { error: assignee.error };

  if (!title) return { error: "Task title is required" };

  const { data: columns } = await ctx.supabase
    .from("project_columns")
    .select("id, system_key, position, studio_column_id")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId)
    .order("position");

  const statusHint = String(formData.get("status") ?? "").trim();
  const studioColumnId = String(formData.get("studio_column_id") ?? "").trim();
  const column =
    (columnId ? columns?.find((row) => row.id === columnId) : null) ??
    (studioColumnId
      ? columns?.find((row) => row.studio_column_id === studioColumnId)
      : null) ??
    (statusHint === "todo" || statusHint === "doing" || statusHint === "done"
      ? columns?.find((row) => row.system_key === statusHint)
      : null) ??
    columns?.[0] ??
    null;
  if (!column) return { error: "Add a board column first" };

  const { data: last } = await ctx.supabase
    .from("tasks")
    .select("position")
    .eq("organization_id", ctx.org.id)
    .eq("column_id", column.id)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data, error } = await ctx.supabase
    .from("tasks")
    .insert({
      organization_id: ctx.org.id,
      project_id: projectId,
      ...milestoneColumnPatch(milestonePlan),
      column_id: column.id,
      title,
      description,
      description_doc: descriptionDoc,
      priority,
      kind,
      labels,
      due_on: dueOn,
      assignee_user_id: assignee.assigneeUserId,
      assignee_user_ids: assignee.assigneeUserIds,
      status: statusForColumn(
        column.system_key === "todo" || column.system_key === "doing" || column.system_key === "done"
          ? column.system_key
          : null,
      ),
      position: (last?.position ?? -1) + 1,
    })
    .select("id")
    .single();

  if (error || !data) return { error: error?.message ?? "Could not create task" };

  await recordActivity(ctx, "tasked", "project", projectId, { title });
  await notifyTaskAssignees(
    ctx,
    orgSlug,
    {
      id: data.id as string,
      title,
      projectId,
      projectName: project.name as string,
    },
    assignee.assigneeUserIds ?? [],
    { created: true },
  );
  await notifyMentions(ctx, {
    doc: descriptionDoc,
    where: `the task ${title}`,
    excerpt: description ?? "",
    href: `/${orgSlug}/projects/${projectId}?tab=work&panel=board&task=${data.id}`,
    entity: { type: "task", id: data.id as string },
  });
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/board`);
  if (milestonePlan.op !== "set" || !milestonePlan.milestoneId) {
    return { id: data.id as string, title, ok: true as const, error: undefined, milestone_id: null, milestoneId: null, milestone: null };
  }
  return {
    id: data.id as string,
    title,
    ok: true as const,
    error: undefined,
    milestone_id: milestonePlan.milestoneId,
    milestoneId: milestonePlan.milestoneId,
    milestone: milestonePlan.milestone,
  };
}

export async function updateTaskStatusAction(
  orgSlug: string,
  taskId: string,
  status: TaskStatus,
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!TASK_STATUSES.includes(status)) return { error: "Unknown task status" };

  const task = await loadClockTask(ctx, taskId);
  if (!task) return { error: "Task not found" };

  const { data: column } = await ctx.supabase
    .from("project_columns")
    .select("id")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", task.project_id)
    .eq("system_key", status)
    .maybeSingle();

  const { data: last } = column
    ? await ctx.supabase
        .from("tasks")
        .select("position")
        .eq("organization_id", ctx.org.id)
        .eq("column_id", column.id)
        .neq("id", taskId)
        .order("position", { ascending: false })
        .limit(1)
        .maybeSingle()
    : { data: null };

  const { error } = await ctx.supabase
    .from("tasks")
    .update({
      status,
      column_id: column?.id ?? null,
      position: (last?.position ?? -1) + 1,
    })
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id);

  if (error) return { error: error.message };
  const clock = await applyTaskClock(ctx, task, status);

  revalidatePath(`/${orgSlug}/projects/${task.project_id}`);
  revalidatePath(`/${orgSlug}/board`);
  return { ok: true as const, clock };
}

export async function deleteTaskAction(orgSlug: string, taskId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: task } = await ctx.supabase
    .from("tasks")
    .select("project_id, title")
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (!task) return { error: "Task not found" };

  const { error } = await ctx.supabase
    .from("tasks")
    .delete()
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id);

  if (error) return { error: error.message };
  await notifyOwners({
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    actorId: ctx.userId,
    category: "tasks",
    title: (actor) => `${actor} deleted task ${task.title as string}`,
    body: "The card was removed from the board.",
    href: `/${orgSlug}/projects/${task.project_id}?tab=work&panel=board`,
    actionLabel: "Open board",
  });
  revalidatePath(`/${orgSlug}/projects/${task.project_id}`);
  revalidatePath(`/${orgSlug}/board`);
  return { ok: true as const };
}

export async function updateTaskAction(orgSlug: string, taskId: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: task } = await ctx.supabase
    .from("tasks")
    .select("id, project_id, milestone_id, assignee_user_ids, description_doc")
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!task) return { error: "Task not found" };

  const title = String(formData.get("title") ?? "").trim();
  if (!title) return { error: "Task title is required" };
  const description = String(formData.get("description") ?? "").trim() || null;
  let descriptionDoc: unknown = null;
  const descriptionDocRaw = String(formData.get("description_doc") ?? "").trim();
  if (descriptionDocRaw) {
    try {
      descriptionDoc = JSON.parse(descriptionDocRaw);
    } catch {
      return { error: "Invalid description document" };
    }
  }
  const priority = parseEnum(
    String(formData.get("priority") ?? "medium"),
    TASK_PRIORITIES,
    "medium",
  ) satisfies TaskPriority;
  const kind = parseEnum(
    String(formData.get("kind") ?? "task"),
    TASK_KINDS,
    "task",
  ) satisfies TaskKind;
  const labels = normalizeTaskLabels(formData.get("labels"));
  const dueOn = String(formData.get("due_on") ?? "").trim() || null;
  const milestoneRaw = formData.get("milestone_id");
  const milestonePlan =
    milestoneRaw == null
      ? null
      : await resolveTaskMilestone(ctx, {
          mode: "update",
          requestedId: String(milestoneRaw),
          taskProjectId: task.project_id as string,
          currentMilestoneId: (task.milestone_id as string | null) ?? null,
        });
  if (milestonePlan && "error" in milestonePlan) return milestonePlan;
  const assignee = await resolveProjectAssignees(ctx, task.project_id as string, formData);
  if ("error" in assignee && assignee.error) return { error: assignee.error };

  const { error } = await ctx.supabase
    .from("tasks")
    .update({
      title,
      description,
      description_doc: descriptionDoc,
      priority,
      kind,
      labels,
      due_on: dueOn,
      ...(milestonePlan ? milestoneColumnPatch(milestonePlan) : {}),
      assignee_user_id: assignee.assigneeUserId,
      assignee_user_ids: assignee.assigneeUserIds,
    })
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id);

  if (error) return { error: error.message };
  const previous = new Set((task.assignee_user_ids as string[] | null) ?? []);
  await notifyTaskAssignees(
    ctx,
    orgSlug,
    { id: taskId, title, projectId: task.project_id as string },
    (assignee.assigneeUserIds ?? []).filter((id) => !previous.has(id)),
  );
  await notifyMentions(ctx, {
    doc: descriptionDoc,
    previousDoc: task.description_doc,
    where: `the task ${title}`,
    excerpt: description ?? "",
    href: `/${orgSlug}/projects/${task.project_id}?tab=work&panel=board&task=${taskId}`,
    entity: { type: "task", id: taskId },
  });
  revalidatePath(`/${orgSlug}/projects/${task.project_id}`);
  revalidatePath(`/${orgSlug}/board`);
  if (!milestonePlan || milestonePlan.op !== "set") return { ok: true as const, error: undefined };
  return {
    ok: true as const,
    error: undefined,
    milestone_id: milestonePlan.milestoneId,
    milestoneId: milestonePlan.milestoneId,
    milestone: milestonePlan.milestone,
  };
}

/** A task's clock that just stopped, ready to log. */
export type TaskClockStop = {
  taskId: string;
  projectId: string;
  title: string;
  startedAt: string;
  stoppedAt: string;
};

type ClockTask = {
  id: string;
  project_id: string;
  title: string;
  status: string;
  time_started_at: string | null;
  time_stopped_at: string | null;
};

const CLOCK_TASK_SELECT = "id, project_id, title, status, time_started_at, time_stopped_at";

/**
 * On hourly projects, moving a card into progress starts its clock and moving it out stops it.
 * A stopped session waits on the task until it's logged or discarded; a new one won't start over it.
 */
async function applyTaskClock(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  task: ClockTask,
  nextStatus: TaskStatus,
): Promise<{ started?: boolean; stopped?: TaskClockStop }> {
  if (task.status === nextStatus) return {};
  const entering = nextStatus === "doing";
  const leaving = task.status === "doing";
  if (!entering && !leaving) return {};
  const { data: project } = await ctx.supabase
    .from("projects")
    .select("billing_mode, retainer_basis")
    .eq("id", task.project_id)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  const tracksTime =
    project?.billing_mode === "hourly" ||
    (project?.billing_mode === "monthly" && project.retainer_basis === "hourly");
  if (!tracksTime) return {};

  const now = new Date().toISOString();
  if (entering && !task.time_started_at) {
    await ctx.supabase
      .from("tasks")
      .update({ time_started_at: now, time_stopped_at: null })
      .eq("id", task.id)
      .eq("organization_id", ctx.org.id);
    return { started: true };
  }
  if (leaving && task.time_started_at && !task.time_stopped_at) {
    await ctx.supabase
      .from("tasks")
      .update({ time_stopped_at: now })
      .eq("id", task.id)
      .eq("organization_id", ctx.org.id);
    return {
      stopped: {
        taskId: task.id,
        projectId: task.project_id,
        title: task.title,
        startedAt: task.time_started_at,
        stoppedAt: now,
      },
    };
  }
  return {};
}

async function loadClockTask(ctx: Awaited<ReturnType<typeof requireWritableOrg>>, taskId: string) {
  const { data } = await ctx.supabase
    .from("tasks")
    .select(CLOCK_TASK_SELECT)
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  return (data as ClockTask | null) ?? null;
}

/** Stops a running clock by hand, so its time can be logged. */
export async function stopTaskClockAction(orgSlug: string, taskId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const task = await loadClockTask(ctx, taskId);
  if (!task) return { error: "Task not found" };
  if (!task.time_started_at) return { error: "This task's clock isn't running" };
  const stoppedAt = task.time_stopped_at ?? new Date().toISOString();
  if (!task.time_stopped_at) {
    const { error } = await ctx.supabase
      .from("tasks")
      .update({ time_stopped_at: stoppedAt })
      .eq("id", taskId)
      .eq("organization_id", ctx.org.id);
    if (error) return { error: error.message };
  }
  revalidatePath(`/${orgSlug}/projects/${task.project_id}`);
  return {
    ok: true as const,
    stopped: {
      taskId,
      projectId: task.project_id,
      title: task.title,
      startedAt: task.time_started_at,
      stoppedAt,
    } satisfies TaskClockStop,
  };
}

/** Throws away a task's clock without logging it. */
export async function discardTaskClockAction(orgSlug: string, taskId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const task = await loadClockTask(ctx, taskId);
  if (!task) return { error: "Task not found" };
  const { error } = await ctx.supabase
    .from("tasks")
    .update({ time_started_at: null, time_stopped_at: null })
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };
  revalidatePath(`/${orgSlug}/projects/${task.project_id}`);
  return { ok: true as const };
}

export async function moveTaskAction(
  orgSlug: string,
  taskId: string,
  columnId: string,
  orderedIds: string[],
) {
  const ctx = await requireWritableOrg(orgSlug);
  const task = await loadClockTask(ctx, taskId);
  if (!task) return { error: "Task not found" };

  const { data: column } = await ctx.supabase
    .from("project_columns")
    .select("id, project_id, system_key")
    .eq("id", columnId)
    .eq("organization_id", ctx.org.id)
    .eq("project_id", task.project_id)
    .maybeSingle();
  if (!column) return { error: "Column not found" };

  const status = statusForColumn(
    column.system_key === "todo" || column.system_key === "doing" || column.system_key === "done"
      ? column.system_key
      : null,
  );
  const ids = orderedIds.includes(taskId) ? orderedIds : [...orderedIds, taskId];

  const results = await Promise.all(
    ids.map((id, index) =>
      ctx.supabase
        .from("tasks")
        .update({ column_id: columnId, status, position: index })
        .eq("id", id)
        .eq("organization_id", ctx.org.id)
        .eq("project_id", task.project_id),
    ),
  );
  const failed = results.find((result) => result.error);
  if (failed?.error) return { error: failed.error.message };
  const clock = await applyTaskClock(ctx, task, status);

  revalidatePath(`/${orgSlug}/projects/${task.project_id}`);
  revalidatePath(`/${orgSlug}/board`);
  return { ok: true as const, clock };
}

export async function addTaskCommentAction(orgSlug: string, taskId: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  const body = String(formData.get("body") ?? "").trim();
  if (!body) return { error: "Write a comment first" };
  let bodyDoc: unknown = null;
  const bodyDocRaw = String(formData.get("body_doc") ?? "").trim();
  if (bodyDocRaw) {
    try {
      bodyDoc = JSON.parse(bodyDocRaw);
    } catch {
      return { error: "Invalid comment document" };
    }
  }

  const { data: task } = await ctx.supabase
    .from("tasks")
    .select("id, project_id, title, assignee_user_ids")
    .eq("id", taskId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!task) return { error: "Task not found" };

  const { error } = await ctx.supabase.from("task_comments").insert({
    organization_id: ctx.org.id,
    task_id: taskId,
    body,
    body_text: body,
    body_doc: bodyDoc,
    created_by: ctx.userId,
  });
  if (error) return { error: error.message };

  const { data: thread } = await ctx.supabase
    .from("task_comments")
    .select("created_by")
    .eq("organization_id", ctx.org.id)
    .eq("task_id", taskId);
  const taskHref = `/${orgSlug}/projects/${task.project_id}?tab=work&panel=board&task=${taskId}`;
  const mentioned = new Set(
    await notifyMentions(ctx, {
      doc: bodyDoc,
      where: `a comment on ${task.title as string}`,
      excerpt: body,
      href: taskHref,
      entity: { type: "task", id: taskId },
    }),
  );
  const actor = await userLabel(ctx.userId);
  await notify({
    recipients: [
      ...((task.assignee_user_ids as string[] | null) ?? []),
      ...(thread ?? []).map((row) => row.created_by as string | null),
    ].filter((id) => !id || !mentioned.has(id)),
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    category: "comments",
    title: `${actor} commented on ${task.title as string}`,
    body: body.length > 180 ? `${body.slice(0, 177)}…` : body,
    href: `/${orgSlug}/projects/${task.project_id}?tab=work&panel=board&task=${taskId}`,
    actorId: ctx.userId,
    entity: { type: "task", id: taskId },
    actionLabel: "View comment",
  });

  revalidatePath(`/${orgSlug}/projects/${task.project_id}`);
  return { ok: true as const };
}

export async function createColumnAction(orgSlug: string, projectId: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "Column name is required" };

  const { data: last } = await ctx.supabase
    .from("project_columns")
    .select("position")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { error } = await ctx.supabase.from("project_columns").insert({
    organization_id: ctx.org.id,
    project_id: projectId,
    name,
    position: (last?.position ?? -1) + 1,
  });
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/board`);
  return { ok: true as const };
}

export async function renameColumnAction(orgSlug: string, columnId: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "Column name is required" };

  const { data: column, error } = await ctx.supabase
    .from("project_columns")
    .update({ name })
    .eq("id", columnId)
    .eq("organization_id", ctx.org.id)
    .select("project_id")
    .maybeSingle();
  if (error) return { error: error.message };
  if (!column) return { error: "Column not found" };

  revalidatePath(`/${orgSlug}/projects/${column.project_id}`);
  revalidatePath(`/${orgSlug}/board`);
  return { ok: true as const };
}

export async function reorderColumnsAction(
  orgSlug: string,
  projectId: string,
  orderedIds: string[],
) {
  const ctx = await requireWritableOrg(orgSlug);
  const project = await loadProjectRow(ctx, projectId);
  if (!project) return { error: "Project not found" };
  if (orderedIds.length === 0) return { error: "Nothing to reorder" };

  const { data: columns, error: listError } = await ctx.supabase
    .from("project_columns")
    .select("id")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId);
  if (listError) return { error: listError.message };

  const allowed = new Set((columns ?? []).map((row) => row.id as string));
  if (orderedIds.some((id) => !allowed.has(id)) || orderedIds.length !== allowed.size) {
    return { error: "Column order is out of date: refresh and try again" };
  }

  const results = await Promise.all(
    orderedIds.map((id, index) =>
      ctx.supabase
        .from("project_columns")
        .update({ position: index })
        .eq("id", id)
        .eq("organization_id", ctx.org.id)
        .eq("project_id", projectId),
    ),
  );
  const failed = results.find((result) => result.error);
  if (failed?.error) return { error: failed.error.message };

  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/board`);
  return { ok: true as const };
}

export async function deleteColumnAction(orgSlug: string, columnId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  const { data: column } = await ctx.supabase
    .from("project_columns")
    .select("id, project_id")
    .eq("id", columnId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!column) return { error: "Column not found" };

  const { data: columns } = await ctx.supabase
    .from("project_columns")
    .select("id, position")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", column.project_id)
    .order("position");
  const fallback = (columns ?? []).find((row) => row.id !== columnId);
  if (!fallback) return { error: "Keep at least one column" };

  await ctx.supabase
    .from("tasks")
    .update({ column_id: fallback.id })
    .eq("organization_id", ctx.org.id)
    .eq("column_id", columnId);

  const { error } = await ctx.supabase
    .from("project_columns")
    .delete()
    .eq("id", columnId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/projects/${column.project_id}`);
  revalidatePath(`/${orgSlug}/board`);
  return { ok: true as const };
}
