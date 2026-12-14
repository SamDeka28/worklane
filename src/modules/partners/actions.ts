"use server";

import { revalidatePath } from "next/cache";
import { requireModuleWrite, requireWritableOrg } from "@/modules/identity/org";
import { canDeleteModule } from "@/modules/identity/permissions";
import { notify, notifyOwners, userLabel } from "@/modules/notifications/service";
import {
  backfillProjectChargeEarnings,
  backfillProjectReceiptEarnings,
} from "@/modules/partners/allocate";
import {
  assertShareSum,
  compilePoolRemainderDistribution,
} from "@/modules/partners/ledger";
import type { PartnerKind } from "@/modules/partners/types";
import { asIsoCurrency, formatMoney, netFromGross, parseMajorToMinor, type IsoCurrency } from "@/shared/money";
import { createPartnerRecord, isWriteError } from "@/modules/records/mutate";

function asKind(value: string): PartnerKind {
  if (value === "originator" || value === "referral") return value;
  return "participant";
}

function asCurrency(value: string, fallback: IsoCurrency): IsoCurrency {
  return asIsoCurrency(value, fallback);
}

async function loadClientCurrencyForPartner(
  ctx: Awaited<ReturnType<typeof requireWritableOrg>>,
  clientId: string,
): Promise<IsoCurrency | null> {
  const { data } = await ctx.supabase
    .from("clients")
    .select("currency")
    .eq("id", clientId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!data) return null;
  return asCurrency(data.currency as string, ctx.org.defaultCurrency);
}

export async function createPartnerAction(orgSlug: string, formData: FormData) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const kind = asKind(String(formData.get("kind") ?? "participant"));
  const notes = String(formData.get("notes") ?? "").trim() || null;
  let notesDoc: unknown = null;
  const notesDocRaw = String(formData.get("notes_doc") ?? "").trim();
  if (notesDocRaw) {
    try {
      notesDoc = JSON.parse(notesDocRaw);
    } catch {
      return { error: "Invalid notes document" };
    }
  }
  const created = await createPartnerRecord(ctx, { name, email, kind, notes, notesDoc });
  if (isWriteError(created)) return { error: created.error };
  await notifyOwners({
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    actorId: ctx.userId,
    category: "partners",
    title: (actor) => `${actor} added partner ${name}`,
    body: `${kind.charAt(0).toUpperCase()}${kind.slice(1)} · ${email}`,
    href: `/${orgSlug}/partners`,
    entity: { type: "partner", id: created.id as string },
    actionLabel: "View partners",
  });

  const { inviteOrgMemberAction } = await import("@/modules/team/actions");
  const inviteData = new FormData();
  inviteData.set("email", email);
  inviteData.set("role", "partner");
  inviteData.set("partner_id", created.id as string);
  inviteData.set("display_name", name);
  const invite = await inviteOrgMemberAction(orgSlug, inviteData);
  if ("error" in invite) {
    revalidatePath(`/${orgSlug}/partners`);
    return {
      id: created.id as string,
      warning: `Partner saved, but invite failed: ${invite.error}`,
    };
  }

  revalidatePath(`/${orgSlug}/partners`);
  revalidatePath(`/${orgSlug}/team`);
  return {
    id: created.id as string,
    emailed: invite.emailed,
    acceptUrl: invite.acceptUrl,
    alreadyMember: invite.alreadyMember,
  };
}

export async function updatePartnerAction(orgSlug: string, partnerId: string, formData: FormData) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  const name = String(formData.get("name") ?? "").trim();
  const emailRaw = String(formData.get("email") ?? "").trim().toLowerCase();
  const email = emailRaw || null;
  const kind = asKind(String(formData.get("kind") ?? "participant"));
  const notes = String(formData.get("notes") ?? "").trim() || null;
  const active = String(formData.get("active") ?? "true") !== "false";
  if (!name) return { error: "Partner name is required" };
  if (email && !email.includes("@")) return { error: "Enter a valid email" };

  const { error } = await ctx.supabase
    .from("partners")
    .update({ name, email, kind, notes, active })
    .eq("id", partnerId)
    .eq("organization_id", ctx.org.id);
  if (error) {
    if (error.message.includes("partners_org_email_uidx")) {
      return { error: "A partner with that email already exists" };
    }
    return { error: error.message };
  }

  revalidatePath(`/${orgSlug}/partners`);
  return { ok: true as const };
}

