// Unmounted source authority composition using the already-reviewed #3 service
// credential and identity/assignment readers. New canonical mapping is separately
// reviewed, not derived from browser-supplied IDs, display names or jersey numbers.
import {createHash} from 'node:crypto';
import {createCaptureJournal,JOURNAL_ROLE} from './scorekeeper-capture-journal.proposed.js';
import {createServiceAuthorization} from '../lib/hub-service-publish-handler.proposed.js';
import {createServiceDelegation} from '../lib/hub-service-delegation.proposed.js';
import {createTransactionalDelegation} from '../lib/hub-transactional-delegation.proposed.js';
import {validAssignmentScope} from '../lib/scorekeeper-assignment-scope.proposed.js';
const ID=/^[1-9][0-9]{0,15}$/,CAPTURE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,GAME=/^[1-9][0-9]{0,9}$/,SLUG=/^[a-z0-9][a-z0-9-]{0,79}$/;
const one=r=>r?.rows?.length===1?r.rows[0]:null;
const plain=x=>x!==null&&typeof x==='object'&&Object.getPrototypeOf(x)===Object.prototype;
const stable=x=>Array.isArray(x)?'['+x.map(stable).join(',')+']':plain(x)?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}':JSON.stringify(x);
export const captureOwnerKey=operatorId=>createHash('sha256').update('io4-capture-owner-v1\0'+operatorId).digest('hex');
export const assignmentScopeDigest=scope=>createHash('sha256').update(stable(scope)).digest('hex');
const bindingSQL=`SELECT event_id::text AS "eventId",game_number AS "gameNumber",capture_id AS "captureId",canonical_game_id AS "gameId",organization_id AS "organizationId",team_season_id AS "teamSeasonId",assignment_scope_digest AS "assignmentDigest",roster_player_ids AS roster,review_reference AS "reviewReference",reviewed_at AS "reviewedAt",revoked_at AS "revokedAt" FROM public.scorekeeper_capture_bindings WHERE event_id=$1 AND game_number=$2 AND capture_id=$3`;
const parameters=b=>[b.eventId,b.gameNumber,b.captureId];
const mappingOk=(m,b,now)=>m&&parameters(m).every((x,i)=>x===parameters(b)[i])&&[m.gameId,m.organizationId,m.teamSeasonId].every(v=>typeof v==='string'&&ID.test(v))&&m.revokedAt===null&&typeof m.reviewReference==='string'&&m.reviewReference.trim()!==''&&Number.isFinite(new Date(m.reviewedAt).getTime())&&new Date(m.reviewedAt).getTime()<=now&&m.assignmentDigest===assignmentScopeDigest(b.scope)&&Array.isArray(m.roster)&&m.roster.length===b.scope.roster.length&&m.roster.length>0&&m.roster.length<=200&&new Set(m.roster).size===m.roster.length&&m.roster.every(v=>typeof v==='string'&&ID.test(v));
const mapStamp=m=>stable({eventId:m.eventId,gameNumber:m.gameNumber,captureId:m.captureId,gameId:m.gameId,organizationId:m.organizationId,teamSeasonId:m.teamSeasonId,assignmentDigest:m.assignmentDigest,roster:m.roster,reviewReference:m.reviewReference,reviewedAt:new Date(m.reviewedAt).toISOString()});
const subtypes={shot:['2pt','3pt'],free_throw:[null],rebound:['team','oreb','dreb'],ast:[null],stl:[null],blk:[null],turnover:['bad pass','lost ball','travel','offensive','Other','3-Second-Violation','Shot Clock Violation'],foul:['Shooting','Reach','Block','Charge-Offensive','Loose Ball','Technical','Bench Technical','Other'],lineup:['set'],substitution:[null],ejection:['player','coach'],timeout:['game'],clock:['set','start','pause','adjust'],period_change:['H1','H2','OT'],game_status:['final','unfinal'],opponent_score:['final','halftime']};

