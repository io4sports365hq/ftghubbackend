// Unmounted source-side acceptance candidate. No registered route or live DB.
import {createHash,randomUUID} from 'node:crypto';
export const JOURNAL_ROLE='scorekeeper_capture_writer';
const ID=/^[1-9][0-9]{0,15}$/,TOKEN=/^[A-Za-z0-9_-]{1,120}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,HEX=/^[a-f0-9]{64}$/;
// The existing approved publishing contract accepts saved local decimal IDs.
// Keep the exact capture ID; do not trim, convert to Number, or alias it.
const CAPTURE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,GAME_NUMBER=/^[1-9][0-9]{0,9}$/;
const plain=v=>v&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>plain(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const stable=v=>{if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return JSON.stringify(v);if(Array.isArray(v))return '['+v.map(stable).join(',')+']';if(plain(v))return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';throw Error('invalid journal value');};
const hash=v=>createHash('sha256').update(stable(v),'utf8').digest('hex');
const token=v=>typeof v==='string'&&TOKEN.test(v),id=v=>typeof v==='string'&&ID.test(v);
const keys=['eventId','gameNumber','captureId','gameId','organizationId','teamSeasonId'];
const scopeOk=s=>plain(s)&&typeof s.eventId==='string'&&UUID.test(s.eventId)&&typeof s.gameNumber==='string'&&GAME_NUMBER.test(s.gameNumber)&&typeof s.captureId==='string'&&CAPTURE.test(s.captureId)&&['gameId','organizationId','teamSeasonId'].every(k=>id(s[k]));
const params=s=>[s.eventId,s.gameNumber,s.captureId];
const row=r=>r?.rows?.length===1?r.rows[0]:null;
const HEAD=`SELECT event_id::text AS "eventId",game_number AS "gameNumber",capture_id AS "captureId",game_id AS "gameId",organization_id AS "organizationId",team_season_id AS "teamSeasonId",genesis_receipt_id::text AS "genesisReceiptId",operation_count AS count,journal_digest AS digest FROM public.scorekeeper_capture_journal_heads WHERE event_id=$1 AND game_number=$2 FOR UPDATE`;
const prior=`SELECT operation_index AS index,operation_id AS "operationId",previous_digest AS "previousDigest",operation_digest AS digest,kind,value,receipt_id::text AS "receiptId" FROM public.scorekeeper_capture_journal_operations WHERE event_id=$1 AND game_number=$2 AND capture_id=$3 AND operation_id=$4`;
function detailsOk(d){return plain(d)&&Object.entries(d).every(([k,v])=>{
 if(['playerId','playerInId','playerOutId','assistPlayerId'].includes(k))return v===null||id(v);
 if(['onFloorPlayerIds','lineupPlayerIds'].includes(k))return Array.isArray(v)&&v.length<=5&&new Set(v).size===v.length&&v.every(id);
 if(['shotX','shotY'].includes(k))return typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=100;
 if(['freeThrowNumber','freeThrowTotal'].includes(k))return Number.isInteger(v)&&v>=1&&v<=3;
 if(k==='adjustSeconds')return Number.isInteger(v)&&Math.abs(v)<=3600;
 if(k==='aggregateScore')return v===null||Number.isInteger(v)&&v>=0&&v<=9999;
 if(['fromPeriod','toPeriod'].includes(k))return ['H1','H2','OT'].includes(v);
 return k==='foulOutcome'&&(v===null||['1 shot','2 shots','3 shots','and-one'].includes(v));
});}
function commandOk(c){if(!exact(c,['kind','value']))return false;if(c.kind==='undo')return exact(c.value,['eventId'])&&token(c.value.eventId);const e=c.value;
 if(c.kind!=='record'||!exact(e,['eventId','type','subtype','period','clockSeconds','points','result','recordedAt','details'])||!token(e.eventId)||!['shot','free_throw','rebound','ast','stl','blk','turnover','foul','lineup','substitution','ejection','timeout','clock','period_change','game_status','opponent_score'].includes(e.type)||!(e.subtype===null||typeof e.subtype==='string'&&/^[A-Za-z0-9 _-]{1,64}$/.test(e.subtype))||!['H1','H2','OT'].includes(e.period)||!(e.clockSeconds===null||Number.isInteger(e.clockSeconds)&&e.clockSeconds>=0&&e.clockSeconds<=3600)||typeof e.recordedAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(e.recordedAt)||!Number.isFinite(Date.parse(e.recordedAt))||new Date(e.recordedAt).toISOString()!==e.recordedAt||!detailsOk(e.details))return false;
 if(e.type==='opponent_score')return ['final','halftime'].includes(e.subtype)&&exact(e.details,['aggregateScore'])&&e.points===0&&e.result==='recorded';
 if(Object.hasOwn(e.details,'aggregateScore'))return false;
 if(e.type==='shot'||e.type==='free_throw'){const v=e.type==='free_throw'?1:e.subtype==='2pt'?2:e.subtype==='3pt'?3:0;return v>0&&id(e.details.playerId)&&['made','missed'].includes(e.result)&&e.points===(e.result==='made'?v:0);}
 return e.points===0&&e.result==='recorded'&&(e.type!=='game_status'||['final','unfinal'].includes(e.subtype));
}
export const validJournalCommand=commandOk;
// Server-owned callbacks must independently authenticate exact binding, lock and
// revalidate identity, map canonical IDs, and validate accepted command semantics.
// The current publishing schema and endpoint remain unchanged.
export function createCaptureJournal({enabled=false,connect,expectedDatabase,expectedBranch,authorize,revalidate,authorizeGenesis,normalizeCommand,validateHistory,allowExistingGenesis=true,expectedRole=JOURNAL_ROLE,authorizeOperation}={}){
 async function transaction(req,work){
  if(![JOURNAL_ROLE,'scorekeeper_correction_executor'].includes(expectedRole)||expectedRole==='scorekeeper_correction_executor'&&typeof authorizeOperation!=='function')return null;
  if(enabled!==true||typeof connect!=='function'||typeof authorize!=='function'||typeof revalidate!=='function'||typeof expectedDatabase!=='string'||typeof expectedBranch!=='string'||!expectedBranch.startsWith('br-'))return null;
  let db,begun=false;try{const verified=await authorize(req);if(!scopeOk(verified))return null;const s=Object.freeze(Object.fromEntries(keys.map(k=>[k,verified[k]])));db=await connect();await db.query('BEGIN');begun=true;
   await db.query("SET LOCAL statement_timeout='10s'");await db.query("SET LOCAL lock_timeout='5s'");const t=row(await db.query("SELECT current_database() AS db,current_user AS role,current_setting('neon.branch_id',true) AS branch"));if(t?.db!==expectedDatabase||t?.role!==expectedRole||t?.branch!==expectedBranch)throw Error('wrong journal target');
   await db.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[s.eventId,s.gameNumber]);
   // Match the reviewed publication lock order before locking authority rows.
   if(await revalidate(db,req,verified)!==true)throw Error('journal authority denied');
   const h=row(await db.query(HEAD,[s.eventId,s.gameNumber]));if(h&&!keys.every(k=>h[k]===s[k]))throw Error('inconsistent binding');
   const result=await work(db,s,h,verified);if(!result||await revalidate(db,req,verified)!==true)throw Error('journal denied');await db.query('COMMIT');begun=false;return result;
  }catch{if(begun)await db.query('ROLLBACK').catch(()=>{});return null;}finally{db?.release();}
 }
 return Object.freeze({async open(req){return transaction(req,async(db,s,h,verified)=>{
  if(h)return allowExistingGenesis===true?{genesisReceiptId:h.genesisReceiptId,count:h.count,digest:h.digest}:null;
  if(typeof authorizeGenesis!=='function'||await authorizeGenesis(db,req,verified)!==true)return null;
  const genesisReceiptId=randomUUID(),digest=hash({format:'io4-accepted-capture-journal-v1',captureId:s.captureId,genesisReceiptId,gameId:s.gameId,organizationId:s.organizationId,teamSeasonId:s.teamSeasonId});
  await db.query('INSERT INTO public.scorekeeper_capture_journal_heads(event_id,game_number,capture_id,game_id,organization_id,team_season_id,genesis_receipt_id,journal_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[...params(s),s.gameId,s.organizationId,s.teamSeasonId,genesisReceiptId,digest]);return {genesisReceiptId,count:0,digest};
 });},async append(req){return transaction(req,async(db,s,h,verified)=>{
  const input=req?.body?.command;if(!h||!exact(input,['operationId','expectedCount','previousDigest','kind','value'])||!token(input.operationId)||!Number.isSafeInteger(input.expectedCount)||input.expectedCount<0||input.expectedCount>=10000||typeof input.previousDigest!=='string'||!HEX.test(input.previousDigest)||typeof normalizeCommand!=='function')return null;
  const command=structuredClone(await normalizeCommand(db,req,verified,{kind:input.kind,value:input.value}));if(!commandOk(command)||Buffer.byteLength(stable(command))>12000)return null;
  const op={index:input.expectedCount+1,operationId:input.operationId,previousDigest:input.previousDigest,kind:command.kind,value:command.value},digest=hash(op);
  if(authorizeOperation!==undefined&&(typeof authorizeOperation!=='function'||await authorizeOperation(db,req,verified,{...op,digest})!==true))return null;
  const old=row(await db.query(prior,[...params(s),op.operationId]));if(old)return old.digest===digest?{receiptId:old.receiptId,index:old.index,digest:old.digest}:null;
  if(h.count!==input.expectedCount||h.digest!==input.previousDigest)return null;
  // Validate accepted history before writing. Replay must not remove or reuse
  // events and undo must target the last active event, never a stale revision.
  const {rows}=await db.query('SELECT kind,value FROM public.scorekeeper_capture_journal_operations WHERE event_id=$1 AND game_number=$2 AND capture_id=$3 ORDER BY operation_index',params(s));if(rows.length!==h.count)return null;
  const active=[],ids=new Set();for(const c of [...rows,command]){if(c.kind==='record'){const e=c.value,last=active.findLast(x=>x.type==='game_status');if(ids.has(e.eventId)||last?.subtype==='final'&&!(e.type==='game_status'&&e.subtype==='unfinal')||e.type==='game_status'&&e.subtype==='unfinal'&&last?.subtype!=='final')return null;ids.add(e.eventId);active.push(e);}else if(c.kind==='undo'&&active.at(-1)?.eventId===c.value.eventId)active.pop();else return null;}
  if(active.length>5000)return null;
  if(validateHistory!==undefined&&(typeof validateHistory!=='function'||await validateHistory(db,req,verified,active)!==true))return null;
  const receipt=row(await db.query('INSERT INTO public.scorekeeper_capture_journal_operations(event_id,game_number,capture_id,operation_index,operation_id,previous_digest,operation_digest,kind,value) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING receipt_id::text AS "receiptId"',[...params(s),op.index,op.operationId,op.previousDigest,digest,op.kind,JSON.stringify(op.value)]));
  const head=row(await db.query('UPDATE public.scorekeeper_capture_journal_heads SET operation_count=$4,journal_digest=$5 WHERE event_id=$1 AND game_number=$2 AND capture_id=$3 AND operation_count=$6 RETURNING operation_count',[...params(s),op.index,digest,h.count]));if(!receipt||!head)return null;return {receiptId:receipt.receiptId,index:op.index,digest};
 });}});
}

