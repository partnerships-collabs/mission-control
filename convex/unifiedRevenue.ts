import { internalAction, internalMutation, internalQuery } from './_generated/server';
import {v} from 'convex/values';
import type { QueryCtx, MutationCtx, ActionCtx } from './_generated/server';
import { internal } from './_generated/api';
import { unifiedRunFields, unifiedSnapshotValidator } from './unifiedRevenueModel';
import { evaluateUnifiedAttempt, UNIFIED_SOURCES } from './unifiedRevenueMath';
import { revenueScheduleHealth, revenueSourceFreshness, safeRevenueSourceError } from './revenueMath';
import {assertOverrideEvidenceStable,deriveCloseDays,reconcileMonday} from './reconcileMonday';
import {realtimeState,scheduleRefresh} from './realtimeRevenue';
import {chicagoDate} from './realtimeRevenueModel';
import {loadEvidencePages,loadMondayRows} from './revenueChunkLoad';
import type {MondayRow} from './mondayRevenueMath';

type ReadCtx = Pick<QueryCtx,'db'> | Pick<MutationCtx,'db'>;
// Separate transactions from publication: a rejected/rolled-back mutation must
// never erase evidence that an authenticated upload was attempted.
export const recordIngestionReceipt = internalMutation({args:{collectorRunId:v.string(),startedAt:v.number(),
  status:v.union(v.literal('collecting'),v.literal('processing'),v.literal('verified'),v.literal('rejected')),
  origin:v.optional(v.union(v.literal('manual'),v.literal('scheduled'))),
  code:v.optional(v.string()),retryable:v.optional(v.boolean())},handler:async(ctx,args)=>{
  const prior=await ctx.db.query('revenue_ingestion_receipts').withIndex('by_run',q=>q.eq('collectorRunId',args.collectorRunId)).unique();
  if(prior&&prior.startedAt!==args.startedAt)throw Error('Conflicting run ID');
  if(prior?.origin&&args.origin&&prior.origin!==args.origin)throw Error('Conflicting run ID');
  // An erroneous duplicate cannot turn a committed verified run into a failure.
  const run=await ctx.db.query('revenue_unified_runs').withIndex('by_run',q=>q.eq('collectorRunId',args.collectorRunId)).unique();
  const status=run?.verified?'verified':args.status;
  const code=args.code==='upload_failed'&&prior?.status==='rejected'?prior.code??args.code:args.code;
  const fields={...args,status,...(prior?.origin?{origin:prior.origin}:{}),code:status==='verified'?undefined:code,retryable:status==='verified'?undefined:args.retryable,updatedAt:Date.now()};
  if(prior)await ctx.db.patch(prior._id,fields);
  else await ctx.db.insert('revenue_ingestion_receipts',{...fields,receivedAt:Date.now()});
}});
export const activePublication = (ctx:ReadCtx) => ctx.db.query('revenue_publication').withIndex('by_key',q=>q.eq('key','active')).unique();
function canonical(value:unknown):string {
  if (Array.isArray(value)) {
    let out='[';
    for (let i=0;i<value.length;i++) { if (i) out+=','; out+=canonical(value[i]); }
    return out+']';
  }
  if (value && typeof value==='object') {
    const entries=Object.entries(value as Record<string,unknown>).filter(([,entry])=>entry!==undefined);
    entries.sort(([a],[b])=>a.localeCompare(b));
    let out='{';
    for (let i=0;i<entries.length;i++) {
      if (i) out+=',';
      out+=JSON.stringify(entries[i][0])+':'+canonical(entries[i][1]);
    }
    return out+'}';
  }
  return JSON.stringify(value);
}

const unifiedPublishVerification=v.object({
  evidenceInvalid:v.boolean(),
  evaluatedIssues:v.array(v.string()),
  snapshot:v.optional(unifiedSnapshotValidator),
  auditDigest:v.optional(v.string()),
  auditTotalRows:v.optional(v.number()),
  evidenceItemChunks:v.optional(v.number()),
  evidenceCloseChunks:v.optional(v.number()),
  baselineId:v.optional(v.id('revenue_unified_runs')),
  priorEvidenceId:v.optional(v.string()),
});
const emptyVerification={evidenceInvalid:false,evaluatedIssues:[] as string[]};

