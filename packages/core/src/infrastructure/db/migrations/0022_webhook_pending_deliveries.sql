-- The webhook deliveries that are not settled, kept outside row-level security.
--
-- The reconciler has no workspace of its own, so it used to visit every workspace in
-- webhook_workspaces to find work: about 2.6 ms each, more than its 30 s interval from 11,600
-- workspaces on (#231). This table gives it the work directly, so an idle sweep reads nothing.
-- It holds ids and times; payloads, endpoints and secrets stay under RLS.
CREATE TABLE public.webhook_pending_deliveries (
    delivery_id  text PRIMARY KEY,
    workspace_id text NOT NULL,
    create_time  timestamptz NOT NULL,
    enqueued_at  timestamptz
);

-- A trigger keeps the copy exact on every path, including the cascade that removes the
-- deliveries of a deleted endpoint and a replica of the previous version during an upgrade.
CREATE FUNCTION public.track_pending_webhook_delivery() RETURNS trigger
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

CREATE TRIGGER webhook_deliveries_track_pending
AFTER INSERT OR UPDATE OR DELETE ON public.webhook_deliveries
FOR EACH ROW EXECUTE FUNCTION public.track_pending_webhook_delivery();

-- The owner is bound by FORCE ROW LEVEL SECURITY, which would hide every row from this
-- statement, so it is lifted for the copy and restored in the same transaction.
ALTER TABLE public.webhook_deliveries NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.webhook_pending_deliveries (delivery_id, workspace_id, create_time, enqueued_at)
SELECT id, workspace_id, create_time, enqueued_at
  FROM public.webhook_deliveries
 WHERE delivered_at IS NULL AND failed_at IS NULL;
ALTER TABLE public.webhook_deliveries FORCE ROW LEVEL SECURITY;
