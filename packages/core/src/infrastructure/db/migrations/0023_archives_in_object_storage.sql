-- no-transaction
-- Skill archives move from skill_revisions.payload to an S3 bucket.
--
-- The bucket and the database cannot commit together, so every file is registered here before
-- it is uploaded, with a time after which it may be deleted. The triggers below clear that time
-- when a version starts using the file and set it again when the version is gone. A version
-- therefore cannot point to a file that is due for deletion, and a file nobody uses is removed.
--
-- Outside row-level security: the sweep that deletes files belongs to no workspace, and the
-- table holds keys and times only.
CREATE TABLE IF NOT EXISTS public.stored_archives (
    object_key   text PRIMARY KEY,
    workspace_id text NOT NULL,
    -- NULL while a version uses the file.
    delete_after timestamptz,
    -- Set before the file is deleted: from here on no version may start using it.
    deleting     boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS stored_archives_delete_after_idx ON public.stored_archives (delete_after) WHERE delete_after IS NOT NULL;

--> statement-breakpoint
ALTER TABLE public.skill_revisions ADD COLUMN IF NOT EXISTS archive_key text;

--> statement-breakpoint
-- Versions whose archive is only in the payload column. The worker copies them to the bucket.
CREATE TABLE IF NOT EXISTS public.archive_backlog (
    revision_id  text PRIMARY KEY,
    workspace_id text NOT NULL,
    -- When a worker took it, so that replicas do not copy the same version.
    claimed_at   timestamptz
);

CREATE OR REPLACE FUNCTION public.track_revision_archive() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' AND OLD.archive_key IS NOT NULL
       AND (TG_OP = 'DELETE' OR NEW.archive_key IS DISTINCT FROM OLD.archive_key) THEN
        UPDATE public.stored_archives SET delete_after = now() WHERE object_key = OLD.archive_key;
    END IF;
    IF TG_OP = 'DELETE' THEN
        DELETE FROM public.archive_backlog WHERE revision_id = OLD.revision_id;
        RETURN NULL;
    END IF;
    IF NEW.archive_key IS NOT NULL THEN
        UPDATE public.stored_archives SET delete_after = NULL
         WHERE object_key = NEW.archive_key AND NOT deleting;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'archive % is not stored', NEW.archive_key USING ERRCODE = 'foreign_key_violation';
        END IF;
    ELSIF TG_OP = 'INSERT' THEN
        INSERT INTO public.archive_backlog (revision_id, workspace_id) VALUES (NEW.revision_id, NEW.workspace_id);
    END IF;
    RETURN NULL;
END $$;

--> statement-breakpoint
CREATE OR REPLACE TRIGGER skill_revisions_track_archive
AFTER INSERT OR DELETE OR UPDATE OF archive_key ON public.skill_revisions
FOR EACH ROW EXECUTE FUNCTION public.track_revision_archive();

-- Deleting a skill deletes its files. A trigger, so that a replica of the previous version does
-- it too during an upgrade.
CREATE OR REPLACE FUNCTION public.release_deleted_skill_archives() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM public.archive_backlog b USING public.skill_revisions r
     WHERE r.workspace_id = NEW.workspace_id AND r.skill_id = NEW.skill_id AND b.revision_id = r.revision_id;
    UPDATE public.skill_revisions SET archive_key = NULL
     WHERE workspace_id = NEW.workspace_id AND skill_id = NEW.skill_id AND archive_key IS NOT NULL;
    RETURN NULL;
END $$;

--> statement-breakpoint
CREATE OR REPLACE TRIGGER skills_release_archives
AFTER UPDATE OF deleted_at ON public.skills
FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION public.release_deleted_skill_archives();

--> statement-breakpoint
-- FORCE ROW LEVEL SECURITY hides every row from the owner that runs the copy. Lifting it would
-- lock the table for as long as the copy takes, so the owner gets a policy that only this
-- session satisfies, and it is dropped at the end.
DROP POLICY IF EXISTS skills_migration_read ON public.skills;
CREATE POLICY skills_migration_read ON public.skills
  FOR SELECT TO CURRENT_USER
  USING (current_setting('app.migration_reads_all', true) = 'on');
--> statement-breakpoint
DROP POLICY IF EXISTS skill_revisions_migration_read ON public.skill_revisions;
CREATE POLICY skill_revisions_migration_read ON public.skill_revisions
  FOR SELECT TO CURRENT_USER
  USING (current_setting('app.migration_reads_all', true) = 'on');
--> statement-breakpoint
SELECT set_config('app.migration_reads_all', 'on', false);
--> statement-breakpoint
INSERT INTO public.archive_backlog (revision_id, workspace_id)
SELECT r.revision_id, r.workspace_id
  FROM public.skill_revisions r
  JOIN public.skills s ON s.workspace_id = r.workspace_id AND s.skill_id = r.skill_id
 WHERE s.deleted_at IS NULL AND r.archive_key IS NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
SELECT set_config('app.migration_reads_all', '', false);
--> statement-breakpoint
DROP POLICY skills_migration_read ON public.skills;
--> statement-breakpoint
DROP POLICY skill_revisions_migration_read ON public.skill_revisions;
