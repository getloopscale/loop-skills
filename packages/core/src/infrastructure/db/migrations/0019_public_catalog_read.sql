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
CREATE POLICY skills_public_catalog_read ON public.skills
  FOR SELECT
  USING (
    visibility = 'public'
    AND deleted_at IS NULL
    AND coalesce(current_setting('app.workspace_id', true), '') <> ''
  );

-- Only the current revision is public. Older ones may hold content the publisher withdrew.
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

CREATE POLICY embeddings_public_catalog_read ON public.embeddings
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
        FROM public.skills s
       WHERE s.workspace_id = embeddings.workspace_id
         AND s.skill_id = embeddings.skill_id
         AND s.latest_revision_id = embeddings.revision_id
         AND s.visibility = 'public'
         AND s.deleted_at IS NULL
    )
  );

-- Lets the public side of "mine or public" use an index instead of reading every skill.
CREATE INDEX skills_public_catalog_idx ON public.skills (workspace_id, skill_id)
  WHERE visibility = 'public' AND deleted_at IS NULL;
