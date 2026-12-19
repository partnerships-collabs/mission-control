import {v} from 'convex/values';
import {internalAction,internalMutation,internalQuery} from './_generated/server';
import type {MutationCtx,QueryCtx} from './_generated/server';
import type {Doc} from './_generated/dataModel';
import {internal} from './_generated/api';
import {chicagoDate,closeFact,canonical,transactionUuid,type CloseFact} from './realtimeRevenueModel';
import {assertOverrideEvidenceStable,deriveCloseDays,reconcileMonday} from './reconcileMonday';
import {deriveUnifiedSnapshot,UNIFIED_SOURCES} from './unifiedRevenueMath';
import {mondayRowValidator,mondaySummaryValidator,summarizeMondayRows,type MondayRow} from './mondayRevenueMath';
import {unifiedSnapshotValidator} from './unifiedRevenueModel';
import {loadCloseCapturePages,loadEvidencePages,loadMondayRows} from './revenueChunkLoad';

export const realtimeState=(ctx:Pick<QueryCtx,'db'>|Pick<MutationCtx,'db'>)=>ctx.db.query('revenue_realtime').withIndex('by_key',q=>q.eq('key','active')).unique();
export async function scheduleRefresh(ctx:MutationCtx,delay=10000){
  const state=await realtimeState(ctx);
  if(!state||state.mode==='off'||state.scheduled||(state.leaseUntil??0)>Date.now())return;
  const scheduled=await ctx.scheduler.runAfter(delay,internal.revenue.refreshCloseRealtime,{});
  await ctx.db.patch(state._id,{scheduled});
}
export const configureRealtime=internalMutation({args:{mode:v.union(v.literal('off'),v.literal('shadow'),v.literal('live')),organizationId:v.string(),subscriptionId:v.string()},handler:async(ctx,a)=>{
  if(!/^orga_[a-zA-Z0-9]+$/.test(a.organizationId)||!/^whsub_[a-zA-Z0-9]+$/.test(a.subscriptionId))throw Error('invalid_close_identity');
  const state=await realtimeState(ctx);
  if(state){
    if(a.mode==='live'){
      const shadow=state.shadowRunId?await ctx.db.query('revenue_unified_runs').withIndex('by_run',q=>q.eq('collectorRunId',state.shadowRunId!)).unique():null;
      const baseline=state.baselineId?await ctx.db.get(state.baselineId):null;
      if(state.mode!=='shadow'||!shadow?.verified||!baseline||shadow.provenance?.baselineRunId!==baseline.collectorRunId||state.error
        ||Date.now()-shadow.receivedAt>15*60000||a.organizationId!==state.organizationId||a.subscriptionId!==state.subscriptionId)throw Error('verified_shadow_required');
    }
    if(state.scheduled)await ctx.scheduler.cancel(state.scheduled);
    await ctx.db.patch(state._id,{...a,requested:state.requested+1,scheduled:undefined,lease:undefined,leaseUntil:undefined,retryAt:undefined});
  }else{
    if(a.mode==='live')throw Error('verified_shadow_required');
    await ctx.db.insert('revenue_realtime',{key:'active',...a,requested:1,processed:0,failures:0});
  }
  await scheduleRefresh(ctx);return {mode:a.mode};
}});
export const enqueueCloseEvent=internalMutation({args:{subscriptionId:v.string(),organizationId:v.string(),eventId:v.string(),revision:v.string(),objectType:v.string(),action:v.string()},handler:async(ctx,a)=>{
  const state=await realtimeState(ctx);
  if(!state)throw Error('webhook_not_initialized');
  if(a.subscriptionId!==state.subscriptionId||a.organizationId!==state.organizationId)throw Error('wrong_webhook_identity');
  if(!['opportunity','lead'].includes(a.objectType)||!['created','updated','deleted','merged'].includes(a.action))return {ignored:true};
  if(!/^ev_[a-zA-Z0-9]+$/.test(a.eventId)||!Number.isFinite(Date.parse(a.revision))||a.revision.length>40)throw Error('invalid_event');
  const key=`${a.subscriptionId}:${a.eventId}:${a.revision}`;
  if(await ctx.db.query('revenue_close_events').withIndex('by_key',q=>q.eq('key',key)).unique())return {duplicate:true};
  await ctx.db.insert('revenue_close_events',{key,receivedAt:Date.now()});
  await ctx.db.patch(state._id,{requested:state.requested+1,lastEventAt:Date.now()});
  await scheduleRefresh(ctx);return {queued:true};
}});
export const claimCloseRefresh=internalMutation({args:{},handler:async(ctx)=>{
  const s=await realtimeState(ctx),now=Date.now();
  if(!s||s.mode==='off')return null;
  await ctx.db.patch(s._id,{scheduled:undefined});
  if((s.leaseUntil??0)>now)return null;
  if(!s.baselineId){await ctx.db.patch(s._id,{error:'Verified reconciliation baseline unavailable.'});return null;}
  if(s.requested<=s.processed&&s.publishedDate===chicagoDate(now))return null;
  if((s.retryAt??0)>now){await scheduleRefresh(ctx,s.retryAt!-now);return null;}
  const lease=transactionUuid();
  await ctx.db.patch(s._id,{lease,leaseUntil:now+120000});
  return {lease,version:s.requested,baselineId:s.baselineId,mode:s.mode,organizationId:s.organizationId};
}});

