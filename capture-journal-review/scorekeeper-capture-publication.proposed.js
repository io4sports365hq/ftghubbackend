// Isolated publication linkage and independent receipt authority. No route is
// registered. Existing publication callers do not receive this optional policy.
import {createHash} from 'node:crypto';
import {validJournalCommand} from './scorekeeper-capture-journal.proposed.js';
import {assignmentScopeDigest,normalizeRosterCommand,captureOwnerKey} from './scorekeeper-capture-authority.proposed.js';
import {evaluateScopedPayload,validAssignmentScope} from '../lib/scorekeeper-assignment-scope.proposed.js';
import {createServiceAuthorization} from '../lib/hub-service-publish-handler.proposed.js';
import {createServiceDelegation} from '../lib/hub-service-delegation.proposed.js';
import {createTransactionalDelegation} from '../lib/hub-transactional-delegation.proposed.js';
import {commitHubPublish} from '../lib/hub-atomic-publish.proposed.js';
export const ATTESTOR_ROLE='scorekeeper_capture_attestor';
export const ATTESTATION_READER_ROLE='scorekeeper_capture_attestation_reader';
const HEX=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/,ID=/^[1-9][0-9]{0,15}$/,TOKEN=/^[A-Za-z0-9_-]{1,120}$/;
const plain=v=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>plain(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const stable=v=>Array.isArray(v)?'['+v.map(stable).join(',')+']':plain(v)?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}':JSON.stringify(v);
const hash=v=>createHash('sha256').update(stable(v),'utf8').digest('hex');
const one=r=>r?.rows?.length===1?r.rows[0]:null;
const param=s=>[s.eventId,s.gameNumber,s.captureId];
const slotOk=s=>plain(s)&&typeof s.eventId==='string'&&UUID.test(s.eventId)&&typeof s.gameNumber==='string'&&/^[1-9][0-9]{0,9}$/.test(s.gameNumber)&&typeof s.captureId==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s.captureId);
const scopeOk=s=>slotOk(s)&&['gameId','organizationId','teamSeasonId'].every(k=>typeof s[k]==='string'&&ID.test(s[k]));
const proofOk=p=>exact(p,['operationCount','journalDigest','lastOperationReceiptId'])&&Number.isSafeInteger(p.operationCount)&&p.operationCount>=2&&p.operationCount<=10000&&typeof p.journalDigest==='string'&&HEX.test(p.journalDigest)&&typeof p.lastOperationReceiptId==='string'&&UUID.test(p.lastOperationReceiptId);
const stats=()=>({pts:0,reb:0,ast:0,stl:0,blk:0,turnovers:0,fouls:0,ftm:0,ftx:0});
const statKeys=Object.keys(stats());
const sameStats=(a,b)=>statKeys.every(k=>a[k]===b[k]);
const stampTime=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(v)&&Number.isFinite(Date.parse(v));
const stampFor=(g,c)=>stampTime(g.published_at)&&stampTime(g.updated_at)?createHash('sha256').update(JSON.stringify(['io4-scorekeeper-source-observation-v1',c.sourceProject,c.expectedBranch,g.sourceGameId,g.eventId,g.external_game_id,'home',g.published_at,g.updated_at,g.home_score,g.away_score]),'utf8').digest('hex'):null;
const validScope=s=>validAssignmentScope(s)&&s.version==='scorekeeper-scope-v2-one-team';
const targetOk=async(tx,c)=>{const t=one(await tx.query("SELECT current_database() db,current_user AS role,current_setting('neon.branch_id',true) AS branch"));return t?.db===c.expectedDatabase&&t?.role===c.expectedRole&&t?.branch===c.expectedBranch;};
const configOk=c=>typeof c.expectedDatabase==='string'&&c.expectedDatabase.length>0&&typeof c.expectedBranch==='string'&&c.expectedBranch.startsWith('br-')&&typeof c.expectedRole==='string'&&c.expectedRole.length>0&&typeof c.sourceProject==='string'&&c.sourceProject.length>0;

