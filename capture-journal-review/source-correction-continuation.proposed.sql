-- REVIEW ONLY: immutable source acknowledgment of independently read canonical disposition.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database() OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true) THEN RAISE EXCEPTION 'unapproved correction continuation target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_source_correction_continuations (
 request_id uuid PRIMARY KEY REFERENCES public.scorekeeper_source_correction_intents(request_id),
 canonical_receipt_id uuid NOT NULL UNIQUE,
 canonical_disposition jsonb NOT NULL CHECK(jsonb_typeof(canonical_disposition)='object' AND pg_column_size(canonical_disposition)<=65536),
 continuation_receipt_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION public.scorekeeper_correction_continuation_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP<>'INSERT' OR current_user<>'scorekeeper_correction_continuation_writer' THEN RAISE EXCEPTION 'correction continuation immutable or role denied'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_continuation_immutable BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_source_correction_continuations FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_continuation_immutable();
REVOKE ALL ON public.scorekeeper_source_correction_continuations FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_correction_continuation_immutable() FROM PUBLIC;
COMMIT;
