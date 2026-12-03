-- REVIEW ONLY: source-side append journal, separate from existing publish migration.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database()
 OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL
 OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true)
 THEN RAISE EXCEPTION 'unapproved journal migration target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_capture_journal_heads (
 event_id uuid NOT NULL REFERENCES public.ftg_events(id), game_number text NOT NULL, capture_id text NOT NULL,
 game_id text NOT NULL UNIQUE, organization_id text NOT NULL, team_season_id text NOT NULL,
 genesis_receipt_id uuid NOT NULL UNIQUE, operation_count integer NOT NULL DEFAULT 0 CHECK(operation_count BETWEEN 0 AND 10000),
 journal_digest text NOT NULL CHECK(journal_digest ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(event_id,game_number), UNIQUE(event_id,game_number,capture_id),
 CHECK(game_id ~ '^[1-9][0-9]{0,15}$' AND organization_id ~ '^[1-9][0-9]{0,15}$' AND team_season_id ~ '^[1-9][0-9]{0,15}$')
);
CREATE TABLE public.scorekeeper_capture_journal_operations (
 event_id uuid NOT NULL, game_number text NOT NULL, capture_id text NOT NULL,
 operation_index integer NOT NULL CHECK(operation_index BETWEEN 1 AND 10000), operation_id text NOT NULL,
 previous_digest text NOT NULL CHECK(previous_digest ~ '^[a-f0-9]{64}$'),
 operation_digest text NOT NULL CHECK(operation_digest ~ '^[a-f0-9]{64}$'),
 kind text NOT NULL CHECK(kind IN ('record','undo')), value jsonb NOT NULL CHECK(jsonb_typeof(value)='object' AND pg_column_size(value)<=16384),
 receipt_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(event_id,game_number,operation_index), UNIQUE(event_id,game_number,operation_id),
 FOREIGN KEY(event_id,game_number,capture_id) REFERENCES public.scorekeeper_capture_journal_heads(event_id,game_number,capture_id)
);
CREATE FUNCTION public.scorekeeper_journal_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'accepted journal operation is immutable'; END $$;
CREATE TRIGGER scorekeeper_journal_immutable BEFORE UPDATE OR DELETE ON public.scorekeeper_capture_journal_operations FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_journal_immutable();
REVOKE ALL ON public.scorekeeper_capture_journal_heads,public.scorekeeper_capture_journal_operations FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_journal_immutable() FROM PUBLIC;
COMMIT;