// Recompute the complete accepted chain, not a browser's final snapshot.
async function readFinalJournal(tx,slot,assigned){
 if(!slotOk(slot))return null;
 const m=one(await tx.query(`SELECT canonical_game_id AS "gameId",organization_id AS "organizationId",team_season_id AS "teamSeasonId",assignment_scope_digest AS "assignmentDigest",roster_player_ids AS roster FROM public.scorekeeper_capture_bindings WHERE event_id=$1 AND game_number=$2 AND capture_id=$3 AND revoked_at IS NULL FOR SHARE`,param(slot)));
 if(!m||!['gameId','organizationId','teamSeasonId'].every(k=>typeof m[k]==='string'&&ID.test(m[k])&&(slot[k]===undefined||slot[k]===m[k]))||!HEX.test(m.assignmentDigest??'')||!Array.isArray(m.roster)||m.roster.length<1||m.roster.length>200||new Set(m.roster).size!==m.roster.length||!m.roster.every(x=>typeof x==='string'&&ID.test(x)))return null;
 if(assigned===undefined){const {rows}=await tx.query(`SELECT a.scope FROM public.scorekeeper_operator_assignments a JOIN public.ftg_events e ON e.slug=a.event_slug WHERE e.id=$1 AND a.game_number=$2 AND a.capture_id=$3 LIMIT 201`,param(slot));if(rows.length>200)return null;assigned=rows.map(r=>r.scope).find(s=>validScope(s)&&assignmentScopeDigest(s)===m.assignmentDigest);}
 if(!validScope(assigned)||assigned.roster.length!==m.roster.length||assignmentScopeDigest(assigned)!==m.assignmentDigest)return null;
 const head=one(await tx.query(`SELECT game_id AS "gameId",organization_id AS "organizationId",team_season_id AS "teamSeasonId",genesis_receipt_id::text AS "genesisReceiptId",operation_count AS "operationCount",journal_digest AS "journalDigest" FROM public.scorekeeper_capture_journal_heads WHERE event_id=$1 AND game_number=$2 AND capture_id=$3`,param(slot)));
 if(!head||!['gameId','organizationId','teamSeasonId'].every(k=>head[k]===m[k])||!UUID.test(head.genesisReceiptId??'')||!HEX.test(head.journalDigest??'')||!Number.isSafeInteger(head.operationCount)||head.operationCount<2||head.operationCount>10000)return null;
 const {rows}=await tx.query(`SELECT operation_index AS index,operation_id AS "operationId",previous_digest AS "previousDigest",operation_digest AS digest,kind,value,receipt_id::text AS "receiptId" FROM public.scorekeeper_capture_journal_operations WHERE event_id=$1 AND game_number=$2 AND capture_id=$3 ORDER BY operation_index LIMIT 10001`,param(slot));
 if(rows.length!==head.operationCount||Buffer.byteLength(stable(rows))>8*1024*1024)return null;
 let digest=hash({format:'io4-accepted-capture-journal-v1',captureId:slot.captureId,genesisReceiptId:head.genesisReceiptId,gameId:head.gameId,organizationId:head.organizationId,teamSeasonId:head.teamSeasonId});const active=[],ids=new Set(),ops=new Set(),operations=[];
 const finalScore=()=>active.findLast(e=>e.type==='opponent_score'&&e.subtype==='final')?.details.aggregateScore;
 const scoreOk=()=>{const score=finalScore(),half=active.findLast(e=>e.type==='opponent_score'&&e.subtype==='halftime')?.details.aggregateScore;return Number.isSafeInteger(score)&&score>=0&&score<=9999&&(half==null||Number.isSafeInteger(half)&&half>=0&&half<=score);};
 for(const [i,r] of rows.entries()){
  const op={index:r.index,operationId:r.operationId,previousDigest:r.previousDigest,kind:r.kind,value:r.value},command={kind:op.kind,value:op.value};
  if(op.index!==i+1||!TOKEN.test(op.operationId??'')||ops.has(op.operationId)||op.previousDigest!==digest||!validJournalCommand(command)||!normalizeRosterCommand(command,m.roster)||!UUID.test(r.receiptId??''))return null;
  ops.add(op.operationId);if(op.kind==='undo'){if(active.at(-1)?.eventId!==op.value.eventId)return null;active.pop();}else{const e=op.value,last=active.findLast(v=>v.type==='game_status');if(ids.has(e.eventId)||last?.subtype==='final'&&!(e.type==='game_status'&&e.subtype==='unfinal')||e.type==='game_status'&&e.subtype==='unfinal'&&last?.subtype!=='final')return null;ids.add(e.eventId);active.push(e);if(e.type==='game_status'&&e.subtype==='final'&&!scoreOk())return null;}
  digest=hash(op);if(digest!==r.digest)return null;operations.push(op);
 }
 if(digest!==head.journalDigest||active.length>5000||active.findLast(e=>e.type==='game_status')?.subtype!=='final'||!scoreOk()||!active.some(e=>!['game_status','opponent_score'].includes(e.type)))return null;
 const byId=new Map(m.roster.map(id=>[id,stats()]));let ourScore=0,homeFouls=0;
 for(const e of active){const p=byId.get(e.details.playerId);switch(e.type){case 'shot':case 'free_throw':if(!p)return null;p.pts+=e.points;ourScore+=e.points;if(e.type==='free_throw')p[e.result==='made'?'ftm':'ftx']++;break;case 'rebound':if(p)p.reb++;break;case 'ast':case 'stl':case 'blk':if(!p)return null;p[e.type]++;break;case 'turnover':
  // The validated team event remains in the canonical operations. Only
  // individual turnovers belong in the player publication rows.
  if(e.subtype==='Shot Clock Violation'){if(p)return null;break}
  if(!p)return null;p.turnovers++;break;case 'foul':homeFouls++;if(p)p.fouls++;break;}}
 if(!Number.isSafeInteger(ourScore)||ourScore>9999)return null;
 const players=assigned.roster.map((p,i)=>({...p,...byId.get(m.roster[i])}));
 return {head,operations,proof:{operationCount:head.operationCount,journalDigest:head.journalDigest,lastOperationReceiptId:rows.at(-1).receiptId},ourScore,opponentScore:finalScore(),homeFouls,players,assigned};
}
function playersMatch(expected,actual){if(!Array.isArray(actual)||actual.length!==expected.length)return false;return expected.every(p=>{const matches=actual.filter(a=>a.side===p.side&&a.player_number===p.player_number&&a.player_name===p.player_name);return matches.length===1&&sameStats(p,matches[0]);});}
function payloadMatches(j,game,players){return evaluateScopedPayload(j.assigned,game,players)===200&&game.home_score===j.ourScore&&game.away_score===j.opponentScore&&game.home_fouls===j.homeFouls&&playersMatch(j.players,players);}
async function sourceObservation(tx,slot,j,config){
 const g=one(await tx.query(`SELECT id::text AS "sourceGameId",event_id::text AS "eventId",external_game_id,status,home_team,away_team,home_score,away_score,home_fouls,away_fouls,to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_at,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at FROM public.ftg_games WHERE event_id=$1 AND game_number=$2 AND external_game_id=$3`,param(slot)));
 if(!g||!UUID.test(g.sourceGameId??'')||g.eventId!==slot.eventId||g.external_game_id!==slot.captureId||g.status!=='final'||g.home_team!==j.assigned.homeTeam||g.away_team!==j.assigned.awayTeam||g.home_score!==j.ourScore||g.away_score!==j.opponentScore||g.home_fouls!==j.homeFouls||g.away_fouls!==null||![g.published_at,g.updated_at].every(v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(v)&&Number.isFinite(Date.parse(v))))return null;
 const {rows}=await tx.query(`SELECT side,player_number,player_name,pts,reb,ast,stl,blk,turnovers,fouls,ftm,ftx FROM public.ftg_game_players WHERE game_id=$1 LIMIT 201`,[g.sourceGameId]);if(!playersMatch(j.players,rows))return null;
 return {sourceGameId:g.sourceGameId,sourceStamp:stampFor(g,config)};
}
async function currentLink(tx,slot,config,assigned){
 // The separately proposed emergency relation is optional until independently
 // authorized. Once present, unknown permissions/read failures deny current
 // evidence; a quarantine never fabricates permanent invalidation.
 const emergency=one(await tx.query("SELECT to_regclass('public.scorekeeper_source_emergency_quarantines')::text AS relation"));
 if(!emergency)return null;if(emergency.relation!==null&&one(await tx.query('SELECT request_id FROM public.scorekeeper_source_emergency_quarantines WHERE event_id=$1 AND game_number=$2',[slot.eventId,slot.gameNumber])))return null;
 const link=one(await tx.query(`SELECT l.publication_receipt_id::text AS "receiptId",l.revision::text,l.source_game_id::text AS "sourceGameId",l.canonical_game_id AS "gameId",l.organization_id AS "organizationId",l.team_season_id AS "teamSeasonId",l.genesis_receipt_id::text AS "genesisReceiptId",l.last_operation_receipt_id::text AS "lastOperationReceiptId",l.operation_count AS "operationCount",l.journal_digest AS "journalDigest",l.payload_digest AS "payloadDigest",l.source_stamp AS "sourceStamp",l.our_score AS "ourScore",l.opponent_score AS "opponentScore" FROM public.scorekeeper_capture_publication_links l JOIN public.scorekeeper_publish_versions v ON v.event_id=l.event_id AND v.game_number=l.game_number AND v.external_game_id=l.capture_id AND v.revision=l.revision AND v.payload_digest=l.payload_digest JOIN public.scorekeeper_publish_receipts r ON r.receipt_id=l.publication_receipt_id AND r.event_id=l.event_id AND r.game_number=l.game_number AND r.external_game_id=l.capture_id AND r.committed_revision=l.revision AND r.payload_digest=l.payload_digest WHERE l.event_id=$1 AND l.game_number=$2 AND l.capture_id=$3`,param(slot)));
 if(!link||!Number.isSafeInteger(Number(link.revision))||Number(link.revision)<1)return null;link.revision=Number(link.revision);
 const j=await readFinalJournal(tx,slot,assigned);if(!j||!['gameId','organizationId','teamSeasonId','genesisReceiptId','operationCount','journalDigest'].every(k=>link[k]===j.head[k])||link.lastOperationReceiptId!==j.proof.lastOperationReceiptId||link.ourScore!==j.ourScore||link.opponentScore!==j.opponentScore)return null;
 const observed=await sourceObservation(tx,slot,j,config);if(!observed||observed.sourceGameId!==link.sourceGameId||observed.sourceStamp!==link.sourceStamp)return null;return {link,j};
}