export async function fetchCloseFacts(key:string,request:typeof fetch=fetch,organizationId?:string):Promise<CloseFact[]>{
  if(!key)throw Error('Close credentials unavailable.');
  const facts:CloseFact[]=[],ids=new Set<string>(),deadline=Date.now()+45000,date=chicagoDate();
  if(organizationId){
    const response=await request('https://api.close.com/api/v1/me/',{headers:{Authorization:`Basic ${btoa(key+':')}`},signal:AbortSignal.timeout(10000)});
    if(!response.ok)throw Error('Close identity verification failed.');
    const identity=await response.json();
    if(!Array.isArray(identity.organizations)||identity.organizations.length!==1||identity.organizations[0]?.id!==organizationId)throw Error('Close identity verification failed.');
  }
  for(let skip=0;skip<20000;skip+=100){
    const url=new URL('https://api.close.com/api/v1/opportunity/');
    const params={status_type:'won',date_won__lte:date,_limit:'100',_skip:String(skip),_fields:'id,note,lead_name,date_won,value,value_currency,value_period,custom'};
    for(const [k,v]of Object.entries(params))url.searchParams.set(k,v);
    if(Date.now()>=deadline)throw Error('Close request timed out.');
    const r=await request(url,{headers:{Authorization:`Basic ${btoa(key+':')}`},signal:AbortSignal.timeout(Math.max(1,deadline-Date.now()))});
    if(!r.ok){
      const e=new Error(r.status===429?'Close rate limit reached.':'Close connector request failed.') as Error&{retryAfter?:number};
      const header=r.headers.get('Retry-After')??'',seconds=Number(header)||Math.ceil((Date.parse(header)-Date.now())/1000)||60;
      e.retryAfter=Math.min(3600,Math.max(60,seconds));throw e;
    }
    const p=await r.json();if(!Array.isArray(p.data)||typeof p.has_more!=='boolean')throw Error('Invalid Close response.');
    for(const d of p.data){
      if(!d||typeof d.id!=='string'||ids.has(d.id))throw Error('Invalid Close response.');ids.add(d.id);
      const creators=Object.entries(d).filter(([k,v])=>k.startsWith('custom.')&&Array.isArray(v)).flatMap(([,v])=>(v as unknown[]).filter((x):x is string=>typeof x==='string'));
      facts.push({id:d.id,date_won:d.date_won,value:d.value,value_currency:d.value_currency,value_period:d.value_period,
        lead_name:d.lead_name??'',note:d.note??'',creators});
    }
    if(!p.has_more){deriveCloseDays(facts,date);return facts;}
    if(!p.data.length)throw Error('Incomplete Close response.');
  }
  throw Error('Close capture exceeds safety limit.');
}

