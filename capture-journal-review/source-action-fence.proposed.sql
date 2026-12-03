-- REVIEW ONLY. Separate proposed relation and source mutation guards.
-- Do not apply to any shared or protected target without independent approval.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database()
 OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL
 OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true)
 THEN RAISE EXCEPTION 'unapproved action fence target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_source_action_permits (
 action_id uuid NOT NULL, event_id uuid NOT NULL, game_number text NOT NULL,
 action_body jsonb NOT NULL CHECK(jsonb_typeof(action_body)='object' AND pg_column_size(action_body)<=65536),
 state text NOT NULL CHECK(state IN ('held','committed','aborted')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 resolved_at timestamptz,
 PRIMARY KEY(action_id,event_id,game_number),
 CHECK(game_number ~ '^[1-9][0-9]{0,9}$'),
 CHECK((state='held')=(resolved_at IS NULL))
);
CREATE UNIQUE INDEX scorekeeper_source_action_one_held_slot ON public.scorekeeper_source_action_permits(event_id,game_number) WHERE state='held';
CREATE FUNCTION public.scorekeeper_source_action_permit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='INSERT' THEN
  IF (current_user='scorekeeper_source_fence_acquirer' AND NEW.state='held') OR (current_user='scorekeeper_source_fence_reconciler' AND NEW.state='aborted') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'source permit role denied';
 END IF;
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'source permit history is immutable'; END IF;
 IF current_user<>'scorekeeper_source_fence_reconciler' OR OLD.state<>'held' OR NEW.state NOT IN ('committed','aborted')
 OR (to_jsonb(NEW)-'state'-'resolved_at') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'resolved_at')
 THEN RAISE EXCEPTION 'source permit history is immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_source_action_permit_immutable BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_source_action_permits FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_action_permit_immutable();

-- Guard runs with the schema owner's read permission, not the source writer's;
-- no permit-table grants are needed by legacy publishers or journal writers.
-- The owner must be a separately controlled, non-runtime role. Enforce READ
-- COMMITTED because a stale transaction snapshot must never miss a held permit.
CREATE FUNCTION public.scorekeeper_source_assert_unfenced(e uuid,g text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF e IS NULL OR g IS NULL OR current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'source fence guard unavailable'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext(e::text),hashtext(g));
 IF EXISTS(SELECT 1 FROM public.scorekeeper_source_action_permits p WHERE p.event_id=e AND p.game_number=g AND p.state='held') THEN RAISE EXCEPTION 'source action fenced'; END IF;
END $$;
CREATE FUNCTION public.scorekeeper_source_guard_slot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN
 IF TG_OP='UPDATE' AND (OLD.event_id,OLD.game_number) IS DISTINCT FROM (NEW.event_id,NEW.game_number) THEN RAISE EXCEPTION 'source slot identity immutable'; END IF;
 IF TG_OP='DELETE' THEN PERFORM public.scorekeeper_source_assert_unfenced(OLD.event_id,OLD.game_number); RETURN OLD; END IF;
 PERFORM public.scorekeeper_source_assert_unfenced(NEW.event_id,NEW.game_number); RETURN NEW;
END $$;
CREATE FUNCTION public.scorekeeper_source_guard_player() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE e uuid; g text; k uuid; BEGIN
 IF TG_OP='UPDATE' AND OLD.game_id IS DISTINCT FROM NEW.game_id THEN RAISE EXCEPTION 'source game identity immutable'; END IF;
 IF TG_OP='DELETE' THEN k:=OLD.game_id; ELSE k:=NEW.game_id; END IF;
 SELECT event_id,game_number INTO e,g FROM public.ftg_games WHERE id=k;
 PERFORM public.scorekeeper_source_assert_unfenced(e,g);
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE FUNCTION public.scorekeeper_source_guard_invalidation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE e uuid; g text; BEGIN
 SELECT l.event_id,l.game_number INTO e,g FROM public.scorekeeper_capture_head_receipts h JOIN public.scorekeeper_capture_publication_links l ON l.publication_receipt_id=h.publication_receipt_id WHERE h.head_receipt_id=NEW.head_receipt_id;
 PERFORM public.scorekeeper_source_assert_unfenced(e,g); RETURN NEW;
END $$;
CREATE FUNCTION public.scorekeeper_source_guard_assignment() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE e uuid; BEGIN
 IF TG_OP='UPDATE' AND (OLD.event_slug,OLD.game_number,OLD.capture_id) IS DISTINCT FROM (NEW.event_slug,NEW.game_number,NEW.capture_id) THEN RAISE EXCEPTION 'source assignment identity immutable'; END IF;
 IF TG_OP='INSERT' THEN
  SELECT id INTO e FROM public.ftg_events WHERE slug=NEW.event_slug;
  PERFORM public.scorekeeper_source_assert_unfenced(e,NEW.game_number); RETURN NEW;
 END IF;
 SELECT id INTO e FROM public.ftg_events WHERE slug=OLD.event_slug; PERFORM public.scorekeeper_source_assert_unfenced(e,OLD.game_number);
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE FUNCTION public.scorekeeper_source_guard_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ DECLARE g text; BEGIN
 FOR g IN SELECT game_number FROM public.scorekeeper_capture_bindings WHERE event_id=OLD.id ORDER BY game_number COLLATE "C" LOOP
  PERFORM public.scorekeeper_source_assert_unfenced(OLD.id,g);
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_fence_journal_head BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_capture_journal_heads FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_slot();
CREATE TRIGGER scorekeeper_fence_journal_operation BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_capture_journal_operations FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_slot();
CREATE TRIGGER scorekeeper_fence_publish_version BEFORE INSERT OR UPDATE OR DELETE ON public.scorekeeper_publish_versions FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_slot();
CREATE TRIGGER scorekeeper_fence_game BEFORE INSERT OR UPDATE OR DELETE ON public.ftg_games FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_slot();
CREATE TRIGGER scorekeeper_fence_player BEFORE INSERT OR UPDATE OR DELETE ON public.ftg_game_players FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_player();
CREATE TRIGGER scorekeeper_fence_binding BEFORE UPDATE OF revoked_at OR DELETE ON public.scorekeeper_capture_bindings FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_slot();
CREATE TRIGGER scorekeeper_fence_invalidation BEFORE INSERT ON public.scorekeeper_capture_head_invalidations FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_invalidation();
CREATE TRIGGER scorekeeper_fence_assignment BEFORE INSERT OR UPDATE OF scope,event_slug,game_number,capture_id OR DELETE ON public.scorekeeper_operator_assignments FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_assignment();
CREATE TRIGGER scorekeeper_fence_event BEFORE UPDATE OF id,slug OR DELETE ON public.ftg_events FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_source_guard_event();
REVOKE ALL ON public.scorekeeper_source_action_permits FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_source_action_permit_immutable(),public.scorekeeper_source_assert_unfenced(uuid,text),public.scorekeeper_source_guard_slot(),public.scorekeeper_source_guard_player(),public.scorekeeper_source_guard_invalidation(),public.scorekeeper_source_guard_assignment(),public.scorekeeper_source_guard_event() FROM PUBLIC;
COMMIT;
