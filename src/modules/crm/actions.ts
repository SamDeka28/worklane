"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { slugifyStageName } from "@/modules/crm/types";
import { requireWritableOrg } from "@/modules/identity/org";
import { canDeleteModule } from "@/modules/identity/permissions";
import { notifyMentions } from "@/modules/mentions/notify";
import { notify, notifyOwners, userLabel } from "@/modules/notifications/service";
import { asIsoCurrency, parseMajorToMinor, type IsoCurrency } from "@/shared/money";

function asCurrency(value: string, fallback: IsoCurrency): IsoCurrency {
  return asIsoCurrency(value, fallback);
}

function parseTags(raw: string): string[] {
  return raw
    .split(/[,#]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 24);
}

function parseNotesDoc(formData: FormData): Record<string, unknown> | null {
  const raw = String(formData.get("notes_doc") ?? "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function recordActivity(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  verb: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
) {
  await ctx.supabase.from("activities").insert({
    organization_id: ctx.org.id,
    actor_id: ctx.userId,
    verb,
    entity_type: "lead",
    entity_id: entityId,
    metadata,
  });
}

async function orgStageSlugs(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
): Promise<Set<string>> {
  const { data } = await ctx.supabase
    .from("lead_stages")
    .select("slug")
    .eq("organization_id", ctx.org.id);
  return new Set((data ?? []).map((row) => String(row.slug)));
}

async function defaultStageSlug(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
): Promise<string> {
  const { data } = await ctx.supabase
    .from("lead_stages")
    .select("slug")
    .eq("organization_id", ctx.org.id)
    .order("position", { ascending: true })
    .limit(1)
    .maybeSingle();
  return data?.slug ? String(data.slug) : "new";
}

async function lostStageSlugs(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
): Promise<Set<string>> {
  const { data } = await ctx.supabase
    .from("lead_stages")
    .select("slug")
    .eq("organization_id", ctx.org.id)
    .eq("system_key", "lost");
  const slugs = new Set((data ?? []).map((row) => String(row.slug)));
  if (slugs.size === 0) slugs.add("lost");
  return slugs;
}

async function activeMemberId(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  raw: string,
): Promise<string | null> {
  const id = raw.trim();
  if (!id) return null;
  const { data } = await ctx.supabase
    .from("organization_members")
    .select("user_id")
    .eq("organization_id", ctx.org.id)
    .eq("user_id", id)
    .eq("status", "active")
    .maybeSingle();
  return data ? String(data.user_id) : null;
}

function clean(formData: FormData, key: string, max = 500) {
  return String(formData.get(key) ?? "").trim().slice(0, max) || null;
}

async function resolveStageSlug(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  raw: string,
): Promise<string> {
  const slug = raw.trim();
  const known = await orgStageSlugs(ctx);
  if (slug && known.has(slug)) return slug;
  if (known.size === 0 && slug) return slug;
  return defaultStageSlug(ctx);
}

export async function createLeadAction(orgSlug: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };

  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "Lead name is required" };

  const currency = asCurrency(
    String(formData.get("currency") ?? ctx.org.defaultCurrency),
    ctx.org.defaultCurrency,
  );
  if (!ctx.org.features.multiCurrency && currency !== ctx.org.defaultCurrency) {
    return { error: `Enable multiple currencies in Studio settings to use ${currency}` };
  }
  const estimatedRaw = String(formData.get("estimated_value") ?? "").trim();
  let estimatedValueMinor: string | null = null;
  if (estimatedRaw) {
    try {
      estimatedValueMinor = parseMajorToMinor(estimatedRaw, currency).toString();
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Invalid estimate" };
    }
  }

  const stage = await resolveStageSlug(ctx, String(formData.get("stage") ?? ""));
  const notesDoc = parseNotesDoc(formData);
  const notesPlain = String(formData.get("notes") ?? "").trim() || null;
  const lost = (await lostStageSlugs(ctx)).has(stage);
  const lostReason = clean(formData, "lost_reason", 120);
  if (lost && !lostReason) return { error: "Pick why this lead was lost" };

  const ownerRaw = String(formData.get("owner_user_id") ?? "");
  const owner = ownerRaw === "none" ? null : ((await activeMemberId(ctx, ownerRaw)) ?? ctx.userId);

  let clientId: string | null = null;
  const clientRaw = clean(formData, "client_id", 64);
  if (clientRaw) {
    const { data: client } = await ctx.supabase
      .from("clients")
      .select("id")
      .eq("organization_id", ctx.org.id)
      .eq("id", clientRaw)
      .maybeSingle();
    clientId = client ? String(client.id) : null;
  }

  const { data, error } = await ctx.supabase
    .from("leads")
    .insert({
      organization_id: ctx.org.id,
      name,
      company: String(formData.get("company") ?? "").trim() || null,
      contact_name: String(formData.get("contact_name") ?? "").trim() || null,
      email: String(formData.get("email") ?? "").trim() || null,
      phone: String(formData.get("phone") ?? "").trim() || null,
      whatsapp: String(formData.get("whatsapp") ?? "").trim() || null,
      source: String(formData.get("source") ?? "").trim() || null,
      estimated_value_minor: estimatedValueMinor,
      currency,
      close_on: String(formData.get("close_on") ?? "").trim() || null,
      owner_user_id: owner,
      tags: parseTags(String(formData.get("tags") ?? "")),
      notes: notesPlain,
      notes_doc: notesDoc,
      stage,
      client_id: clientId,
      next_action: clean(formData, "next_action", 200),
      next_action_on: clean(formData, "next_action_on", 10),
      lost_reason: lost ? lostReason : null,
      lost_note: lost ? clean(formData, "lost_note", 1000) : null,
    })
    .select("id")
    .single();

  if (error || !data) return { error: error?.message ?? "Could not create lead" };

  await recordActivity(ctx, "created", data.id, { name, stage });
  await notifyMentions(ctx, {
    doc: notesDoc,
    where: `notes on the lead ${name}`,
    excerpt: notesPlain ?? "",
    href: `/${orgSlug}/crm?lead=${data.id}`,
    entity: { type: "lead", id: data.id as string },
  });
  const company = String(formData.get("company") ?? "").trim();
  await notifyOwners({
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    actorId: ctx.userId,
    category: "leads",
    title: (actor) => `${actor} added lead ${name}`,
    body: [company, String(formData.get("source") ?? "").trim()].filter(Boolean).join(" · ") ||
      "New lead in the pipeline.",
    href: `/${orgSlug}/crm?lead=${data.id}`,
    entity: { type: "lead", id: data.id as string },
    actionLabel: "Open lead",
  });
  if (owner && owner !== ctx.userId) {
    const actor = await userLabel(ctx.userId);
    await notify({
      recipients: [owner],
      organizationId: ctx.org.id,
      orgName: ctx.org.name,
      category: "leads",
      title: `${actor} gave you the lead ${name}`,
      body: "You own this lead now. Set the next step so it doesn’t go cold.",
      href: `/${orgSlug}/crm?lead=${data.id}`,
      actorId: ctx.userId,
      entity: { type: "lead", id: data.id as string },
      actionLabel: "Open lead",
      ownerCopy: false,
    });
  }
  revalidatePath(`/${orgSlug}/crm`);
  revalidatePath(`/${orgSlug}`);
  if (clientId) revalidatePath(`/${orgSlug}/clients/${clientId}`);
  return { id: data.id as string };
}

export async function updateLeadAction(
  orgSlug: string,
  leadId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };

  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "Lead name is required" };

  const currency = asCurrency(
    String(formData.get("currency") ?? ctx.org.defaultCurrency),
    ctx.org.defaultCurrency,
  );
  const estimatedRaw = String(formData.get("estimated_value") ?? "").trim();
  let estimatedValueMinor: string | null = null;
  if (estimatedRaw) {
    try {
      estimatedValueMinor = parseMajorToMinor(estimatedRaw, currency).toString();
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Invalid estimate" };
    }
  }

  const stage = await resolveStageSlug(ctx, String(formData.get("stage") ?? ""));
  const notesDoc = parseNotesDoc(formData);
  const lost = (await lostStageSlugs(ctx)).has(stage);
  const lostReason = clean(formData, "lost_reason", 120);
  if (lost && !lostReason) return { error: "Pick why this lead was lost" };
  const { data: before } = await ctx.supabase
    .from("leads")
    .select("notes_doc, currency")
    .eq("id", leadId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!ctx.org.features.multiCurrency && currency !== ctx.org.defaultCurrency && currency !== before?.currency) {
    return { error: "Enable multiple currencies in Studio settings to change this lead's currency" };
  }

  const { error } = await ctx.supabase
    .from("leads")
    .update({
      name,
      company: String(formData.get("company") ?? "").trim() || null,
      contact_name: String(formData.get("contact_name") ?? "").trim() || null,
      email: String(formData.get("email") ?? "").trim() || null,
      phone: String(formData.get("phone") ?? "").trim() || null,
      whatsapp: String(formData.get("whatsapp") ?? "").trim() || null,
      source: String(formData.get("source") ?? "").trim() || null,
      estimated_value_minor: estimatedValueMinor,
      currency,
      close_on: String(formData.get("close_on") ?? "").trim() || null,
      tags: parseTags(String(formData.get("tags") ?? "")),
      notes: String(formData.get("notes") ?? "").trim() || null,
      notes_doc: notesDoc,
      stage,
      ...(lost
        ? { lost_reason: lostReason, lost_note: clean(formData, "lost_note", 1000) }
        : {}),
    })
    .eq("id", leadId)
    .eq("organization_id", ctx.org.id);

  if (error) return { error: error.message };

  await recordActivity(ctx, "updated", leadId, { name, stage });
  await notifyMentions(ctx, {
    doc: notesDoc,
    previousDoc: before?.notes_doc,
    where: `notes on the lead ${name}`,
    excerpt: String(formData.get("notes") ?? ""),
    href: `/${orgSlug}/crm?lead=${leadId}`,
    entity: { type: "lead", id: leadId },
  });
  revalidatePath(`/${orgSlug}/crm`);
  return { ok: true as const };
}