function sanitizeSourceHealth(sourceHealth:any){
  const next={...sourceHealth};
  for (const key of UNIFIED_SOURCES) {
    const {error,...health}=next[key];
    const safe=safeRevenueSourceError(error);
    next[key]={...health,...(safe?{error:safe}:{})};
  }
  return next;
}

export const unifiedPublishLookup=internalQuery({
  args:{collectorRunId:v.string(),mondayAuditId:v.optional(v.string()),evidenceId:v.optional(v.string())},
  handler:async(ctx,args)=>{
    const existing=await ctx.db.query('revenue_unified_runs').withIndex('by_run',q=>q.eq('collectorRunId',args.collectorRunId)).unique();
    if(existing)return {existing:true as const};
    const audit=args.mondayAuditId?await ctx.db.query('revenue_monday_audits').withIndex('by_audit',q=>q.eq('auditId',args.mondayAuditId!)).unique():null;
    const evidence=args.evidenceId?await ctx.db.query('revenue_reconciliation').withIndex('by_audit',q=>q.eq('auditId',args.evidenceId!)).unique():null;
    const realtime=await realtimeState(ctx);
    const baseline=realtime?.baselineId?await ctx.db.get(realtime.baselineId):null;
    return {existing:false as const,
      audit:audit?{auditId:audit.auditId,snapshotDate:audit.snapshotDate,fetchedAt:audit.fetchedAt,ruleVersion:audit.ruleVersion,digest:audit.digest,totalRows:audit.summary.totalRows}:null,
      evidence:evidence?{itemChunks:evidence.itemChunks,closeChunks:evidence.closeChunks,creatorAliases:evidence.creatorAliases}:null,
      baselineId:realtime?.baselineId??null,priorEvidenceId:baseline?.evidenceId??null};
  },
});

async function verifyUnifiedPublication(ctx:Pick<ActionCtx,'runQuery'>,args:{
  collectorRunId:string;snapshotDate:string;collectorStartedAt:string;collectorCompletedAt:string;
  mode:'shadow'|'publish';goalUsd:number;sourceHealth:any;mondayAuditId?:string;evidenceId?:string;
  closeDays:Array<{date:string;amountCents:number}>;platformMonths:Array<{month:string;impactCents:number;redventuresCents:number;adsbymoneyCents:number}>;
},lookup:{audit:{auditId:string;digest:string;totalRows:number}|null;evidence:{itemChunks:number;closeChunks:number;creatorAliases:Record<string,string>}|null;baselineId:any;priorEvidenceId:string|null}){
  const sourceHealth=sanitizeSourceHealth(args.sourceHealth);
  const input={...args,sourceHealth};
  const mondayRows=lookup.audit?await loadMondayRows(ctx,lookup.audit.auditId,lookup.audit.totalRows):[];
  const evaluated=evaluateUnifiedAttempt(input,mondayRows,Date.now());
  let evidenceInvalid=false;
  if(args.evidenceId){
    try{
      if(args.evidenceId!==args.mondayAuditId)throw Error('evidence_audit_mismatch');
      if(!lookup.evidence)throw Error('evidence_missing');
      const evidence=await loadEvidencePages(ctx,args.evidenceId,lookup.evidence.itemChunks,lookup.evidence.closeChunks);
      if(lookup.priorEvidenceId){
        const priorManifest=await ctx.runQuery(internal.revenue.evidenceManifestInternal,{auditId:lookup.priorEvidenceId});
        if(!priorManifest)throw Error('evidence_missing');
        const previous=await loadEvidencePages(ctx,lookup.priorEvidenceId,priorManifest.itemChunks,priorManifest.closeChunks);
        assertOverrideEvidenceStable(evidence.items,evidence.close,previous.close,lookup.evidence.creatorAliases);
      }
      const rows=reconcileMonday(evidence.items,evidence.close,lookup.evidence.creatorAliases,args.snapshotDate);
      if(canonical(rows)!==canonical(mondayRows)||canonical(deriveCloseDays(evidence.close,args.snapshotDate))!==canonical(args.closeDays))throw Error('reconciliation_parity_failed');
    }catch{evidenceInvalid=true;}
  }
  return {evidenceInvalid,evaluatedIssues:evaluated.issues,snapshot:evaluated.snapshot,
    auditDigest:lookup.audit?.digest,auditTotalRows:lookup.audit?.totalRows,
    evidenceItemChunks:lookup.evidence?.itemChunks,evidenceCloseChunks:lookup.evidence?.closeChunks,
    baselineId:lookup.baselineId??undefined,priorEvidenceId:lookup.priorEvidenceId??undefined};
}

