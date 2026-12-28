-- The salt of the public id of a publisher.
--
-- The id is a digest of the workspace id. Without a salt, whoever guesses a workspace id can
-- compute the digest and confirm that the workspace exists. Each installation has its own salt,
-- and changing it changes every publisher id that clients have stored.
CREATE TABLE IF NOT EXISTS public.publisher_salt (
    only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
    salt     text    NOT NULL
);

--> statement-breakpoint
INSERT INTO public.publisher_salt (salt)
VALUES (gen_random_uuid()::text || gen_random_uuid()::text)
ON CONFLICT DO NOTHING;
