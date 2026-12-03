import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {IncomingMessage} from 'node:http';
import {Socket} from 'node:net';
import {createCaptureJournal,JOURNAL_ROLE} from './scorekeeper-capture-journal.proposed.js';
import {captureOwnerKey,assignmentScopeDigest,createScopedCaptureJournal} from './scorekeeper-capture-authority.proposed.js';
import {createCapturePublicationPolicy,createCaptureHeadAuthority,ATTESTOR_ROLE} from './scorekeeper-capture-publication.proposed.js';
import {commitHubPublish} from '../lib/hub-atomic-publish.proposed.js';
import {createTransactionalDelegation} from '../lib/hub-transactional-delegation.proposed.js';
const database='scorekeeper_journal_fixture',branch='br-fictional-source-journal',password='fictional-ci-only-password';
const scope={eventId:'00000000-0000-4000-8000-000000000091',gameNumber:'1',captureId:'1700000000000.25',gameId:'91',organizationId:'81',teamSeasonId:'82'};
const req=(command,verifiedScope=scope)=>({fictionalScope:verifiedScope,body:{command}});
const event=(eventId,type='shot',subtype='2pt',points=2)=>({eventId,type,subtype,period:'H1',clockSeconds:null,points,result:type==='shot'?'made':'recorded',recordedAt:'2026-01-02T00:00:00.000Z',details:type==='shot'?{playerId:'7'}:{}});
const cmd=(op,head,kind,value)=>({operationId:op,expectedCount:head.index??head.count,previousDigest:head.digest,kind,value});
test('real PostgreSQL journal accepts exact commands, durable retries, ordered correction, concurrency and atomic recovery',{timeout:60000},async()=>{
 assert.equal(process.env.IO4_SOURCE_JOURNAL_FIXTURE,'YES');const pg=createRequire(import.meta.url)('pg');
 const conf=user=>({host:'127.0.0.1',port:5432,database,user,password,ssl:false,max:4,connectionTimeoutMillis:5000,options:`-c neon.branch_id=${branch}`});
 const admin=new pg.Pool(conf('fixture_owner'));let writer,publisher,attestor;
 try{
  const target=(await admin.query("SELECT current_database() db,current_user AS role,current_setting('neon.branch_id',true) AS branch,(SELECT count(*)::int FROM pg_catalog.pg_tables WHERE schemaname='public') tables")).rows[0];assert.deepEqual(target,{db:database,role:'fixture_owner',branch,tables:0});
  await admin.query('CREATE TABLE public.ftg_events(id uuid PRIMARY KEY,slug text NOT NULL UNIQUE,lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard))');await admin.query('INSERT INTO public.ftg_events(id,slug) VALUES($1,$2)',[scope.eventId,'fictional-event']);
  const c=await admin.connect();try{await c.query("SELECT set_config('io4.approved_migration_database',$1,false),set_config('io4.approved_migration_branch',$2,false)",[database,branch]);await c.query(await readFile(new URL('./scorekeeper-capture-journal.proposed.sql',import.meta.url),'utf8'));}finally{c.release();}
  await admin.query(`CREATE ROLE ${JOURNAL_ROLE} LOGIN NOINHERIT PASSWORD '${password}'; GRANT USAGE ON SCHEMA public TO ${JOURNAL_ROLE}; GRANT SELECT,INSERT ON public.scorekeeper_capture_journal_heads,public.scorekeeper_capture_journal_operations TO ${JOURNAL_ROLE}; GRANT UPDATE(operation_count,journal_digest) ON public.scorekeeper_capture_journal_heads TO ${JOURNAL_ROLE};`);
  writer=new pg.Pool(conf(JOURNAL_ROLE));let allowed=true,genesisAllowed=true;
  const config={enabled:true,connect:()=>writer.connect(),expectedDatabase:database,expectedBranch:branch,authorize:async r=>allowed?r.fictionalScope:null,revalidate:async()=>allowed,authorizeGenesis:async()=>genesisAllowed,normalizeCommand:async(_db,_req,_scope,command)=>command};
  let journal=createCaptureJournal(config);assert.equal(await createCaptureJournal({...config,enabled:false}).open(req()),null);
  genesisAllowed=false;assert.equal(await journal.open(req()),null);genesisAllowed=true;
  const head=await journal.open(req());assert.ok(head);assert.equal(head.count,0);assert.deepEqual(await journal.open(req()),head);
  assert.equal(await journal.open(req(undefined,{...scope,captureId:1700000000000.25})),null);
  assert.equal(await journal.open(req(undefined,{...scope,captureId:'1700000000000.250'})),null);
  assert.equal(await journal.open(req(undefined,{...scope,captureId:'1700000000000.25 '})),null);
  assert.equal(await journal.open(req(undefined,{...scope,gameNumber:'01'})),null);
  assert.equal((await admin.query('SELECT capture_id FROM public.scorekeeper_capture_journal_heads')).rows[0].capture_id,scope.captureId);
  assert.equal(await journal.open(req(undefined,{...scope,captureId:'wrong-capture'})),null);
  const firstCommand=cmd('first',head,'record',event('first-shot'));
  const first=await journal.append(req(firstCommand));assert.equal(first?.index,1);assert.ok(first.receiptId);
  // New runtime instance has no memory of the previous response: retry uses the durable receipt.
  journal=createCaptureJournal(config);assert.deepEqual(await journal.append(req(firstCommand)),first);
  assert.equal(await journal.append(req({...firstCommand,value:event('different')})),null);
  assert.equal(await journal.append(req(cmd('stale',head,'record',event('stale-shot')))),null);
  assert.equal(await journal.append(req(cmd('bad-undo',first,'undo',{eventId:'wrong'}))),null);
  const privateEvent={...event('private'),details:{playerId:'7',note:'fictional private note'}};assert.equal(await journal.append(req(cmd('private',first,'record',privateEvent))),null);
  const secondCommand=cmd('second',first,'record',event('mistake','shot','3pt',3)),competing=cmd('competing',first,'record',event('competing-shot'));
  const pair=await Promise.all([journal.append(req(secondCommand)),journal.append(req(competing))]);assert.equal(pair.filter(Boolean).length,1);const second=pair.find(Boolean),winner=pair[0]?'mistake':'competing-shot';assert.equal(second.index,2);
  const undone=await journal.append(req(cmd('undo',second,'undo',{eventId:winner})));assert.equal(undone?.index,3);
  const final=await journal.append(req(cmd('final',undone,'record',event('final','game_status','final',0))));assert.equal(final?.index,4);
  assert.equal(await journal.append(req(cmd('late',final,'record',event('late-shot')))),null);
  const counts=async()=> (await admin.query('SELECT (SELECT count(*)::int FROM scorekeeper_capture_journal_operations) AS operations,(SELECT operation_count FROM scorekeeper_capture_journal_heads) AS head')).rows[0];
  assert.deepEqual(await counts(),{operations:4,head:4});
  await admin.query('ALTER TABLE public.scorekeeper_capture_journal_heads ADD CONSTRAINT fictional_failure CHECK(operation_count<=4)');
  const reopen=cmd('reopen',final,'record',event('reopen','game_status','unfinal',0));assert.equal(await journal.append(req(reopen)),null);assert.deepEqual(await counts(),{operations:4,head:4});
  await admin.query('ALTER TABLE public.scorekeeper_capture_journal_heads DROP CONSTRAINT fictional_failure');
  const resumed=await journal.append(req(reopen));assert.equal(resumed?.index,5);assert.deepEqual(await journal.append(req(reopen)),resumed);
  assert.equal((await journal.open(req())).count,5);assert.deepEqual(await counts(),{operations:5,head:5});
  await assert.rejects(admin.query('DELETE FROM public.scorekeeper_capture_journal_operations WHERE operation_index=1'),/immutable/);
  const rights=(await admin.query(`SELECT has_table_privilege('${JOURNAL_ROLE}','public.ftg_events','INSERT,UPDATE,DELETE') AS event_write,has_table_privilege('${JOURNAL_ROLE}','public.scorekeeper_capture_journal_operations','UPDATE,DELETE,TRUNCATE') AS operation_mutate`)).rows[0];assert.deepEqual(rights,{event_write:false,operation_mutate:false});
  allowed=false;assert.equal(await journal.open(req()),null);assert.equal(await journal.append(req(reopen)),null);assert.deepEqual(await counts(),{operations:5,head:5});

  // Real independently sourced scope, service credential and existing #3 identity
  // records, not the earlier fixture's pass-through authorization callbacks.
  await admin.query(await readFile(new URL('../docs/sql/scorekeeper-operator-identity.proposed.sql',import.meta.url),'utf8'));
  await admin.query(`ALTER TABLE scorekeeper_operators ADD COLUMN lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard); ALTER TABLE scorekeeper_operator_sessions ADD COLUMN lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard); ALTER TABLE scorekeeper_operator_assignments ADD COLUMN lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard);
   CREATE TABLE ftg_games(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),event_id uuid NOT NULL REFERENCES ftg_events(id),game_number text NOT NULL,external_game_id text NOT NULL,game_date date,game_time time,court text,division text,grade text,format text NOT NULL DEFAULT 'classic',period text,status text NOT NULL DEFAULT 'scheduled',home_team text NOT NULL DEFAULT 'Fictional Legacy Home',away_team text NOT NULL DEFAULT 'Fictional Legacy Opponent',home_score int NOT NULL DEFAULT 0,away_score int NOT NULL DEFAULT 0,home_fouls int NOT NULL DEFAULT 0,away_fouls int,home_quarter_points numeric,away_quarter_points numeric,target_score int,published_at timestamptz,updated_at timestamptz DEFAULT now(),UNIQUE(event_id,game_number));
   CREATE TABLE ftg_game_players(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),game_id uuid NOT NULL REFERENCES ftg_games(id),side text NOT NULL,player_number text,player_name text NOT NULL,pts int NOT NULL,reb int NOT NULL,ast int NOT NULL,stl int NOT NULL,blk int NOT NULL,turnovers int NOT NULL,fouls int NOT NULL,ftm int NOT NULL,ftx int NOT NULL);`);
  await admin.query(await readFile(new URL('../docs/sql/scorekeeper-publish-receipts.uuid.proposed.sql',import.meta.url),'utf8'));
  const authority=await admin.connect();try{await authority.query("SELECT set_config('io4.approved_migration_database',$1,false),set_config('io4.approved_migration_branch',$2,false)",[database,branch]);await authority.query(await readFile(new URL('./scorekeeper-capture-authority.proposed.sql',import.meta.url),'utf8'));await authority.query(await readFile(new URL('./scorekeeper-capture-publication.proposed.sql',import.meta.url),'utf8'));}finally{authority.release();}
  await admin.query(`GRANT SELECT ON public.scorekeeper_operators,public.scorekeeper_operator_sessions,public.scorekeeper_operator_assignments,public.ftg_events,public.ftg_games,public.scorekeeper_publish_versions,public.scorekeeper_capture_bindings TO ${JOURNAL_ROLE}; GRANT UPDATE(lock_guard) ON public.scorekeeper_operators,public.scorekeeper_operator_sessions,public.scorekeeper_operator_assignments,public.ftg_events,public.scorekeeper_capture_bindings TO ${JOURNAL_ROLE}; GRANT SELECT,INSERT,UPDATE ON public.scorekeeper_capture_rate_windows TO ${JOURNAL_ROLE};`);
  const operator='fictional-operator',credential='fictional-isolated-service-credential-only',session='s'.repeat(43),ownerKey=captureOwnerKey(operator),hash=createHash('sha256').update(session).digest('hex');
  const local={ownerKey,eventSlug:'fictional-event',gameNumber:'2',captureId:'1700000000000.75'},prior={...local,gameNumber:'3',captureId:'1700000000000.875'};
  const assigned={version:'scorekeeper-scope-v2-one-team',format:'classic',homeTeam:'Fictional Home',awayTeam:'Fictional Opponent',roster:[{side:'home',player_number:'4',player_name:'Fictional One'},{side:'home',player_number:'5',player_name:'Fictional Two'}]};
  await admin.query('INSERT INTO scorekeeper_operators(operator_id,issuer,subject,active) VALUES($1,$2,$3,true)',[operator,'fictional-issuer','fictional-subject']);
  await admin.query("INSERT INTO scorekeeper_operator_sessions(token_hash,operator_id,expires_at,idle_expires_at) VALUES($1,$2,now()+interval '1 hour',now()+interval '30 minutes')",[hash,operator]);
  for(const [slot,gameId] of [[local,'92'],[prior,'93']]){
   await admin.query("INSERT INTO scorekeeper_operator_assignments(operator_id,event_slug,game_number,capture_id,valid_from,expires_at,active,scope) VALUES($1,$2,$3,$4,now()-interval '1 minute',now()+interval '1 hour',true,$5)",[operator,slot.eventSlug,slot.gameNumber,slot.captureId,assigned]);
   await admin.query("INSERT INTO scorekeeper_capture_bindings(event_id,game_number,capture_id,canonical_game_id,organization_id,team_season_id,assignment_scope_digest,roster_player_ids,review_reference,reviewed_at) VALUES($1,$2,$3,$4,'81','82',$5,$6,'fixture-review',now()-interval '1 minute')",[scope.eventId,slot.gameNumber,slot.captureId,gameId,assignmentScopeDigest(assigned),JSON.stringify(['7','8'])]);
  }
  await admin.query('INSERT INTO ftg_games(event_id,game_number,external_game_id) VALUES($1,$2,$3)',[scope.eventId,prior.gameNumber,prior.captureId]);
  const fixedNow=Date.now();const scoped=createScopedCaptureJournal({enabled:true,credential,identityClient:writer,connect:()=>writer.connect(),expectedDatabase:database,expectedBranch:branch,limits:{open:10,append:14},clock:()=>fixedNow});
  const scopedReq=(command,slot=local,headers={})=>{const request=new IncomingMessage(new Socket());request.method='POST';request.headers={'x-ftg-publish-token':credential,'x-ftg-operator-session':session,...headers};assert.equal(Object.hasOwn(request,'headers'),false);request.body={scope:slot,...(command?{command}:{})};return request;};
  assert.equal(await scoped.open(scopedReq(undefined,local,{'x-ftg-publish-token':'invalid'})),null);
  assert.equal(await scoped.open(scopedReq(undefined,local,{'x-ftg-operator-session':'invalid'})),null);
  assert.equal(await scoped.open(scopedReq(undefined,{...local,ownerKey:'wrong'})),null);
  assert.equal(await scoped.open(scopedReq(undefined,prior)),null);
  const genesis=await scoped.open(scopedReq());assert.equal(genesis?.count,0);assert.deepEqual(await scoped.open(scopedReq()),genesis);
  const badId={...event('bad-id'),details:{playerId:'999'}};assert.equal(await scoped.append(scopedReq(cmd('bad-id',genesis,'record',badId))),null);
  assert.equal(await scoped.append(scopedReq(cmd('private-subtype',genesis,'record',event('private-subtype','foul','Fictional Name',0)))),null);
  const shot=cmd('good',genesis,'record',event('actual-shot'));const accepted=await scoped.append(scopedReq(shot));assert.equal(accepted?.index,1);assert.deepEqual(await scoped.append(scopedReq(shot)),accepted);
  const lineup=cmd('lineup',accepted,'record',{...event('lineup','lineup','set',0),details:{onFloorPlayerIds:['7','8']}});const secondScoped=await scoped.append(scopedReq(lineup));assert.equal(secondScoped?.index,2);
  const aggregate=(id,score)=>({...event(id,'opponent_score','final',0),details:{aggregateScore:score}});
  assert.equal(await scoped.append(scopedReq(cmd('premature-final',secondScoped,'record',event('premature-final','game_status','final',0)))),null);
  const observation=await scoped.append(scopedReq(cmd('aggregate',secondScoped,'record',aggregate('opponent-first',5))));assert.equal(observation?.index,3);
  const gameFinal=await scoped.append(scopedReq(cmd('game-final',observation,'record',event('game-final','game_status','final',0))));assert.equal(gameFinal?.index,4);
  assert.equal(await scoped.append(scopedReq(cmd('late-score',gameFinal,'record',aggregate('late-score',6)))),null);
  const unfinal=await scoped.append(scopedReq(cmd('game-unfinal',gameFinal,'record',event('game-unfinal','game_status','unfinal',0))));assert.equal(unfinal?.index,5);
  const cleared=await scoped.append(scopedReq(cmd('clear-score',unfinal,'record',aggregate('clear-score',null))));assert.equal(cleared?.index,6);
  assert.equal(await scoped.append(scopedReq(cmd('missing-final',cleared,'record',event('missing-final','game_status','final',0)))),null);
  const corrected=await scoped.append(scopedReq(cmd('correct-score',cleared,'record',aggregate('correct-score',4))));assert.equal(corrected?.index,7);
  const finalScoped=await scoped.append(scopedReq(cmd('corrected-final',corrected,'record',event('corrected-final','game_status','final',0))));assert.equal(finalScoped?.index,8);
  assert.equal(await scoped.append(scopedReq(cmd('budget-denial',finalScoped,'undo',{eventId:'corrected-final'}))),null);
  assert.equal((await admin.query("SELECT used FROM scorekeeper_capture_rate_windows WHERE operator_id=$1 AND operation='append'",[operator])).rows[0].used,14);
  const actualHead=(await admin.query('SELECT game_id,organization_id,team_season_id,capture_id,operation_count FROM scorekeeper_capture_journal_heads WHERE event_id=$1 AND game_number=$2',[scope.eventId,local.gameNumber])).rows[0];assert.deepEqual(actualHead,{game_id:'92',organization_id:'81',team_season_id:'82',capture_id:local.captureId,operation_count:8});
  // Real #3 publication transaction plus separate independent reader/writer.
  const publisherRole='fixture_capture_publish';
  await admin.query(`CREATE ROLE ${publisherRole} LOGIN NOINHERIT PASSWORD '${password}'; CREATE ROLE ${ATTESTOR_ROLE} LOGIN NOINHERIT PASSWORD '${password}'; GRANT USAGE ON SCHEMA public TO ${publisherRole},${ATTESTOR_ROLE};
   GRANT SELECT ON public.scorekeeper_operators,public.scorekeeper_operator_sessions,public.scorekeeper_operator_assignments,public.ftg_events,public.ftg_games,public.ftg_game_players,public.scorekeeper_publish_versions,public.scorekeeper_publish_receipts,public.scorekeeper_capture_journal_heads,public.scorekeeper_capture_journal_operations,public.scorekeeper_capture_bindings,public.scorekeeper_capture_publication_links TO ${publisherRole};
   GRANT UPDATE(lock_guard) ON public.scorekeeper_operators,public.scorekeeper_operator_sessions,public.scorekeeper_operator_assignments,public.ftg_events,public.scorekeeper_capture_bindings TO ${publisherRole};
   GRANT INSERT,UPDATE ON public.ftg_games TO ${publisherRole}; GRANT INSERT,DELETE ON public.ftg_game_players TO ${publisherRole}; GRANT INSERT,UPDATE(revision,payload_digest,updated_at) ON public.scorekeeper_publish_versions TO ${publisherRole}; GRANT INSERT ON public.scorekeeper_publish_receipts,public.scorekeeper_capture_publication_links TO ${publisherRole};
   GRANT SELECT ON public.scorekeeper_operator_assignments,public.ftg_events,public.ftg_games,public.ftg_game_players,public.scorekeeper_publish_versions,public.scorekeeper_publish_receipts,public.scorekeeper_capture_journal_heads,public.scorekeeper_capture_journal_operations,public.scorekeeper_capture_bindings,public.scorekeeper_capture_publication_links,public.scorekeeper_capture_head_receipts TO ${ATTESTOR_ROLE}; GRANT UPDATE(lock_guard) ON public.scorekeeper_capture_bindings TO ${ATTESTOR_ROLE}; GRANT INSERT ON public.scorekeeper_capture_head_receipts TO ${ATTESTOR_ROLE};`);
  publisher=new pg.Pool(conf(publisherRole));attestor=new pg.Pool(conf(ATTESTOR_ROLE));
  const sourceProject='fictional-source-project',slot={eventId:scope.eventId,gameNumber:local.gameNumber,captureId:local.captureId,gameId:'92',organizationId:'81',teamSeasonId:'82'};
  const game={game_date:'2026-01-02',game_time:'10:00',court:'Court 1',division:'',grade:'',format:'classic',period:'FINAL',home_team:assigned.homeTeam,away_team:assigned.awayTeam,home_score:2,away_score:4,home_fouls:0,away_fouls:null,home_quarter_points:0,away_quarter_points:0,target_score:null};
  const players=assigned.roster.map((p,i)=>({...p,pts:i===0?2:0,reb:0,ast:0,stl:0,blk:0,turnovers:0,fouls:0,ftm:0,ftx:0}));
  const transactionAuth=createTransactionalDelegation({clock:()=>fixedNow,requireScope:true});
  const payload={eventId:slot.eventId,gameNumber:slot.gameNumber,captureId:slot.captureId,expectedRevision:0,idempotencyKey:'fixture-capture-publication',game,players};
  const proof=r=>({operationCount:r.index,journalDigest:r.digest,lastOperationReceiptId:r.receiptId});
  const policy=p=>createCapturePublicationPolicy({enabled:true,proof:p,assignment:assigned,expectedDatabase:database,expectedBranch:branch,expectedRole:publisherRole,sourceProject});
  const publish=async(p,policyValue)=>{const db=await publisher.connect();try{return await commitHubPublish(db,p,{revalidate:tx=>transactionAuth(tx,{headers:{'x-ftg-operator-session':session},body:{binding:{eventSlug:local.eventSlug,gameNumber:slot.gameNumber,captureId:slot.captureId},game:p.game,players:p.players}},{...slot,operatorId:operator,scope:assigned}),...(policyValue?{capturePolicy:policyValue}:{})});}finally{db.release();}};
  const independent=createCaptureHeadAuthority({enabled:true,connect:()=>attestor.connect(),expectedDatabase:database,expectedBranch:branch,sourceProject});
  const publicationCounts=async()=> (await admin.query('SELECT (SELECT count(*)::int FROM ftg_games) games,(SELECT count(*)::int FROM scorekeeper_publish_receipts) receipts,(SELECT count(*)::int FROM scorekeeper_capture_publication_links) links,(SELECT count(*)::int FROM scorekeeper_capture_head_receipts) seals')).rows[0];
  const empty={games:1,receipts:0,links:0,seals:0};assert.deepEqual(await publicationCounts(),empty);assert.equal(await independent.seal(slot),null);
  assert.equal((await publish(payload,policy({...proof(finalScoped),journalDigest:'0'.repeat(64)}))).status,409);
  assert.equal((await publish({...payload,game:{...game,away_score:5}},policy(proof(finalScoped)))).status,409);
  assert.equal((await publish({...payload,players:[{...players[0],pts:1},players[1]]},policy(proof(finalScoped)))).status,409);assert.deepEqual(await publicationCounts(),empty);
  await admin.query('ALTER TABLE scorekeeper_capture_publication_links ADD CONSTRAINT fictional_link_failure CHECK(revision<1)');await assert.rejects(publish(payload,policy(proof(finalScoped))),/fictional_link_failure/);assert.deepEqual(await publicationCounts(),empty);await admin.query('ALTER TABLE scorekeeper_capture_publication_links DROP CONSTRAINT fictional_link_failure');
  const published=await publish(payload,policy(proof(finalScoped)));assert.equal(published.status,200);assert.equal(published.revision,1);assert.deepEqual(await publicationCounts(),{games:2,receipts:1,links:1,seals:0});assert.equal(await independent.read(slot),null);
  const sealed=await independent.seal(slot);assert.equal(sealed?.head.revision,1);assert.equal(sealed.head.ourScore,2);assert.equal(sealed.head.opponentScore,4);assert.equal(sealed.head.operationCount,8);assert.equal(sealed.head.journalDigest,finalScoped.digest);assert.notEqual(sealed.head.headReceiptId,published.receiptId);assert.equal(sealed.operations.length,8);assert.equal(await independent.verify(slot,sealed.head),true);assert.deepEqual(await independent.seal(slot),sealed);assert.equal((await publish(payload,policy(proof(finalScoped)))).action,'replay');
  const snapshot=(await admin.query(`SELECT id::text id,to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') p,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') u FROM ftg_games WHERE event_id=$1 AND game_number=$2`,[scope.eventId,slot.gameNumber])).rows[0];
  assert.equal(sealed.head.sourceStamp,createHash('sha256').update(JSON.stringify(['io4-scorekeeper-source-observation-v1',sourceProject,branch,snapshot.id,slot.eventId,slot.captureId,'home',snapshot.p,snapshot.u,2,4])).digest('hex'));
  const separation=(await admin.query(`SELECT has_table_privilege('${publisherRole}','public.scorekeeper_capture_head_receipts','INSERT') publisher_seal,has_table_privilege('${JOURNAL_ROLE}','public.scorekeeper_capture_publication_links','INSERT') writer_link,has_table_privilege('${ATTESTOR_ROLE}','public.ftg_games','INSERT,UPDATE,DELETE') attestor_publish,has_table_privilege('${ATTESTOR_ROLE}','public.scorekeeper_capture_journal_operations','INSERT,UPDATE,DELETE') attestor_capture`)).rows[0];assert.deepEqual(separation,{publisher_seal:false,writer_link:false,attestor_publish:false,attestor_capture:false});
  const later=createScopedCaptureJournal({enabled:true,credential,identityClient:writer,connect:()=>writer.connect(),expectedDatabase:database,expectedBranch:branch,clock:()=>fixedNow+60000});
  const reopened=await later.append(scopedReq(cmd('publication-unfinal',finalScoped,'record',event('publication-unfinal','game_status','unfinal',0))));assert.equal(reopened?.index,9);assert.equal(await independent.verify(slot,sealed.head),false);assert.equal(await independent.seal(slot),null);assert.equal((await publish(payload,policy(proof(finalScoped)))).status,409);
  const refinal=await later.append(scopedReq(cmd('publication-refinal',reopened,'record',event('publication-refinal','game_status','final',0))));assert.equal(refinal?.index,10);const secondPublish={...payload,expectedRevision:1,idempotencyKey:'fixture-capture-second-publication'};assert.equal((await publish(secondPublish,policy(proof(refinal)))).revision,2);const secondSeal=await independent.seal(slot);assert.equal(secondSeal?.head.revision,2);assert.notEqual(secondSeal.head.headReceiptId,sealed.head.headReceiptId);assert.notEqual(secondSeal.head.sourceStamp,sealed.head.sourceStamp);assert.equal(await independent.verify(slot,sealed.head),false);
  // A same-score legacy republish cannot rely on either historical bound link.
  const legacy=await publish({...payload,expectedRevision:2,idempotencyKey:'fixture-legacy-same-score-publication'});assert.equal(legacy.revision,3);assert.equal(await independent.read(slot),null);assert.equal(await independent.verify(slot,secondSeal.head),false);assert.deepEqual(await publicationCounts(),{games:2,receipts:3,links:2,seals:2});
  await assert.rejects(publisher.query(`INSERT INTO scorekeeper_capture_publication_links(publication_receipt_id,event_id,game_number,capture_id,revision,source_game_id,canonical_game_id,organization_id,team_season_id,genesis_receipt_id,last_operation_receipt_id,operation_count,journal_digest,payload_digest,source_stamp,our_score,opponent_score) SELECT $1,event_id,game_number,capture_id,3,source_game_id,canonical_game_id,organization_id,team_season_id,genesis_receipt_id,last_operation_receipt_id,operation_count,journal_digest,payload_digest,source_stamp,our_score,opponent_score FROM scorekeeper_capture_publication_links WHERE revision=2`,[legacy.receiptId]),/capture link must share publication transaction/);
  assert.equal((await publish({...payload,expectedRevision:3,idempotencyKey:'fixture-explicit-relinked-publication'},policy(proof(refinal)))).revision,4);const fourthSeal=await independent.seal(slot);assert.equal(fourthSeal?.head.revision,4);assert.equal(await independent.verify(slot,fourthSeal.head),true);
  await assert.rejects(admin.query('DELETE FROM scorekeeper_capture_publication_links'),/immutable/);await assert.rejects(admin.query('DELETE FROM scorekeeper_capture_head_receipts'),/immutable/);
  // The capture writer can only lock, not replace or fabricate reviewed authority.
  await assert.rejects(writer.query("UPDATE scorekeeper_capture_bindings SET roster_player_ids='[\"999\"]' WHERE game_number='2'"),/permission denied/);
  await assert.rejects(admin.query("UPDATE scorekeeper_capture_bindings SET canonical_game_id='999' WHERE game_number='2'"),/immutable/);
  await assert.rejects(admin.query("DELETE FROM scorekeeper_capture_bindings WHERE game_number='2'"),/immutable/);
  await admin.query("UPDATE scorekeeper_operator_assignments SET scope=jsonb_set(scope,'{homeTeam}','\"Changed fictional home\"') WHERE game_number='2'");assert.equal(await scoped.open(scopedReq()),null);
  await admin.query('UPDATE scorekeeper_operator_assignments SET scope=$1 WHERE game_number=$2',[assigned,local.gameNumber]);
  await admin.query('UPDATE scorekeeper_capture_bindings SET revoked_at=now() WHERE game_number=$1',[local.gameNumber]);assert.equal(await scoped.open(scopedReq()),null);assert.equal(await scoped.append(scopedReq(cmd('revoked',finalScoped,'undo',{eventId:'corrected-final'}))),null);
  assert.equal(await independent.verify(slot,fourthSeal.head),false);assert.equal(await independent.read(slot),null);assert.deepEqual(await publicationCounts(),{games:2,receipts:4,links:3,seals:3});
  await assert.rejects(admin.query('UPDATE scorekeeper_capture_bindings SET revoked_at=NULL WHERE game_number=$1',[local.gameNumber]),/immutable/);
  await admin.query('UPDATE scorekeeper_operator_sessions SET revoked_at=now() WHERE token_hash=$1',[hash]);assert.equal(await scoped.open(scopedReq(undefined,prior)),null);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM scorekeeper_capture_journal_operations')).rows[0].n,15);assert.equal((await admin.query('SELECT count(*)::int AS n FROM ftg_games')).rows[0].n,2);
 }finally{await attestor?.end();await publisher?.end();await writer?.end();await admin.end();}
});

