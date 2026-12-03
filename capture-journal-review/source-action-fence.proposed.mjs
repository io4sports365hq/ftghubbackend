import {normalizeAction,actionMatches} from './action-fence-protocol.proposed.mjs';
export const FENCE_ACQUIRER_ROLE='scorekeeper_source_fence_acquirer';
export const FENCE_RECONCILER_ROLE='scorekeeper_source_fence_reconciler';
const terminal=s=>s==='committed'||s==='aborted';
const one=r=>r?.rows?.length===1?r.rows[0]:null;
function input(action,source){const a=normalizeAction(action);const normalized=normalizeAction({...a,sources:[source]}).sources[0];const s=a.sources.find(x=>x.eventId===normalized.eventId&&x.gameNumber===normalized.gameNumber);if(!s||JSON.stringify(s)!==JSON.stringify(normalized))throw Error('source not in exact canonical action');return [a,s];}
// Unmounted. Independent canonical reader must attest the exact configured
// canonical database, branch and read-only role. It never receives a mutation
// connection or a claimed outcome supplied by the coordinator.
export function createSourceActionFence({enabled=false,acquireConnect,reconcileConnect,expectedDatabase,expectedBranch,readCanonical,verifyCurrentHead}={}){
 if(enabled!==true||![acquireConnect,reconcileConnect,readCanonical,verifyCurrentHead].every(f=>typeof f==='function')||typeof expectedDatabase!=='string'||!expectedDatabase||typeof expectedBranch!=='string'||!expectedBranch.startsWith('br-'))throw Error('source fence unavailable');
 async function transaction(s,reconcile,work){
  const db=await (reconcile?reconcileConnect():acquireConnect());let begun=false;
  try{await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');begun=true;await db.query("SET LOCAL lock_timeout='5s'");await db.query("SET LOCAL statement_timeout='10s'");
   const t=one(await db.query("SELECT current_database() db,current_user AS role,current_setting('neon.branch_id',true) AS branch"));
   if(t?.db!==expectedDatabase||t?.branch!==expectedBranch||t?.role!==(reconcile?FENCE_RECONCILER_ROLE:FENCE_ACQUIRER_ROLE))throw Error('wrong fence target');
   await db.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[s.eventId,s.gameNumber]);
   const result=await work(db);await db.query('COMMIT');begun=false;return result;
  }catch(e){if(begun)await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
 }
 const prior=(db,a,s)=>db.query('SELECT action_body,state FROM public.scorekeeper_source_action_permits WHERE action_id=$1 AND event_id=$2 AND game_number=$3',[a.actionId,s.eventId,s.gameNumber]).then(one);
 const insert=(db,a,s,state)=>db.query("INSERT INTO public.scorekeeper_source_action_permits(action_id,event_id,game_number,action_body,state,resolved_at) VALUES($1,$2,$3,$4,$5,CASE WHEN $5='held' THEN NULL ELSE clock_timestamp() END)",[a.actionId,s.eventId,s.gameNumber,JSON.stringify(a),state]);
 return Object.freeze({async acquire(action,source){
  const [a,s]=input(action,source);const current=await readCanonical(a);if(!current||!actionMatches(a,current.action)||current.state!=='prepared')return false;
  return transaction(s,false,async db=>{
   const old=await prior(db,a,s);if(old)return old.state==='held'&&actionMatches(a,old.action_body);
   if(one(await db.query("SELECT action_id FROM public.scorekeeper_source_action_permits WHERE event_id=$1 AND game_number=$2 AND state='held'",[s.eventId,s.gameNumber])))return false;
   if(await verifyCurrentHead(db,s)!==true)return false;
   await insert(db,a,s,'held');return true;
  });
 },async resolve(action,source){
  const [a,s]=input(action,source);const outcome=await readCanonical(a);
  if(!outcome||!actionMatches(a,outcome.action)||!terminal(outcome.state))return false;
  return transaction(s,true,async db=>{
   const old=await prior(db,a,s);if(old&&!actionMatches(a,old.action_body))return false;
   if(old&&terminal(old.state))return old.state===outcome.state;
   if(!old){if(outcome.state!=='aborted')return false;await insert(db,a,s,'aborted');return true;}
   const r=await db.query("UPDATE public.scorekeeper_source_action_permits SET state=$4,resolved_at=clock_timestamp() WHERE action_id=$1 AND event_id=$2 AND game_number=$3 AND state='held'",[a.actionId,s.eventId,s.gameNumber,outcome.state]);return r.rowCount===1;
  });
 }});
}