export function normalizeRosterCommand(command,roster){
 if(command?.kind==='undo')return command;
 const e=command?.value,d=e?.details;if(command?.kind!=='record'||!plain(d)||!Object.hasOwn(subtypes,e.type)||!subtypes[e.type].includes(e.subtype))return null;
 // A team violation has no player or other attribution, even on undo replay.
 if(e.type==='turnover'&&e.subtype==='Shot Clock Violation')
  return e.points===0&&e.result==='recorded'&&Reflect.ownKeys(d).length===0?command:null;
 const needPlayer=['shot','free_throw','ast','stl','blk','turnover'].includes(e.type)||e.type==='rebound'&&e.subtype!=='team'||e.type==='foul'&&e.subtype!=='Bench Technical'||e.type==='ejection'&&e.subtype==='player';
 const allowed=id=>typeof id==='string'&&roster.includes(id);
 if(needPlayer&&!allowed(d.playerId))return null;
 for(const key of ['playerId','playerInId','playerOutId','assistPlayerId'])if(d[key]!=null&&!allowed(d[key]))return null;
 for(const key of ['onFloorPlayerIds','lineupPlayerIds'])if(d[key]!==undefined&&(!Array.isArray(d[key])||!d[key].every(allowed)))return null;
 if(['lineup','substitution'].includes(e.type)&&!Array.isArray(d.onFloorPlayerIds))return null;
 if(e.type==='substitution'&&(!allowed(d.playerInId)||!allowed(d.playerOutId)||d.playerInId===d.playerOutId))return null;
 const keys=new Set(needPlayer?['playerId']:[]);
 if(e.type==='opponent_score'){keys.add('aggregateScore');if(!Object.hasOwn(d,'aggregateScore')||d.aggregateScore!==null&&(!Number.isSafeInteger(d.aggregateScore)||d.aggregateScore<0||d.aggregateScore>9999))return null;}
 if(e.type==='shot'){keys.add('shotX');keys.add('shotY');if((d.shotX===undefined)!==(d.shotY===undefined))return null;}
 if(e.type==='free_throw'){keys.add('freeThrowNumber');keys.add('freeThrowTotal');if(!Number.isInteger(d.freeThrowNumber)||!Number.isInteger(d.freeThrowTotal)||d.freeThrowNumber>d.freeThrowTotal)return null;}
 if(e.type==='foul')keys.add('foulOutcome');
 if(['lineup','substitution'].includes(e.type)||e.type==='ejection'&&e.subtype==='player'){keys.add('onFloorPlayerIds');if(!Array.isArray(d.onFloorPlayerIds))return null;}
 if(e.type==='substitution'){keys.add('playerInId');keys.add('playerOutId');}
 if(e.type==='clock'&&e.subtype==='adjust'){keys.add('adjustSeconds');if(!Number.isInteger(d.adjustSeconds))return null;}
 if(e.type==='period_change'){keys.add('fromPeriod');keys.add('toPeriod');if(!['H1','H2','OT'].includes(d.fromPeriod)||d.toPeriod!==e.subtype||e.period!==d.toPeriod)return null;}
 if(!Object.keys(d).every(k=>keys.has(k)))return null;
 return command;
}

