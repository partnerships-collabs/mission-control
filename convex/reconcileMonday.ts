import {type CloseFact,type ReconciliationFact,canonical,normalized,validDate} from './realtimeRevenueModel';
import {summarizeMondayRows,type MondayRow} from './mondayRevenueMath';

const split=(name:string)=>{const match=/\s+[xX]\s+/.exec(name);return match?[name.slice(0,match.index).trim(),name.slice(match.index+match[0].length).trim()]:[name.trim(),''];};
const escape=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const ascii=(value:string)=>{for(let i=0;i<value.length;i++)if(value.charCodeAt(i)>127)return false;return true;};

type PreparedClose={
  deal:CloseFact; lead:string; note:string; normalLead:string; normalNote:string;
  lowerLead:string; lowerNote:string; names:string[]; serialized:string;
};
type PrefixEntry={lower:string;index:number};
type CloseIndex={
  rows:PreparedClose[];
  byId:Map<string,PreparedClose>;
  byNormalLead:Map<string,number[]>;
  byNormalNote:Map<string,number[]>;
  leadPrefix:PrefixEntry[];
  notePrefix:PrefixEntry[];
  nonAsciiIndexes:number[];
};

const creatorNormalizer=(aliases:Record<string,string>)=>(name:string)=>{
  const clean=normalized(name.replace(/\([^)]*\)|\[[^]]*\]/g,''));
  return aliases[clean]??clean;
};
const pushIndex=(map:Map<string,number[]>,key:string,index:number)=>{
  const list=map.get(key);if(list)list.push(index);else map.set(key,[index]);
};
function prefixHits(sorted:PrefixEntry[],prefix:string){
  if(!prefix)return [] as number[];
  let lo=0,hi=sorted.length;
  while(lo<hi){const mid=(lo+hi)>>1;if(sorted[mid].lower<prefix)lo=mid+1;else hi=mid;}
  const hits:number[]=[];
  for(let i=lo;i<sorted.length&&sorted[i].lower.startsWith(prefix);i++)hits.push(sorted[i].index);
  return hits;
}
function prepareClose(facts:CloseFact[],aliases:Record<string,string>,serialize:boolean):CloseIndex{
  const creatorName=creatorNormalizer(aliases);
  const rows=facts.map(d=>{
    const lead=d.lead_name,note=d.note;
    return {deal:d,lead,note,normalLead:normalized(lead),normalNote:normalized(note),
      lowerLead:lead.toLowerCase(),lowerNote:note.toLowerCase(),
      names:[split(note)[1],...d.creators].filter(Boolean).map(creatorName),
      serialized:serialize?canonical(d):''};
  });
  const byId=new Map(rows.map(row=>[row.deal.id,row]));
  const byNormalLead=new Map<string,number[]>(),byNormalNote=new Map<string,number[]>();
  const leadPrefix:PrefixEntry[]=[],notePrefix:PrefixEntry[]=[];
  const nonAsciiIndexes:number[]=[];
  for(let i=0;i<rows.length;i++){
    // Index ASCII Close rows normally. Non-ASCII leads stay in a small scan set
    // so a handful of Unicode names cannot disable the brand index in production.
    if(ascii(rows[i].lead)&&ascii(rows[i].note)){
      pushIndex(byNormalLead,rows[i].normalLead,i);pushIndex(byNormalNote,rows[i].normalNote,i);
      leadPrefix.push({lower:rows[i].lowerLead,index:i});notePrefix.push({lower:rows[i].lowerNote,index:i});
    }else nonAsciiIndexes.push(i);
  }
  const byLower=(a:PrefixEntry,b:PrefixEntry)=>a.lower<b.lower?-1:a.lower>b.lower?1:a.index-b.index;
  leadPrefix.sort(byLower);notePrefix.sort(byLower);
  return {rows,byId,byNormalLead,byNormalNote,leadPrefix,notePrefix,nonAsciiIndexes};
}
function brandCandidateIndexes(index:CloseIndex,brand:string,normalBrand:string){
  // Prefix/normalized lookup is a candidate superset. The original brand predicate
  // still decides membership so Course/Coursera and multi-word names stay exact.
  if(!brand)return [] as number[];
  const seen=new Set<number>();
  for(const i of index.byNormalLead.get(normalBrand)??[])seen.add(i);
  for(const i of index.byNormalNote.get(normalBrand)??[])seen.add(i);
  // ASCII brands can still match a non-ASCII lead through the original regex
  // (`Snap` vs `Snap™`), so those rows are always scanned. Prefix lookup is only
  // a complete superset when the brand itself is ASCII.
  if(ascii(brand)){
    const lower=brand.toLowerCase();
    for(const i of prefixHits(index.leadPrefix,lower))seen.add(i);
    for(const i of prefixHits(index.notePrefix,lower))seen.add(i);
  }
  for(const i of index.nonAsciiIndexes)seen.add(i);
  return [...seen].sort((a,b)=>a-b);
}
export function inspectCloseBrandIndex(facts:CloseFact[],aliases:Record<string,string>={}){
  const index=prepareClose(facts,aliases,false);
  return {
    total:index.rows.length,
    nonAscii:index.nonAsciiIndexes.length,
    ascii:index.rows.length-index.nonAsciiIndexes.length,
    candidateIndexes:(brand:string)=>brandCandidateIndexes(index,brand,normalized(brand)),
  };
}
function brandMatches(brand:string,normalBrand:string,row:PreparedClose,pattern:RegExp){
  return Boolean(brand&&(normalBrand===row.normalLead||normalBrand===row.normalNote||pattern.test(row.lead)||pattern.test(row.note)));
}
function creatorMatches(target:string,names:string[]){
  return !target||!names.length||names.some(v=>v&&(v==='ca'||v==='creatorsagency'||v.includes(target)||target.includes(v)));
}

