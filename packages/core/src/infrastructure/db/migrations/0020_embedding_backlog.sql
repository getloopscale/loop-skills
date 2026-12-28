-- Skills whose current revision has no vector, kept outside row-level security.
--
-- Every embed job failed while the embed worker ran without a workspace scope (#229), so the
-- skills published in that period are missing from semantic search and nothing retries them.
-- The worker has no workspace of its own and cannot list them under the policies of migration
-- 0016, so this table hands it the ids. It holds ids and nothing else, like
-- webhook_workspaces (migration 0018); the worker empties it at startup.
CREATE TABLE public.embedding_backlog (
    revision_id  text PRIMARY KEY,
    workspace_id text NOT NULL,
    skill_id     text NOT NULL
);

-- The owner is bound by FORCE ROW LEVEL SECURITY, which would hide every row from this
-- statement, so it is lifted for the copy and restored in the same transaction.
ALTER TABLE public.skills NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.embeddings NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.embedding_backlog (revision_id, workspace_id, skill_id)
SELECT s.latest_revision_id, s.workspace_id, s.skill_id
  FROM public.skills s
 WHERE s.deleted_at IS NULL
   AND s.latest_revision_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM public.embeddings e WHERE e.revision_id = s.latest_revision_id);
ALTER TABLE public.skills FORCE ROW LEVEL SECURITY;
ALTER TABLE public.embeddings FORCE ROW LEVEL SECURITY;
