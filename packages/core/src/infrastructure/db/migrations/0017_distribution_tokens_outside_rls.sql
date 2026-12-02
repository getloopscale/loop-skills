-- Distribution tokens leave row-level security, for the reason api_keys never entered it.
--
-- A distribution token is what tells GET /v1/distribution/bundle which workspace it
-- serves: the request carries no principal, only the token. Migration 0016 put
-- `distribution_tokens` under the fail-closed policy along with every other table that has
-- a `workspace_id` column, so the lookup ran with no `app.workspace_id`, matched nothing,
-- and every valid token answered 404 (#170). Scoping the table means needing the workspace
-- to read the row that says which workspace it is.
--
-- What still protects the table:
--   * the lookup is by the SHA-256 of a secret that only the token holder has;
--   * the tenant routes that list and revoke tokens keep their `workspace_id` predicate
--     and run inside the request's workspace scope;
--   * the bundle and item reads that follow the lookup run under
--     withWorkspaceScope(token workspace), so RLS still bounds what the token opens.

ALTER TABLE public.distribution_tokens NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.distribution_tokens DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS distribution_tokens_workspace_isolation ON public.distribution_tokens;
DROP POLICY IF EXISTS distribution_tokens_worker_cross_workspace ON public.distribution_tokens;
