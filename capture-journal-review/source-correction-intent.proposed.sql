-- REVIEW ONLY: separately authorized post-publication correction intent.
-- This first increment intentionally stops after exact authorized Unfinal;
-- canonical disposition and a new bound publication are not yet enabled.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database()
 OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL
 OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true)
 THEN RAISE EXCEPTION 'unapproved correction target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_source_correction_intents (
 request_id uuid PRIMARY KEY,event_id uuid NOT NULL,game_number text NOT NULL,capture_id text NOT NULL,
 head_receipt_id uuid NOT NULL REFERENCES public.scorekeeper_capture_head_receipts(head_receipt_id),
 intent jsonb NOT NULL CHECK(jsonb_typeof(intent)='object' AND pg_column_size(intent)<=16000),
 requester_key text NOT NULL CHECK(requester_key ~ '^[a-f0-9]{64}$'),
 approver_key text CHECK(approver_key ~ '^[a-f0-9]{64}$' AND approver_key<>requester_key),
 state text NOT NULL CHECK(state IN ('requested','approved','rejected','unfinal_accepted')),
 operation_receipt_id uuid UNIQUE REFERENCES public.scorekeeper_capture_journal_operations(receipt_id) DEFERRABLE INITIALLY DEFERRED,
 requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),approved_at timestamptz,accepted_at timestamptz,
 FOREIGN KEY(event_id,game_number,capture_id) REFERENCES public.scorekeeper_capture_journal_heads(event_id,game_number,capture_id),
 CHECK((state='requested' AND approver_key IS NULL AND approved_at IS NULL AND accepted_at IS NULL AND operation_receipt_id IS NULL) OR (state IN ('approved','rejected') AND approver_key IS NOT NULL AND approved_at IS NOT NULL AND accepted_at IS NULL AND operation_receipt_id IS NULL) OR (state='unfinal_accepted' AND approver_key IS NOT NULL AND approved_at IS NOT NULL AND accepted_at IS NOT NULL AND operation_receipt_id IS NOT NULL))
);
CREATE UNIQUE INDEX scorekeeper_correction_active_head ON public.scorekeeper_source_correction_intents(head_receipt_id) WHERE state<>'rejected';
CREATE FUNCTION public.scorekeeper_correction_intent_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'correction intent immutable'; END IF;
 IF TG_OP='INSERT' THEN
  IF session_user='scorekeeper_correction_requester' AND NEW.state='requested' THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'correction intent role denied';
 END IF;
 IF (to_jsonb(NEW)-'state'-'approver_key'-'approved_at'-'accepted_at'-'operation_receipt_id') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'approver_key'-'approved_at'-'accepted_at'-'operation_receipt_id') THEN RAISE EXCEPTION 'correction intent immutable'; END IF;
 IF OLD.state='requested' AND NEW.state='approved' AND session_user='scorekeeper_correction_approver' THEN
  PERFORM public.scorekeeper_source_assert_unfenced(OLD.event_id,OLD.game_number);
  IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_head_receipts r JOIN public.scorekeeper_capture_publication_links l ON l.publication_receipt_id=r.publication_receipt_id JOIN public.scorekeeper_publish_versions v ON v.event_id=l.event_id AND v.game_number=l.game_number AND v.external_game_id=l.capture_id AND v.revision=l.revision AND v.payload_digest=l.payload_digest JOIN public.scorekeeper_capture_journal_heads h ON h.event_id=l.event_id AND h.game_number=l.game_number AND h.capture_id=l.capture_id JOIN public.scorekeeper_capture_bindings b ON b.event_id=l.event_id AND b.game_number=l.game_number AND b.capture_id=l.capture_id
    WHERE r.head_receipt_id=OLD.head_receipt_id AND l.event_id=OLD.event_id AND l.game_number=OLD.game_number AND l.capture_id=OLD.capture_id AND b.revoked_at IS NULL AND h.operation_count=l.operation_count AND h.journal_digest=l.journal_digest AND OLD.intent->'source'->>'journalDigest'=l.journal_digest AND OLD.intent->'source'->>'revision'=l.revision::text AND OLD.intent->'command'->>'expectedCount'=l.operation_count::text AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_head_invalidations z WHERE z.head_receipt_id=r.head_receipt_id)) THEN RAISE EXCEPTION 'correction source receipt stale'; END IF;
  RETURN NEW;
 END IF;
 IF OLD.state='requested' AND NEW.state='rejected' AND session_user='scorekeeper_correction_approver' THEN RETURN NEW; END IF;
 IF OLD.state='approved' AND NEW.state='unfinal_accepted' AND session_user='scorekeeper_correction_executor' AND NEW.approver_key=OLD.approver_key AND NEW.approved_at=OLD.approved_at THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'correction intent transition denied';
END $$;
CREATE TRIGGER scorekeeper_correction_intent_immutable BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_source_correction_intents FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_intent_guard();

