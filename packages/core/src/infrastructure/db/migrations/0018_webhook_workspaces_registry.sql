-- The workspaces that have webhook endpoints, kept outside row-level security.
--
-- The webhook reconciler re-drives deliveries that were recorded but never enqueued. It
-- runs on a timer, with no request and so no workspace, and under the fail-closed policies
-- of migration 0016 a statement with no `app.workspace_id` matches nothing: every sweep
-- failed (#166). Reading across workspaces needs either a role the policies name, which
-- would grant cross-tenant access to every table, or a list of workspaces taken from
-- outside the protected tables, then one scoped sweep per workspace. This is that list.
--
-- It holds workspace ids and nothing else. Endpoints, secrets and deliveries stay under
-- RLS, and the reconciler reads them only through withWorkspaceScope(id).

CREATE TABLE IF NOT EXISTS public.webhook_workspaces (
    workspace_id text PRIMARY KEY,
    create_time  timestamptz NOT NULL DEFAULT now()
);

-- Backfill from the endpoints that already exist. The owner is bound by FORCE ROW LEVEL
-- SECURITY, which would hide every row from this statement, so it is lifted for the copy
-- and restored in the same transaction.
ALTER TABLE public.webhook_endpoints NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.webhook_workspaces (workspace_id)
SELECT DISTINCT workspace_id FROM public.webhook_endpoints
ON CONFLICT (workspace_id) DO NOTHING;
ALTER TABLE public.webhook_endpoints FORCE ROW LEVEL SECURITY;