export const recordUnifiedRun=internalAction({
  args:unifiedRunFields,
  handler:async(ctx,args):Promise<{runId:string;verified:boolean;published:boolean;queued:boolean;issues:string[];totalYtdUsd:number|null;totalAllTimeUsd:number|null}>=>{
    let lookup=await ctx.runQuery(internal.revenue.unifiedPublishLookup,{collectorRunId:args.collectorRunId,mondayAuditId:args.mondayAuditId,evidenceId:args.evidenceId});
    if(lookup.existing)return await ctx.runMutation(internal.revenue.recordUnifiedRunInternal,{...args,verification:emptyVerification});
    for(let attempt=0;attempt<3;attempt++){
      const verification=await verifyUnifiedPublication(ctx,args as any,lookup as any);
      try{
        return await ctx.runMutation(internal.revenue.recordUnifiedRunInternal,{...args,verification:{
          evidenceInvalid:verification.evidenceInvalid,evaluatedIssues:verification.evaluatedIssues,
          ...(verification.snapshot?{snapshot:verification.snapshot}:{}),
          ...(verification.auditDigest?{auditDigest:verification.auditDigest}:{}),
          ...(verification.auditTotalRows!==undefined?{auditTotalRows:verification.auditTotalRows}:{}),
          ...(verification.evidenceItemChunks!==undefined?{evidenceItemChunks:verification.evidenceItemChunks}:{}),
          ...(verification.evidenceCloseChunks!==undefined?{evidenceCloseChunks:verification.evidenceCloseChunks}:{}),
          ...(verification.baselineId?{baselineId:verification.baselineId}:{}),
          ...(verification.priorEvidenceId?{priorEvidenceId:verification.priorEvidenceId}:{}),
        }});
      }catch(error){
        if(!(error instanceof Error)||error.message!=='stale_baseline'||attempt===2)throw error;
        lookup=await ctx.runQuery(internal.revenue.unifiedPublishLookup,{collectorRunId:args.collectorRunId,mondayAuditId:args.mondayAuditId,evidenceId:args.evidenceId});
        if(lookup.existing)return await ctx.runMutation(internal.revenue.recordUnifiedRunInternal,{...args,verification:emptyVerification});
      }
    }
    throw Error('stale_baseline');
  },
});

