-- Table privileges are required in addition to the row-level security
-- policies defined in 20260921001100_row_level_security.sql.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.pool_members
  TO anon, authenticated, service_role;