export async function moveLeadStageAction(
  orgSlug: string,
  leadId: string,
  stage: string,
  orderedIds?: string[],
  outcome?: { lostReason?: string; lostNote?: string },
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };
  const resolved = await resolveStageSlug(ctx, stage);
  if (resolved !== stage.trim()) return { error: "Unknown stage" };

  const { data: lead } = await ctx.supabase
    .from("leads")
    .select("name, stage, owner_user_id")
    .eq("id", leadId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!lead) return { error: "Lead not found" };

  const toLost = lead.stage !== resolved && (await lostStageSlugs(ctx)).has(resolved);
  const lostReason = outcome?.lostReason?.trim().slice(0, 120) || null;
  if (toLost && !lostReason) return { error: "Pick why this lead was lost" };
  const lostFields = toLost
    ? { lost_reason: lostReason, lost_note: outcome?.lostNote?.trim().slice(0, 1000) || null }
    : {};

  const ids = orderedIds && orderedIds.length > 0 ? orderedIds : [leadId];
  const results = await Promise.all(
    ids.map((id, index) =>
      ctx.supabase
        .from("leads")
        .update({
          ...(orderedIds?.length ? { position: index } : {}),
          stage: resolved,
          ...(id === leadId ? lostFields : {}),
        })
        .eq("id", id)
        .eq("organization_id", ctx.org.id),
    ),
  );
  const failed = results.find((result) => result.error);
  if (failed?.error) return { error: failed.error.message };

  revalidatePath(`/${orgSlug}/crm`);
  revalidatePath(`/${orgSlug}`);

  after(async () => {
    await recordActivity(ctx, "stage_moved", leadId, { stage: resolved });
    if (lead.stage === resolved) return;
    const [{ data: stageRow }, actor] = await Promise.all([
      ctx.supabase
        .from("lead_stages")
        .select("name")
        .eq("organization_id", ctx.org.id)
        .eq("slug", resolved)
        .maybeSingle(),
      userLabel(ctx.userId),
    ]);
    await notify({
      recipients: [lead.owner_user_id as string | null],
      organizationId: ctx.org.id,
      orgName: ctx.org.name,
      category: "leads",
      title: `${actor} moved ${lead.name as string} to ${(stageRow?.name as string | undefined) ?? resolved}`,
      body: "A lead you own changed stage.",
      href: `/${orgSlug}/crm?lead=${leadId}`,
      actorId: ctx.userId,
      entity: { type: "lead", id: leadId },
      actionLabel: "Open lead",
      ownerCopy: {
        title: `${actor} moved ${lead.name as string} to ${(stageRow?.name as string | undefined) ?? resolved}`,
        body: "Lead stage changed in the pipeline.",
      },
    });
  });

  return { ok: true as const };
}