export const recordUnifiedRunInternal = internalMutation({
  args:{...unifiedRunFields,verification:unifiedPublishVerification},
  handler:async(ctx,args)=>{
    const {verification,...runArgs}=args;
    const sourceHealth=sanitizeSourceHealth(runArgs.sourceHealth);
    const input={...runArgs,sourceHealth};
    const existing=await ctx.db.query('revenue_unified_runs').withIndex('by_run',q=>q.eq('collectorRunId',args.collectorRunId)).unique();
    if (existing) {
      const prior=Object.fromEntries(Object.keys(unifiedRunFields).filter(k=>k in existing).map(k=>[k,existing[k as keyof typeof existing]]));
      if (canonical(input)!==canonical(prior)) throw new Error('Conflicting run ID');
      return {runId:existing.collectorRunId,verified:existing.verified,published:existing.published,issues:existing.issues,
        queued:existing.verified&&existing.mode==='publish'&&!existing.published,
        totalYtdUsd:existing.snapshot?.totalYtdUsd??null,totalAllTimeUsd:existing.snapshot?.totalAllTimeUsd??null};
    }
    const receivedAt=Date.now();
    const audit=args.mondayAuditId?await ctx.db.query('revenue_monday_audits').withIndex('by_audit',q=>q.eq('auditId',args.mondayAuditId!)).unique():null;
    const result={issues:[...verification.evaluatedIssues],snapshot:verification.snapshot};
    const realtime=await realtimeState(ctx);
    if(args.evidenceId){
      const prior=realtime?.baselineId?await ctx.db.get(realtime.baselineId):null;
      if((realtime?.baselineId??null)!==(verification.baselineId??null)||(prior?.evidenceId??null)!==(verification.priorEvidenceId??null))throw Error('stale_baseline');
      const manifest=await ctx.db.query('revenue_reconciliation').withIndex('by_audit',q=>q.eq('auditId',args.evidenceId!)).unique();
      if(verification.evidenceInvalid||!manifest||manifest.itemChunks!==verification.evidenceItemChunks||manifest.closeChunks!==verification.evidenceCloseChunks)
        result.issues.push('reconciliation_evidence_invalid');
    }
    if(audit&&(audit.digest!==verification.auditDigest||audit.summary.totalRows!==verification.auditTotalRows)){
      if(args.evidenceId&&!result.issues.includes('reconciliation_evidence_invalid'))result.issues.push('reconciliation_evidence_invalid');
      else if(!args.evidenceId)result.issues.push('monday_audit_mismatch');
    }
    const completeCapture=UNIFIED_SOURCES.every(k=>sourceHealth[k].status==='success');
    if ((audit || completeCapture) && (!audit || audit.snapshotDate!==args.snapshotDate || !audit.ruleVersion.startsWith('2026-09-18.msn-paid:')
        || audit.fetchedAt!==sourceHealth.msn.fetchedAt || audit.fetchedAt!==sourceHealth.monday_affiliates.fetchedAt)) result.issues.push('monday_audit_mismatch');
    const publication=await activePublication(ctx);
    if(completeCapture&&realtime?.mode==='live'&&!args.evidenceId&&args.mode==='publish')result.issues.push('reconciliation_evidence_required');
    const lastAttempt=publication?await ctx.db.get(publication.latestAttemptId):null;
    // A delayed old run may never replace a newer failure or verified dataset.
    const clockValid=!result.issues.some(issue=>['invalid_collection_time','invalid_snapshot_date','invalid_utc_timestamp'].includes(issue));
    const dailyPrior=realtime?.dailyAttemptId?await ctx.db.get(realtime.dailyAttemptId):null;
    const orderingBase=realtime?.mode==='live'?dailyPrior:lastAttempt;
    const ordered=clockValid && (!orderingBase || Date.parse(args.collectorStartedAt)>Date.parse(orderingBase.collectorStartedAt));
    if (clockValid && !ordered && args.mode==='publish') result.issues.push('out_of_order_run');
    const verified=result.issues.length===0;
    const queued=verified&&args.mode==='publish'&&realtime?.mode==='live';
    const published=verified && args.mode==='publish'&&!queued;
    const id=await ctx.db.insert('revenue_unified_runs',{...input,receivedAt,verified,published,issues:result.issues,
      ...(verified && result.snapshot?{snapshot:result.snapshot}:{})});
    // One transactional pointer controls BOTH consumers. No dual publication.
    if (args.mode==='publish' && ordered && realtime) {
      await ctx.db.patch(realtime._id,{dailyAttemptId:id,...(verified&&args.evidenceId?{baselineId:id,requested:realtime.requested+1}:{} )});
      if(verified&&args.evidenceId)await scheduleRefresh(ctx,0);
    }
    if (args.mode==='publish' && ordered && realtime?.mode!=='live') {
      if (publication) await ctx.db.patch(publication._id,{latestAttemptId:id,...(published?{publishedRunId:id}:{})});
      else if (published) await ctx.db.insert('revenue_publication',{key:'active',publishedRunId:id,latestAttemptId:id});
    }
    return {runId:args.collectorRunId,verified,published,queued:Boolean(queued),issues:result.issues,
      totalYtdUsd:verified?result.snapshot!.totalYtdUsd:null,totalAllTimeUsd:verified?result.snapshot!.totalAllTimeUsd:null};
  },
});

