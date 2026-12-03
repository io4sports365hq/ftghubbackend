// Review-only coordinator. Storage adapters must provide durable, serialized
// operations; no runtime route, credentials, or default connection is supplied.
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{64}$/;
const ID=/^[1-9][0-9]{0,15}$/;
const CAPTURE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const keys=['eventId','gameNumber','captureId','gameId','organizationId','teamSeasonId','headReceiptId','revision','journalDigest'];
function valid(s){return s&&keys.filter(k=>k!=='revision').every(k=>typeof s[k]==='string')&&UUID.test(s.eventId)&&/^[1-9][0-9]{0,9}$/.test(s.gameNumber)&&CAPTURE.test(s.captureId)&&['gameId','organizationId','teamSeasonId'].every(k=>ID.test(s[k]))&&UUID.test(s.headReceiptId)&&Number.isSafeInteger(s.revision)&&s.revision>0&&HEX.test(s.journalDigest);}
function slot(s){return `${s.eventId}/${s.gameNumber}`;}
export function normalizeAction(action){
 if(!action||typeof action.actionId!=='string'||!UUID.test(action.actionId)||typeof action.intentDigest!=='string'||!HEX.test(action.intentDigest)||!Array.isArray(action.sources)||!action.sources.length||action.sources.length>50||!action.sources.every(valid))throw Error('invalid action');
 const sources=action.sources.map(s=>Object.fromEntries(keys.map(k=>[k,s[k]]))).sort((a,b)=>slot(a)<slot(b)?-1:slot(a)>slot(b)?1:0);
 if(new Set(sources.map(slot)).size!==sources.length)throw Error('duplicate source slot');
 return {actionId:action.actionId,intentDigest:action.intentDigest,sources};
}
export const actionMatches=(a,b)=>JSON.stringify(normalizeAction(a))===JSON.stringify(normalizeAction(b));
// Canonical adapter records the exact action and performs its mutation and
// terminal outcome in a single durable transaction. abort() serializes with
// commit() on the same action ID and writes a permanent abort tombstone.
// Source acquire() serializes with ALL changes to the source slot and observes
// the current independent receipt in that same transaction. It must keep an
// immutable per-action history after release, rejecting stale acquisition.
// Source resolve() independently reads the canonical terminal outcome; a
// coordinator-supplied outcome is never adequate authority to release a fence.
export function createFenceCoordinator({enabled=false,canonical,source}={}){
 if(enabled!==true||!['prepare','read','commit','abort'].every(k=>typeof canonical?.[k]==='function')||!['acquire','resolve'].every(k=>typeof source?.[k]==='function'))throw Error('fence unavailable');
 async function reconcile(input){
  const a=normalizeAction(input);const result=await canonical.read(a);
  if(!result||!actionMatches(a,result.action)||!['committed','aborted'].includes(result.state))return {state:'unsettled'};
  // Resolve every slot, including a partial acquisition or a lost response.
  // A durable terminal marker must deny a delayed acquisition on every slot.
  for(const s of a.sources)if(await source.resolve(a,s)!==true)return {state:'unsettled'};
  return {state:result.state};
 }
 return Object.freeze({reconcile,async abort(input){const a=normalizeAction(input);await canonical.abort(a);return reconcile(a);},async execute(input){
  const a=normalizeAction(input);const prior=await canonical.prepare(a);
  if(!prior||!actionMatches(a,prior.action))throw Error('action conflict');
  if(prior.state!=='prepared')return reconcile(a);
  for(const s of a.sources){
   // A lost response is intentionally not caught as a definitive refusal.
   // The caller must reconcile or explicitly abort the exact original action.
   if(await source.acquire(a,s)!==true){await canonical.abort(a);return reconcile(a);}
  }
  await canonical.commit(a);return reconcile(a);
 }});
}
