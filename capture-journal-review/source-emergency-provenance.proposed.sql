-- REVIEW ONLY: emergency quarantine is immediately durable; revocation waits for settled permit.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database() OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true) THEN RAISE EXCEPTION 'unapproved emergency target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_source_emergency_quarantines (
 request_id uuid PRIMARY KEY,event_id uuid NOT NULL,game_number text NOT NULL,capture_id text NOT NULL,
 intent jsonb NOT NULL CHECK(jsonb_typeof(intent)='object' AND pg_column_size(intent)<=2000),officer_key text NOT NULL CHECK(officer_key ~ '^[a-f0-9]{64}$'),
 quarantine_receipt_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(event_id,game_number),FOREIGN KEY(event_id,game_number,capture_id) REFERENCES public.scorekeeper_capture_bindings(event_id,game_number,capture_id)
);
CREATE TABLE public.scorekeeper_source_emergency_revocations (
 request_id uuid PRIMARY KEY REFERENCES public.scorekeeper_source_emergency_quarantines(request_id),
 revoker_key text NOT NULL CHECK(revoker_key ~ '^[a-f0-9]{64}$'),revocation_receipt_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION public.scorekeeper_source_emergency_quarantine_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF TG_OP<>'INSERT' OR session_user<>'scorekeeper_emergency_provenance_officer' OR current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'emergency quarantine immutable or role denied'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext(NEW.event_id::text),hashtext(NEW.game_number)); RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_source_emergency_quarantine_guard BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_source_emergency_quarantines FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_emergency_quarantine_guard();
CREATE FUNCTION public.scorekeeper_source_emergency_revocation_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF TG_OP<>'INSERT' OR session_user<>'scorekeeper_emergency_provenance_revoker' OR NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_emergency_quarantines q JOIN public.scorekeeper_capture_bindings b USING(event_id,game_number,capture_id) WHERE q.request_id=NEW.request_id AND q.officer_key<>NEW.revoker_key AND b.revoked_at IS NOT NULL AND b.xmin=pg_current_xact_id()::xid) THEN RAISE EXCEPTION 'emergency revocation immutable or role denied'; END IF; RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_source_emergency_revocation_guard BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_source_emergency_revocations FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_emergency_revocation_guard();
CREATE FUNCTION public.scorekeeper_source_emergency_atomic_revoke() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF session_user='scorekeeper_emergency_provenance_revoker' AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_emergency_quarantines q JOIN public.scorekeeper_source_emergency_revocations r USING(request_id) WHERE q.event_id=NEW.event_id AND q.game_number=NEW.game_number AND q.capture_id=NEW.capture_id AND r.xmin=pg_current_xact_id()::xid) THEN RAISE EXCEPTION 'emergency revocation must share receipt transaction'; END IF; RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER scorekeeper_source_emergency_atomic_revoke AFTER UPDATE ON public.scorekeeper_capture_bindings DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_emergency_atomic_revoke();
CREATE OR REPLACE FUNCTION public.scorekeeper_source_assert_unfenced(e uuid,g text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF e IS NULL OR g IS NULL OR current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'source fence guard unavailable'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext(e::text),hashtext(g));
 IF EXISTS(SELECT 1 FROM public.scorekeeper_source_action_permits p WHERE p.event_id=e AND p.game_number=g AND p.state='held') THEN RAISE EXCEPTION 'source action fenced'; END IF;
 IF session_user NOT IN ('scorekeeper_emergency_provenance_revoker','scorekeeper_capture_attestor') AND EXISTS(SELECT 1 FROM public.scorekeeper_source_emergency_quarantines q WHERE q.event_id=e AND q.game_number=g) THEN RAISE EXCEPTION 'source provenance quarantined'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.scorekeeper_correction_block_new_fence() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF NEW.state='held' THEN
  IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'correction fence guard unavailable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(NEW.event_id::text),hashtext(NEW.game_number));
  IF EXISTS(SELECT 1 FROM public.scorekeeper_source_emergency_quarantines q WHERE q.event_id=NEW.event_id AND q.game_number=NEW.game_number) THEN RAISE EXCEPTION 'source provenance quarantined'; END IF;
  IF EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_intents i WHERE i.event_id=NEW.event_id AND i.game_number=NEW.game_number AND i.state IN ('approved','unfinal_accepted') AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_publications z WHERE z.request_id=i.request_id AND z.state='committed')) THEN RAISE EXCEPTION 'online correction in progress'; END IF;
 END IF; RETURN NEW;
END $$;


REVOKE ALL ON public.scorekeeper_source_emergency_quarantines,public.scorekeeper_source_emergency_revocations FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_source_emergency_quarantine_guard(),public.scorekeeper_source_emergency_revocation_guard(),public.scorekeeper_source_emergency_atomic_revoke() FROM PUBLIC;
COMMIT;
