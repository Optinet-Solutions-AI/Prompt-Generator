-- ============================================================================
-- "Sign everyone out" (admins: avatar menu → Manage accounts)
-- Run once in Supabase → SQL Editor. Safe to run twice.
--
-- Sign-ins are signed cookies that aren't stored anywhere, so they can't be
-- deleted. Instead each account remembers when it was last signed out: any
-- sign-in made before that moment is refused, and the person signs in again.
--
-- Until this runs, nothing changes: the app treats a missing value as
-- "never signed out", and the button says "not set up yet".
-- ============================================================================

alter table profiles add column if not exists signed_out_at timestamptz;
