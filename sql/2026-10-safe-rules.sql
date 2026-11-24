-- The bakery's safe database rules (Rivo, Phase R2 of "Fix · the bakery's database lets anyone change it",
-- written 2026-11-24; plan: ~/Rivo Lessons/Work/2026-10-08 Database hosting/plan.md).
--
-- What it does, in one transaction:
--   * my_role() says who's asking: 'admin', 'staff' or 'customer' from a Clerk token (its `sub` matched to
--     profiles.clerk_user_id), 'driver' from a driver's pass (/api/driver-sign-in, R3.1), 'server' for the server key,
--     'anon' for the public key. No rule uses auth.uid() or app_metadata (Clerk's ids aren't uuids, and Clerk's token
--     never carries a role: R1.1).
--   * Every rule on the bakery's 32 tables is replaced. The public key keeps only the menu (products) and the four
--     small functions the shop needs; each signed-in person gets their own rows; drivers' codes are readable by no one
--     but the admin, through driver_codes().
--   * Three guards (triggers) stop what a row rule can't: a driver changing more than their language or an order's
--     details, anyone but the server changing a role or the link to a Clerk id, a person writing an email that isn't
--     their own.
--   * EXECUTE on the bakery's functions is taken from the public key except where a page needs it; the totals
--     functions run as the caller, so the row rules decide what they count.
--
-- Install with `pipeline/dbrules.py install cecilia --yes` (it checks the database first and refuses if today's rules
-- aren't the ones the way back restores). The way back: sql/2026-10-open-rules-undo.sql (`dbrules.py undo`).
-- Safe to run twice. Tested on a copy: evals/dbrules_checks.py in the Rivo repo.

begin;
set local lock_timeout = '10s';
set local search_path = '';

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Who's asking
-- ---------------------------------------------------------------------------------------------------------------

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

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Every old rule out, every table closed to the public key and signed-in users
-- ---------------------------------------------------------------------------------------------------------------

do $$
declare r record;
begin
  for r in select schemaname, tablename, policyname from pg_policies where schemaname = 'public' loop
    execute format('drop policy %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;
  for r in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') loop
    execute format('alter table public.%I enable row level security', r.relname);
    execute format('revoke all on table public.%I from public, anon, authenticated', r.relname);
  end loop;
  for r in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' loop
    execute format('revoke all on sequence public.%I from public, anon', r.relname);
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Each table's grants and rules (bakery-rules.md, "Proposed"; R1's picks)
--    (select public.my_role()) is worked out once per request, not once per row.
-- ---------------------------------------------------------------------------------------------------------------

-- products: the menu. Everyone reads; the admin changes.
grant select on public.products to anon, authenticated;
grant insert, update, delete on public.products to authenticated;
create policy "Products: everyone reads" on public.products for select to anon, authenticated using (true);
create policy "Products: admin changes" on public.products for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');

-- b2b_products: drivers, wholesale accounts, staff and the admin read; the admin changes.
grant select, insert, update, delete on public.b2b_products to authenticated;
create policy "B2B products: signed-in trade reads" on public.b2b_products for select to authenticated
  using ((select public.my_role()) in ('admin', 'staff', 'driver') or (select public.my_wholesale_account()) is not null);
create policy "B2B products: admin changes" on public.b2b_products for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');

-- drivers: never readable by the public key. Codes: no one reads them from the table (column grant); the admin sets
-- them and reads them through driver_codes(). A driver reads their own row and changes only its language (guard below).
grant select (id, name, phone, is_active, language, created_at, updated_at, advanced_features, scanner_enabled,
              voice_order_enabled) on public.drivers to authenticated;
grant insert, update, delete on public.drivers to authenticated;
create policy "Drivers: admin all" on public.drivers for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');
create policy "Drivers: staff read" on public.drivers for select to authenticated
  using ((select public.my_role()) = 'staff');
create policy "Drivers: a driver reads their own" on public.drivers for select to authenticated
  using (id = (select public.my_driver_id()));
create policy "Drivers: a driver sets their language" on public.drivers for update to authenticated
  using (id = (select public.my_driver_id())) with check (id = (select public.my_driver_id()));

-- driver_orders: a driver their own (add as pending and unpaid; change while pending); staff and the admin all.
grant select, insert, update, delete on public.driver_orders to authenticated;
create policy "Driver orders: staff and admin all" on public.driver_orders for all to authenticated
  using ((select public.my_role()) in ('admin', 'staff')) with check ((select public.my_role()) in ('admin', 'staff'));
create policy "Driver orders: a driver reads their own" on public.driver_orders for select to authenticated
  using (driver_id = (select public.my_driver_id()));
create policy "Driver orders: a driver adds their own" on public.driver_orders for insert to authenticated
  with check (driver_id = (select public.my_driver_id()) and status = 'pending' and payment_status = 'not_paid'
              and coalesce(payment_amount, 0) = 0 and confirmed_at is null and picked_up_at is null
              and admin_editable_until is null);
create policy "Driver orders: a driver changes their own pending" on public.driver_orders for update to authenticated
  using (driver_id = (select public.my_driver_id()) and status = 'pending')
  with check (driver_id = (select public.my_driver_id()) and status = 'pending');

-- driver_order_items: as their order. A driver reads their own orders' lines, adds and removes lines of a pending one.
grant select, insert, update, delete on public.driver_order_items to authenticated;
create policy "Driver order lines: staff and admin all" on public.driver_order_items for all to authenticated
  using ((select public.my_role()) in ('admin', 'staff')) with check ((select public.my_role()) in ('admin', 'staff'));
create policy "Driver order lines: a driver reads their own" on public.driver_order_items for select to authenticated
  using (exists (select 1 from public.driver_orders o where o.id = order_id and o.driver_id = (select public.my_driver_id())));
create policy "Driver order lines: a driver adds to their pending order" on public.driver_order_items for insert to authenticated
  with check (exists (select 1 from public.driver_orders o where o.id = order_id
                      and o.driver_id = (select public.my_driver_id()) and o.status = 'pending'));
create policy "Driver order lines: a driver removes from their pending order" on public.driver_order_items for delete to authenticated
  using (exists (select 1 from public.driver_orders o where o.id = order_id
                 and o.driver_id = (select public.my_driver_id()) and o.status = 'pending'));

-- driver_prices: a driver reads their own; staff read; the admin changes.
grant select, insert, update, delete on public.driver_prices to authenticated;
create policy "Driver prices: admin all" on public.driver_prices for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');
create policy "Driver prices: staff read" on public.driver_prices for select to authenticated
  using ((select public.my_role()) = 'staff');
create policy "Driver prices: a driver reads their own" on public.driver_prices for select to authenticated
  using (driver_id = (select public.my_driver_id()));

-- driver_route_clients: a driver their own; the admin all.
grant select, insert, update, delete on public.driver_route_clients to authenticated;
create policy "Route clients: admin all" on public.driver_route_clients for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');
create policy "Route clients: a driver their own" on public.driver_route_clients for all to authenticated
  using (driver_id = (select public.my_driver_id())) with check (driver_id = (select public.my_driver_id()));

-- client_prices: a driver their own clients' prices; the admin reads.
grant select, insert, update, delete on public.client_prices to authenticated;
create policy "Client prices: admin reads" on public.client_prices for select to authenticated
  using ((select public.my_role()) = 'admin');
create policy "Client prices: a driver their own" on public.client_prices for all to authenticated
  using (driver_id = (select public.my_driver_id()))
  with check (driver_id = (select public.my_driver_id()) and exists (
    select 1 from public.driver_route_clients c where c.id = client_id and c.driver_id = (select public.my_driver_id())));

-- driver_inventory: a driver their own; the admin reads.
grant select, insert, update, delete on public.driver_inventory to authenticated;
create policy "Stock: admin reads" on public.driver_inventory for select to authenticated
  using ((select public.my_role()) = 'admin');
create policy "Stock: a driver their own" on public.driver_inventory for all to authenticated
  using (driver_id = (select public.my_driver_id())) with check (driver_id = (select public.my_driver_id()));

-- driver_sales and their lines: a driver their own (change within an hour, as now); the admin reads.
grant select, insert, update, delete on public.driver_sales to authenticated;
create policy "Sales: admin reads" on public.driver_sales for select to authenticated
  using ((select public.my_role()) = 'admin');
create policy "Sales: a driver reads their own" on public.driver_sales for select to authenticated
  using (driver_id = (select public.my_driver_id()));
create policy "Sales: a driver adds their own" on public.driver_sales for insert to authenticated
  with check (driver_id = (select public.my_driver_id()) and (client_id is null or exists (
    select 1 from public.driver_route_clients c where c.id = client_id and c.driver_id = (select public.my_driver_id()))));
create policy "Sales: a driver changes their own within an hour" on public.driver_sales for update to authenticated
  using (driver_id = (select public.my_driver_id()) and created_at > now() - interval '1 hour')
  with check (driver_id = (select public.my_driver_id()));
create policy "Sales: a driver removes their own" on public.driver_sales for delete to authenticated
  using (driver_id = (select public.my_driver_id()));

grant select, insert, update, delete on public.driver_sale_items to authenticated;
create policy "Sale lines: admin reads" on public.driver_sale_items for select to authenticated
  using ((select public.my_role()) = 'admin');
create policy "Sale lines: a driver reads their own" on public.driver_sale_items for select to authenticated
  using (exists (select 1 from public.driver_sales s where s.id = sale_id and s.driver_id = (select public.my_driver_id())));
create policy "Sale lines: a driver adds to their own" on public.driver_sale_items for insert to authenticated
  with check (exists (select 1 from public.driver_sales s where s.id = sale_id and s.driver_id = (select public.my_driver_id())));
create policy "Sale lines: a driver changes their own within an hour" on public.driver_sale_items for update to authenticated
  using (exists (select 1 from public.driver_sales s where s.id = sale_id and s.driver_id = (select public.my_driver_id())
                 and s.created_at > now() - interval '1 hour'))
  with check (exists (select 1 from public.driver_sales s where s.id = sale_id and s.driver_id = (select public.my_driver_id())));
create policy "Sale lines: a driver removes their own" on public.driver_sale_items for delete to authenticated
  using (exists (select 1 from public.driver_sales s where s.id = sale_id and s.driver_id = (select public.my_driver_id())));

-- orders (website orders): placed and read back through place_website_order() and website_order(); a signed-in
-- customer reads their own; staff and the admin all.
grant select, insert, update, delete on public.orders to authenticated;
create policy "Orders: staff and admin all" on public.orders for all to authenticated
  using ((select public.my_role()) in ('admin', 'staff')) with check ((select public.my_role()) in ('admin', 'staff'));
create policy "Orders: a customer reads their own" on public.orders for select to authenticated
  using (clerk_user_id = (select public.my_clerk_id()));

-- profiles: your own row (only its email, and only to your signed-in email: guard below); the admin all but a role
-- or a Clerk link (the server key, through /api/update-staff-role; and link_my_profile()).
grant select, update on public.profiles to authenticated;
create policy "Profiles: admin all" on public.profiles for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');
create policy "Profiles: your own" on public.profiles for select to authenticated
  using (clerk_user_id = (select public.my_clerk_id()));
create policy "Profiles: your own email" on public.profiles for update to authenticated
  using (clerk_user_id = (select public.my_clerk_id())) with check (clerk_user_id = (select public.my_clerk_id()));

-- wholesale_accounts: your own (by Clerk id, or by the token's email until linked); the admin all. Applications go
-- through /api/wholesale-apply (the server key), as now.
grant select, insert, update, delete on public.wholesale_accounts to authenticated;
create policy "Wholesale accounts: admin all" on public.wholesale_accounts for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');
create policy "Wholesale accounts: your own" on public.wholesale_accounts for select to authenticated
  using (clerk_user_id = (select public.my_clerk_id())
         or (clerk_user_id is null and lower(email) = (select public.my_email())));

-- wholesale_orders: an approved account adds and reads its own; the admin all.
grant select, insert, update, delete on public.wholesale_orders to authenticated;
create policy "Wholesale orders: admin all" on public.wholesale_orders for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');
create policy "Wholesale orders: your account reads its own" on public.wholesale_orders for select to authenticated
  using (account_id = (select public.my_wholesale_account()));
create policy "Wholesale orders: your account orders" on public.wholesale_orders for insert to authenticated
  with check (account_id = (select public.my_wholesale_account()) and status = 'pending' and confirmed_at is null
              and confirmed_date is null and confirmed_by is null and delivered_at is null);

-- wholesale_prices: an approved account reads its own and the general ones; the admin all.
grant select, insert, update, delete on public.wholesale_prices to authenticated;
create policy "Wholesale prices: admin all" on public.wholesale_prices for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');
create policy "Wholesale prices: your account's and the general ones" on public.wholesale_prices for select to authenticated
  using ((select public.my_wholesale_account()) is not null
         and (account_id is null or account_id = (select public.my_wholesale_account())));

-- wholesale_price_templates: the admin only.
grant select, insert, update, delete on public.wholesale_price_templates to authenticated;
create policy "Price templates: admin all" on public.wholesale_price_templates for all to authenticated
  using ((select public.my_role()) = 'admin') with check ((select public.my_role()) = 'admin');

-- ai_usage_logs: the admin reads; the scan and voice functions add with the server key.
grant select on public.ai_usage_logs to authenticated;
create policy "AI usage: admin reads" on public.ai_usage_logs for select to authenticated
  using ((select public.my_role()) = 'admin');

-- push_subscriptions: only through save_push_subscription() and remove_push_subscription(); the push function reads
-- them with the server key.
-- Closed (server key only, no rule, no grant): addresses, admin_invite_codes, app_config, box_presets, clerk_id_moves,
-- driver_order_items_old, driver_orders_old, driver_payments, driver_price_overrides, driver_prices_old, drivers_old,
-- notification_log, partner_details, push_subscriptions.

-- Product pictures (storage): public addresses as now (a public bucket is served without these rules); upload,
-- replace and delete by the admin only.
drop policy if exists "Allow public deletes from product-images" on storage.objects;
drop policy if exists "Allow public select from product-images" on storage.objects;
drop policy if exists "Allow public updates to product-images" on storage.objects;
drop policy if exists "Allow public uploads to product-images" on storage.objects;
drop policy if exists "Authenticated users can upload product images 16wiy3a_0" on storage.objects;
drop policy if exists "Authenticated users can upload product images 16wiy3a_1" on storage.objects;
drop policy if exists "Authenticated users can upload product images 16wiy3a_2" on storage.objects;
drop policy if exists "Authenticated users can upload product images 16wiy3a_3" on storage.objects;
drop policy if exists "Product pictures: admin manages" on storage.objects;
create policy "Product pictures: admin manages" on storage.objects for all to authenticated
  using (bucket_id = 'product-images' and (select public.my_role()) = 'admin')
  with check (bucket_id = 'product-images' and (select public.my_role()) = 'admin');

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Guards: what a row rule can't say (which columns may change)
--    They act only on requests through the API (the public key and signed-in users); the server key, the owner and
--    the small functions below (which run as the owner) pass.
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.rules_guard_drivers() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user not in ('anon', 'authenticated') or public.my_role() = 'admin' then return new; end if;
  if (to_jsonb(new) - 'language' - 'updated_at') is distinct from (to_jsonb(old) - 'language' - 'updated_at') then
    raise exception 'a driver changes only their language' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists rules_guard on public.drivers;
create trigger rules_guard before update on public.drivers for each row execute function public.rules_guard_drivers();

create or replace function public.rules_guard_driver_orders() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user not in ('anon', 'authenticated') or public.my_role() in ('admin', 'staff') then return new; end if;
  if (to_jsonb(new) - array['business_name', 'pickup_date', 'pickup_time', 'driver_ref', 'notes', 'total_amount'])
     is distinct from (to_jsonb(old) - array['business_name', 'pickup_date', 'pickup_time', 'driver_ref', 'notes', 'total_amount']) then
    raise exception 'a driver changes only an order''s business, pickup day and time, reference, notes and total'
      using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists rules_guard on public.driver_orders;
create trigger rules_guard before update on public.driver_orders for each row execute function public.rules_guard_driver_orders();

create or replace function public.rules_guard_profiles() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user not in ('anon', 'authenticated') then return new; end if;
  if new.role is distinct from old.role then
    raise exception 'a role changes only through the admin''s function' using errcode = '42501';
  end if;
  if new.clerk_user_id is distinct from old.clerk_user_id then
    raise exception 'the sign-in link changes only through link_my_profile()' using errcode = '42501';
  end if;
  if public.my_role() <> 'admin' then
    if (to_jsonb(new) - 'email') is distinct from (to_jsonb(old) - 'email') then
      raise exception 'you change only your email' using errcode = '42501';
    end if;
    if new.email is distinct from old.email and lower(new.email) is distinct from public.my_email() then
      raise exception 'your email is the one you signed in with' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists rules_guard on public.profiles;
create trigger rules_guard before update on public.profiles for each row execute function public.rules_guard_profiles();

-- ---------------------------------------------------------------------------------------------------------------
-- 5. The small functions (they run as the owner and check the caller themselves)
-- ---------------------------------------------------------------------------------------------------------------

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

-- ---------------------------------------------------------------------------------------------------------------
-- 6. Who may call what
-- ---------------------------------------------------------------------------------------------------------------

-- The totals run as the caller, so the row rules decide what they count (the admin: everything; a driver: their own).
alter function public.get_admin_dashboard_stats(timestamptz, timestamptz) security invoker;
alter function public.get_admin_chart_buckets(timestamptz, timestamptz, boolean) security invoker;
alter function public.get_driver_leaderboard(timestamptz, timestamptz) security invoker;
alter function public.get_driver_dashboard_stats(uuid, timestamptz, timestamptz, boolean) security invoker;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure as f from pg_proc p where p.pronamespace = 'public'::regnamespace loop
    execute format('revoke all on function %s from public, anon, authenticated', r.f);
    execute format('alter function %s owner to postgres', r.f);
  end loop;
end $$;

grant execute on function public.my_role() to anon, authenticated;
grant execute on function public.place_website_order(jsonb) to anon, authenticated;
grant execute on function public.website_order(uuid) to anon, authenticated;
grant execute on function public.rules_claims(), public.my_driver_id(), public.my_clerk_id(), public.my_email(),
  public.my_wholesale_account(), public.push_caller_ok(text, text), public.driver_codes(uuid),
  public.save_push_subscription(text, text, text, text, text), public.remove_push_subscription(text, text, text),
  public.link_my_profile(),
  public.get_admin_dashboard_stats(timestamptz, timestamptz), public.get_admin_chart_buckets(timestamptz, timestamptz, boolean),
  public.get_driver_leaderboard(timestamptz, timestamptz), public.get_driver_dashboard_stats(uuid, timestamptz, timestamptz, boolean)
  to authenticated;
-- The server key keeps every function (as before).
grant execute on all functions in schema public to service_role;

commit;
