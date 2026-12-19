import {internal} from './_generated/api';
import type {ActionCtx} from './_generated/server';
import type {MondayRow} from './mondayRevenueMath';
import type {CloseFact,ReconciliationFact} from './realtimeRevenueModel';

const PAGE=4;

type QueryRunner=Pick<ActionCtx,'runQuery'>;

export async function loadMondayRows(ctx:QueryRunner,auditId:string,totalRows:number):Promise<MondayRow[]>{
  const rows:MondayRow[]=[];
  const chunkCount=Math.ceil(Math.max(totalRows,0)/100);
  for(let start=0;start<chunkCount;start+=PAGE){
    const limit=Math.min(PAGE,chunkCount-start);
    const page=await ctx.runQuery(internal.revenue.mondayChunkPageInternal,{auditId,startIndex:start,limit}) as Array<{index:number;rows:MondayRow[]}>;
    if(page.length!==limit||page.some((chunk,i)=>chunk.index!==start+i))throw Error('incomplete_monday_chunks');
    for(const chunk of page)rows.push(...chunk.rows);
  }
  if(rows.length!==totalRows)throw Error('incomplete_monday_chunks');
  return rows;
}

export async function loadCloseCapturePages(ctx:QueryRunner,runId:string,chunkCount:number):Promise<CloseFact[]>{
  const facts:CloseFact[]=[];
  for(let start=0;start<chunkCount;start+=PAGE){
    const limit=Math.min(PAGE,chunkCount-start);
    const page=await ctx.runQuery(internal.revenue.closeCaptureChunkPageInternal,{runId,startIndex:start,limit}) as Array<{index:number;facts:CloseFact[]}>;
    if(page.length!==limit||page.some((chunk,i)=>chunk.index!==start+i))throw Error('incomplete_close_capture');
    for(const chunk of page)facts.push(...chunk.facts);
  }
  return facts;
}

export async function loadEvidencePages(ctx:QueryRunner,auditId:string,itemChunks:number,closeChunks:number){
  const take=async(kind:'monday'|'close',count:number)=>{
    const monday:ReconciliationFact[]=[],close:CloseFact[]=[];
    for(let start=0;start<count;start+=PAGE){
      const limit=Math.min(PAGE,count-start);
      const page=await ctx.runQuery(internal.revenue.evidenceChunkPageInternal,{auditId,kind,startIndex:start,limit}) as Array<{index:number;items:ReconciliationFact[];close:CloseFact[]}>;
      if(page.length!==limit||page.some((chunk,i)=>chunk.index!==start+i))throw Error('incomplete_evidence');
      for(const chunk of page){
        if(kind==='monday')monday.push(...chunk.items);
        else close.push(...chunk.close);
      }
    }
    return {monday,close};
  };
  const items=(await take('monday',itemChunks)).monday;
  const close=(await take('close',closeChunks)).close;
  return {items,close};
}
