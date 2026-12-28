-- no-transaction
-- Public vectors get a mark and an index of their own.
--
-- The policy of a public vector looked its skill up, and every search compared the query with
-- every public vector: 981 ms with 8,700 public skills. The index over all the workspaces did
-- not help, because one tenant is a small part of it. Now a search reads the vectors of its own
-- workspace and the nearest public ones, taken from an index that holds only those.
ALTER TABLE public.embeddings ADD COLUMN IF NOT EXISTS in_public_catalog boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- The mark is kept by the database, so no writer can forget it. The share lock orders a vector
-- being written with a change of visibility in progress.
CREATE OR REPLACE FUNCTION public.mark_public_embedding() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM public.skills s
      WHERE s.workspace_id = NEW.workspace_id AND s.skill_id = NEW.skill_id
        FOR SHARE;
    NEW.in_public_catalog := EXISTS (
        SELECT 1 FROM public.skills s
         WHERE s.workspace_id = NEW.workspace_id AND s.skill_id = NEW.skill_id
           AND s.latest_revision_id = NEW.revision_id
           AND s.visibility = 'public' AND s.deleted_at IS NULL
    );
    RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.mark_public_embeddings_of_skill() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE public.embeddings e
       SET in_public_catalog = NOT e.in_public_catalog
     WHERE e.workspace_id = NEW.workspace_id AND e.skill_id = NEW.skill_id
       AND e.revision_id IN (OLD.latest_revision_id, NEW.latest_revision_id)
       AND e.in_public_catalog <> (
           e.revision_id = NEW.latest_revision_id AND NEW.visibility = 'public' AND NEW.deleted_at IS NULL
       );
    RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER embeddings_mark_public
BEFORE INSERT ON public.embeddings
FOR EACH ROW EXECUTE FUNCTION public.mark_public_embedding();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER skills_mark_public_embeddings
AFTER UPDATE OF visibility, latest_revision_id, deleted_at ON public.skills
FOR EACH ROW WHEN (
    (OLD.visibility, OLD.latest_revision_id, OLD.deleted_at)
    IS DISTINCT FROM (NEW.visibility, NEW.latest_revision_id, NEW.deleted_at)
)
EXECUTE FUNCTION public.mark_public_embeddings_of_skill();
--> statement-breakpoint
-- The owner is bound by FORCE ROW LEVEL SECURITY, so it gets policies that are satisfied only
-- inside the transactions below, dropped at the end.
DROP POLICY IF EXISTS skills_migration_read ON public.skills;
CREATE POLICY skills_migration_read ON public.skills
  FOR ALL TO CURRENT_USER
  USING (current_setting('app.migration_reads_all', true) = 'on');
--> statement-breakpoint
DROP POLICY IF EXISTS embeddings_migration_write ON public.embeddings;
CREATE POLICY embeddings_migration_write ON public.embeddings
  FOR ALL TO CURRENT_USER
  USING (current_setting('app.migration_reads_all', true) = 'on');
--> statement-breakpoint
-- One skill at a time, holding its row, so a change of visibility waits for the mark or is seen
-- by it. The commit frees the row before the next one.
DO $$
DECLARE
    published record;
BEGIN
    PERFORM set_config('app.migration_reads_all', 'on', true);
    FOR published IN
        SELECT workspace_id, skill_id FROM public.skills WHERE visibility = 'public' AND deleted_at IS NULL
    LOOP
        PERFORM set_config('app.migration_reads_all', 'on', true);
        PERFORM 1 FROM public.skills s
          WHERE s.workspace_id = published.workspace_id AND s.skill_id = published.skill_id
            FOR SHARE;
        UPDATE public.embeddings e
           SET in_public_catalog = true
          FROM public.skills s
         WHERE s.workspace_id = published.workspace_id AND s.skill_id = published.skill_id
           AND s.visibility = 'public' AND s.deleted_at IS NULL
           AND e.workspace_id = s.workspace_id AND e.skill_id = s.skill_id AND e.revision_id = s.latest_revision_id
           AND NOT e.in_public_catalog;
        COMMIT;
    END LOOP;
END $$;
--> statement-breakpoint
DROP POLICY skills_migration_read ON public.skills;
--> statement-breakpoint
DROP POLICY embeddings_migration_write ON public.embeddings;
--> statement-breakpoint
-- Like the policies of migration 0019: read only, and nothing without a workspace.
DROP POLICY IF EXISTS embeddings_public_catalog_read ON public.embeddings;
CREATE POLICY embeddings_public_catalog_read ON public.embeddings
  FOR SELECT
  USING (in_public_catalog AND coalesce(current_setting('app.workspace_id', true), '') <> '');
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS public.embeddings_public_hnsw;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY embeddings_public_hnsw ON public.embeddings
  USING hnsw (vector vector_cosine_ops) WHERE in_public_catalog;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS public.embeddings_vector_hnsw;
--> statement-breakpoint
-- An operation waits for the ones accepted before it on the same skill.
DROP INDEX CONCURRENTLY IF EXISTS public.operations_in_progress_idx;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY operations_in_progress_idx ON public.operations (workspace_id, skill_id)
  WHERE state IN ('CREATING', 'UPDATING', 'DELETING');