export const closeRefreshBaselineInternal=internalQuery({args:{baselineId:v.id('revenue_unified_runs')},handler:async(ctx,a)=>{
  const baseline=await ctx.db.get(a.baselineId);
  if(!baseline?.verified||!baseline.evidenceId||!baseline.snapshot)return null;
  const evidence=await ctx.db.query('revenue_reconciliation').withIndex('by_audit',q=>q.eq('auditId',baseline.evidenceId!)).unique();
  const audit=baseline.mondayAuditId?await ctx.db.query('revenue_monday_audits').withIndex('by_audit',q=>q.eq('auditId',baseline.mondayAuditId!)).unique():null;
  if(!evidence||!audit)return null;
  return {evidenceId:baseline.evidenceId,itemChunks:evidence.itemChunks,closeChunks:evidence.closeChunks,creatorAliases:evidence.creatorAliases,
    auditId:audit.auditId,ruleVersion:audit.ruleVersion,impactEvidenceCount:audit.impactEvidenceCount??0,msnFetchedAt:baseline.sourceHealth.msn.fetchedAt,
    platformMonths:baseline.platformMonths,sourceHealth:baseline.sourceHealth,goalUsd:baseline.goalUsd,
    collectorRunId:baseline.collectorRunId,collectorCompletedAt:baseline.collectorCompletedAt,mondayAuditId:baseline.mondayAuditId};
}});

const REFRESH_CHUNK=100,REFRESH_LEASE_MS=120000,CHUNK_PAGE_LIMIT=8;
const closeDaysValidator=v.array(v.object({date:v.string(),amountCents:v.number()}));
const digestHex=(value:string)=>/^[a-f0-9]{64}$/.test(value);
const runUuid=(value:string)=>/^[a-f0-9-]{36}$/.test(value);
const chunkTotal=(count:number)=>count===0?0:Math.ceil(count/REFRESH_CHUNK);
async function sha256Hex(value:unknown){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(value))))).map(n=>n.toString(16).padStart(2,'0')).join('');
}
async function rowsDigest(rows:MondayRow[]){return sha256Hex(rows);}
async function closeDaysDigest(closeDays:Array<{date:string;amountCents:number}>){return sha256Hex(closeDays);}
function expectedChunkLength(index:number,total:number,chunkCount:number){
  if(chunkCount===0)return 0;
  return index===chunkCount-1?total-index*REFRESH_CHUNK:REFRESH_CHUNK;
}
async function refreshStaging(ctx:Pick<QueryCtx,'db'>|Pick<MutationCtx,'db'>,lease:string){
  return ctx.db.query('revenue_close_refresh_staging').withIndex('by_lease',q=>q.eq('lease',lease)).unique();
}
async function holdRefreshLease(ctx:MutationCtx,lease:string,baselineId?:Doc<'revenue_unified_runs'>['_id']){
  const s=await realtimeState(ctx);
  if(!s||s.mode==='off'||s.lease!==lease||(s.leaseUntil??0)<Date.now())return {state:null,result:{discarded:true as const}};
  if(baselineId&&s.baselineId!==baselineId){
    await ctx.db.patch(s._id,{lease:undefined,leaseUntil:undefined});await scheduleRefresh(ctx,0);return {state:null,result:{superseded:true as const}};
  }
  await ctx.db.patch(s._id,{leaseUntil:Date.now()+REFRESH_LEASE_MS});
  return {state:s,result:null};
}

export const closeCaptureChunkPageInternal=internalQuery({
  args:{runId:v.string(),startIndex:v.number(),limit:v.number()},
  handler:async(ctx,a)=>{
    if(!Number.isSafeInteger(a.startIndex)||a.startIndex<0||!Number.isSafeInteger(a.limit)||a.limit<1||a.limit>CHUNK_PAGE_LIMIT)throw Error('invalid_close_capture_chunk');
    const chunks=[];
    for(let index=a.startIndex;index<a.startIndex+a.limit;index++){
      const chunk=await ctx.db.query('revenue_close_captures').withIndex('by_run_index',q=>q.eq('runId',a.runId).eq('index',index)).unique();
      if(!chunk)break;
      chunks.push({index:chunk.index,facts:chunk.facts});
    }
    return chunks;
  },
});