export async function createLeadStageAction(orgSlug: string, formData: FormData) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };

  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "Stage name is required" };

  const { data: existing } = await ctx.supabase
    .from("lead_stages")
    .select("slug, position, system_key")
    .eq("organization_id", ctx.org.id)
    .order("position", { ascending: true });

  const used = new Set((existing ?? []).map((row) => String(row.slug)));
  let slug = slugifyStageName(name);
  if (used.has(slug)) {
    let n = 2;
    while (used.has(`${slug}-${n}`)) n += 1;
    slug = `${slug}-${n}`;
  }

  const maxPos = (existing ?? []).reduce(
    (max, row) => Math.max(max, Number(row.position) || 0),
    -1,
  );
  const terminal = (existing ?? []).filter((row) => row.system_key != null);
  const insertAt =
    terminal.length > 0
      ? Math.min(...terminal.map((row) => Number(row.position) || 0))
      : maxPos + 1;

  if (terminal.length > 0) {
    for (const row of existing ?? []) {
      if (Number(row.position) >= insertAt) {
        await ctx.supabase
          .from("lead_stages")
          .update({ position: Number(row.position) + 1 })
          .eq("organization_id", ctx.org.id)
          .eq("slug", row.slug);
      }
    }
  }

  const { error } = await ctx.supabase.from("lead_stages").insert({
    organization_id: ctx.org.id,
    name,
    slug,
    position: insertAt,
    system_key: null,
  });
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/crm`);
  revalidatePath(`/${orgSlug}`);
  return { ok: true as const, slug };
}

export async function renameLeadStageAction(
  orgSlug: string,
  stageId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };

  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "Stage name is required" };

  const { error } = await ctx.supabase
    .from("lead_stages")
    .update({ name })
    .eq("id", stageId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/crm`);
  return { ok: true as const };
}

