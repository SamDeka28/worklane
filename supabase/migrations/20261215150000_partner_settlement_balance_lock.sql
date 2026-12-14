-- Post a partner settlement under a per-partner row lock. This keeps two
-- concurrent settlement requests from both consuming the same payable balance.
create or replace function public.post_partner_settlement(
  p_org_id uuid,
  p_partner_id uuid,
  p_amount_minor bigint,
  p_currency text,
  p_settled_on date,
  p_method text,
  p_memo text
)
returns table (settlement_id uuid, available_minor bigint)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_earned_minor bigint;
  v_settled_minor bigint;
  v_available_minor bigint;
begin
  if p_amount_minor is null or p_amount_minor <= 0 then
    raise exception 'Settlement amount must be greater than zero' using errcode = '22023';
  end if;

  perform 1
  from public.partners
  where id = p_partner_id
    and organization_id = p_org_id
  for update;
  if not found then
    raise exception 'Partner not found in this studio' using errcode = 'P0002';
  end if;

  select coalesce(sum(earned_minor), 0)::bigint
    into v_earned_minor
  from public.partner_allocations
  where organization_id = p_org_id
    and partner_id = p_partner_id
    and currency = p_currency
    and status = 'posted';

  select coalesce(sum(amount_minor), 0)::bigint
    into v_settled_minor
  from public.partner_settlements
  where organization_id = p_org_id
    and partner_id = p_partner_id
    and currency = p_currency
    and status = 'posted';

  v_available_minor := v_earned_minor - v_settled_minor;
  if p_amount_minor > v_available_minor then
    raise exception 'Settlement exceeds available balance'
      using errcode = '23514', detail = v_available_minor::text;
  end if;

  return query
  insert into public.partner_settlements (
    organization_id,
    partner_id,
    amount_minor,
    currency,
    settled_on,
    method,
    memo,
    status,
    created_by
  ) values (
    p_org_id,
    p_partner_id,
    p_amount_minor,
    p_currency,
    p_settled_on,
    p_method,
    nullif(btrim(p_memo), ''),
    'posted',
    auth.uid()
  ) returning id, v_available_minor;
end;
$$;

revoke all on function public.post_partner_settlement(uuid, uuid, bigint, text, date, text, text) from public;
revoke all on function public.post_partner_settlement(uuid, uuid, bigint, text, date, text, text) from anon;
grant execute on function public.post_partner_settlement(uuid, uuid, bigint, text, date, text, text) to authenticated;
