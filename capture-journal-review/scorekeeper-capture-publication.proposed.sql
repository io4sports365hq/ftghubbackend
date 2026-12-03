-- REVIEW ONLY: distinct source-side publication links and independent receipts.
-- Neither this nor the source authority/journal tables are an approved migration.
BEGIN;
DO $$ BEGIN
 IF nullif(current_setting('io4.approved_migration_database',true),'') IS DISTINCT FROM current_database()
 OR nullif(current_setting('io4.approved_migration_branch',true),'') IS NULL
 OR current_setting('io4.approved_migration_branch',true) IS DISTINCT FROM current_setting('neon.branch_id',true)
 THEN RAISE EXCEPTION 'unapproved capture publication target'; END IF;
END $$;
CREATE TABLE public.scorekeeper_capture_publication_links(
 publication_receipt_id uuid PRIMARY KEY REFERENCES public.scorekeeper_publish_receipts(receipt_id),
 event_id uuid NOT NULL,game_number text NOT NULL,capture_id text NOT NULL,revision bigint NOT NULL CHECK(revision>0),
 source_game_id uuid NOT NULL REFERENCES public.ftg_games(id),canonical_game_id text NOT NULL,organization_id text NOT NULL,team_season_id text NOT NULL,
 genesis_receipt_id uuid NOT NULL,last_operation_receipt_id uuid NOT NULL REFERENCES public.scorekeeper_capture_journal_operations(receipt_id),
 operation_count integer NOT NULL CHECK(operation_count BETWEEN 2 AND 10000),journal_digest char(64) NOT NULL CHECK(journal_digest ~ '^[a-f0-9]{64}$'),
 payload_digest char(64) NOT NULL CHECK(payload_digest ~ '^[a-f0-9]{64}$'),source_stamp char(64) NOT NULL CHECK(source_stamp ~ '^[a-f0-9]{64}$'),
 our_score integer NOT NULL CHECK(our_score BETWEEN 0 AND 9999),opponent_score integer NOT NULL CHECK(opponent_score BETWEEN 0 AND 9999),
 linked_at timestamptz NOT NULL DEFAULT now(),UNIQUE(event_id,game_number,revision),
 FOREIGN KEY(event_id,game_number,capture_id) REFERENCES public.scorekeeper_capture_journal_heads(event_id,game_number,capture_id)
);
CREATE TABLE public.scorekeeper_capture_head_receipts(
 publication_receipt_id uuid PRIMARY KEY REFERENCES public.scorekeeper_capture_publication_links(publication_receipt_id),
 head_receipt_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),attested_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.scorekeeper_capture_head_invalidations(
 head_receipt_id uuid PRIMARY KEY REFERENCES public.scorekeeper_capture_head_receipts(head_receipt_id),
 authority_receipt_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 reason text NOT NULL CHECK(reason IN ('source_changed','capture_corrected','game_unfinalized','provenance_revoked')),
 observation jsonb NOT NULL CHECK(jsonb_typeof(observation)='object' AND pg_column_size(observation)<=2000),
 invalidated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Even the restricted publisher cannot retroactively attach a journal to a
-- prior publication. All three source rows must be newly written in the same
-- transaction as the link, with the exact receipt/revision/payload binding.
CREATE FUNCTION public.scorekeeper_capture_link_same_transaction() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.scorekeeper_publish_receipts r JOIN public.scorekeeper_publish_versions v ON v.event_id=r.event_id AND v.game_number=r.game_number AND v.external_game_id=r.external_game_id JOIN public.ftg_games g ON g.event_id=v.event_id AND g.game_number=v.game_number AND g.external_game_id=v.external_game_id
  WHERE r.receipt_id=NEW.publication_receipt_id AND r.event_id=NEW.event_id AND r.game_number=NEW.game_number AND r.external_game_id=NEW.capture_id AND r.committed_revision=NEW.revision AND v.revision=NEW.revision AND r.payload_digest=NEW.payload_digest AND v.payload_digest=NEW.payload_digest AND g.id=NEW.source_game_id AND g.status='final'
  AND r.xmin=pg_current_xact_id()::xid AND v.xmin=pg_current_xact_id()::xid AND g.xmin=pg_current_xact_id()::xid) THEN RAISE EXCEPTION 'capture link must share publication transaction'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scorekeeper_capture_link_same_transaction BEFORE INSERT ON public.scorekeeper_capture_publication_links FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_capture_link_same_transaction();
CREATE FUNCTION public.scorekeeper_capture_publication_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'capture publication evidence is immutable'; END $$;
CREATE TRIGGER scorekeeper_capture_links_immutable BEFORE UPDATE OR DELETE ON public.scorekeeper_capture_publication_links FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_capture_publication_immutable();
CREATE TRIGGER scorekeeper_capture_receipts_immutable BEFORE UPDATE OR DELETE ON public.scorekeeper_capture_head_receipts FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_capture_publication_immutable();
CREATE TRIGGER scorekeeper_capture_invalidations_immutable BEFORE UPDATE OR DELETE ON public.scorekeeper_capture_head_invalidations FOR EACH ROW EXECUTE FUNCTION public.scorekeeper_capture_publication_immutable();
REVOKE ALL ON public.scorekeeper_capture_publication_links,public.scorekeeper_capture_head_receipts,public.scorekeeper_capture_head_invalidations FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_capture_publication_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.scorekeeper_capture_link_same_transaction() FROM PUBLIC;
COMMIT;