// Only the source-fence acquirer may reuse the full independent observation
// inside its already locked transaction; this cannot mint any receipt.
function createCurrentHeadVerifier({enabled=false,expectedDatabase,expectedBranch,sourceProject,expectedRole}={}){
 const config={expectedDatabase,expectedBranch,expectedRole,sourceProject};
 if(enabled!==true||!configOk(config))throw Error('source fence verification unavailable');
 return async(tx,s,expectedCount)=>{
  if(!scopeOk(s)||!await targetOk(tx,config))return false;
  const current=await currentLink(tx,s,config);if(!current)return false;
  const {link}=current;if(expectedCount!==undefined&&link.operationCount!==expectedCount)return false;
  if(!['gameId','organizationId','teamSeasonId','revision','journalDigest'].every(k=>link[k]===s[k]))return false;
  const r=one(await tx.query('SELECT h.head_receipt_id::text AS "headReceiptId" FROM public.scorekeeper_capture_head_receipts h WHERE h.publication_receipt_id=$1 AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_head_invalidations i WHERE i.head_receipt_id=h.head_receipt_id)',[link.receiptId]));
  return r?.headReceiptId===s.headReceiptId;
 };
}

export function createFenceHeadVerifier(config={}){return createCurrentHeadVerifier({...config,expectedRole:'scorekeeper_source_fence_acquirer'});}
export function createCorrectionHeadVerifier({review=false,...config}={}){return createCurrentHeadVerifier({...config,expectedRole:review?'scorekeeper_correction_approver':'scorekeeper_correction_requester'});}

