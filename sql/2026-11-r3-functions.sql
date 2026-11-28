-- The bakery's new database functions, before the safe rules (Rivo, Phase R3.3 of "Fix · the bakery's database lets
-- anyone change it", written 2026-11-24; plan: ~/Rivo Lessons/Work/2026-10-08 Database hosting/plan.md).
--
-- Why first: R3's pages call these (who's asking, drivers' codes for the admin, a website order and its read-back,
-- a phone's push sign-up, your profile), so they must exist before those pages go live, and the pages run a week on
-- today's open rules before the rules close (decision 7). Adding them closes nothing and opens nothing: no table's
-- grants, rules or triggers change, and each function checks its caller itself.
--
-- Each function is copied word for word from sql/2026-10-safe-rules.sql (sections 1 and 5), with the same owner and
-- the same EXECUTE grants that file ends with, so installing the safe rules later changes nothing here.
-- Install with `pipeline/dbrules.py functions cecilia --yes` (it checks that no table, rule or trigger changed).
-- Safe to run twice. After this, the way back (sql/2026-10-open-rules-undo.sql) must be remade from a fresh copy
-- before `dbrules.py install` (its fingerprint covers functions): R5.1.

begin;
set local lock_timeout = '10s';
set local search_path = '';

create or replace function public.rules_claims() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

-- A driver's pass: signed with the stack's key by /api/driver-sign-in, issuer 'cecilia-driver-pass', role
-- 'authenticated', claim driver_id. Clerk's tokens can't carry that issuer. A pass stops working the moment the
-- driver is made inactive.
create or replace function public.my_driver_id() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare c jsonb := public.rules_claims(); d uuid;
begin
  if c ->> 'role' is distinct from 'authenticated' or c ->> 'iss' is distinct from 'cecilia-driver-pass'
     or coalesce(c ->> 'driver_id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return null;
  end if;
  select x.id into d from public.drivers x where x.id = (c ->> 'driver_id')::uuid and x.is_active;
  return d;
end $$;

-- A Clerk user's id (user_…), or null.
create or replace function public.my_clerk_id() returns text
language sql stable set search_path = '' as $$
  select case when c ->> 'role' = 'authenticated' and c ->> 'iss' is distinct from 'cecilia-driver-pass'
              and coalesce(c ->> 'sub', '') like 'user\_%' then c ->> 'sub' end
  from (select public.rules_claims() c) x
$$;

-- A Clerk user's email, lower case (the template's {{user.primary_email_address}}), or null.
create or replace function public.my_email() returns text
language sql stable set search_path = '' as $$
  select case when public.my_clerk_id() is not null then nullif(lower(trim(public.rules_claims() ->> 'email')), '') end
$$;

create or replace function public.my_role() returns text
language plpgsql stable security definer set search_path = '' as $$
declare c jsonb := public.rules_claims(); r text;
begin
  if c ->> 'role' = 'service_role' then return 'server'; end if;
  if c ->> 'role' is distinct from 'authenticated' then return 'anon'; end if;
  if c ->> 'iss' = 'cecilia-driver-pass' then
    return case when public.my_driver_id() is not null then 'driver' else 'anon' end;
  end if;
  if public.my_clerk_id() is not null then
    select p.role into r from public.profiles p where p.clerk_user_id = public.my_clerk_id();
    return case when r in ('admin', 'staff') then r else 'customer' end;
  end if;
  return 'anon';
end $$;

-- The approved wholesale account of the signed-in person: by its Clerk id, or by the token's email until linked.
create or replace function public.my_wholesale_account() returns uuid
language sql stable security definer set search_path = '' as $$
  select w.id from public.wholesale_accounts w
  where w.status = 'approved' and public.my_clerk_id() is not null
    and (w.clerk_user_id = public.my_clerk_id() or (w.clerk_user_id is null and lower(w.email) = public.my_email()))
  order by (w.clerk_user_id = public.my_clerk_id()) desc nulls last
  limit 1
$$;