/** Send (or re-send) a login invite for an existing partner profile. */
export async function invitePartnerLoginAction(orgSlug: string, partnerId: string) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  if (ctx.role !== "owner" && ctx.role !== "admin") {
    return { error: "Only owners and admins can invite partners" };
  }

  const { data: partner, error } = await ctx.supabase
    .from("partners")
    .select("id, name, email, user_id")
    .eq("id", partnerId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (error) return { error: error.message };
  if (!partner) return { error: "Partner not found" };
  if (partner.user_id) return { error: "This partner already has a login" };

  const email = String(partner.email ?? "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return { error: "Add an email on the partner before inviting" };
  }

  const { inviteOrgMemberAction } = await import("@/modules/team/actions");
  const inviteData = new FormData();
  inviteData.set("email", email);
  inviteData.set("role", "partner");
  inviteData.set("partner_id", partner.id as string);
  inviteData.set("display_name", String(partner.name ?? ""));
  const invite = await inviteOrgMemberAction(orgSlug, inviteData);
  if ("error" in invite) return { error: invite.error };

  revalidatePath(`/${orgSlug}/partners`);
  revalidatePath(`/${orgSlug}/team`);
  return {
    ok: true as const,
    emailed: invite.emailed,
    acceptUrl: invite.acceptUrl,
    alreadyMember: invite.alreadyMember,
  };
}