// Trusted publish handler supplies the exact acknowledged capture proof and
// independently verified assignment; this policy is never browser-created.
export function createCapturePublicationPolicy({enabled=false,proof,assignment,expectedDatabase,expectedBranch,expectedRole,sourceProject}={}){
 const config={expectedDatabase,expectedBranch,expectedRole,sourceProject};if(enabled!==true||!configOk(config)||!proofOk(proof)||!validScope(assignment))throw Error('capture publication disabled');const expected=structuredClone(proof),scope=structuredClone(assignment);
 const verify=async(tx,c)=>{if(!slotOk(c)||!await targetOk(tx,config))return null;const j=await readFinalJournal(tx,c,scope);return j&&stable(j.proof)===stable(expected)&&payloadMatches(j,c.game,c.players)?j:null;};
 return Object.freeze({verify:async(tx,c)=>!!await verify(tx,c),async link(tx,c){const j=await verify(tx,c);if(!j)return false;const observed=await sourceObservation(tx,c,j,config);if(!observed)return false;const r=await tx.query(`INSERT INTO public.scorekeeper_capture_publication_links(publication_receipt_id,event_id,game_number,capture_id,revision,source_game_id,canonical_game_id,organization_id,team_season_id,genesis_receipt_id,last_operation_receipt_id,operation_count,journal_digest,payload_digest,source_stamp,our_score,opponent_score) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING publication_receipt_id`,[c.receiptId,...param(c),c.revision,observed.sourceGameId,j.head.gameId,j.head.organizationId,j.head.teamSeasonId,j.head.genesisReceiptId,j.proof.lastOperationReceiptId,j.head.operationCount,j.head.journalDigest,c.payloadDigest,observed.sourceStamp,j.ourScore,j.opponentScore]);return r.rows.length===1;},async replay(tx,c){if(c.currentRevision!==c.revision||!await verify(tx,c))return false;const current=await currentLink(tx,c,config,scope);return current?.link.receiptId===c.receiptId&&current.link.revision===c.revision&&current.link.payloadDigest===c.payloadDigest;}});
}