-- Drivers' codes, for the admin's eye button and search by code (all drivers, or one).
create or replace function public.driver_codes(p_driver_id uuid default null)
returns table (driver_id uuid, code text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role() <> 'admin' then
    raise exception 'drivers'' codes are for the admin' using errcode = '42501';
  end if;
  return query select d.id, d.code from public.drivers d where p_driver_id is null or d.id = p_driver_id order by d.name;
end $$;

-- A website order from the cart: only these fields, the rest fixed; signed in, it's tied to the token's Clerk id.
create or replace function public.place_website_order(p_order jsonb) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare v_items jsonb := p_order -> 'items'; v_total numeric; v_id uuid;
begin
  if jsonb_typeof(v_items) is distinct from 'array' or jsonb_array_length(v_items) not between 1 and 100 then
    raise exception 'an order has 1 to 100 items' using errcode = '22023';
  end if;
  if coalesce(trim(p_order ->> 'customer_name'), '') = '' then
    raise exception 'an order needs a name' using errcode = '22023';
  end if;
  begin
    v_total := round((p_order ->> 'total_amount')::numeric, 2);
  exception when others then
    raise exception 'the total isn''t a number' using errcode = '22023';
  end;
  if v_total is null or v_total < 0 or v_total > 10000 then
    raise exception 'the total is out of range' using errcode = '22023';
  end if;
  insert into public.orders (clerk_user_id, customer_name, customer_phone, customer_email, role, status, delivery_status,
                             payment_method, payment_status, items, total_amount, note, source)
  values (public.my_clerk_id(), left(trim(p_order ->> 'customer_name'), 200), left(p_order ->> 'customer_phone', 40),
          coalesce(public.my_email(), left(lower(trim(p_order ->> 'customer_email')), 200)), 'customer', 'active', 'pending',
          'at_pickup', 'pending', v_items, v_total, left(p_order ->> 'note', 1000), 'website')
  returning id into v_id;
  return v_id;
end $$;

-- One website order by its id (a uuid nobody can guess), for the order confirmation page. No email or phone.
create or replace function public.website_order(p_id uuid) returns json
language sql stable security definer set search_path = '' as $$
  select json_build_object('id', o.id, 'created_at', o.created_at, 'status', o.status, 'delivery_status', o.delivery_status,
                           'estimated_pickup_at', o.estimated_pickup_at, 'items', o.items, 'total_amount', o.total_amount,
                           'payment_method', o.payment_method, 'payment_status', o.payment_status, 'note', o.note,
                           'customer_name', o.customer_name, 'source', o.source)
  from public.orders o where o.id = p_id and o.source = 'website'
$$;

-- A phone's push sign-up: an admin, staff or customer phone under its own Clerk id; a driver's under its own driver.
create or replace function public.push_caller_ok(p_user_type text, p_user_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select case p_user_type
    when 'admin' then public.my_role() = 'admin' and p_user_id = public.my_clerk_id()
    when 'staff' then public.my_role() in ('staff', 'admin') and p_user_id = public.my_clerk_id()
    when 'customer' then p_user_id = public.my_clerk_id()
    when 'driver' then p_user_id = public.my_driver_id()::text
    else false end
$$;

create or replace function public.save_push_subscription(p_user_type text, p_user_id text, p_endpoint text,
                                                         p_p256dh text, p_auth text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not coalesce(public.push_caller_ok(p_user_type, p_user_id), false) then
    raise exception 'that phone sign-up isn''t yours to save' using errcode = '42501';
  end if;
  if coalesce(p_endpoint, '') !~ '^https://' or length(p_endpoint) > 1000 or coalesce(p_p256dh, '') = ''
     or coalesce(p_auth, '') = '' or length(p_p256dh) > 200 or length(p_auth) > 100 then
    raise exception 'not a push sign-up' using errcode = '22023';
  end if;
  insert into public.push_subscriptions (user_type, user_id, endpoint, p256dh, auth)
  values (p_user_type, p_user_id, p_endpoint, p_p256dh, p_auth)
  on conflict (user_type, user_id, endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth;
end $$;

create or replace function public.remove_push_subscription(p_user_type text, p_user_id text, p_endpoint text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not coalesce(public.push_caller_ok(p_user_type, p_user_id), false) then
    raise exception 'that phone sign-up isn''t yours to remove' using errcode = '42501';
  end if;
  delete from public.push_subscriptions
  where user_type = p_user_type and user_id = p_user_id and endpoint = p_endpoint;
end $$;

-- Your profile, found or made: by your Clerk id; else a profile made for your signed-in email and not yet linked
-- (an invite) is linked to you; else a new customer profile. Your email is kept up to date. Returns id, role, email.
create or replace function public.link_my_profile() returns json
language plpgsql volatile security definer set search_path = '' as $$
declare v_sub text := public.my_clerk_id(); v_mail text := public.my_email(); p public.profiles;
begin
  if v_sub is null then
    raise exception 'sign in first' using errcode = '42501';
  end if;
  select * into p from public.profiles where clerk_user_id = v_sub;
  if p.id is null and v_mail is not null then
    update public.profiles set clerk_user_id = v_sub
    where id = (select x.id from public.profiles x where x.clerk_user_id is null and lower(x.email) = v_mail
                order by x.created_at limit 1)
    returning * into p;
  end if;
  if p.id is null then
    insert into public.profiles (clerk_user_id, email, role) values (v_sub, v_mail, 'customer')
    on conflict (clerk_user_id) do nothing;
    select * into p from public.profiles where clerk_user_id = v_sub;
  elsif v_mail is not null and lower(coalesce(p.email, '')) <> v_mail then
    update public.profiles set email = v_mail where id = p.id returning * into p;
  end if;
  return json_build_object('id', p.id, 'role', p.role, 'email', p.email);
end $$;

-- Who may call them: as at the end of the safe rules.
revoke all on function public.rules_claims() from public, anon, authenticated;
alter function public.rules_claims() owner to postgres;
revoke all on function public.my_driver_id() from public, anon, authenticated;
alter function public.my_driver_id() owner to postgres;
revoke all on function public.my_clerk_id() from public, anon, authenticated;
alter function public.my_clerk_id() owner to postgres;
revoke all on function public.my_email() from public, anon, authenticated;
alter function public.my_email() owner to postgres;
revoke all on function public.my_role() from public, anon, authenticated;
alter function public.my_role() owner to postgres;
revoke all on function public.my_wholesale_account() from public, anon, authenticated;
alter function public.my_wholesale_account() owner to postgres;
revoke all on function public.driver_codes(uuid) from public, anon, authenticated;
alter function public.driver_codes(uuid) owner to postgres;
revoke all on function public.place_website_order(jsonb) from public, anon, authenticated;
alter function public.place_website_order(jsonb) owner to postgres;
revoke all on function public.website_order(uuid) from public, anon, authenticated;
alter function public.website_order(uuid) owner to postgres;
revoke all on function public.push_caller_ok(text, text) from public, anon, authenticated;
alter function public.push_caller_ok(text, text) owner to postgres;
revoke all on function public.save_push_subscription(text, text, text, text, text) from public, anon, authenticated;
alter function public.save_push_subscription(text, text, text, text, text) owner to postgres;
revoke all on function public.remove_push_subscription(text, text, text) from public, anon, authenticated;
alter function public.remove_push_subscription(text, text, text) owner to postgres;
revoke all on function public.link_my_profile() from public, anon, authenticated;
alter function public.link_my_profile() owner to postgres;
grant execute on function public.my_role() to anon, authenticated;
grant execute on function public.place_website_order(jsonb) to anon, authenticated;
grant execute on function public.website_order(uuid) to anon, authenticated;
grant execute on function public.rules_claims(), public.my_driver_id(), public.my_clerk_id(), public.my_email(),
  public.my_wholesale_account(), public.push_caller_ok(text, text), public.driver_codes(uuid),
  public.save_push_subscription(text, text, text, text, text), public.remove_push_subscription(text, text, text),
  public.link_my_profile()
  to authenticated;
grant execute on function public.rules_claims(), public.my_driver_id(), public.my_clerk_id(), public.my_email(), public.my_role(), public.my_wholesale_account(), public.driver_codes(uuid), public.place_website_order(jsonb), public.website_order(uuid), public.push_caller_ok(text, text), public.save_push_subscription(text, text, text, text, text), public.remove_push_subscription(text, text, text), public.link_my_profile() to service_role;

commit;