export async function unifiedReport(ctx:ReadCtx) {
  const publication=await activePublication(ctx);
  if (!publication) return null; // Additive rollout: legacy reads until first complete publication.
  const [run,attempt]=await Promise.all([ctx.db.get(publication.publishedRunId),ctx.db.get(publication.latestAttemptId)]);
  if (!run?.snapshot || !run.published || !attempt) throw new Error('Unified publication unavailable');
  const audit=await ctx.db.query('revenue_monday_audits').withIndex('by_audit',q=>q.eq('auditId',run.mondayAuditId!)).unique();
  if (!audit) throw new Error('Unified audit unavailable');
  const now=Date.now();
  const realtime=await realtimeState(ctx);
  const dailyAttempt=realtime?.dailyAttemptId?await ctx.db.get(realtime.dailyAttemptId):null;
  const receipt=await ctx.db.query('revenue_ingestion_receipts').withIndex('by_started').order('desc').first();
  const receiptRun=receipt?await ctx.db.query('revenue_unified_runs').withIndex('by_run',q=>q.eq('collectorRunId',receipt.collectorRunId)).unique():null;
  const collection=receipt?{collectorRunId:receipt.collectorRunId,startedAt:receipt.startedAt,receivedAt:receipt.receivedAt,updatedAt:receipt.updatedAt,
    status:receiptRun?.verified?'verified':receipt.status,code:receiptRun?.verified?null:receipt.code??null,
    retryable:receiptRun?.verified?false:receipt.retryable??false,origin:receipt.origin??'unknown'}:null;
  // Close publications must not erase a failed daily capture/upload.
  const dailyOrdering=run.provenance?dailyAttempt:attempt;
  const latestReceiptRelevant=receipt&&(!dailyOrdering||receipt.startedAt>=Date.parse(dailyOrdering.collectorStartedAt));
  const ingestionIssues=latestReceiptRelevant&&!receiptRun?.verified
    ? receipt.status==='rejected'?[receipt.code==='connector_failed'?'collection_connector_failed':receipt.code==='verification_failed'?'collection_validation_failed':['capture_failed','checkpoint_invalid'].includes(receipt.code??'')?'collection_capture_failed':'collection_upload_failed']
      :(receipt.status==='processing'||receipt.status==='collecting')&&now-receipt.updatedAt>(receipt.status==='collecting'?1_200_000:900_000)?['collection_upload_incomplete']:[] :[];
  const schedule=revenueScheduleHealth(run.provenance?chicagoDate(Date.parse(run.provenance.lastFullRefreshAt)):run.snapshotDate,new Date(now));
  const scheduled=await ctx.db.query('revenue_ingestion_receipts').withIndex('by_origin_started',q=>q.eq('origin','scheduled')).order('desc').first();
  const scheduledRun=scheduled?await ctx.db.query('revenue_unified_runs').withIndex('by_run',q=>q.eq('collectorRunId',scheduled.collectorRunId)).unique():null;
  const scheduledCollection=scheduled?{collectorRunId:scheduled.collectorRunId,startedAt:scheduled.startedAt,
    verified:Boolean(scheduledRun?.verified),status:scheduledRun?.verified?'verified':scheduled.status}:null;
  // New collectors explicitly identify scheduled starts. A manual run cannot
  // satisfy the noon gate once that protocol is in use.
  const lifecycleEnabled=Boolean(receipt?.origin||scheduled);
  const scheduledCurrent=Boolean(scheduled&&scheduledRun?.verified&&chicagoDate(scheduled.startedAt)>=schedule.minimumAcceptableAttemptDate);
  const scheduledMissing=lifecycleEnabled&&schedule.phase==='current_day_required'&&!scheduledCurrent;
  const sourceHealth=Object.fromEntries(UNIFIED_SOURCES.map(key=>[key,{...run.sourceHealth[key],
    freshness:revenueSourceFreshness({...run.sourceHealth[key],...(run.provenance?{reused:false}:{})},now),
    ...(run.provenance&&dailyAttempt?{lastDailyStatus:dailyAttempt.sourceHealth[key].status}:{}),connection:key==='msn'?'monday_affiliates':key}]));
  const fresh=UNIFIED_SOURCES.every(key=>sourceHealth[key].freshness==='fresh');
  const live=Boolean(run.provenance);
  const closeError=live&&realtime?.mode!=='off'?realtime?.error:undefined;
  const issues=[...attempt.issues,...ingestionIssues,...(live&&dailyAttempt&&!dailyAttempt.verified?dailyAttempt.issues:[]),
    ...(closeError?['close_refresh_failed']:[]),...(!schedule.lastAttemptOnSchedule||scheduledMissing?['scheduled_update_missing']:[]),...(!fresh?['sources_stale']:[])];
  const snapshot={...run.snapshot, datasetId:run.collectorRunId, msnSource:'monday_paid' as const,
    snapshotDate:run.snapshotDate,collectorStartedAt:run.collectorStartedAt,collectorCompletedAt:run.collectorCompletedAt,
    goalUsd:run.goalUsd,verifiedAt:run.receivedAt,sourceHealth,
    ...(run.provenance?{refresh:{...run.provenance,closePending:Boolean(realtime&&realtime.requested>realtime.processed),
      closeError:closeError??null,mode:realtime?.mode??'off',allSourcesCurrent:issues.length===0}}:{}),
    monday:{auditId:audit.auditId,fetchedAt:audit.fetchedAt,ruleVersion:audit.ruleVersion,summary:audit.summary}};
  return {healthy:attempt.published && issues.length===0,issues,schedule,snapshot,collection,scheduledCollection,
    lastAttempt:{collectorRunId:attempt.collectorRunId,snapshotDate:attempt.snapshotDate,
      collectorStartedAt:attempt.collectorStartedAt,collectorCompletedAt:attempt.collectorCompletedAt,
      published:attempt.published,verificationStatus:attempt.verified?'verified':'degraded',
      receivedAt:attempt.receivedAt,issues:attempt.issues,sourceHealth:attempt.sourceHealth},
  };
}