export const beginCloseRefreshStaging=internalMutation({args:{
  lease:v.string(),version:v.number(),baselineId:v.id('revenue_unified_runs'),evidenceId:v.string(),
  collectorRunId:v.string(),mondayAuditId:v.string(),snapshotDate:v.string(),startedAt:v.string(),fetchedAt:v.string(),
  closeFactCount:v.number(),mondayRowCount:v.number(),rowsDigest:v.string(),closeDaysDigest:v.string(),
},handler:async(ctx,a)=>{
  const held=await holdRefreshLease(ctx,a.lease,a.baselineId);if(!held.state)return held.result;
  const baseline=await ctx.db.get(a.baselineId);
  if(!baseline?.verified||!baseline.evidenceId||!baseline.snapshot)throw Error('baseline_unavailable');
  if(baseline.evidenceId!==a.evidenceId)throw Error('stale_baseline');
  if(a.snapshotDate!==chicagoDate()||!runUuid(a.collectorRunId)||!runUuid(a.mondayAuditId)||!digestHex(a.rowsDigest)||!digestHex(a.closeDaysDigest)
    ||!Number.isSafeInteger(a.closeFactCount)||a.closeFactCount<0||a.closeFactCount>20000
    ||!Number.isSafeInteger(a.mondayRowCount)||a.mondayRowCount<1||a.mondayRowCount>20000)throw Error('invalid_close_refresh_staging');
  const existing=await refreshStaging(ctx,a.lease);
  if(existing){
    if(existing.version!==a.version||existing.baselineId!==a.baselineId||existing.evidenceId!==a.evidenceId||existing.snapshotDate!==a.snapshotDate
      ||existing.closeFactCount!==a.closeFactCount||existing.mondayRowCount!==a.mondayRowCount||existing.rowsDigest!==a.rowsDigest
      ||existing.closeDaysDigest!==a.closeDaysDigest)throw Error('conflicting_close_refresh_staging');
    return {collectorRunId:existing.collectorRunId,mondayAuditId:existing.mondayAuditId,sealed:existing.sealed};
  }
  await ctx.db.insert('revenue_close_refresh_staging',{
    lease:a.lease,version:a.version,baselineId:a.baselineId,evidenceId:a.evidenceId,collectorRunId:a.collectorRunId,mondayAuditId:a.mondayAuditId,
    snapshotDate:a.snapshotDate,startedAt:a.startedAt,fetchedAt:a.fetchedAt,closeFactCount:a.closeFactCount,closeChunkCount:chunkTotal(a.closeFactCount),
    closeChunksWritten:0,mondayRowCount:a.mondayRowCount,mondayChunkCount:chunkTotal(a.mondayRowCount),mondayChunksWritten:0,
    rowsDigest:a.rowsDigest,closeDaysDigest:a.closeDaysDigest,sealed:false,receivedAt:Date.now(),
  });
  return {collectorRunId:a.collectorRunId,mondayAuditId:a.mondayAuditId,sealed:false};
}});

export const stageCloseCaptureChunk=internalMutation({args:{lease:v.string(),index:v.number(),facts:v.array(closeFact)},handler:async(ctx,a)=>{
  const held=await holdRefreshLease(ctx,a.lease);if(!held.state)return held.result;
  const staging=await refreshStaging(ctx,a.lease);if(!staging)throw Error('close_refresh_staging_missing');
  if(staging.sealed)throw Error('close_refresh_staging_sealed');
  if(!Number.isSafeInteger(a.index)||a.index<0||a.index>=staging.closeChunkCount||a.facts.length!==expectedChunkLength(a.index,staging.closeFactCount,staging.closeChunkCount))
    throw Error('invalid_close_capture_chunk');
  const existing=await ctx.db.query('revenue_close_captures').withIndex('by_run_index',q=>q.eq('runId',staging.collectorRunId).eq('index',a.index)).unique();
  if(existing){
    if(canonical(existing.facts)!==canonical(a.facts))throw Error('conflicting_close_capture');
    return {ok:true};
  }
  await ctx.db.insert('revenue_close_captures',{runId:staging.collectorRunId,index:a.index,facts:a.facts});
  await ctx.db.patch(staging._id,{closeChunksWritten:staging.closeChunksWritten+1});
  return {ok:true};
}});