export async function setProjectDistributionAction(
  orgSlug: string,
  projectId: string,
  formData: FormData,
) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  const label = String(formData.get("label") ?? "").trim() || null;
  const effectiveOn =
    String(formData.get("effective_on") ?? "") || new Date().toISOString().slice(0, 10);
  const chargeId = String(formData.get("charge_id") ?? "").trim() || null;

  const { data: project } = await ctx.supabase
    .from("projects")
    .select("id, contracted_amount_minor, client_id, default_fee_bps, billing_mode, earn_on")
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!project) return { error: "Project not found" };

  const currency = await loadClientCurrencyForPartner(ctx, project.client_id as string);
  if (!currency) return { error: "Client not found" };

  const { data: milestoneRows } = await ctx.supabase
    .from("milestones")
    .select("amount_minor, status")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId);

  let milestoneTotal = BigInt(0);
  for (const row of milestoneRows ?? []) {
    if (row.status === "cancelled" || row.amount_minor == null) continue;
    milestoneTotal += BigInt(row.amount_minor);
  }
  const contracted =
    project.contracted_amount_minor == null
      ? BigInt(0)
      : BigInt(project.contracted_amount_minor);
  let grossMinor = milestoneTotal > BigInt(0) ? milestoneTotal : contracted;
  if (grossMinor <= BigInt(0)) {
    const { data: chargeRows } = await ctx.supabase
      .from("charges")
      .select("gross_minor")
      .eq("organization_id", ctx.org.id)
      .eq("project_id", projectId)
      .neq("status", "void");
    for (const row of chargeRows ?? []) grossMinor += BigInt(row.gross_minor ?? 0);
  }
  if (grossMinor <= BigInt(0)) {
    return {
      error:
        project.billing_mode === "hourly"
          ? "Log some hours first: the split is set against what's been billed so far"
          : "Add milestone prices (or a contracted total) before setting a split",
    };
  }
  const feeBps = Number(project.default_fee_bps ?? 0);
  const projectTotalMinor = netFromGross(grossMinor, Number.isFinite(feeBps) ? feeBps : 0);

  const poolRaw = String(formData.get("pool_amount") ?? "").trim();
  let poolAmountMinor: bigint;
  try {
    poolAmountMinor =
      project.billing_mode === "hourly" ? projectTotalMinor : parseMajorToMinor(poolRaw, currency);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Enter a valid pool amount" };
  }

  const partnerIds = formData.getAll("partner_id").map(String);
  const roles = formData.getAll("role").map(String);
  const shareRaws = formData.getAll("share_pct").map(String);

  const poolLines: { partnerId: string; poolShareBps: number }[] = [];
  const remainderPartnerIds: string[] = [];

  for (let index = 0; index < partnerIds.length; index += 1) {
    const partnerId = partnerIds[index];
    if (!partnerId) continue;
    const role = roles[index] === "remainder" ? "remainder" : "pool";
    if (role === "remainder") {
      remainderPartnerIds.push(partnerId);
      continue;
    }
    const pct = Number(shareRaws[index] ?? 0);
    if (!Number.isFinite(pct) || pct <= 0) continue;
    poolLines.push({ partnerId, poolShareBps: Math.round(pct * 100) });
  }

  const { data: assigned, error: assignedError } = await ctx.supabase
    .from("project_partners")
    .select("partner_id")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId);
  if (assignedError) return { error: assignedError.message };

  const allowed = new Set((assigned ?? []).map((row) => row.partner_id as string));
  if (allowed.size === 0) {
    return { error: "Add partners to this project before setting a split" };
  }
  const allIds = [...poolLines.map((line) => line.partnerId), ...remainderPartnerIds];
  if (allIds.some((id) => !allowed.has(id))) {
    return { error: "Split can only include partners assigned to this project" };
  }
  if (new Set(allIds).size !== allIds.length) {
    return { error: "Each partner can appear only once in the split" };
  }

  let compiled;
  try {
    compiled = compilePoolRemainderDistribution({
      projectTotalMinor,
      poolAmountMinor,
      poolLines,
      remainderPartnerIds,
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Invalid split" };
  }

  try {
    assertShareSum(compiled);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Invalid shares" };
  }

  const { data: version, error } = await ctx.supabase
    .from("distribution_versions")
    .insert({
      organization_id: ctx.org.id,
      project_id: projectId,
      charge_id: chargeId,
      label,
      effective_on: effectiveOn,
      pool_amount_minor: poolAmountMinor.toString(),
      created_by: ctx.userId,
    })
    .select("id")
    .single();
  if (error || !version) return { error: error?.message ?? "Could not save split" };

  const { error: linesError } = await ctx.supabase.from("distribution_lines").insert(
    compiled.map((line) => ({
      organization_id: ctx.org.id,
      version_id: version.id,
      partner_id: line.partnerId,
      share_bps: line.shareBps,
      role: line.role,
      pool_share_bps: line.poolShareBps,
    })),
  );
  if (linesError) return { error: linesError.message };

  let backfillError: string | null = null;
  if (project.earn_on === "receipt" || project.earn_on === "charge") {
    try {
      if (project.earn_on === "receipt") {
        await backfillProjectReceiptEarnings(ctx, projectId, chargeId);
      } else {
        await backfillProjectChargeEarnings(ctx, projectId, chargeId);
      }
    } catch (backfillFailure) {
      backfillError = backfillFailure instanceof Error
        ? backfillFailure.message
        : "Could not post partner earnings for existing charges or receipts";
    }
  }

  await ctx.supabase.from("activities").insert({
    organization_id: ctx.org.id,
    actor_id: ctx.userId,
    verb: "updated",
    entity_type: "project",
    entity_id: projectId,
    metadata: {
      distribution_version_id: version.id,
      charge_id: chargeId,
      pool_amount_minor: poolAmountMinor.toString(),
    },
  });

  revalidatePath(`/${orgSlug}/partners`);
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/finance`);
  if (backfillError) {
    return { error: `Split saved, but existing receipt earnings were not fully posted: ${backfillError}` };
  }
  return { id: version.id as string };
}

export async function addProjectPartnersAction(
  orgSlug: string,
  projectId: string,
  formData: FormData,
) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  const partnerIds = [
    ...new Set(formData.getAll("partner_id").map(String).filter(Boolean)),
  ];
  if (partnerIds.length === 0) return { error: "Choose at least one partner" };

  const { data: project } = await ctx.supabase
    .from("projects")
    .select("id")
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!project) return { error: "Project not found" };

  const { data: partners, error: partnersError } = await ctx.supabase
    .from("partners")
    .select("id")
    .eq("organization_id", ctx.org.id)
    .in("id", partnerIds);
  if (partnersError) return { error: partnersError.message };
  if ((partners ?? []).length !== partnerIds.length) {
    return { error: "One or more partners were not found" };
  }

  const { error } = await ctx.supabase.from("project_partners").upsert(
    partnerIds.map((partnerId) => ({
      organization_id: ctx.org.id,
      project_id: projectId,
      partner_id: partnerId,
    })),
    { onConflict: "project_id,partner_id", ignoreDuplicates: true },
  );
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/partners`);
  return { ok: true as const };
}