export async function reorderLeadStagesAction(orgSlug: string, orderedIds: string[]) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };
  if (orderedIds.length === 0) return { error: "Nothing to reorder" };

  for (const [index, id] of orderedIds.entries()) {
    const { error } = await ctx.supabase
      .from("lead_stages")
      .update({ position: index })
      .eq("id", id)
      .eq("organization_id", ctx.org.id);
    if (error) return { error: error.message };
  }

  revalidatePath(`/${orgSlug}/crm`);
  return { ok: true as const };
}

export async function deleteLeadStageAction(orgSlug: string, stageId: string) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };

  const { data: stage } = await ctx.supabase
    .from("lead_stages")
    .select("id, slug, system_key")
    .eq("id", stageId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!stage) return { error: "Stage not found" };
  if (stage.system_key) return { error: "Won and Lost stages can’t be removed" };

  const { data: stages } = await ctx.supabase
    .from("lead_stages")
    .select("id, slug, position")
    .eq("organization_id", ctx.org.id)
    .order("position", { ascending: true });
  const fallback = (stages ?? []).find((row) => row.id !== stageId);
  if (!fallback) return { error: "Keep at least one stage" };

  await ctx.supabase
    .from("leads")
    .update({ stage: fallback.slug })
    .eq("organization_id", ctx.org.id)
    .eq("stage", stage.slug);

  const { error } = await ctx.supabase
    .from("lead_stages")
    .delete()
    .eq("id", stageId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/crm`);
  revalidatePath(`/${orgSlug}`);
  return { ok: true as const };
}

export async function convertLeadToClientAction(
  orgSlug: string,
  leadId: string,
  formData?: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!ctx.org.modules.crm) return { error: "CRM is disabled for this studio" };

  const { data: lead, error: leadError } = await ctx.supabase
    .from("leads")
    .select(
      "id, name, company, contact_name, email, phone, whatsapp, currency, estimated_value_minor, notes, client_id",
    )
    .eq("id", leadId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();

  if (leadError || !lead) return { error: leadError?.message ?? "Lead not found" };
  const presetClientId = (lead.client_id as string | null) ?? null;

  const createProject =
    formData == null
      ? true
      : String(formData.get("create_project") ?? "") === "on" ||
        String(formData.get("create_project") ?? "") === "1";

  const clientName =
    (lead.company as string | null)?.trim() ||
    (lead.name as string).trim() ||
    "New client";
  const currency = asCurrency(String(lead.currency), ctx.org.defaultCurrency);
  const existingId =
    presetClientId ?? String(formData?.get("existing_client_id") ?? "").trim();

  let client: { id: string };
  if (presetClientId) {
    client = { id: presetClientId };
    if (!createProject) {
      return { error: "Lead already converted", clientId: presetClientId };
    }
  } else if (existingId) {
    const { data: existing } = await ctx.supabase
      .from("clients")
      .select("id")
      .eq("organization_id", ctx.org.id)
      .eq("id", existingId)
      .maybeSingle();
    if (!existing) return { error: "That client no longer exists" };
    client = { id: String(existing.id) };

    const email = (lead.email as string | null)?.trim().toLowerCase();
    let known = !email;
    if (email) {
      const { data: match } = await ctx.supabase
        .from("contacts")
        .select("id")
        .eq("organization_id", ctx.org.id)
        .eq("client_id", client.id)
        .ilike("email", email)
        .limit(1);
      known = (match ?? []).length > 0;
    }
    if (!known || (!email && (lead.contact_name || lead.phone))) {
      await ctx.supabase.from("contacts").insert({
        organization_id: ctx.org.id,
        client_id: client.id,
        name: lead.contact_name,
        email: lead.email,
        phone: lead.phone,
        whatsapp: lead.whatsapp,
        is_primary: false,
      });
    }
  } else {
    const { data: created, error: clientError } = await ctx.supabase
      .from("clients")
      .insert({
        organization_id: ctx.org.id,
        kind: lead.company ? "company" : "person",
        name: clientName,
        notes: lead.notes,
        currency,
        created_by: ctx.userId,
      })
      .select("id")
      .single();

    if (clientError || !created) {
      return { error: clientError?.message ?? "Could not create client" };
    }
    client = { id: String(created.id) };

    if (lead.contact_name || lead.email || lead.phone || lead.whatsapp) {
      await ctx.supabase.from("contacts").insert({
        organization_id: ctx.org.id,
        client_id: client.id,
        name: lead.contact_name,
        email: lead.email,
        phone: lead.phone,
        whatsapp: lead.whatsapp,
        is_primary: true,
      });
    }
  }

  let projectId: string | null = null;
  if (createProject) {
    const projectName =
      String(formData?.get("project_name") ?? "").trim() ||
      `${lead.name as string} engagement`;
    // Reading the row back in the insert fails projects_read: can_access_project can't see it yet.
    const newProjectId = crypto.randomUUID();
    const { error: projectError } = await ctx.supabase.from("projects").insert({
      id: newProjectId,
      organization_id: ctx.org.id,
      client_id: client.id,
      name: projectName,
      status: "planning",
      billing_mode: "milestones",
      default_fee_bps: 500,
      earn_on: "charge",
      contracted_amount_minor: lead.estimated_value_minor,
      scope: "Created from won lead",
      created_by: ctx.userId,
    });
    if (projectError) return { error: projectError.message };
    projectId = newProjectId;
    await ctx.supabase.from("project_members").upsert(
      {
        organization_id: ctx.org.id,
        project_id: projectId,
        user_id: ctx.userId,
        role: "lead",
      },
      { onConflict: "project_id,user_id" },
    );
  }

  const { data: wonStage } = await ctx.supabase
    .from("lead_stages")
    .select("slug")
    .eq("organization_id", ctx.org.id)
    .eq("system_key", "won")
    .maybeSingle();
  const wonSlug = wonStage?.slug ? String(wonStage.slug) : "won";

  const { error: updateError } = await ctx.supabase
    .from("leads")
    .update({ stage: wonSlug, client_id: client.id })
    .eq("id", leadId)
    .eq("organization_id", ctx.org.id);

  if (updateError) return { error: updateError.message };

  await ctx.supabase
    .from("documents")
    .update({ client_id: client.id })
    .eq("organization_id", ctx.org.id)
    .eq("lead_id", leadId)
    .is("client_id", null);
  if (projectId) {
    await ctx.supabase
      .from("documents")
      .update({ project_id: projectId })
      .eq("organization_id", ctx.org.id)
      .eq("lead_id", leadId)
      .is("project_id", null);
  }

  await recordActivity(ctx, "converted", leadId, {
    client_id: client.id,
    project_id: projectId,
  });
  revalidatePath(`/${orgSlug}/crm`);
  revalidatePath(`/${orgSlug}/clients`);
  revalidatePath(`/${orgSlug}/projects`);
  revalidatePath(`/${orgSlug}`);
  return { clientId: client.id as string, projectId };
}

export async function deleteLeadAction(orgSlug: string, leadId: string, confirmName: string) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!canDeleteModule(ctx, "crm")) {
    return { error: "You don’t have permission to delete leads" };
  }
  const { data: lead } = await ctx.supabase
    .from("leads")
    .select("id, name")
    .eq("id", leadId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!lead) return { error: "Lead not found" };
  if (confirmName.trim() !== String(lead.name).trim()) {
    return { error: "Lead name doesn’t match" };
  }

  const { error, count } = await ctx.supabase
    .from("leads")
    .delete({ count: "exact" })
    .eq("id", leadId)
    .eq("organization_id", ctx.org.id);
  if (error) return { error: error.message };
  if (!count) return { error: "You don’t have permission to delete this lead" };

  await ctx.supabase
    .from("files")
    .update({ deleted_at: new Date().toISOString() })
    .eq("organization_id", ctx.org.id)
    .eq("entity_type", "lead")
    .eq("entity_id", leadId);

  await notifyOwners({
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    actorId: ctx.userId,
    category: "leads",
    title: (actor) => `${actor} deleted lead ${lead.name as string}`,
    body: "The lead was permanently removed from the pipeline.",
    href: `/${orgSlug}/crm`,
    actionLabel: "Open pipeline",
  });

  revalidatePath(`/${orgSlug}/crm`);
  return { ok: true as const };
}