export const stageMondayRefreshChunk=internalMutation({args:{lease:v.string(),index:v.number(),rows:v.array(mondayRowValidator)},handler:async(ctx,a)=>{
  const held=await holdRefreshLease(ctx,a.lease);if(!held.state)return held.result;
  const staging=await refreshStaging(ctx,a.lease);if(!staging)throw Error('close_refresh_staging_missing');
  if(staging.sealed)throw Error('close_refresh_staging_sealed');
  if(!Number.isSafeInteger(a.index)||a.index<0||a.index>=staging.mondayChunkCount||a.rows.length!==expectedChunkLength(a.index,staging.mondayRowCount,staging.mondayChunkCount))
    throw Error('invalid_monday_refresh_chunk');
  const existing=await ctx.db.query('revenue_monday_chunks').withIndex('by_audit_chunk',q=>q.eq('auditId',staging.mondayAuditId).eq('index',a.index)).unique();
  if(existing){
    if(canonical(existing.rows)!==canonical(a.rows))throw Error('conflicting_monday_refresh_chunk');
    return {ok:true};
  }
  await ctx.db.insert('revenue_monday_chunks',{auditId:staging.mondayAuditId,index:a.index,rows:a.rows as Doc<'revenue_monday_chunks'>['rows']});
  await ctx.db.patch(staging._id,{mondayChunksWritten:staging.mondayChunksWritten+1});
  return {ok:true};
}});

export const sealCloseRefreshStaging=internalMutation({args:{
  lease:v.string(),rowsDigest:v.string(),closeDaysDigest:v.string(),closeDays:closeDaysValidator,
  snapshot:unifiedSnapshotValidator,summary:mondaySummaryValidator,
},handler:async(ctx,a)=>{
  const held=await holdRefreshLease(ctx,a.lease);if(!held.state)return held.result;
  const staging=await refreshStaging(ctx,a.lease);if(!staging)throw Error('close_refresh_staging_missing');
  if(staging.baselineId!==held.state.baselineId){
    await ctx.db.patch(held.state._id,{lease:undefined,leaseUntil:undefined});await scheduleRefresh(ctx,0);return {superseded:true};
  }
  if(staging.closeChunksWritten!==staging.closeChunkCount||staging.mondayChunksWritten!==staging.mondayChunkCount)throw Error('incomplete_close_refresh_staging');
  if(a.rowsDigest!==staging.rowsDigest||a.closeDaysDigest!==staging.closeDaysDigest||await closeDaysDigest(a.closeDays)!==staging.closeDaysDigest)
    throw Error('reconciliation_parity_failed');
  if(a.summary.totalRows!==staging.mondayRowCount)throw Error('reconciliation_parity_failed');
  if(staging.sealed){
    if(canonical(staging.closeDays)!==canonical(a.closeDays)||canonical(staging.snapshot)!==canonical(a.snapshot)||canonical(staging.summary)!==canonical(a.summary))
      throw Error('conflicting_close_refresh_staging');
    return {sealed:true};
  }
  await ctx.db.patch(staging._id,{sealed:true,closeDays:a.closeDays,snapshot:a.snapshot,summary:a.summary});
  return {sealed:true};
}});

