import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {IncomingMessage} from 'node:http';
import {Socket} from 'node:net';
import {createCaptureJournal,JOURNAL_ROLE} from './scorekeeper-capture-journal.proposed.js';
import {captureOwnerKey,assignmentScopeDigest,createScopedCaptureJournal} from './scorekeeper-capture-authority.proposed.js';
const database='scorekeeper_journal_fixture',branch='br-fictional-source-journal',password='fictional-ci-only-password';
const scope={eventId:'00000000-0000-4000-8000-000000000091',gameNumber:'1',captureId:'1700000000000.25',gameId:'91',organizationId:'81',teamSeasonId:'82'};
const req=(command,verifiedScope=scope)=>({fictionalScope:verifiedScope,body:{command}});
const event=(eventId,type='shot',subtype='2pt',points=2)=>({eventId,type,subtype,period:'H1',clockSeconds:null,points,result:type==='shot'?'made':'recorded',recordedAt:'2026-01-02T00:00:00.000Z',details:type==='shot'?{playerId:'7'}:{}});
const cmd=(op,head,kind,value)=>({operationId:op,expectedCount:head.index??head.count,previousDigest:head.digest,kind,value});
test('real PostgreSQL journal accepts exact commands, durable retries, ordered correction, concurrency and atomic recovery',{timeout:60000},async()=>{
 assert.equal(process.env.IO4_SOURCE_JOURNAL_FIXTURE,'YES');const pg=createRequire(import.meta.url)('pg');
 const conf=user=>({host:'127.0.0.1',port:5432,database,user,password,ssl:false,max:4,connectionTimeoutMillis:5000,options:`-c neon.branch_id=${branch}`});
 const admin=new pg.Pool(conf('fixture_owner'));let writer;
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
  await admin.query(`ALTER TABLE scorekeeper_operators ADD COLUMN lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard); ALTER TABLE scorekeeper_operator_sessions ADD COLUMN lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard); ALTER TABLE scorekeeper_operator_assignments ADD COLUMN lock_guard boolean NOT NULL DEFAULT true CHECK(lock_guard); CREATE TABLE ftg_games(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),event_id uuid NOT NULL REFERENCES ftg_events(id),game_number text NOT NULL,external_game_id text NOT NULL,UNIQUE(event_id,game_number)); CREATE TABLE scorekeeper_publish_versions(event_id uuid NOT NULL REFERENCES ftg_events(id),game_number text NOT NULL,external_game_id text NOT NULL,revision integer NOT NULL,PRIMARY KEY(event_id,game_number));`);
  const authority=await admin.connect();try{await authority.query("SELECT set_config('io4.approved_migration_database',$1,false),set_config('io4.approved_migration_branch',$2,false)",[database,branch]);await authority.query(await readFile(new URL('./scorekeeper-capture-authority.proposed.sql',import.meta.url),'utf8'));}finally{authority.release();}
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
  // The capture writer can only lock, not replace or fabricate reviewed authority.
  await assert.rejects(writer.query("UPDATE scorekeeper_capture_bindings SET roster_player_ids='[\"999\"]' WHERE game_number='2'"),/permission denied/);
  await assert.rejects(admin.query("UPDATE scorekeeper_capture_bindings SET canonical_game_id='999' WHERE game_number='2'"),/immutable/);
  await assert.rejects(admin.query("DELETE FROM scorekeeper_capture_bindings WHERE game_number='2'"),/immutable/);
  await admin.query("UPDATE scorekeeper_operator_assignments SET scope=jsonb_set(scope,'{homeTeam}','\"Changed fictional home\"') WHERE game_number='2'");assert.equal(await scoped.open(scopedReq()),null);
  await admin.query('UPDATE scorekeeper_operator_assignments SET scope=$1 WHERE game_number=$2',[assigned,local.gameNumber]);
  await admin.query('UPDATE scorekeeper_capture_bindings SET revoked_at=now() WHERE game_number=$1',[local.gameNumber]);assert.equal(await scoped.open(scopedReq()),null);assert.equal(await scoped.append(scopedReq(cmd('revoked',finalScoped,'undo',{eventId:'corrected-final'}))),null);
  await assert.rejects(admin.query('UPDATE scorekeeper_capture_bindings SET revoked_at=NULL WHERE game_number=$1',[local.gameNumber]),/immutable/);
  await admin.query('UPDATE scorekeeper_operator_sessions SET revoked_at=now() WHERE token_hash=$1',[hash]);assert.equal(await scoped.open(scopedReq(undefined,prior)),null);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM scorekeeper_capture_journal_operations')).rows[0].n,13);assert.equal((await admin.query('SELECT count(*)::int AS n FROM ftg_games')).rows[0].n,1);
 }finally{await writer?.end();await admin.end();}
});