// Separate source attestor; the publisher/capture writer cannot mint this row.
// Readers re-observe the current link, publication and accepted final head.
export function createCaptureHeadAuthority({enabled=false,connect,readerConnect,expectedDatabase,expectedBranch,sourceProject}={}){
 const common={expectedDatabase,expectedBranch,sourceProject};
 async function transaction(scope,write,work){
  const config={...common,expectedRole:write?ATTESTOR_ROLE:ATTESTATION_READER_ROLE},open=write?connect:readerConnect;
  if(enabled!==true||!configOk(config)||typeof open!=='function'||!scopeOk(scope))return null;
  let tx;try{tx=await open();await tx.query('BEGIN');await tx.query("SET LOCAL statement_timeout='10s'");await tx.query("SET LOCAL lock_timeout='5s'");if(!await targetOk(tx,config))throw Error('wrong authority role');await tx.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[scope.eventId,scope.gameNumber]);const result=await work(tx,config);if(!result)throw Error('source authority unavailable');await tx.query('COMMIT');return result;}catch{await tx?.query('ROLLBACK').catch(()=>{});return null;}finally{tx?.release();}
 }
 const readHead=(scope,seal)=>transaction(scope,seal,async(tx,config)=>{
  const current=await currentLink(tx,scope,config);if(!current)return null;const {link,j}=current;
  if(seal)await tx.query('INSERT INTO public.scorekeeper_capture_head_receipts(publication_receipt_id) VALUES($1) ON CONFLICT(publication_receipt_id) DO NOTHING',[link.receiptId]);
  const r=one(await tx.query('SELECT h.head_receipt_id::text AS "headReceiptId" FROM public.scorekeeper_capture_head_receipts h WHERE h.publication_receipt_id=$1 AND NOT EXISTS(SELECT 1 FROM public.scorekeeper_capture_head_invalidations i WHERE i.head_receipt_id=h.head_receipt_id)',[link.receiptId]));if(!r||!UUID.test(r.headReceiptId??''))return null;
  return {head:{gameId:link.gameId,organizationId:link.organizationId,teamSeasonId:link.teamSeasonId,captureId:scope.captureId,genesisReceiptId:link.genesisReceiptId,headReceiptId:r.headReceiptId,revision:link.revision,sourceStamp:link.sourceStamp,operationCount:link.operationCount,journalDigest:link.journalDigest,ourScore:link.ourScore,opponentScore:link.opponentScore,state:'finalized'},operations:j.operations};
 });
 const priorSQL=`SELECT h.head_receipt_id::text AS "headReceiptId",l.revision::text,l.source_game_id::text AS "sourceGameId",l.canonical_game_id AS "gameId",l.organization_id AS "organizationId",l.team_season_id AS "teamSeasonId",l.operation_count AS "operationCount",l.journal_digest AS "journalDigest",l.payload_digest AS "payloadDigest",l.source_stamp AS "sourceStamp" FROM public.scorekeeper_capture_head_receipts h JOIN public.scorekeeper_capture_publication_links l ON l.publication_receipt_id=h.publication_receipt_id WHERE l.event_id=$1 AND l.game_number=$2 AND l.capture_id=$3 AND h.head_receipt_id=$4`;
 const scoped=(r,s)=>r&&['gameId','organizationId','teamSeasonId'].every(k=>r[k]===s[k])&&Number.isSafeInteger(Number(r.revision))&&Number(r.revision)>0;
 const invalidationEnvelope=(s,head,i)=>({gameId:s.gameId,organizationId:s.organizationId,teamSeasonId:s.teamSeasonId,revision:Number(head.revision),headReceiptId:head.headReceiptId,authorityReceiptId:i.authorityReceiptId,reason:i.reason});
 const existingInvalidation=async(tx,head)=>one(await tx.query('SELECT authority_receipt_id::text AS "authorityReceiptId",reason FROM public.scorekeeper_capture_head_invalidations WHERE head_receipt_id=$1',[head.headReceiptId]));
 async function observeChange(tx,scope,old,config){
  const m=one(await tx.query('SELECT canonical_game_id AS "gameId",organization_id AS "organizationId",team_season_id AS "teamSeasonId",revoked_at FROM public.scorekeeper_capture_bindings WHERE event_id=$1 AND game_number=$2 AND capture_id=$3 FOR SHARE',param(scope)));
  if(!m||!['gameId','organizationId','teamSeasonId'].every(k=>m[k]===scope[k]))return null;
  if(m.revoked_at!==null&&Number.isFinite(new Date(m.revoked_at).getTime()))return {reason:'provenance_revoked',observation:{revokedAt:new Date(m.revoked_at).toISOString()}};
  const j=one(await tx.query('SELECT game_id AS "gameId",organization_id AS "organizationId",team_season_id AS "teamSeasonId",operation_count AS count,journal_digest AS digest FROM public.scorekeeper_capture_journal_heads WHERE event_id=$1 AND game_number=$2 AND capture_id=$3',param(scope)));
  if(!j||!['gameId','organizationId','teamSeasonId'].every(k=>j[k]===scope[k])||!Number.isSafeInteger(j.count)||!HEX.test(j.digest??'')||j.count<old.operationCount)return null;
  if(j.count>old.operationCount&&j.digest!==old.journalDigest)return {reason:'capture_corrected',observation:{operationCount:j.count,journalDigest:j.digest}};
  const v=one(await tx.query('SELECT revision::text,payload_digest FROM public.scorekeeper_publish_versions WHERE event_id=$1 AND game_number=$2 AND external_game_id=$3',param(scope)));const revision=Number(v?.revision);
  if(!v||!Number.isSafeInteger(revision)||revision<Number(old.revision))return null;
  if(revision>Number(old.revision)||v.payload_digest!==old.payloadDigest)return {reason:'source_changed',observation:{revision,payloadDigest:v.payload_digest}};
  const g=one(await tx.query(`SELECT id::text AS "sourceGameId",event_id::text AS "eventId",external_game_id,status,home_score,away_score,to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_at,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at FROM public.ftg_games WHERE event_id=$1 AND game_number=$2 AND external_game_id=$3`,param(scope)));
  if(!g||g.sourceGameId!==old.sourceGameId||g.eventId!==scope.eventId||g.external_game_id!==scope.captureId)return null;
  if(g.status==='live'||g.status==='scheduled')return {reason:'game_unfinalized',observation:{status:g.status}};
  const stamp=stampFor(g,config);return g.status==='final'&&stamp&&stamp!==old.sourceStamp?{reason:'source_changed',observation:{sourceStamp:stamp}}:null;
 }
 return Object.freeze({
  seal:scope=>readHead(scope,true),read:scope=>readHead(scope,false),async verify(scope,head){const current=await readHead(scope,false);return !!current&&stable(current.head)===stable(head);},
  // Only a positively observed change becomes an irreversible receipt. Missing
  // connectivity/unknown rows deny current reads but do not fabricate revocation.
  issueInvalidation:(scope,headReceiptId)=>typeof headReceiptId==='string'&&UUID.test(headReceiptId)?transaction(scope,true,async(tx,config)=>{
   const old=one(await tx.query(priorSQL,[...param(scope),headReceiptId]));if(!scoped(old,scope))return null;const prior=await existingInvalidation(tx,old);if(prior)return invalidationEnvelope(scope,old,prior);
   const change=await observeChange(tx,scope,old,config);if(!change)return null;
   const created=one(await tx.query('INSERT INTO public.scorekeeper_capture_head_invalidations(head_receipt_id,reason,observation) VALUES($1,$2,$3::jsonb) RETURNING authority_receipt_id::text AS "authorityReceiptId",reason',[headReceiptId,change.reason,JSON.stringify(change.observation)]));return created?invalidationEnvelope(scope,old,created):null;
  }):null,
  readInvalidation:(scope,authorityReceiptId)=>typeof authorityReceiptId==='string'&&UUID.test(authorityReceiptId)?transaction(scope,false,async tx=>{
   const i=one(await tx.query('SELECT head_receipt_id::text AS "headReceiptId",authority_receipt_id::text AS "authorityReceiptId",reason FROM public.scorekeeper_capture_head_invalidations WHERE authority_receipt_id=$1',[authorityReceiptId]));if(!i)return null;const old=one(await tx.query(priorSQL,[...param(scope),i.headReceiptId]));return scoped(old,scope)?invalidationEnvelope(scope,old,i):null;
  }):null
 });
}