export function assertOverrideEvidenceStable(items:ReconciliationFact[],facts:CloseFact[],previous:CloseFact[],aliases:Record<string,string>={}) {
  // Index each capture once, then compare only the Close facts that can affect
  // a reviewed exception. Matching and canonical comparison rules are unchanged.
  const creatorName=creatorNormalizer(aliases);
  const current=prepareClose(facts,aliases,true),prior=prepareClose(previous,aliases,true);
  const related=(index:CloseIndex,brand:string,target:string,references:Set<string>,brandCache:Map<string,PreparedClose[]>,relatedCache:Map<string,string>)=>{
    const brandKey=brand+'\0'+target;
    let brandRows=brandCache.get(brandKey);
    if(!brandRows){
      const normalBrand=normalized(brand),pattern=new RegExp('^'+escape(brand)+'(?:\\b|\\s|\\()','i');
      brandRows=[];
      if(brand){
        for(const i of brandCandidateIndexes(index,brand,normalBrand)){
          const row=index.rows[i];
          if(brandMatches(brand,normalBrand,row,pattern)&&creatorMatches(target,row.names))brandRows.push(row);
        }
      }
      brandCache.set(brandKey,brandRows);
    }
    const extras:PreparedClose[]=[];
    const seen=new Set(brandRows.map(row=>row.deal.id));
    for(const id of references){
      const row=index.byId.get(id);
      if(row&&!seen.has(id)){seen.add(id);extras.push(row);}
    }
    const cacheKey=brandKey+'\0'+extras.map(row=>row.deal.id).sort((a,b)=>a.localeCompare(b)).join('\0');
    const cached=relatedCache.get(cacheKey);if(cached)return cached;
    const rows=extras.length?[...brandRows,...extras].sort((a,b)=>a.deal.id.localeCompare(b.deal.id)): [...brandRows].sort((a,b)=>a.deal.id.localeCompare(b.deal.id));
    const serialized='['+rows.map(row=>row.serialized).join(',')+']';
    relatedCache.set(cacheKey,serialized);return serialized;
  };
  const currentBrand=new Map<string,PreparedClose[]>(),priorBrand=new Map<string,PreparedClose[]>();
  const currentRelated=new Map<string,string>(),priorRelated=new Map<string,string>();
  const checked=new Set<string>();
  for(const item of items){
    const o=item.override;
    if(!o?.matches||!(o.disposition==='included'||o.source==='close'))continue;
    const [brand,creator]=split(item.name),target=creatorName(creator);
    const references=new Set(o.references),key=JSON.stringify([brand,target,[...references].sort()]);
    if(checked.has(key))continue;checked.add(key);
    // Existing reviewed exceptions remain valid only against the reviewed Close
    // evidence. Explicit references always apply; same-brand wins for a different
    // known creator are unrelated. Unknown creators remain conservative.
    // Never let a relevant later win silently bypass duplicate detection.
    if(related(current,brand,target,references,currentBrand,currentRelated)!==related(prior,brand,target,references,priorBrand,priorRelated))throw Error('monday_override_requires_review');
  }
}

