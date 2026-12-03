-- REVIEW ONLY: exact corrected publication publication_intent and atomic link gate.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database() OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true) THEN RAISE EXCEPTION 'unapproved corrected publication target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_source_correction_publications (
 request_id uuid PRIMARY KEY REFERENCES public.scorekeeper_source_correction_plans(request_id),publication_intent jsonb NOT NULL CHECK(jsonb_typeof(publication_intent)='object' AND pg_column_size(publication_intent)<=16000),reviewer_key text NOT NULL CHECK(reviewer_key ~ '^[a-f0-9]{64}$'),state text NOT NULL DEFAULT 'approved' CHECK(state IN ('approved','committed')),
 publication_receipt_id uuid UNIQUE REFERENCES public.scorekeeper_capture_publication_links(publication_receipt_id),recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),committed_at timestamptz,
 CHECK((state='approved' AND publication_receipt_id IS NULL AND committed_at IS NULL) OR (state='committed' AND publication_receipt_id IS NOT NULL AND committed_at IS NOT NULL))
);
CREATE FUNCTION public.scorekeeper_correction_publication_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'corrected publication immutable'; END IF;
 IF TG_OP='INSERT' THEN IF current_user='scorekeeper_correction_republish_reviewer' AND NEW.state='approved' THEN RETURN NEW; END IF; RAISE EXCEPTION 'corrected publication role denied'; END IF;
 IF session_user<>'scorekeeper_correction_publisher' OR OLD.state<>'approved' OR NEW.state<>'committed' OR (to_jsonb(NEW)-'state'-'publication_receipt_id'-'committed_at') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'publication_receipt_id'-'committed_at') THEN RAISE EXCEPTION 'corrected publication immutable'; END IF; RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_publication_immutable BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_source_correction_publications FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_publication_immutable();
