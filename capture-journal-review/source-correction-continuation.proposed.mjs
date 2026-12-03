// Unmounted: no edit or publish authority follows from this receipt alone.
import {normalizeCorrectionIntent} from './source-correction-intent.proposed.mjs';
export const CONTINUATION_WRITER='scorekeeper_correction_continuation_writer';
const CANON_READER='io4_coach_correction_disposition_reader';
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const one=r=>r?.rows?.length===1?r.rows[0]:null;
const stable=v=>Array.isArray(v)?'['+v.map(stable).join(',')+']':v!==null&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}':JSON.stringify(v);
const same=(a,b)=>stable(a)===stable(b);
const target="SELECT current_database() db,current_user AS role,current_setting('neon.branch_id',true) AS branch";
const uuid=s=>typeof s==='string'&&UUID.test(s);
async function tx({connect,db,branch,role,readOnly},work){const c=await connect();let begun=false;try{await c.query(readOnly?'BEGIN READ ONLY':'BEGIN ISOLATION LEVEL READ COMMITTED');begun=true;await c.query("SET LOCAL statement_timeout='10s'");await c.query("SET LOCAL lock_timeout='5s'");const t=one(await c.query(target));if(t?.db!==db||t?.branch!==branch||t?.role!==role)throw Error('wrong continuation target');const result=await work(c);await c.query('COMMIT');begun=false;return result;}catch(e){if(begun)await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
export function createSourceCorrectionContinuation({enabled=false,sourceConnect,sourceDatabase,sourceBranch,canonicalConnect,canonicalDatabase,canonicalBranch}={}){
 if(enabled!==true||![sourceConnect,canonicalConnect].every(f=>typeof f==='function')||!sourceDatabase||!canonicalDatabase||typeof sourceBranch!=='string'||typeof canonicalBranch!=='string'||!sourceBranch.startsWith('br-')||!canonicalBranch.startsWith('br-')||sourceBranch===canonicalBranch)throw Error('continuation disabled');
 const readCanonical=(requestId,receiptId)=>tx({connect:canonicalConnect,db:canonicalDatabase,branch:canonicalBranch,role:CANON_READER,readOnly:true},async c=>one(await c.query('SELECT receipt_id::text AS "receiptId",disposition FROM public.io4_coach_correction_dispositions WHERE source_request_id=$1 AND receipt_id=$2',[requestId,receiptId])));
 return async(input,canonicalReceiptId)=>{const a=normalizeCorrectionIntent(input);if(!uuid(canonicalReceiptId))return null;
  const read=await readCanonical(a.requestId,canonicalReceiptId);if(!read)return null;
  return tx({connect:sourceConnect,db:sourceDatabase,branch:sourceBranch,role:CONTINUATION_WRITER,readOnly:false},async c=>{
   await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[a.source.eventId,a.source.gameNumber]);
   const r=one(await c.query(`SELECT i.intent,i.operation_receipt_id::text AS "operationReceiptId",z.authority_receipt_id::text AS "authorityReceiptId",o.operation_index,o.operation_digest,h.operation_count,h.journal_digest FROM public.scorekeeper_source_correction_intents i JOIN public.scorekeeper_capture_head_invalidations z ON z.head_receipt_id=i.head_receipt_id JOIN public.scorekeeper_capture_journal_operations o ON o.receipt_id=i.operation_receipt_id JOIN public.scorekeeper_capture_journal_heads h ON h.event_id=i.event_id AND h.game_number=i.game_number AND h.capture_id=i.capture_id JOIN public.scorekeeper_capture_bindings b ON b.event_id=i.event_id AND b.game_number=i.game_number AND b.capture_id=i.capture_id WHERE i.request_id=$1 AND i.state='unfinal_accepted' AND z.reason='capture_corrected' AND b.revoked_at IS NULL`,[a.requestId]));
   const d=read.disposition;if(!r||!same(r.intent,a)||r.operation_digest!==a.operationDigest||r.operation_index!==a.command.expectedCount+1||r.operation_count!==r.operation_index||r.journal_digest!==r.operation_digest||!d||d.sourceRequestId!==a.requestId||d.sourceOperationReceiptId!==r.operationReceiptId||d.authorityReceiptId!==r.authorityReceiptId||d.headReceiptId!==a.source.headReceiptId||d.revision!==a.source.revision||!['gameId','organizationId','teamSeasonId'].every(k=>d[k]===a.source[k])||!Array.isArray(d.actions)||d.actions.some(x=>!uuid(x.actionId)||x.disposition!=='historical_only'))return null;
   const old=one(await c.query('SELECT canonical_receipt_id::text AS "canonicalReceiptId",canonical_disposition AS disposition,continuation_receipt_id::text AS "continuationReceiptId" FROM public.scorekeeper_source_correction_continuations WHERE request_id=$1',[a.requestId]));if(old)return old.canonicalReceiptId===canonicalReceiptId&&same(old.disposition,d)?old:null;
   const again=await readCanonical(a.requestId,canonicalReceiptId);if(!again||!same(read,again))return null;
   const saved=one(await c.query('INSERT INTO public.scorekeeper_source_correction_continuations(request_id,canonical_receipt_id,canonical_disposition) VALUES($1,$2,$3) RETURNING continuation_receipt_id::text AS "continuationReceiptId"',[a.requestId,canonicalReceiptId,JSON.stringify(d)]));return saved?{canonicalReceiptId,disposition:d,...saved}:null;
  });
 };
}
