-- no-transaction
-- The webhook deliveries that are not settled, kept outside row-level security.
--
-- The reconciler has no workspace of its own, so it used to visit every workspace in
-- webhook_workspaces to find work: about 2.6 ms each, more than its 30 s interval from 11,600
-- workspaces on (#231). This table gives it the work directly, so an idle sweep reads nothing.
-- It holds ids and times; payloads, endpoints and secrets stay under RLS.
CREATE TABLE IF NOT EXISTS public.webhook_pending_deliveries (
    delivery_id  text PRIMARY KEY,
    workspace_id text NOT NULL,
    create_time  timestamptz NOT NULL,
    enqueued_at  timestamptz
);

-- A trigger keeps the copy exact on every path, including the cascade that removes the
-- deliveries of a deleted endpoint and a replica of the previous version during an upgrade.
CREATE OR REPLACE FUNCTION public.track_pending_webhook_delivery() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        DELETE FROM public.webhook_pending_deliveries WHERE delivery_id = OLD.id;
        RETURN NULL;
    END IF;
    IF NEW.delivered_at IS NOT NULL OR NEW.failed_at IS NOT NULL THEN
        DELETE FROM public.webhook_pending_deliveries WHERE delivery_id = NEW.id;
        RETURN NULL;
    END IF;
    INSERT INTO public.webhook_pending_deliveries (delivery_id, workspace_id, create_time, enqueued_at)
    VALUES (NEW.id, NEW.workspace_id, NEW.create_time, NEW.enqueued_at)
    ON CONFLICT (delivery_id) DO UPDATE
        SET create_time = EXCLUDED.create_time, enqueued_at = EXCLUDED.enqueued_at;
    RETURN NULL;
END $$;

--> statement-breakpoint
CREATE OR REPLACE TRIGGER webhook_deliveries_track_pending
AFTER INSERT OR UPDATE OR DELETE ON public.webhook_deliveries
FOR EACH ROW EXECUTE FUNCTION public.track_pending_webhook_delivery();

--> statement-breakpoint
-- FORCE ROW LEVEL SECURITY hides every row from the owner that runs the copy. Lifting it would
-- lock the table for as long as the copy takes, so the owner gets a policy that only this
-- session satisfies, and it is dropped at the end.
DROP POLICY IF EXISTS webhook_deliveries_migration_read ON public.webhook_deliveries;
CREATE POLICY webhook_deliveries_migration_read ON public.webhook_deliveries
  FOR SELECT TO CURRENT_USER
  USING (current_setting('app.migration_reads_all', true) = 'on');
--> statement-breakpoint
SELECT set_config('app.migration_reads_all', 'on', false);
--> statement-breakpoint
INSERT INTO public.webhook_pending_deliveries (delivery_id, workspace_id, create_time, enqueued_at)
SELECT id, workspace_id, create_time, enqueued_at
  FROM public.webhook_deliveries
 WHERE delivered_at IS NULL AND failed_at IS NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Those settled while the copy ran: the trigger removed nothing, because it came first.
DELETE FROM public.webhook_pending_deliveries p
 WHERE NOT EXISTS (
   SELECT 1 FROM public.webhook_deliveries d
    WHERE d.id = p.delivery_id AND d.delivered_at IS NULL AND d.failed_at IS NULL
 );
--> statement-breakpoint
SELECT set_config('app.migration_reads_all', '', false);
--> statement-breakpoint
DROP POLICY webhook_deliveries_migration_read ON public.webhook_deliveries;