// Both operations independently verify the service credential/access and exact
// canonical mapping; same-transaction rechecks lock existing authority records.
export function createScopedCaptureJournal({enabled=false,credential,identityClient,connect,expectedDatabase,expectedBranch,limits={open:20,append:180},windowMs=60000,clock=Date.now,correctionExecutor=false,authorizeOperation}={}){
 if(typeof identityClient?.query!=='function'||typeof connect!=='function'||typeof clock!=='function'||!['open','append'].every(k=>Number.isSafeInteger(limits[k])&&limits[k]>0&&limits[k]<=1000)||!Number.isSafeInteger(windowMs)||windowMs<1000||windowMs>3600000)throw Error('missing capture authority');
 const policy=Object.freeze({...limits});
 const resolveEvent=async slug=>one(await identityClient.query('SELECT id::text,slug FROM public.ftg_events WHERE slug=$1',[slug]));
 const authorizeService=createServiceAuthorization({credential,resolveDelegation:createServiceDelegation({client:identityClient,resolveEvent,clock,requireScope:true})});
 const transactional=createTransactionalDelegation({clock,requireScope:true});
 const authorize=async req=>{
  const s=req.body?.scope;if(!plain(s)||Object.keys(s).length!==4||Object.values(s).some(x=>typeof x!=='string')||!SLUG.test(s.eventSlug??'')||!GAME.test(s.gameNumber??'')||!CAPTURE.test(s.captureId??''))return null;
  const b=await authorizeService(req);if(!b||s.ownerKey!==captureOwnerKey(b.operatorId)||b.scope?.version!=='scorekeeper-scope-v2-one-team'||!validAssignmentScope(b.scope))return null;
  const m=one(await identityClient.query(bindingSQL,parameters(b)));const now=clock();if(!Number.isSafeInteger(now)||!mappingOk(m,b,now))return null;
  const start=Math.floor(now/windowMs)*windowMs,limit=policy[req.captureAction];
  const rateClient=await connect();try{
   const target=one(await rateClient.query("SELECT current_database() db,current_user AS role,current_setting('neon.branch_id',true) AS branch"));if(target?.db!==expectedDatabase||target?.role!==(correctionExecutor===true?'scorekeeper_correction_executor':JOURNAL_ROLE)||target?.branch!==expectedBranch)return null;
   const budget=await rateClient.query(`INSERT INTO public.scorekeeper_capture_rate_windows(operator_id,operation,window_start_ms,used) VALUES($1,$2,$3,1) ON CONFLICT(operator_id,operation) DO UPDATE SET window_start_ms=EXCLUDED.window_start_ms,used=CASE WHEN scorekeeper_capture_rate_windows.window_start_ms<EXCLUDED.window_start_ms THEN 1 ELSE scorekeeper_capture_rate_windows.used+1 END WHERE scorekeeper_capture_rate_windows.window_start_ms<EXCLUDED.window_start_ms OR (scorekeeper_capture_rate_windows.window_start_ms=EXCLUDED.window_start_ms AND scorekeeper_capture_rate_windows.used<$4) RETURNING used`,[b.operatorId,req.captureAction,start,limit]);
   if(budget.rows.length!==1)return null;
  }finally{rateClient.release();}
  return {...m,operatorId:b.operatorId,scope:b.scope,stamp:mapStamp(m)};
 };
 // A scoped browser's missing local queue is not proof that no actions occurred.
 // Never recreate a capture from an existing genesis, even at server count 0.
 const journal=createCaptureJournal({enabled,connect,expectedDatabase,expectedBranch,authorize,allowExistingGenesis:false,...(correctionExecutor===true?{expectedRole:'scorekeeper_correction_executor',authorizeOperation}:{}),
  revalidate:async(tx,req,b)=>{
   if(await transactional(tx,req,b)!==true)return false;
   const a=one(await tx.query('SELECT scope FROM public.scorekeeper_operator_assignments WHERE operator_id=$1 AND event_slug=$2 AND game_number=$3 AND capture_id=$4 FOR SHARE',[b.operatorId,req.body.binding.eventSlug,b.gameNumber,b.captureId]));
   if(!a||assignmentScopeDigest(a.scope)!==assignmentScopeDigest(b.scope))return false;
   const current=one(await tx.query(bindingSQL+' FOR SHARE',parameters(b)));return mappingOk(current,b,clock())&&mapStamp(current)===b.stamp;
  },
  authorizeGenesis:async(tx,_req,b)=>{
   // No post-hoc certification from an already-existing publication. The same
   // slot advisory lock is used by the reviewed publishing transaction.
   const r=one(await tx.query('SELECT EXISTS(SELECT 1 FROM public.ftg_games WHERE event_id=$1 AND game_number=$2) OR EXISTS(SELECT 1 FROM public.scorekeeper_publish_versions WHERE event_id=$1 AND game_number=$2) AS exists',[b.eventId,b.gameNumber]));return r?.exists===false;
  },
  normalizeCommand:async(_tx,_req,b,command)=>normalizeRosterCommand(command,b.roster),
  validateHistory:async(_tx,_req,_b,active)=>{
   // Opponent scores are explicit aggregate observations, never plays. A
   // default zero or cleared field cannot certify a final capture.
   if(active.findLast(e=>e.type==='game_status')?.subtype!=='final')return true;
   const score=active.findLast(e=>e.type==='opponent_score'&&e.subtype==='final')?.details.aggregateScore,half=active.findLast(e=>e.type==='opponent_score'&&e.subtype==='halftime')?.details.aggregateScore;
   return Number.isSafeInteger(score)&&score>=0&&score<=9999&&(half==null||Number.isSafeInteger(half)&&half>=0&&half<=score);
  }
 });
 const invoke=(action,req)=>{
  if(enabled!==true||req?.method!=='POST'||!plain(req.body)||Object.keys(req.body).length!==(action==='open'?1:2)||!plain(req.body.scope)||action==='append'&&!plain(req.body.command)||Buffer.byteLength(JSON.stringify(req.body))>16000)return null;
  const {eventSlug,gameNumber,captureId}=req.body.scope;
  // Node IncomingMessage headers are an inherited accessor, not an own field.
  // Pass the exact header object explicitly, never spread the network request.
  return journal[action]({method:req.method,headers:req.headers,captureAction:action,body:{...req.body,binding:{eventSlug,gameNumber,captureId}}});
 };
 return Object.freeze({open:req=>correctionExecutor===true?null:invoke('open',req),append:req=>invoke('append',req)});
}
