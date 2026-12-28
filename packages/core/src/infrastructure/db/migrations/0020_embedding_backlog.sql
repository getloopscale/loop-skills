-- no-transaction
-- Skills whose current revision has no vector, kept outside row-level security.
--
-- Every embed job failed while the embed worker ran without a workspace scope (#229), so the
-- skills published in that period are missing from semantic search and nothing retries them.
-- The worker has no workspace of its own and cannot list them under the policies of migration
-- 0016, so this table hands it the ids. It holds ids and nothing else, like
-- webhook_workspaces (migration 0018); the worker empties it at startup.
CREATE TABLE IF NOT EXISTS public.embedding_backlog (
    revision_id  text PRIMARY KEY,
    workspace_id text NOT NULL,
    skill_id     text NOT NULL
);

--> statement-breakpoint
-- FORCE ROW LEVEL SECURITY hides every row from the owner that runs the copy. Lifting it would
-- lock the table for as long as the copy takes, so the owner gets a policy that only this
-- session satisfies, and it is dropped at the end.
DROP POLICY IF EXISTS skills_migration_read ON public.skills;
CREATE POLICY skills_migration_read ON public.skills
  FOR SELECT TO CURRENT_USER
  USING (current_setting('app.migration_reads_all', true) = 'on');
--> statement-breakpoint
DROP POLICY IF EXISTS embeddings_migration_read ON public.embeddings;
CREATE POLICY embeddings_migration_read ON public.embeddings
  FOR SELECT TO CURRENT_USER
  USING (current_setting('app.migration_reads_all', true) = 'on');
--> statement-breakpoint
SELECT set_config('app.migration_reads_all', 'on', false);
--> statement-breakpoint
INSERT INTO public.embedding_backlog (revision_id, workspace_id, skill_id)
SELECT s.latest_revision_id, s.workspace_id, s.skill_id
  FROM public.skills s
 WHERE s.deleted_at IS NULL
   AND s.latest_revision_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM public.embeddings e WHERE e.revision_id = s.latest_revision_id)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
SELECT set_config('app.migration_reads_all', '', false);
--> statement-breakpoint
DROP POLICY skills_migration_read ON public.skills;
--> statement-breakpoint
DROP POLICY embeddings_migration_read ON public.embeddings;
