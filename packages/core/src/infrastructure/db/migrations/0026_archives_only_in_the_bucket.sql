-- From here on the archives are read from the bucket and nowhere else.
--
-- 0.20.0 copies the ones published before it, and `archive_backlog` lists what is left. Going on
-- with a version still on that list would make it impossible to install.
DO $$
DECLARE
    pending bigint;
BEGIN
    SELECT count(*) INTO pending FROM public.archive_backlog;
    IF pending > 0 THEN
        RAISE EXCEPTION '% skill versions are not in the bucket yet', pending
            USING HINT = 'Run 0.20.0 with LOOPSKILLS_S3_BUCKET set until archive_backlog is empty, then upgrade.';
    END IF;
END $$;
--> statement-breakpoint
-- The column stays for one more release, for the replicas of 0.20.0 that run beside this one.
ALTER TABLE public.skill_revisions ALTER COLUMN payload DROP NOT NULL;
