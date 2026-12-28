-- no-transaction
-- Public skills are readable from every workspace.
--
-- Search and instructions select "mine or public", but the isolation policies of migration
-- 0016 admit only the caller's own rows, so a public skill of another workspace was filtered
-- out by the database with no error (#230).
--
-- These policies are FOR SELECT only: PostgreSQL combines them with the isolation policy by OR
-- for reads, while UPDATE, DELETE and SELECT ... FOR UPDATE still need the isolation policy.
-- They require a workspace in the session, so a connection with no context keeps reading
-- nothing. `shared` stays closed: the organization it refers to is not modelled yet.
DROP POLICY IF EXISTS skills_public_catalog_read ON public.skills;
CREATE POLICY skills_public_catalog_read ON public.skills
  FOR SELECT
  USING (
    visibility = 'public'
    AND deleted_at IS NULL
    AND coalesce(current_setting('app.workspace_id', true), '') <> ''
  );

--> statement-breakpoint
-- Only the current revision is public. Older ones may hold content the publisher withdrew.
DROP POLICY IF EXISTS skill_revisions_public_catalog_read ON public.skill_revisions;
CREATE POLICY skill_revisions_public_catalog_read ON public.skill_revisions
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
        FROM public.skills s
       WHERE s.workspace_id = skill_revisions.workspace_id
         AND s.skill_id = skill_revisions.skill_id
         AND s.latest_revision_id = skill_revisions.revision_id
         AND s.visibility = 'public'
         AND s.deleted_at IS NULL
    )
  );

--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS public.skills_public_catalog_idx;
--> statement-breakpoint
-- Lets the public side of "mine or public" use an index instead of reading every skill.
CREATE INDEX CONCURRENTLY skills_public_catalog_idx ON public.skills (skill_id, workspace_id)
  WHERE visibility = 'public' AND deleted_at IS NULL;