-- The source slot lock is shared with the action fence, journal and publisher.
-- A dedicated executor can consume only the approved exact next operation.
CREATE FUNCTION public.scorekeeper_correction_operation_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE i public.scorekeeper_source_correction_intents%ROWTYPE; BEGIN
 PERFORM public.scorekeeper_source_assert_unfenced(NEW.event_id,NEW.game_number);
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=NEW.event_id AND l.game_number=NEW.game_number) THEN
  IF session_user='scorekeeper_correction_executor' THEN RAISE EXCEPTION 'correction requires prior publication'; END IF; RETURN NEW;
 END IF;
 IF session_user<>'scorekeeper_correction_executor' THEN RAISE EXCEPTION 'independently approved online correction required'; END IF;
 SELECT * INTO i FROM public.scorekeeper_source_correction_intents c WHERE c.event_id=NEW.event_id AND c.game_number=NEW.game_number AND c.capture_id=NEW.capture_id AND c.state='approved' AND c.intent->>'operationDigest'=NEW.operation_digest FOR UPDATE;
 IF NOT FOUND OR NEW.kind<>'record' OR NEW.value->>'type'<>'game_status' OR NEW.value->>'subtype'<>'unfinal' OR i.intent->'command'->>'operationId' IS DISTINCT FROM NEW.operation_id OR i.intent->'command'->>'previousDigest' IS DISTINCT FROM NEW.previous_digest OR (i.intent->'command'->>'expectedCount')::integer+1 IS DISTINCT FROM NEW.operation_index OR i.intent->'command'->'value' IS DISTINCT FROM NEW.value THEN RAISE EXCEPTION 'correction approval mismatch'; END IF;
 UPDATE public.scorekeeper_source_correction_intents SET state='unfinal_accepted',operation_receipt_id=NEW.receipt_id,accepted_at=clock_timestamp() WHERE request_id=i.request_id;
 RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_operation BEFORE INSERT ON public.scorekeeper_capture_journal_operations FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_operation_guard();
CREATE FUNCTION public.scorekeeper_correction_head_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 PERFORM public.scorekeeper_source_assert_unfenced(OLD.event_id,OLD.game_number);
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=OLD.event_id AND l.game_number=OLD.game_number) THEN IF session_user='scorekeeper_correction_executor' THEN RAISE EXCEPTION 'correction requires prior publication'; END IF; RETURN NEW; END IF;
 IF session_user<>'scorekeeper_correction_executor' OR (to_jsonb(NEW)-'operation_count'-'journal_digest') IS DISTINCT FROM (to_jsonb(OLD)-'operation_count'-'journal_digest') OR NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_intents i JOIN public.scorekeeper_capture_journal_operations o ON o.receipt_id=i.operation_receipt_id WHERE i.event_id=OLD.event_id AND i.game_number=OLD.game_number AND i.capture_id=OLD.capture_id AND i.state='unfinal_accepted' AND o.xmin=pg_current_xact_id()::xid AND o.operation_index=NEW.operation_count AND o.operation_digest=NEW.journal_digest AND o.previous_digest=OLD.journal_digest AND NEW.operation_count=OLD.operation_count+1) THEN RAISE EXCEPTION 'correction head update denied'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_head BEFORE UPDATE ON public.scorekeeper_capture_journal_heads FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_head_guard();
CREATE FUNCTION public.scorekeeper_correction_atomic_head() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF NEW.state='unfinal_accepted' AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_journal_operations o JOIN public.scorekeeper_capture_journal_heads h USING(event_id,game_number,capture_id) WHERE o.receipt_id=NEW.operation_receipt_id AND o.event_id=NEW.event_id AND o.game_number=NEW.game_number AND o.capture_id=NEW.capture_id AND h.operation_count=o.operation_index AND h.journal_digest=o.operation_digest) THEN RAISE EXCEPTION 'approved correction must advance exact journal head'; END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER scorekeeper_correction_atomic_head AFTER UPDATE ON public.scorekeeper_source_correction_intents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_atomic_head();

-- Deliberately deny every further publication or aggregate/player mutation of
-- a previously linked game until a future reviewed correction disposition.
-- This temporary isolated guard is not a production rollout policy.
CREATE FUNCTION public.scorekeeper_correction_publish_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE e uuid; g text; BEGIN
 IF TG_OP='DELETE' THEN e:=OLD.event_id;g:=OLD.game_number; ELSE e:=NEW.event_id;g:=NEW.game_number; END IF;
 PERFORM public.scorekeeper_source_assert_unfenced(e,g);
 IF EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=e AND l.game_number=g) THEN RAISE EXCEPTION 'canonical correction disposition required'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE FUNCTION public.scorekeeper_correction_player_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE e uuid;g text;k uuid; BEGIN
 IF TG_OP='DELETE' THEN k:=OLD.game_id; ELSE k:=NEW.game_id; END IF;
 SELECT event_id,game_number INTO e,g FROM public.ftg_games WHERE id=k; PERFORM public.scorekeeper_source_assert_unfenced(e,g);
 IF EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=e AND l.game_number=g) THEN RAISE EXCEPTION 'canonical correction disposition required'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_publish_version BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_publish_versions FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_publish_guard();
CREATE TRIGGER scorekeeper_correction_game BEFORE INSERT OR UPDATE OR DELETE ON public.ftg_games FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_publish_guard();
CREATE TRIGGER scorekeeper_correction_player BEFORE INSERT OR UPDATE OR DELETE ON public.ftg_game_players FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_player_guard();
CREATE FUNCTION public.scorekeeper_correction_block_new_fence() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF NEW.state='held' THEN
  IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'correction fence guard unavailable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(NEW.event_id::text),hashtext(NEW.game_number));
  IF EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_intents i WHERE i.event_id=NEW.event_id AND i.game_number=NEW.game_number AND i.state IN ('approved','unfinal_accepted')) THEN RAISE EXCEPTION 'online correction in progress'; END IF;
 END IF; RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_correction_block_new_fence BEFORE INSERT ON public.scorekeeper_source_action_permits FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_correction_block_new_fence();
REVOKE ALL ON public.scorekeeper_source_correction_intents FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_correction_intent_guard(),public.scorekeeper_correction_operation_guard(),public.scorekeeper_correction_head_guard(),public.scorekeeper_correction_atomic_head(),public.scorekeeper_correction_publish_guard(),public.scorekeeper_correction_player_guard(),public.scorekeeper_correction_block_new_fence() FROM PUBLIC;
COMMIT;