export const finishCloseRefresh=internalMutation({args:{lease:v.string(),version:v.number(),baselineId:v.id('revenue_unified_runs'),
  evidenceId:v.string(),rowsDigest:v.string(),closeDaysDigest:v.string()},handler:async(ctx,a)=>{
  const s=await realtimeState(ctx);
  if(!s||s.mode==='off'||s.lease!==a.lease||(s.leaseUntil??0)<Date.now())return {discarded:true};
  // A baseline change invalidates the capture. New events retain their pending
  // version and cause another pass, without starving publication under traffic.
  if(s.baselineId!==a.baselineId){
    await ctx.db.patch(s._id,{lease:undefined,leaseUntil:undefined});await scheduleRefresh(ctx,0);return {superseded:true};
  }
  const baseline=await ctx.db.get(a.baselineId);
  if(!baseline?.verified||!baseline.evidenceId||!baseline.snapshot)throw Error('baseline_unavailable');
  if(baseline.evidenceId!==a.evidenceId)throw Error('stale_baseline');
  const staging=await refreshStaging(ctx,a.lease);
  if(!staging?.sealed||!staging.snapshot||!staging.closeDays||!staging.summary)throw Error('close_refresh_staging_incomplete');
  if(staging.version!==a.version||staging.baselineId!==a.baselineId||staging.evidenceId!==a.evidenceId||staging.rowsDigest!==a.rowsDigest
    ||staging.closeDaysDigest!==a.closeDaysDigest||staging.closeChunksWritten!==staging.closeChunkCount
    ||staging.mondayChunksWritten!==staging.mondayChunkCount)throw Error('reconciliation_parity_failed');
  const date=chicagoDate();
  if(staging.snapshotDate!==date)throw Error('stale_baseline');
  const platformMonths=[...baseline.platformMonths];
  let month=platformMonths.at(-1)!.month;
  while(month<date.slice(0,7)){const[y,m]=month.split('-').map(Number);month=`${m===12?y+1:y}-${String(m===12?1:m+1).padStart(2,'0')}`;platformMonths.push({month,impactCents:0,redventuresCents:0,adsbymoneyCents:0});}
  const sourceHealth=structuredClone(baseline.sourceHealth);
  for(const key of UNIFIED_SOURCES)sourceHealth[key]={...sourceHealth[key],reused:key!=='close'};
  sourceHealth.close={status:'success',reused:false,fetchedAt:staging.fetchedAt,amountUsd:staging.snapshot.sources.close};
  for(const key of ['msn','monday_affiliates']as const)sourceHealth[key].amountUsd=staging.snapshot.sources[key];
  const baselineAudit=await ctx.db.query('revenue_monday_audits').withIndex('by_audit',q=>q.eq('auditId',baseline.mondayAuditId!)).unique();
  if(!baselineAudit)throw Error('baseline_audit_unavailable');
  const existingAudit=await ctx.db.query('revenue_monday_audits').withIndex('by_audit',q=>q.eq('auditId',staging.mondayAuditId)).unique();
  if(existingAudit)throw Error('conflicting_close_refresh_staging');
  await ctx.db.insert('revenue_monday_audits',{auditId:staging.mondayAuditId,snapshotDate:date,fetchedAt:baseline.sourceHealth.msn.fetchedAt,
    ruleVersion:baselineAudit.ruleVersion+':realtime-v1',digest:staging.rowsDigest,closeEvidenceCount:staging.closeFactCount,
    impactEvidenceCount:baselineAudit.impactEvidenceCount??0,summary:staging.summary,receivedAt:Date.now()});
  const published=s.mode==='live';
  const input={collectorRunId:staging.collectorRunId,snapshotDate:date,collectorStartedAt:staging.startedAt,collectorCompletedAt:staging.fetchedAt,
    mode:published?'publish' as const:'shadow' as const,goalUsd:baseline.goalUsd,sourceHealth,closeDays:staging.closeDays,platformMonths,
    evidenceId:baseline.evidenceId,mondayAuditId:staging.mondayAuditId};
  const id=await ctx.db.insert('revenue_unified_runs',{...input,receivedAt:Date.now(),verified:true,published,issues:[],snapshot:staging.snapshot,
    provenance:{kind:s.requested===s.processed?'calendar':'close',baselineRunId:baseline.collectorRunId,lastFullRefreshAt:baseline.collectorCompletedAt,closeRefreshedAt:staging.fetchedAt}});
  if(published){
    const pointer=await ctx.db.query('revenue_publication').withIndex('by_key',q=>q.eq('key','active')).unique();
    if(!pointer)throw Error('publication_missing');
    await ctx.db.patch(pointer._id,{publishedRunId:id,latestAttemptId:id});
  }
  await ctx.db.patch(s._id,{processed:a.version,lease:undefined,leaseUntil:undefined,retryAt:undefined,error:undefined,failures:0,
    lastSuccessAt:Date.now(),publishedDate:date,...(!published?{shadowRunId:staging.collectorRunId}:{})});
  await ctx.db.delete(staging._id);
  if(s.requested>a.version)await scheduleRefresh(ctx,0);
  return {published,verified:true,runId:staging.collectorRunId,totalYtdUsd:staging.snapshot.totalYtdUsd,totalAllTimeUsd:staging.snapshot.totalAllTimeUsd};
}});
export const failCloseRefresh=internalMutation({args:{lease:v.string(),rateLimited:v.boolean(),retryAfter:v.optional(v.number())},handler:async(ctx,a)=>{
  const s=await realtimeState(ctx);if(!s||s.lease!==a.lease)return;
  const delay=Math.max([60000,300000,900000][Math.min(s.failures,2)],Math.min(3600000,(a.retryAfter??0)*1000));
  await ctx.db.patch(s._id,{lease:undefined,leaseUntil:undefined,failures:s.failures+1,retryAt:Date.now()+delay,
    error:a.rateLimited?'Close rate limit reached.':'Close refresh failed; retaining last published values.'});
  await scheduleRefresh(ctx,delay);
}});
export const publishCloseRefresh=internalAction({args:{lease:v.string(),version:v.number(),baselineId:v.id('revenue_unified_runs'),facts:v.array(closeFact),startedAt:v.string(),fetchedAt:v.string()},handler:async(ctx,a):Promise<unknown>=>{
  const baseline=await ctx.runQuery(internal.revenue.closeRefreshBaselineInternal,{baselineId:a.baselineId}) as {
    evidenceId:string;itemChunks:number;closeChunks:number;creatorAliases:Record<string,string>;
    platformMonths:Array<{month:string;impactCents:number;redventuresCents:number;adsbymoneyCents:number}>;
    sourceHealth:Doc<'revenue_unified_runs'>['sourceHealth'];goalUsd:number;
  }|null;
  if(!baseline)throw Error('baseline_unavailable');
  const evidence=await loadEvidencePages(ctx,baseline.evidenceId,baseline.itemChunks,baseline.closeChunks);
  const date=chicagoDate();
  assertOverrideEvidenceStable(evidence.items,a.facts,evidence.close,baseline.creatorAliases);
  const rows=reconcileMonday(evidence.items,a.facts,baseline.creatorAliases,date);
  const closeDays=deriveCloseDays(a.facts,date);
  const digest=await rowsDigest(rows),daysDigest=await closeDaysDigest(closeDays);
  const platformMonths=[...baseline.platformMonths];
  let month=platformMonths.at(-1)!.month;
  while(month<date.slice(0,7)){const[y,m]=month.split('-').map(Number);month=`${m===12?y+1:y}-${String(m===12?1:m+1).padStart(2,'0')}`;platformMonths.push({month,impactCents:0,redventuresCents:0,adsbymoneyCents:0});}
  const sourceHealth=structuredClone(baseline.sourceHealth);
  for(const key of UNIFIED_SOURCES)sourceHealth[key]={...sourceHealth[key],reused:key!=='close'};
  const input={collectorRunId:crypto.randomUUID(),snapshotDate:date,collectorStartedAt:a.startedAt,collectorCompletedAt:a.fetchedAt,
    mode:'shadow' as const,goalUsd:baseline.goalUsd,sourceHealth,closeDays,platformMonths,evidenceId:baseline.evidenceId,mondayAuditId:crypto.randomUUID()};
  const derived=deriveUnifiedSnapshot(input,rows);
  sourceHealth.close={status:'success',reused:false,fetchedAt:a.fetchedAt,amountUsd:derived.sources.close};
  for(const key of ['msn','monday_affiliates']as const)sourceHealth[key].amountUsd=derived.sources[key];
  const summary=summarizeMondayRows(rows,date);
  const staging=await ctx.runMutation(internal.revenue.beginCloseRefreshStaging,{
    lease:a.lease,version:a.version,baselineId:a.baselineId,evidenceId:baseline.evidenceId,collectorRunId:input.collectorRunId,
    mondayAuditId:input.mondayAuditId!,snapshotDate:date,startedAt:a.startedAt,fetchedAt:a.fetchedAt,closeFactCount:a.facts.length,
    mondayRowCount:rows.length,rowsDigest:digest,closeDaysDigest:daysDigest,
  }) as {discarded?:boolean;superseded?:boolean;collectorRunId:string;mondayAuditId:string;sealed:boolean};
  if(staging.discarded||staging.superseded)return staging;
  if(!staging.sealed){
    for(let i=0;i<a.facts.length;i+=REFRESH_CHUNK){
      const staged=await ctx.runMutation(internal.revenue.stageCloseCaptureChunk,{lease:a.lease,index:i/REFRESH_CHUNK,facts:a.facts.slice(i,i+REFRESH_CHUNK)});
      if(staged&&typeof staged==='object'&&('discarded' in staged||'superseded' in staged))return staged;
    }
    for(let i=0;i<rows.length;i+=REFRESH_CHUNK){
      const staged=await ctx.runMutation(internal.revenue.stageMondayRefreshChunk,{lease:a.lease,index:i/REFRESH_CHUNK,rows:rows.slice(i,i+REFRESH_CHUNK) as Doc<'revenue_monday_chunks'>['rows']});
      if(staged&&typeof staged==='object'&&('discarded' in staged||'superseded' in staged))return staged;
    }
    const stagedFacts=await loadCloseCapturePages(ctx,staging.collectorRunId,chunkTotal(a.facts.length));
    const stagedRows=await loadMondayRows(ctx,staging.mondayAuditId,rows.length);
    if(stagedFacts.length!==a.facts.length||canonical(deriveCloseDays(stagedFacts,date))!==canonical(closeDays)
      ||await rowsDigest(stagedRows)!==digest||canonical(stagedRows)!==canonical(rows)||canonical(stagedFacts)!==canonical(a.facts))
      throw Error('reconciliation_parity_failed');
    const sealed=await ctx.runMutation(internal.revenue.sealCloseRefreshStaging,{
      lease:a.lease,rowsDigest:digest,closeDaysDigest:daysDigest,closeDays,snapshot:derived,summary,
    });
    if(sealed&&typeof sealed==='object'&&('discarded' in sealed||'superseded' in sealed))return sealed;
  }
  return await ctx.runMutation(internal.revenue.finishCloseRefresh,{
    lease:a.lease,version:a.version,baselineId:a.baselineId,evidenceId:baseline.evidenceId,rowsDigest:digest,closeDaysDigest:daysDigest,
  });
}});
export const refreshCloseRealtime=internalAction({args:{},handler:async(ctx):Promise<unknown>=>{
  const claim=await ctx.runMutation(internal.revenue.claimCloseRefresh,{});if(!claim)return {skipped:true};
  try{
    const startedAt=new Date().toISOString();
    const facts=await fetchCloseFacts(process.env.CLOSE_API_KEY??'',fetch,claim.organizationId);
    return await ctx.runAction(internal.revenue.publishCloseRefresh,{lease:claim.lease,version:claim.version,baselineId:claim.baselineId,facts,startedAt,fetchedAt:new Date().toISOString()});
  }catch(error){
    const e=error as Error&{retryAfter?:number};
    console.error('refreshCloseRealtime failed:',e instanceof Error?e.message:'unknown');
    await ctx.runMutation(internal.revenue.failCloseRefresh,{lease:claim.lease,rateLimited:e.message==='Close rate limit reached.',...(e.retryAfter?{retryAfter:e.retryAfter}:{})});
    return {failed:true};
  }
}});
export const realtimeStatus=internalQuery({args:{},handler:async(ctx)=>{
  const s=await realtimeState(ctx);if(!s)return {mode:'off'};
  return {mode:s.mode,organizationId:s.organizationId,subscriptionId:s.subscriptionId,pending:s.requested>s.processed,failures:s.failures,error:s.error??null,lastEventAt:s.lastEventAt??null,
    lastSuccessAt:s.lastSuccessAt??null,shadowRunId:s.shadowRunId??null,baselineReady:Boolean(s.baselineId),
    requestedVersion:s.requested,processedVersion:s.processed,leaseUntil:s.leaseUntil??null,retryAt:s.retryAt??null,scheduled:Boolean(s.scheduled)};
}});
export const realtimeShadowReport=internalQuery({args:{},handler:async(ctx)=>{
  const s=await realtimeState(ctx);if(!s?.shadowRunId)return null;
  const run=await ctx.db.query('revenue_unified_runs').withIndex('by_run',q=>q.eq('collectorRunId',s.shadowRunId!)).unique();
  if(!run?.verified||!run.snapshot)return null;
  return {runId:run.collectorRunId,published:run.published,verified:run.verified,mondayAuditId:run.mondayAuditId,
    provenance:run.provenance,snapshot:run.snapshot,closeDays:run.closeDays,sourceHealth:run.sourceHealth};
}});
export const recoverCloseQueue=internalMutation({args:{},handler:async(ctx)=>{
  const s=await realtimeState(ctx);if(!s||s.mode==='off')return;
  if(s.scheduled){const job=await ctx.db.system.get(s.scheduled);if(job&&['pending','inProgress'].includes(job.state.kind))return;await ctx.db.patch(s._id,{scheduled:undefined});}
  if((s.leaseUntil??0)<=Date.now()&&(s.requested>s.processed||s.publishedDate!==chicagoDate()))await scheduleRefresh(ctx,Math.max(0,(s.retryAt??0)-Date.now()));
  // Bound webhook replay storage while preserving Close's full retry/event-log horizon.
  const old=await ctx.db.query('revenue_close_events').withIndex('by_received',q=>q.lt('receivedAt',Date.now()-35*86400000)).take(100);
  for(const row of old)await ctx.db.delete(row._id);
}});
