-- REVIEW ONLY: settled correction lineage is historical, not a permanent action fence.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database() OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true) THEN RAISE EXCEPTION 'unapproved repeated correction target'; END IF;
END $$;
CREATE OR REPLACE FUNCTION public.scorekeeper_correction_operation_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE i public.scorekeeper_source_correction_intents%ROWTYPE; p public.scorekeeper_source_correction_plans%ROWTYPE; e jsonb; BEGIN
 PERFORM public.scorekeeper_source_assert_unfenced(NEW.event_id,NEW.game_number);
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_publication_links l WHERE l.event_id=NEW.event_id AND l.game_number=NEW.game_number) THEN
  IF session_user='scorekeeper_correction_executor' THEN RAISE EXCEPTION 'correction requires prior publication'; END IF; RETURN NEW;
 END IF;
 IF session_user<>'scorekeeper_correction_executor' THEN RAISE EXCEPTION 'independently approved online correction required'; END IF;
 SELECT * INTO i FROM public.scorekeeper_source_correction_intents c WHERE c.event_id=NEW.event_id AND c.game_number=NEW.game_number AND c.capture_id=NEW.capture_id AND c.state='approved' AND c.intent->>'operationDigest'=NEW.operation_digest FOR UPDATE;
 IF NOT FOUND THEN
  SELECT q.* INTO p FROM public.scorekeeper_source_correction_plans q JOIN public.scorekeeper_source_correction_intents c USING(request_id) WHERE c.event_id=NEW.event_id AND c.game_number=NEW.game_number AND c.capture_id=NEW.capture_id AND c.state='unfinal_accepted' AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_publications z WHERE z.request_id=c.request_id AND z.state='committed') FOR UPDATE OF q;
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


CREATE OR REPLACE FUNCTION public.scorekeeper_correction_block_new_fence() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF NEW.state='held' THEN
  IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'correction fence guard unavailable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(NEW.event_id::text),hashtext(NEW.game_number));
  IF EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_intents i WHERE i.event_id=NEW.event_id AND i.game_number=NEW.game_number AND i.state IN ('approved','unfinal_accepted') AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_source_correction_publications z WHERE z.request_id=i.request_id AND z.state='committed')) THEN RAISE EXCEPTION 'online correction in progress'; END IF;
 END IF; RETURN NEW;
END $$;

COMMIT;