// Separate unregistered service operation. The original publication API does
// not accept or enable capture proof; only this explicit composition does.
export function createCaptureBoundPublishHandler({enabled=false,credential,identityClient,connect,rateLimiter,expectedDatabase,expectedBranch,expectedRole,sourceProject,clock=Date.now}={}){
 if(typeof identityClient?.query!=='function'||typeof connect!=='function'||typeof rateLimiter!=='function'||typeof clock!=='function')throw Error('missing publish authority');
 const resolveEvent=async slug=>one(await identityClient.query('SELECT id::text,slug FROM public.ftg_events WHERE slug=$1',[slug]));
 const authorize=createServiceAuthorization({credential,resolveDelegation:createServiceDelegation({client:identityClient,resolveEvent,clock,requireScope:true})}),transactional=createTransactionalDelegation({clock,requireScope:true});
 const denied=status=>({status,body:{ok:false}});
 return async function(req){let tx;try{
  if(enabled!==true)return denied(503);if(req?.method!=='POST')return denied(405);const p=req.body,s=p?.scope;
  if(!exact(p,['scope','proof','expectedRevision','idempotencyKey','payloadDigest','game','players'])||!exact(s,['ownerKey','eventSlug','gameNumber','captureId'])||typeof s.ownerKey!=='string'||!HEX.test(s.ownerKey)||typeof s.eventSlug!=='string'||!/^[a-z0-9][a-z0-9-]{0,79}$/.test(s.eventSlug)||typeof s.gameNumber!=='string'||!/^[1-9][0-9]{0,9}$/.test(s.gameNumber)||typeof s.captureId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s.captureId)||!proofOk(p.proof)||!Number.isSafeInteger(p.expectedRevision)||p.expectedRevision<0||typeof p.idempotencyKey!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(p.idempotencyKey)||typeof p.payloadDigest!=='string'||!HEX.test(p.payloadDigest)||!plain(p.game)||!Array.isArray(p.players)||p.players.length>200||Buffer.byteLength(JSON.stringify(p))>131072||p.payloadDigest!==hash({game:p.game,players:p.players}))return denied(400);
  const delegated={method:'POST',headers:req.headers,body:{binding:{eventSlug:s.eventSlug,gameNumber:s.gameNumber,captureId:s.captureId},game:p.game,players:p.players}};
  const b=await authorize(delegated);if(!b||s.ownerKey!==captureOwnerKey(b.operatorId)||!validScope(b.scope))return denied(403);const budget=await rateLimiter(b.operatorId,'hub_publish');if(budget?.allowed!==true)return denied(429);
  const status=evaluateScopedPayload(b.scope,p.game,p.players);if(status!==200)return denied(status);
  const capturePolicy=createCapturePublicationPolicy({enabled:true,proof:p.proof,assignment:b.scope,expectedDatabase,expectedBranch,expectedRole,sourceProject});tx=await connect();
  const result=await commitHubPublish(tx,{eventId:b.eventId,gameNumber:b.gameNumber,captureId:b.captureId,expectedRevision:p.expectedRevision,idempotencyKey:p.idempotencyKey,game:p.game,players:p.players},{capturePolicy,revalidate:async client=>{
   if(!await targetOk(client,{expectedDatabase,expectedBranch,expectedRole})||await transactional(client,delegated,b)!==true)return false;
   const a=one(await client.query('SELECT scope FROM public.scorekeeper_operator_assignments WHERE operator_id=$1 AND event_slug=$2 AND game_number=$3 AND capture_id=$4 FOR SHARE',[b.operatorId,s.eventSlug,s.gameNumber,s.captureId]));return !!a&&assignmentScopeDigest(a.scope)===assignmentScopeDigest(b.scope);
  }});
  return result.status===200?{status:200,body:{ok:true,receiptId:result.receiptId,revision:result.revision,idempotencyKey:p.idempotencyKey,payloadDigest:p.payloadDigest,proof:p.proof}}:denied(result.status);
 }catch{return denied(503);}finally{tx?.release();}};
}