/** Add the signed-in studio member as a partner, creating their linked record if needed. */
export async function addSelfAsProjectPartnerAction(
  orgSlug: string,
  projectId: string,
) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  const { data: project } = await ctx.supabase
    .from("projects")
    .select("id")
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!project) return { error: "Project not found" };

  let { data: partner } = await ctx.supabase
    .from("partners")
    .select("id, active")
    .eq("organization_id", ctx.org.id)
    .eq("user_id", ctx.userId)
    .maybeSingle();
  if (!partner && ctx.user.email) {
    const { data: emailMatch } = await ctx.supabase
      .from("partners")
      .select("id, active")
      .eq("organization_id", ctx.org.id)
      .ilike("email", ctx.user.email)
      .maybeSingle();
    if (emailMatch) {
      const { error } = await ctx.supabase
        .from("partners")
        .update({ user_id: ctx.userId })
        .eq("id", emailMatch.id)
        .eq("organization_id", ctx.org.id);
      if (error) return { error: error.message };
      partner = emailMatch;
    }
  }
  if (partner && !partner.active) {
    return { error: "Your partner record is inactive. Activate it under Partners first." };
  }
  if (!partner) {
    const name = ctx.user.displayName?.trim() || ctx.user.email?.split("@")[0] || "You";
    const { data, error } = await ctx.supabase
      .from("partners")
      .insert({
        organization_id: ctx.org.id,
        name,
        email: ctx.user.email,
        user_id: ctx.userId,
        kind: "participant",
        active: true,
      })
      .select("id, active")
      .single();
    if (error || !data) return { error: error?.message ?? "Could not create your partner record" };
    partner = data;
  }

  const { error } = await ctx.supabase.from("project_partners").upsert(
    {
      organization_id: ctx.org.id,
      project_id: projectId,
      partner_id: partner.id,
    },
    { onConflict: "project_id,partner_id", ignoreDuplicates: true },
  );
  if (error) return { error: error.message };
  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/partners`);
  return { ok: true as const };
}

export async function removeProjectPartnerAction(
  orgSlug: string,
  projectId: string,
  partnerId: string,
) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  const { error } = await ctx.supabase
    .from("project_partners")
    .delete()
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId)
    .eq("partner_id", partnerId);
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  revalidatePath(`/${orgSlug}/partners`);
  return { ok: true as const };
}

export async function addProjectMembersAction(
  orgSlug: string,
  projectId: string,
  formData: FormData,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const userIds = [...new Set(formData.getAll("user_id").map(String).filter(Boolean))];
  const role = String(formData.get("role") ?? "member") === "lead" ? "lead" : "member";
  if (userIds.length === 0) return { error: "Choose at least one teammate" };

  const { data: project } = await ctx.supabase
    .from("projects")
    .select("id, name")
    .eq("id", projectId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!project) return { error: "Project not found" };

  const { data: existing } = await ctx.supabase
    .from("project_members")
    .select("user_id")
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId)
    .in("user_id", userIds);
  const alreadyMembers = new Set(
    (existing ?? []).map((row) => row.user_id as string),
  );

  const { data: members, error: membersError } = await ctx.supabase
    .from("organization_members")
    .select("user_id")
    .eq("organization_id", ctx.org.id)
    .eq("status", "active")
    .in("user_id", userIds)
    .in("role", ["owner", "admin", "member"]);
  if (membersError) return { error: membersError.message };
  if ((members ?? []).length !== userIds.length) {
    return { error: "Only active studio members can be added to a project" };
  }

  const { error } = await ctx.supabase.from("project_members").upsert(
    userIds.map((userId) => ({
      organization_id: ctx.org.id,
      project_id: projectId,
      user_id: userId,
      role,
    })),
    { onConflict: "project_id,user_id" },
  );
  if (error) return { error: error.message };

  const added = userIds.filter((id) => !alreadyMembers.has(id));
  const [actor, ...addedNames] = await Promise.all([
    userLabel(ctx.userId),
    ...added.map((id) => userLabel(id)),
  ]);
  await notify({
    recipients: added,
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    category: "projects",
    title: `${actor} added you to ${project.name as string}`,
    body:
      role === "lead"
        ? "You're the project lead."
        : "You can now see this project's board and tasks.",
    href: `/${orgSlug}/projects/${projectId}`,
    actorId: ctx.userId,
    entity: { type: "project", id: projectId },
    actionLabel: "Open project",
    ownerCopy:
      added.length > 0
        ? {
            title: `${actor} added ${
              addedNames.length <= 2
                ? addedNames.join(" and ")
                : `${addedNames.slice(0, 2).join(", ")} and ${addedNames.length - 2} more`
            } to ${project.name as string}`,
            body: role === "lead" ? "Added as project lead." : "Added as project members.",
          }
        : false,
  });

  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  return { ok: true as const };
}

export async function removeProjectMemberAction(
  orgSlug: string,
  projectId: string,
  userId: string,
) {
  const ctx = await requireWritableOrg(orgSlug);
  const { error } = await ctx.supabase
    .from("project_members")
    .delete()
    .eq("organization_id", ctx.org.id)
    .eq("project_id", projectId)
    .eq("user_id", userId);
  if (error) return { error: error.message };

  revalidatePath(`/${orgSlug}/projects/${projectId}`);
  return { ok: true as const };
}

export async function recordPartnerSettlementForContext(
  ctx: Awaited<ReturnType<typeof requireModuleWrite>>,
  input: { partnerId: string; amount: string; method?: string; settledOn?: string; memo?: string; currency?: string },
) {
  const orgSlug = ctx.org.slug;
  const partnerId = input.partnerId;
  const method = input.method || "other";
  const settledOn = input.settledOn || new Date().toISOString().slice(0, 10);
  const memo = input.memo?.trim() || null;
  const currency = asCurrency(input.currency || ctx.org.defaultCurrency, ctx.org.defaultCurrency);
  if (!partnerId) return { error: "Choose a partner" };
  if (!["upwork", "bank", "stripe", "other"].includes(method)) return { error: "Unknown method" };
  let amountMinor: bigint;
  try {
    amountMinor = parseMajorToMinor(input.amount, currency);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Enter a valid amount" };
  }
  if (amountMinor <= BigInt(0)) return { error: "Amount must be greater than zero" };

  const { data: partner, error: partnerError } = await ctx.supabase
    .from("partners")
    .select("id, name, user_id")
    .eq("id", partnerId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (partnerError || !partner) return { error: "Choose a partner in this studio" };

  const { data, error } = await ctx.supabase.rpc("post_partner_settlement", {
    p_org_id: ctx.org.id,
    p_partner_id: partnerId,
    p_amount_minor: amountMinor.toString(),
    p_currency: currency,
    p_settled_on: settledOn,
    p_method: method,
    p_memo: memo,
  });
  if (error) {
    if (error.code === "23514" && error.details) {
      const availableMinor = BigInt(error.details);
      return {
        error: availableMinor > BigInt(0)
          ? `The available ${currency} balance is ${formatMoney({ amountMinor: availableMinor, currency })}.`
          : `There is no ${currency} balance available to settle for this partner.`,
      };
    }
    return { error: error.message || "Could not record settlement" };
  }
  const posted = (Array.isArray(data) ? data[0] : data) as { settlement_id?: string } | null;
  const settlementId = posted?.settlement_id;
  if (!settlementId) return { error: "Could not confirm the settlement was recorded" };
  await ctx.supabase.from("activities").insert({
    organization_id: ctx.org.id,
    actor_id: ctx.userId,
    verb: "settled",
    entity_type: "partner",
    entity_id: partnerId,
    metadata: { settlement_id: settlementId, amount_minor: amountMinor.toString(), currency },
  });
  await notify({
    recipients: [partner?.user_id as string | null],
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    category: "partners",
    title: `Payout recorded: ${formatMoney({ amountMinor, currency })}`,
    body: `${ctx.org.name} recorded a settlement on ${settledOn}${memo ? ` · ${memo}` : ""}.`,
    href: `/${orgSlug}/partners`,
    actorId: ctx.userId,
    entity: { type: "partner_settlement", id: settlementId },
    actionLabel: "View balance",
    ownerCopy: {
      title: `Payout recorded for ${(partner?.name as string | undefined) ?? "a partner"}: ${formatMoney({ amountMinor, currency })}`,
      body: `Settled on ${settledOn}${memo ? ` · ${memo}` : ""}.`,
    },
  });
  revalidatePath(`/${orgSlug}/partners`);
  revalidatePath(`/${orgSlug}/finance`);
  return { id: settlementId, settled: true as const };
}

export async function voidPartnerSettlementForContext(
  ctx: Awaited<ReturnType<typeof requireModuleWrite>>,
  settlementId: string,
) {
  const { error } = await ctx.supabase
    .from("partner_settlements")
    .update({ status: "void" })
    .eq("id", settlementId)
    .eq("organization_id", ctx.org.id)
    .eq("status", "posted");
  if (error) return { error: error.message };
  return { ok: true as const, voided: true as const };
}

export async function recordPartnerSettlementAction(orgSlug: string, formData: FormData) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  return recordPartnerSettlementForContext(ctx, {
    partnerId: String(formData.get("partner_id") ?? ""),
    amount: String(formData.get("amount") ?? ""),
    method: String(formData.get("method") ?? "other"),
    settledOn: String(formData.get("settled_on") ?? "") || undefined,
    memo: String(formData.get("memo") ?? ""),
    currency: String(formData.get("currency") ?? ""),
  });
}

export async function voidPartnerSettlementAction(orgSlug: string, settlementId: string) {
  const ctx = await requireModuleWrite(orgSlug, "partners");
  const result = await voidPartnerSettlementForContext(ctx, settlementId);
  if (!("error" in result)) revalidatePath(`/${orgSlug}/partners`);
  return result;
}

export async function deletePartnerAction(
  orgSlug: string,
  partnerId: string,
  confirmName: string,
) {
  const ctx = await requireWritableOrg(orgSlug);
  if (!canDeleteModule(ctx, "partners")) {
    return { error: "You don’t have permission to delete partners" };
  }
  const { data: partner } = await ctx.supabase
    .from("partners")
    .select("id, name")
    .eq("id", partnerId)
    .eq("organization_id", ctx.org.id)
    .maybeSingle();
  if (!partner) return { error: "Partner not found" };
  if (confirmName.trim() !== String(partner.name).trim()) {
    return { error: "Partner name doesn’t match" };
  }

  const linked = await Promise.all(
    (
      [
        ["distribution_lines", "project split"],
        ["partner_allocations", "earning"],
        ["partner_settlements", "settlement"],
      ] as const
    ).map(async ([table, noun]) => {
      const { count } = await ctx.supabase
        .from(table)
        .select("id", { count: "exact", head: true })
        .eq("partner_id", partnerId);
      return count ? `${count} ${noun}${count === 1 ? "" : "s"}` : null;
    }),
  );
  const blockers = linked.filter(Boolean);
  if (blockers.length > 0) {
    return {
      error: `${partner.name} has ${blockers.join(", ")} on record. Set them to Inactive instead to keep the history.`,
    };
  }

  const { error, count } = await ctx.supabase
    .from("partners")
    .delete({ count: "exact" })
    .eq("id", partnerId)
    .eq("organization_id", ctx.org.id);
  if (error) {
    if (error.code === "23503") {
      return { error: "This partner has earnings history, so it can’t be deleted. Set them to Inactive instead." };
    }
    return { error: error.message };
  }
  if (!count) return { error: "You don’t have permission to delete this partner" };

  await notifyOwners({
    organizationId: ctx.org.id,
    orgName: ctx.org.name,
    actorId: ctx.userId,
    category: "partners",
    title: (actor) => `${actor} deleted partner ${partner.name as string}`,
    body: "The partner profile was permanently removed.",
    href: `/${orgSlug}/partners`,
    actionLabel: "View partners",
  });

  revalidatePath(`/${orgSlug}/partners`);
  revalidatePath(`/${orgSlug}/finance`);
  return { ok: true as const };
}
