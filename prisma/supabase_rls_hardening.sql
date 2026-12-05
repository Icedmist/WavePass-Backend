-- =============================================================================
-- WavePass Supabase Row-Level Security (RLS) Hardening Script
-- =============================================================================
-- Apply this script in Supabase SQL Editor AFTER all active MikroTik routers
-- have re-uploaded the updated login.html (which reports voucher expiry to
-- POST https://api.nexawavepass.com/api/v1/portal/voucher-expire instead of
-- calling anon PATCH /rest/v1/Voucher directly).
--
-- Backend Prisma/NestJS uses the PostgreSQL connection / service_role which
-- bypasses RLS, so backend API operations continue working normally.
-- =============================================================================

-- Helper: true when the authenticated Supabase user is a member of the venue
CREATE OR REPLACE FUNCTION public.is_venue_member(target_venue_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public."VenueMember" vm
    WHERE vm."venueId" = target_venue_id
      AND vm."userId" = auth.uid()::text
  );
$$;

-- Helper: true when the authenticated Supabase user is an Owner or Admin of the venue
CREATE OR REPLACE FUNCTION public.is_venue_owner_or_admin(target_venue_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public."VenueMember" vm
    WHERE vm."venueId" = target_venue_id
      AND vm."userId" = auth.uid()::text
      AND lower(vm."role") IN ('owner', 'admin')
  );
$$;

-- 1. Voucher table: block anonymous PATCH/DELETE/INSERT; scope authenticated access to venue members
ALTER TABLE public."Voucher" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "voucher_venue_member_select" ON public."Voucher";
CREATE POLICY "voucher_venue_member_select" ON public."Voucher"
  FOR SELECT TO authenticated
  USING (public.is_venue_member("venueId"));

DROP POLICY IF EXISTS "voucher_venue_member_insert" ON public."Voucher";
CREATE POLICY "voucher_venue_member_insert" ON public."Voucher"
  FOR INSERT TO authenticated
  WITH CHECK (public.is_venue_member("venueId"));

DROP POLICY IF EXISTS "voucher_venue_member_update" ON public."Voucher";
CREATE POLICY "voucher_venue_member_update" ON public."Voucher"
  FOR UPDATE TO authenticated
  USING (public.is_venue_member("venueId"))
  WITH CHECK (public.is_venue_member("venueId"));

-- 2. Router table: venue members can view; only Owner/Admin can mutate
ALTER TABLE public."Router" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "router_venue_member_select" ON public."Router";
CREATE POLICY "router_venue_member_select" ON public."Router"
  FOR SELECT TO authenticated
  USING (public.is_venue_member("venueId"));

DROP POLICY IF EXISTS "router_owner_admin_write" ON public."Router";
CREATE POLICY "router_owner_admin_write" ON public."Router"
  FOR ALL TO authenticated
  USING (public.is_venue_owner_or_admin("venueId"))
  WITH CHECK (public.is_venue_owner_or_admin("venueId"));

-- 3. Plan table: public read for captive portal; only Owner/Admin can mutate
ALTER TABLE public."Plan" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "plan_public_read" ON public."Plan";
CREATE POLICY "plan_public_read" ON public."Plan"
  FOR SELECT TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "plan_owner_admin_write" ON public."Plan";
CREATE POLICY "plan_owner_admin_write" ON public."Plan"
  FOR ALL TO authenticated
  USING (public.is_venue_owner_or_admin("venueId"))
  WITH CHECK (public.is_venue_owner_or_admin("venueId"));

-- 4. Order & Payment tables: venue member read only (writes handled by NestJS backend)
ALTER TABLE public."Order" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "order_venue_member_select" ON public."Order";
CREATE POLICY "order_venue_member_select" ON public."Order"
  FOR SELECT TO authenticated
  USING (public.is_venue_member("venueId"));

-- 5. Notification table: venue member select/update (mark read)
ALTER TABLE public."Notification" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "notification_venue_member_select" ON public."Notification";
CREATE POLICY "notification_venue_member_select" ON public."Notification"
  FOR SELECT TO authenticated
  USING (public.is_venue_member("venueId"));

DROP POLICY IF EXISTS "notification_venue_member_update" ON public."Notification";
CREATE POLICY "notification_venue_member_update" ON public."Notification"
  FOR UPDATE TO authenticated
  USING (public.is_venue_member("venueId"));

-- 6. Wallet / Cashout / BankAccount tables: Owner/Admin ONLY (blocked for Cashiers)
ALTER TABLE public."Cashout" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "cashout_owner_admin_only" ON public."Cashout";
CREATE POLICY "cashout_owner_admin_only" ON public."Cashout"
  FOR SELECT TO authenticated
  USING (public.is_venue_owner_or_admin("venueId"));

ALTER TABLE public."BankAccount" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "bank_account_owner_admin_only" ON public."BankAccount";
CREATE POLICY "bank_account_owner_admin_only" ON public."BankAccount"
  FOR ALL TO authenticated
  USING (public.is_venue_owner_or_admin("venueId"))
  WITH CHECK (public.is_venue_owner_or_admin("venueId"));

-- 7. VenueMember table: user can read own memberships; Owner/Admin can manage venue staff
ALTER TABLE public."VenueMember" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "venue_member_self_or_owner_select" ON public."VenueMember";
CREATE POLICY "venue_member_self_or_owner_select" ON public."VenueMember"
  FOR SELECT TO authenticated
  USING ("userId" = auth.uid()::text OR public.is_venue_owner_or_admin("venueId"));

DROP POLICY IF EXISTS "venue_member_owner_admin_write" ON public."VenueMember";
CREATE POLICY "venue_member_owner_admin_write" ON public."VenueMember"
  FOR ALL TO authenticated
  USING (public.is_venue_owner_or_admin("venueId"))
  WITH CHECK (public.is_venue_owner_or_admin("venueId"));