export async function unifiedYtdSnapshot(ctx:ReadCtx) {
  const report=await unifiedReport(ctx);
  if (!report) return null;
  const s=report.snapshot;
  return {snapshotDate:s.snapshotDate,totalYtdUsd:s.totalYtdUsd,goalUsd:s.goalUsd,
    last30DayUsd:s.last30DayUsd,projectedAnnualUsd:s.projectedAnnualUsd,sources:s.ytdSources,
    verificationStatus:'verified' as const,verifiedAt:s.verifiedAt,updatedAt:s.verifiedAt,
    collectorRunId:s.datasetId,datasetId:s.datasetId,collectorStartedAt:s.collectorStartedAt,
    collectorCompletedAt:s.collectorCompletedAt,sourceHealth:s.sourceHealth};
}

export async function unifiedHealthReport(ctx:ReadCtx) {
  const report=await unifiedReport(ctx);
  if (!report) return null;
  const s=report.snapshot;
  const queue=await realtimeState(ctx);
  return {healthy:report.healthy,issues:report.issues,schedule:report.schedule,collection:report.collection,scheduledCollection:report.scheduledCollection,datasetId:s.datasetId,
    ...(s.refresh?{refresh:s.refresh}:{}),
    queue:queue?{mode:queue.mode,pending:queue.requested>queue.processed,requestedVersion:queue.requested,processedVersion:queue.processed,
      failures:queue.failures,error:queue.error??null,lastEventAt:queue.lastEventAt??null,lastSuccessAt:queue.lastSuccessAt??null,
      leaseUntil:queue.leaseUntil??null,retryAt:queue.retryAt??null,scheduled:Boolean(queue.scheduled)}:{mode:'off'},
    displayStatus:'verified',displaySnapshot:{snapshotDate:s.snapshotDate,totalYtdUsd:s.totalYtdUsd,updatedAt:s.verifiedAt,datasetId:s.datasetId},
    lastAttempt:report.lastAttempt,lastVerifiedSnapshot:{snapshotDate:s.snapshotDate,totalYtdUsd:s.totalYtdUsd,
      totalAllTimeUsd:s.totalAllTimeUsd,verifiedAt:s.verifiedAt,collectorRunId:s.datasetId,
      collectorStartedAt:s.collectorStartedAt,collectorCompletedAt:s.collectorCompletedAt,sourceHealth:s.sourceHealth},
    lastNonAuthoritativeCloseDiagnostic:null};
}
