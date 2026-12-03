import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createCaptureJournal,JOURNAL_ROLE} from './scorekeeper-capture-journal.proposed.js';
const database='scorekeeper_journal_fixture',branch='br-fictional-source-journal',password='fictional-ci-only-password';
const scope={eventId:'00000000-0000-4000-8000-000000000091',gameNumber:'1',captureId:'fictional-capture',gameId:'91',organizationId:'81',teamSeasonId:'82'};
const req=(command,verifiedScope=scope)=>({fictionalScope:verifiedScope,body:{command}});
const event=(eventId,type='shot',subtype='2pt',points=2)=>({eventId,type,subtype,period:'H1',clockSeconds:null,points,result:type==='shot'?'made':'recorded',recordedAt:'2026-01-02T00:00:00.000Z',details:type==='shot'?{playerId:'7'}:{}});
const cmd=(op,head,kind,value)=>({operationId:op,expectedCount:head.index??head.count,previousDigest:head.digest,kind,value});
test('real PostgreSQL journal accepts exact commands, durable retries, ordered correction, concurrency and atomic recovery',{timeout:60000},async()=>{
 assert.equal(process.env.IO4_SOURCE_JOURNAL_FIXTURE,'YES');const pg=createRequire(import.meta.url)('pg');
 const conf=user=>({host:'127.0.0.1',port:5432,database,user,password,ssl:false,max:4,connectionTimeoutMillis:5000,options:`-c neon.branch_id=${branch}`});
 const admin=new pg.Pool(conf('fixture_owner'));let writer;
 try{
  const target=(await admin.query("SELECT current_database() db,current_user AS role,current_setting('neon.branch_id',true) AS branch,(SELECT count(*)::int FROM pg_catalog.pg_tables WHERE schemaname='public') tables")).rows[0];assert.deepEqual(target,{db:database,role:'fixture_owner',branch,tables:0});
  await admin.query('CREATE TABLE public.ftg_events(id uuid PRIMARY KEY)');await admin.query('INSERT INTO public.ftg_events VALUES($1)',[scope.eventId]);
  const c=await admin.connect();try{await c.query("SELECT set_config('io4.approved_migration_database',$1,false),set_config('io4.approved_migration_branch',$2,false)",[database,branch]);await c.query(await readFile(new URL('./scorekeeper-capture-journal.proposed.sql',import.meta.url),'utf8'));}finally{c.release();}
  await admin.query(`CREATE ROLE ${JOURNAL_ROLE} LOGIN NOINHERIT PASSWORD '${password}'; GRANT USAGE ON SCHEMA public TO ${JOURNAL_ROLE}; GRANT SELECT,INSERT ON public.scorekeeper_capture_journal_heads,public.scorekeeper_capture_journal_operations TO ${JOURNAL_ROLE}; GRANT UPDATE(operation_count,journal_digest) ON public.scorekeeper_capture_journal_heads TO ${JOURNAL_ROLE};`);
  writer=new pg.Pool(conf(JOURNAL_ROLE));let allowed=true,genesisAllowed=true;
  const config={enabled:true,connect:()=>writer.connect(),expectedDatabase:database,expectedBranch:branch,authorize:async r=>allowed?r.fictionalScope:null,revalidate:async()=>allowed,authorizeGenesis:async()=>genesisAllowed,normalizeCommand:async(_db,_req,_scope,command)=>command};
  let journal=createCaptureJournal(config);assert.equal(await createCaptureJournal({...config,enabled:false}).open(req()),null);
  genesisAllowed=false;assert.equal(await journal.open(req()),null);genesisAllowed=true;
  const head=await journal.open(req());assert.ok(head);assert.equal(head.count,0);assert.deepEqual(await journal.open(req()),head);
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
 }finally{await writer?.end();await admin.end();}
});