CREATE FUNCTION public.scorekeeper_correction_publication_authorized(e uuid,g text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE a jsonb; BEGIN
 IF session_user<>'scorekeeper_correction_publisher' THEN RAISE EXCEPTION 'canonical correction disposition required'; END IF;
 SELECT q.publication_intent INTO a FROM public.scorekeeper_source_correction_publications q JOIN public.scorekeeper_source_correction_intents i USING(request_id) JOIN public.scorekeeper_source_correction_plans p USING(request_id) JOIN public.scorekeeper_capture_journal_heads h USING(event_id,game_number,capture_id) JOIN public.scorekeeper_capture_bindings b USING(event_id,game_number,capture_id) WHERE i.event_id=e AND i.game_number=g AND q.state='approved' AND b.revoked_at IS NULL AND p.progress=jsonb_array_length(p.plan->'commands') AND p.last_receipt_id::text=q.publication_intent->'proof'->>'lastOperationReceiptId' AND h.operation_count::text=q.publication_intent->'proof'->>'operationCount' AND h.journal_digest=q.publication_intent->'proof'->>'journalDigest';
 IF a IS NULL THEN RAISE EXCEPTION 'corrected publication not authorized'; END IF; RETURN a;
END $$;
CREATE OR REPLACE FUNCTION public.scorekeeper_correction_publish_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE e uuid;g text;a jsonb; BEGIN
 IF TG_OP='DELETE' THEN e:=OLD.event_id;g:=OLD.game_number; ELSE e:=NEW.event_id;g:=NEW.game_number; END IF; PERFORM public.scorekeeper_source_assert_unfenced(e,g);
 IF EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=e AND l.game_number=g) THEN
  a:=public.scorekeeper_correction_publication_authorized(e,g);
  IF TG_TABLE_NAME='scorekeeper_publish_versions' THEN
   IF TG_OP='DELETE' OR NEW.revision<>(a->>'expectedRevision')::bigint+1 OR NEW.payload_digest IS DISTINCT FROM a->>'payloadDigest' OR NOT EXISTS(SELECT 1 FROM public.scorekeeper_publish_versions v WHERE v.event_id=e AND v.game_number=g AND v.revision=(a->>'expectedRevision')::bigint) THEN RAISE EXCEPTION 'corrected publication revision mismatch'; END IF;
  ELSE
   IF TG_OP='DELETE' OR NOT EXISTS(SELECT 1 FROM public.scorekeeper_publish_versions v WHERE v.event_id=e AND v.game_number=g AND v.revision=(a->>'expectedRevision')::bigint+1 AND v.payload_digest=a->>'payloadDigest' AND v.xmin=pg_current_xact_id()::xid) THEN RAISE EXCEPTION 'corrected publication transaction required'; END IF;
  END IF;
 ELSE IF session_user='scorekeeper_correction_publisher' THEN RAISE EXCEPTION 'corrected publication requires prior link'; END IF; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.scorekeeper_correction_player_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE e uuid;g text;k uuid;a jsonb; BEGIN
 IF TG_OP='DELETE' THEN k:=OLD.game_id; ELSE k:=NEW.game_id; END IF;
 SELECT event_id,game_number INTO e,g FROM public.ftg_games WHERE id=k; PERFORM public.scorekeeper_source_assert_unfenced(e,g);
 IF EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=e AND l.game_number=g) THEN
  a:=public.scorekeeper_correction_publication_authorized(e,g);
  IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_publish_versions v WHERE v.event_id=e AND v.game_number=g AND v.revision=(a->>'expectedRevision')::bigint+1 AND v.payload_digest=a->>'payloadDigest' AND v.xmin=pg_current_xact_id()::xid) THEN RAISE EXCEPTION 'corrected publication transaction required'; END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE FUNCTION public.scorekeeper_correction_link_consume() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE a jsonb; BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=NEW.event_id AND l.game_number=NEW.game_number AND l.revision<NEW.revision) THEN RETURN NEW; END IF;
 a:=public.scorekeeper_correction_publication_authorized(NEW.event_id,NEW.game_number);
 IF NEW.revision<>(a->>'expectedRevision')::bigint+1 OR NEW.payload_digest IS DISTINCT FROM a->>'payloadDigest' OR NEW.operation_count::text IS DISTINCT FROM a->'proof'->>'operationCount' OR NEW.journal_digest IS DISTINCT FROM a->'proof'->>'journalDigest' OR NEW.last_operation_receipt_id::text IS DISTINCT FROM a->'proof'->>'lastOperationReceiptId' OR NOT EXISTS(SELECT 1 FROM public.scorekeeper_publish_receipts r WHERE r.receipt_id=NEW.publication_receipt_id AND r.idempotency_key=a->>'idempotencyKey' AND r.expected_revision=(a->>'expectedRevision')::bigint) THEN RAISE EXCEPTION 'corrected publication publication_intent mismatch'; END IF;
 UPDATE public.scorekeeper_source_correction_publications SET state='committed',publication_receipt_id=NEW.publication_receipt_id,committed_at=clock_timestamp() WHERE request_id=(a->>'requestId')::uuid AND state='approved'; IF NOT FOUND THEN RAISE EXCEPTION 'corrected publication consumption denied'; END IF; RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_link_consume AFTER INSERT ON public.scorekeeper_capture_publication_links FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_link_consume();
CREATE FUNCTION public.scorekeeper_correction_publish_atomic() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF session_user='scorekeeper_correction_publisher' AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_publications q JOIN public.scorekeeper_capture_publication_links l ON l.publication_receipt_id=q.publication_receipt_id WHERE q.state='committed' AND l.event_id=NEW.event_id AND l.game_number=NEW.game_number AND l.revision=NEW.revision AND l.payload_digest=NEW.payload_digest AND l.xmin=pg_current_xact_id()::xid) THEN RAISE EXCEPTION 'corrected publication must share exact link transaction'; END IF; RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER scorekeeper_correction_publish_atomic AFTER UPDATE ON public.scorekeeper_publish_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_publish_atomic();
REVOKE ALL ON public.scorekeeper_source_correction_publications FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_correction_publication_immutable(),public.scorekeeper_correction_publication_authorized(uuid,text),public.scorekeeper_correction_link_consume(),public.scorekeeper_correction_publish_atomic() FROM PUBLIC;
COMMIT;
