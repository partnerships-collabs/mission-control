import {getFunctionName} from 'convex/server';
import * as revenue from '../convex/revenue';
import * as unifiedRevenue from '../convex/unifiedRevenue';
import * as mondayRevenue from '../convex/mondayRevenue';
import * as revenueEvidence from '../convex/revenueEvidence';
import * as realtimeRevenue from '../convex/realtimeRevenue';

const modules:Record<string,any>={revenue,unifiedRevenue,mondayRevenue,revenueEvidence,realtimeRevenue};

export function resolveConvexFunction(ref:unknown){
  const name=getFunctionName(ref as any);
  const [mod,fn]=name.split(':');
  const handler=modules[mod]?.[fn]?._handler;
  if(!handler)throw new Error('missing Convex function '+name);
  return handler;
}

// Convex Value RPC serialization: object keys are sorted alphabetically and
// `undefined` properties are stripped before the callee sees the payload.
export function convexValue(value:any):any{
  if(Array.isArray(value))return value.map(convexValue);
  if(value&&typeof value==='object'){
    const out:Record<string,unknown>={};
    for(const key of Object.keys(value).sort()){
      if(value[key]!==undefined)out[key]=convexValue(value[key]);
    }
    return out;
  }
  return value;
}

export function convexActionCtx(dbCtx:any){
  const invoke=async(ref:unknown,args:any={})=>{
    const result=await resolveConvexFunction(ref)(dbCtx,convexValue(args??{}));
    return result===undefined?result:convexValue(result);
  };
  return Object.assign(dbCtx,{runQuery:invoke,runMutation:invoke,runAction:invoke});
}

export async function publishUnifiedRun(dbCtx:any,args:any){
  const {recordUnifiedRun}=await import('../convex/unifiedRevenue');
  return (recordUnifiedRun as any)._handler(convexActionCtx(dbCtx),args);
}

export async function publishCloseRefresh(dbCtx:any,args:any){
  const {publishCloseRefresh:action}=await import('../convex/realtimeRevenue');
  return (action as any)._handler(convexActionCtx(dbCtx),args);
}