/** Same accounting contract as the Python collector, using immutable captured inputs. */
export function reconcileMonday(items:ReconciliationFact[], opportunities:CloseFact[], aliases:Record<string,string>, date:string):MondayRow[] {
  const creatorName=creatorNormalizer(aliases);
  const index=prepareClose(opportunities,aliases,false);
  const candidateCache=new Map<string,CloseFact[]>();
  const findCandidates=(brand:string,creator:string)=>{
    const key=brand+'\0'+creator;if(candidateCache.has(key))return candidateCache.get(key)!;
    const target=creatorName(creator),normalBrand=normalized(brand),pattern=new RegExp('^'+escape(brand)+'(?:\\b|\\s|\\()','i');
    const candidates:CloseFact[]=[];
    if(brand){
      for(const i of brandCandidateIndexes(index,brand,normalBrand)){
        const row=index.rows[i];
        if(row.deal.value&&brandMatches(brand,normalBrand,row,pattern)&&creatorMatches(target,row.names))candidates.push(row.deal);
      }
    }
    candidateCache.set(key,candidates);return candidates;
  };
  const originals=new Map(items.map(i=>[i.itemId,i]));
  if(originals.size!==items.length||!items.length||items.length>20000)throw Error('invalid_reconciliation_inputs');
  const rows:MondayRow[]=items.map(item=>{
    const {paid,impactLabel,impactRefs,closeNotes,supplemental,override,...base}=item;
    const [brand,creator]=split(item.name), program=normalized(brand), msn=program.startsWith('microsoftstart')||program==='msn';
    const row:MondayRow={...base,disposition:'review',reason:'unclassified_program',references:[],...(msn?{source:'msn'}:{})};
    if(!paid) {row.disposition='unpaid';row.reason='not_paid_in_full';}
    else if(!validDate(row.paymentDate))row.reason='missing_or_invalid_payment_date';
    else if(row.paymentDate>date){row.disposition='future';row.reason='future_payment';}
    else {
      let covered:string|undefined;
      if(impactLabel){if(impactRefs.length){covered='impact';row.references=impactRefs;}else row.reason='impact_coverage_unconfirmed';}
      else if(msn){row.reason=item.grossCents===undefined?item.basis:'msn_paid_monday';if(item.grossCents!==undefined)row.disposition='included';return row;}
      else if(program.startsWith('moneycom')){covered='adsbymoney';row.references=['adsbymoney:publisher_dashboard/campaigns'];}
      else if(/red\s*ventures|bankrate|creditcards\.com/i.test(item.name)){covered='redventures';row.references=['redventures:property:50812'];}
      if(covered){row.disposition='covered';row.reason='already_in_direct_feed';row.source=covered;}
      else if(!impactLabel){
        if(impactRefs.length){row.reason='possible_impact_overlap';row.references=impactRefs;}
        else {
          const candidates=findCandidates(brand,creator);
          const exact=candidates.filter(d=>closeNotes.includes(d.id));
          if(exact.length){row.disposition='covered';row.reason='linked_close_contract';row.source='close';row.references=exact.map(d=>d.id);}
          else if(candidates.length){row.reason='possible_close_overlap';row.references=candidates.map(d=>d.id);}
          else if(item.grossCents===undefined)row.reason=item.basis;
          else if(supplemental){row.disposition='included';row.reason='supplemental_affiliate';}
        }
      }
    }
    return row;
  });
  const fingerprint=(r:MondayRow)=>JSON.stringify([normalized(r.name),r.invoice,r.paymentDate,r.periodDate,r.grossCents??null]);
  const counts=new Map<string,number>();
  for(const r of rows)if(['included','review'].includes(r.disposition))counts.set(fingerprint(r),(counts.get(fingerprint(r))??0)+1);
  for(const r of rows){
    if(r.disposition==='included'&&(counts.get(fingerprint(r))??0)>1){r.disposition='review';r.reason='possible_duplicate_monday_line';}
    const o=originals.get(r.itemId)!.override;
    if(r.source==='msn'||!o||['unpaid','future'].includes(r.disposition))continue;
    if(!o.matches){r.disposition='review';r.reason='override_input_changed';continue;}
    if(o.disposition==='included'&&(r.grossCents===undefined||!validDate(r.paymentDate)))continue;
    if(!['included','covered','review'].includes(o.disposition)||!o.references.length)throw Error('invalid_override');
    r.disposition=o.disposition;r.references=o.references;delete r.source;
    if(o.disposition==='included')r.reason='supplemental_affiliate';
    else if(o.disposition==='covered'){r.source=o.source;r.reason=o.source==='close'?'linked_close_contract':'already_in_direct_feed';}
    else r.reason='coverage_review';
  }
  rows.sort((a,b)=>Number(a.itemId)-Number(b.itemId));
  summarizeMondayRows(rows,date);
  if(rows.some(r=>r.source==='msn'&&r.disposition==='review'))throw Error('msn_payment_review');
  return rows;
}

export function deriveCloseDays(facts:CloseFact[], date:string) {
  const ids=new Set<string>(),days=new Map<string,number>();
  for(const r of facts){
    const day=r.date_won.slice(0,10);
    if(!r.id||ids.has(r.id)||!validDate(day)||day>date||r.value_currency!=='USD'||r.value_period!=='one_time'||!Number.isSafeInteger(r.value)||r.value<0)throw Error('invalid_close_capture');
    ids.add(r.id);const amount=(days.get(day)??0)+r.value;if(!Number.isSafeInteger(amount))throw Error('invalid_close_capture');days.set(day,amount);
  }
  // An authoritative empty list can legitimately result from reopening/deleting
  // the final won deal. Keep a zero day so the existing aggregate validator works.
  if(!days.size)days.set(date,0);
  return [...days].sort(([a],[b])=>a.localeCompare(b)).map(([date,amountCents])=>({date,amountCents}));
}
