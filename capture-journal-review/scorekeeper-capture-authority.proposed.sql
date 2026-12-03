-- REVIEW ONLY, separate from approved backend #3 and the two journal tables.
-- The capture operator/writer must never create, replace or revoke this link.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database()
 OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL
 OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true)
 THEN RAISE EXCEPTION 'unapproved capture authority target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_capture_bindings (
 event_id uuid NOT NULL REFERENCES public.ftg_events(id),game_number text NOT NULL,capture_id text NOT NULL,
 canonical_game_id text NOT NULL UNIQUE,organization_id text NOT NULL,team_season_id text NOT NULL,
 assignment_scope_digest char(64) NOT NULL CHECK(assignment_scope_digest ~ '^[a-f0-9]{64}$'),
 roster_player_ids jsonb NOT NULL CHECK(jsonb_typeof(roster_player_ids)='array' AND jsonb_array_length(roster_player_ids) BETWEEN 1 AND 200),
 review_reference text NOT NULL CHECK(review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),reviewed_at timestamptz NOT NULL,
 revoked_at timestamptz,lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard),
 PRIMARY KEY(event_id,game_number),UNIQUE(event_id,game_number,capture_id),
 CHECK(game_number ~ '^[1-9][0-9]{0,9}$' AND capture_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
 CHECK(canonical_game_id ~ '^[1-9][0-9]{0,15}$' AND organization_id ~ '^[1-9][0-9]{0,15}$' AND team_season_id ~ '^[1-9][0-9]{0,15}$')
);
CREATE FUNCTION public.scorekeeper_capture_binding_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'capture binding is immutable'; END IF;
 IF (to_jsonb(NEW)-'revoked_at'-'lock_guard') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at'-'lock_guard')
 OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN RAISE EXCEPTION 'capture binding is immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_capture_binding_immutable BEFORE UPDATE OR DELETE ON public.scorekeeper_capture_bindings FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_capture_binding_immutable();
-- Dedicated capture budget: the prior reviewed publication budget remains untouched.
CREATE TABLE public.scorekeeper_capture_rate_windows (
 operator_id text NOT NULL,operation text NOT NULL CHECK(operation IN ('open','append')),
 window_start_ms bigint NOT NULL CHECK(window_start_ms>=0),used integer NOT NULL CHECK(used>0),PRIMARY KEY(operator_id,operation)
);
REVOKE ALL ON public.scorekeeper_capture_bindings,public.scorekeeper_capture_rate_windows FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_capture_binding_immutable() FROM PUBLIC;
COMMIT;
