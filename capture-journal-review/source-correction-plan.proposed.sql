-- REVIEW ONLY. Exact independently reviewed correction sequence, no republication yet.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database() OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true) THEN RAISE EXCEPTION 'unapproved correction plan target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_source_correction_plans (
 request_id uuid PRIMARY KEY REFERENCES public.scorekeeper_source_correction_continuations(request_id),
 plan jsonb NOT NULL CHECK(jsonb_typeof(plan)='object' AND jsonb_typeof(plan->'commands')='array' AND jsonb_array_length(plan->'commands') BETWEEN 1 AND 20 AND pg_column_size(plan)<=65536),
 reviewer_key text NOT NULL CHECK(reviewer_key ~ '^[a-f0-9]{64}$'), progress integer NOT NULL DEFAULT 0 CHECK(progress>=0 AND progress<=jsonb_array_length(plan->'commands')),
 last_receipt_id uuid UNIQUE REFERENCES public.scorekeeper_capture_journal_operations(receipt_id) DEFERRABLE INITIALLY DEFERRED,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),CHECK((progress=0)=(last_receipt_id IS NULL))
);
CREATE FUNCTION public.scorekeeper_correction_plan_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'correction plan immutable'; END IF;
 IF TG_OP='INSERT' THEN IF current_user='scorekeeper_correction_plan_reviewer' AND NEW.progress=0 THEN RETURN NEW; END IF; RAISE EXCEPTION 'correction plan role denied'; END IF;
 IF session_user<>'scorekeeper_correction_executor' OR NEW.progress<>OLD.progress+1 OR (to_jsonb(NEW)-'progress'-'last_receipt_id') IS DISTINCT FROM (to_jsonb(OLD)-'progress'-'last_receipt_id') THEN RAISE EXCEPTION 'correction plan immutable'; END IF; RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_plan_guard BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_source_correction_plans FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_plan_guard();
CREATE FUNCTION public.scorekeeper_correction_plan_atomic() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_journal_operations o JOIN public.scorekeeper_capture_journal_heads h USING(event_id,game_number,capture_id) WHERE o.receipt_id=NEW.last_receipt_id AND h.operation_count=o.operation_index AND h.journal_digest=o.operation_digest) THEN RAISE EXCEPTION 'correction plan must advance exact journal head'; END IF; RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER scorekeeper_correction_plan_atomic AFTER UPDATE ON public.scorekeeper_source_correction_plans DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_plan_atomic();
CREATE OR REPLACE FUNCTION public.scorekeeper_correction_operation_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE i public.scorekeeper_source_correction_intents%ROWTYPE; p public.scorekeeper_source_correction_plans%ROWTYPE; e jsonb; BEGIN
 PERFORM public.scorekeeper_source_assert_unfenced(NEW.event_id,NEW.game_number);
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=NEW.event_id AND l.game_number=NEW.game_number) THEN
  IF session_user='scorekeeper_correction_executor' THEN RAISE EXCEPTION 'correction requires prior publication'; END IF; RETURN NEW;
 END IF;
 IF session_user<>'scorekeeper_correction_executor' THEN RAISE EXCEPTION 'independently approved online correction required'; END IF;
 SELECT * INTO i FROM public.scorekeeper_source_correction_intents c WHERE c.event_id=NEW.event_id AND c.game_number=NEW.game_number AND c.capture_id=NEW.capture_id AND c.state='approved' AND c.intent->>'operationDigest'=NEW.operation_digest FOR UPDATE;
 IF NOT FOUND THEN
  SELECT q.* INTO p FROM public.scorekeeper_source_correction_plans q JOIN public.scorekeeper_source_correction_intents c USING(request_id) WHERE c.event_id=NEW.event_id AND c.game_number=NEW.game_number AND c.capture_id=NEW.capture_id AND c.state='unfinal_accepted' FOR UPDATE OF q;
  IF NOT FOUND OR p.progress>=jsonb_array_length(p.plan->'commands') THEN RAISE EXCEPTION 'correction plan unavailable'; END IF;
  e:=p.plan->'commands'->p.progress;
  IF e->>'operationDigest' IS DISTINCT FROM NEW.operation_digest OR e->'command'->>'operationId' IS DISTINCT FROM NEW.operation_id OR e->'command'->>'previousDigest' IS DISTINCT FROM NEW.previous_digest OR (e->'command'->>'expectedCount')::integer+1 IS DISTINCT FROM NEW.operation_index OR e->'command'->>'kind' IS DISTINCT FROM NEW.kind OR e->'command'->'value' IS DISTINCT FROM NEW.value THEN RAISE EXCEPTION 'correction plan mismatch'; END IF;
  UPDATE public.scorekeeper_source_correction_plans SET progress=progress+1,last_receipt_id=NEW.receipt_id WHERE request_id=p.request_id;
  RETURN NEW;
 END IF;
 IF NEW.kind<>'record' OR NEW.value->>'type'<>'game_status' OR NEW.value->>'subtype'<>'unfinal' OR i.intent->'command'->>'operationId' IS DISTINCT FROM NEW.operation_id OR i.intent->'command'->>'previousDigest' IS DISTINCT FROM NEW.previous_digest OR (i.intent->'command'->>'expectedCount')::integer+1 IS DISTINCT FROM NEW.operation_index OR i.intent->'command'->'value' IS DISTINCT FROM NEW.value THEN RAISE EXCEPTION 'correction approval mismatch'; END IF;
 UPDATE public.scorekeeper_source_correction_intents SET state='unfinal_accepted',operation_receipt_id=NEW.receipt_id,accepted_at=clock_timestamp() WHERE request_id=i.request_id;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.scorekeeper_correction_head_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 PERFORM public.scorekeeper_source_assert_unfenced(OLD.event_id,OLD.game_number);
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=OLD.event_id AND l.game_number=OLD.game_number) THEN IF session_user='scorekeeper_correction_executor' THEN RAISE EXCEPTION 'correction requires prior publication'; END IF; RETURN NEW; END IF;
 IF session_user<>'scorekeeper_correction_executor' OR (to_jsonb(NEW)-'operation_count'-'journal_digest') IS DISTINCT FROM (to_jsonb(OLD)-'operation_count'-'journal_digest') OR NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_intents i LEFT JOIN public.scorekeeper_source_correction_plans p USING(request_id) JOIN public.scorekeeper_capture_journal_operations o ON o.receipt_id=COALESCE(p.last_receipt_id,i.operation_receipt_id) WHERE i.event_id=OLD.event_id AND i.game_number=OLD.game_number AND i.capture_id=OLD.capture_id AND i.state='unfinal_accepted' AND o.xmin=pg_current_xact_id()::xid AND o.operation_index=NEW.operation_count AND o.operation_digest=NEW.journal_digest AND o.previous_digest=OLD.journal_digest AND NEW.operation_count=OLD.operation_count+1) THEN RAISE EXCEPTION 'correction head update denied'; END IF;
 RETURN NEW;
END $$;

REVOKE ALL ON public.scorekeeper_source_correction_plans FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_correction_plan_guard(),public.scorekeeper_correction_plan_atomic() FROM PUBLIC;
COMMIT;
