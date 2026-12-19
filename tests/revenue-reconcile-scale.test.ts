import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {reconcileMonday,deriveCloseDays,assertOverrideEvidenceStable,inspectCloseBrandIndex} from '../convex/reconcileMonday';
import {canonical,normalized,validDate,type CloseFact,type ReconciliationFact} from '../convex/realtimeRevenueModel';
import {summarizeMondayRows,type MondayRow} from '../convex/mondayRevenueMath';

// Frozen pre-optimization implementation. Production matching, override
// comparison, and Python parity must stay identical to this reference.
const split=(name:string)=>{const match=/\s+[xX]\s+/.exec(name);return match?[name.slice(0,match.index).trim(),name.slice(match.index+match[0].length).trim()]:[name.trim(),''];};
const escape=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

function referenceAssertOverrideEvidenceStable(items:ReconciliationFact[],facts:CloseFact[],previous:CloseFact[],aliases:Record<string,string>={}) {
  const creatorName=(name:string)=>{const clean=normalized(name.replace(/\([^)]*\)|\[[^]]*\]/g,''));return aliases[clean]??clean;};
  const prepare=(rows:CloseFact[])=>rows.map(d=>({id:d.id,lead:d.lead_name,note:d.note,
    normalLead:normalized(d.lead_name),normalNote:normalized(d.note),names:[split(d.note)[1],...d.creators].filter(Boolean).map(creatorName),serialized:canonical(d)}))
    .sort((a,b)=>a.id.localeCompare(b.id));
  const current=prepare(facts),prior=prepare(previous);
  const checked=new Set<string>();
  for(const item of items){
    const o=item.override;
    if(!o?.matches||!(o.disposition==='included'||o.source==='close'))continue;
    const [brand,creator]=split(item.name),target=creatorName(creator);
    const references=new Set(o.references),key=JSON.stringify([brand,target,[...references].sort()]);
    if(checked.has(key))continue;checked.add(key);
    const normalBrand=normalized(brand),pattern=new RegExp('^'+escape(brand)+'(?:\\b|\\s|\\()','i');
    const related=(rows:ReturnType<typeof prepare>)=>'['+rows.filter(d=>references.has(d.id)||Boolean(brand&&(
      (normalBrand===d.normalLead||normalBrand===d.normalNote||pattern.test(d.lead)||pattern.test(d.note))
      &&(!target||!d.names.length||d.names.some(v=>v&&(v==='ca'||v==='creatorsagency'||v.includes(target)||target.includes(v)))))))
      .map(d=>d.serialized).join(',')+']';
    if(related(current)!==related(prior))throw Error('monday_override_requires_review');
  }
}

function referenceReconcileMonday(items:ReconciliationFact[], opportunities:CloseFact[], aliases:Record<string,string>, date:string):MondayRow[] {
  const creatorName=(v:string)=>{const clean=normalized(v.replace(/\([^)]*\)|\[[^]]*\]/g,''));return aliases[clean]??clean;};
  const prepared=opportunities.map(d=>({deal:d,lead:normalized(d.lead_name),note:normalized(d.note),
    names:[split(d.note)[1],...d.creators].filter(Boolean).map(creatorName)}));
  const candidateCache=new Map<string,CloseFact[]>();
  const findCandidates=(brand:string,creator:string)=>{
    const key=brand+'\0'+creator;if(candidateCache.has(key))return candidateCache.get(key)!;
    const target=creatorName(creator),normalBrand=normalized(brand),pattern=new RegExp('^'+escape(brand)+'(?:\\b|\\s|\\()','i');
    const candidates=prepared.filter(p=>p.deal.value&&brand&&(normalBrand===p.lead||normalBrand===p.note||pattern.test(p.deal.lead_name)||pattern.test(p.deal.note))
      &&(!p.names.length||p.names.some(v=>v&&(v==='ca'||v==='creatorsagency'||v.includes(target)||target.includes(v))))).map(p=>p.deal);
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

const DATE='2026-12-18';
const ALIASES={cc:'charliechang',shortname:'creatorone'};
const SHARED_BRANDS=['Snap','Coursera','Book Bolt','Microsoft Start','Money.com','Bankrate','CreditCards.com','Red Ventures','SoFi','Course','Public.com'];
const CREATORS=['Creator One','Charlie Chang','Judd Albring','CC','CA','Creators Agency','Short Name (renewal)'];

function fact(values:Partial<CloseFact>={}):CloseFact {
  return {id:'oppo_one',date_won:'2026-11-15',value:10000,value_currency:'USD',value_period:'one_time',lead_name:'Snap',note:'Snap x Creator',creators:[],...values};
}
function item(values:Partial<ReconciliationFact>={}):ReconciliationFact {
  return {itemId:'1',name:'Snap x Creator One',invoice:'1',paymentDate:'2026-12-01',periodDate:'',grossCents:10000,basis:'gross',updatedAt:'2026-12-18T00:00:00Z',state:'active',paid:true,impactLabel:false,impactRefs:[],closeNotes:'',supplemental:true,...values};
}

function scaleFixture(itemCount:number, dealCount:number, overrideCount:number) {
  const items:ReconciliationFact[]=Array.from({length:itemCount},(_,i)=>{
    const brand=i%8===0?SHARED_BRANDS[i%SHARED_BRANDS.length]:`Partner ${i} Holdings`;
    const creator=CREATORS[i%CREATORS.length];
    const name=i%5===0?`${brand} Extra Words x ${creator}`:`${brand} x ${creator}`;
    const override=i<overrideCount?{
      matches:true,
      disposition:(i%3===0?'included':i%3===1?'covered':'review') as string,
      references:i%3===1?[`oppo_${i%dealCount}`]:[`reviewed:${i}`],
      ...(i%3===1?{source:'close'}:{}),
    }:undefined;
    return item({
      itemId:String(i+1),name,invoice:`INV-${i}`,grossCents:10000+i,
      closeNotes:i%13===0?`oppo_${i%dealCount}`:'',
      supplemental:true,
      ...(override?{override}:{}),
    });
  });
  const facts:CloseFact[]=Array.from({length:dealCount},(_,i)=>{
    const brand=i%8===0?SHARED_BRANDS[i%SHARED_BRANDS.length]:`Partner ${i} Holdings`;
    const creator=CREATORS[i%CREATORS.length];
    return fact({
      id:`oppo_${i}`,
      value:10000+i,
      lead_name:i%4===0?`${brand} Inc`:brand,
      note:i%3===0?`${brand} x ${creator}`:`${brand} campaign`,
      creators:i%2===0?[creator]:[],
    });
  });
  return {items,facts};
}

function median(samples:number[]) {
  const times=[...samples].sort((a,b)=>a-b);
  return times[Math.floor(times.length/2)];
}
function time(fn:()=>void, n=5) {
  fn();
  const samples:number[]=[];
  for(let i=0;i<n;i++){const t0=performance.now();fn();samples.push(performance.now()-t0);}
  return median(samples);
}

test('canonical serialization stays key-order independent',()=>{
  assert.equal(canonical({b:1,a:[true,{z:null,y:'x'}]}),'{"a":[true,{"y":"x","z":null}],"b":1}');
  assert.equal(canonical({b:1,a:undefined,c:{z:undefined,y:'x'}}),'{"b":1,"c":{"y":"x"}}');
});

test('optimized reconciliation matches the reference matcher on edge-case brands, aliases, and overrides',()=>{
  const cases:Array<{items:ReconciliationFact[];facts:CloseFact[];aliases?:Record<string,string>}>=[
    {items:[item({name:'Course x Creator One'})],facts:[fact({lead_name:'Coursera',note:'Coursera x Creator One'})]},
    {items:[item({name:'Book Bolt x Charlie Chang'})],facts:[fact({lead_name:'Book Bolt',note:'Book Bolt x Charlie Chang',creators:['Charlie Chang']})]},
    {items:[item({name:'Book Bolt x Charlie Chang'})],facts:[fact({lead_name:'Book Bolt',note:'Book Bolt x Judd Albring',creators:['Judd Albring']})]},
    {items:[item({name:'CreditCards.com x Creator One'})],facts:[fact({lead_name:'CreditCards.com',note:'CreditCards.com offer'})]},
    {items:[item({name:'Public.com x CC',closeNotes:'oppo_one'})],facts:[fact({id:'oppo_one',lead_name:'Public.com Inc',note:'Public.com x CC',creators:['CC']})],aliases:ALIASES},
    {items:[item({name:'Snap x Short Name (renewal)'})],facts:[fact({lead_name:'Snap',note:'Snap x Creator One'})],aliases:ALIASES},
    {items:[item({name:'Microsoft Start x Creator One'})],facts:[]},
    {items:[item({override:{matches:true,disposition:'included',references:['reviewed invoice']}})],facts:[fact()]},
    {items:[item({name:'Snap x Creator One',override:{matches:true,disposition:'covered',source:'close',references:['oppo_one']}})],facts:[fact({id:'oppo_one'})]},
  ];
  for(const c of cases){
    assert.deepEqual(reconcileMonday(c.items,c.facts,c.aliases??{},DATE),referenceReconcileMonday(c.items,c.facts,c.aliases??{},DATE));
    assert.doesNotThrow(()=>assertOverrideEvidenceStable(c.items,c.facts,c.facts,c.aliases??{}));
    assert.doesNotThrow(()=>referenceAssertOverrideEvidenceStable(c.items,c.facts,c.facts,c.aliases??{}));
  }
  const reviewed=[item({name:'Book Bolt x Charlie Chang',override:{matches:true,disposition:'included',references:['reviewed invoice']}})];
  const prior=[fact({lead_name:'Book Bolt',note:'Book Bolt x Judd Albring',creators:['Judd Albring']})];
  const changed=[...prior,fact({id:'oppo_new',lead_name:'Book Bolt',note:'Book Bolt x Charlie Chang',creators:['Charlie Chang']})];
  assert.throws(()=>assertOverrideEvidenceStable(reviewed,changed,prior),/requires_review/);
  assert.throws(()=>referenceAssertOverrideEvidenceStable(reviewed,changed,prior),/requires_review/);
  assert.doesNotThrow(()=>assertOverrideEvidenceStable(reviewed,prior,prior));
});

test('production-scale reconciliation stays equivalent to the reference and inside the mutation CPU budget',()=>{
  const {items,facts}=scaleFixture(3500,1600,400);
  const prior=facts.map(row=>({...row}));
  const expected=referenceReconcileMonday(items,facts,ALIASES,DATE);
  const actual=reconcileMonday(items,facts,ALIASES,DATE);
  assert.equal(actual.length,3500);
  assert.deepEqual(actual,expected);
  assert.doesNotThrow(()=>assertOverrideEvidenceStable(items,facts,prior,ALIASES));
  assert.doesNotThrow(()=>referenceAssertOverrideEvidenceStable(items,facts,prior,ALIASES));
  const mutated=[...facts,fact({id:'oppo_new_partner',lead_name:'Partner 1 Holdings',note:'Partner 1 Holdings x Creator One',creators:['Creator One']})];
  const optimizedThrows=(()=>{try{assertOverrideEvidenceStable(items,mutated,prior,ALIASES);return false;}catch{return true;}})();
  const referenceThrows=(()=>{try{referenceAssertOverrideEvidenceStable(items,mutated,prior,ALIASES);return false;}catch{return true;}})();
  assert.equal(optimizedThrows,referenceThrows);

  const hotPath=()=>{
    assertOverrideEvidenceStable(items,facts,prior,ALIASES);
    const rows=reconcileMonday(items,facts,ALIASES,DATE);
    if(canonical(rows)!==canonical(expected))throw Error('parity');
    canonical(deriveCloseDays(facts,DATE));
  };
  const elapsed=time(hotPath);
  console.log(`3500x1600 mutation hot path median ${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed<150,`expected mutation CPU work under 150ms, got ${elapsed.toFixed(1)}ms`);
});

test('non-ASCII Close leads keep the brand index active and match the reference matcher',()=>{
  const asciiFacts:CloseFact[]=Array.from({length:40},(_,i)=>fact({
    id:`oppo_ascii_${i}`,lead_name:i%2===0?'Snap Inc':'Coursera',note:i%2===0?'Snap x Creator One':'Coursera campaign',
    creators:i%2===0?['Creator One']:[],
  }));
  const unicodeFacts:CloseFact[]=[
    fact({id:'oppo_unicode_1',lead_name:'Snap™ Café',note:'Snap™ Café x Creator One',creators:['Creator One']}),
    fact({id:'oppo_unicode_2',lead_name:'München Media',note:'München Media x Judd Albring',creators:['Judd Albring']}),
    fact({id:'oppo_unicode_3',lead_name:'São Paulo Ads',note:'São Paulo Ads campaign'}),
    fact({id:'oppo_unicode_4',lead_name:'東京 Studio',note:'東京 Studio x Creator One',creators:['Creator One']}),
    fact({id:'oppo_unicode_5',lead_name:'Café Public',note:'Café Public x CC',creators:['CC']}),
    fact({id:'oppo_unicode_6',lead_name:'Naïve Brand',note:'Naïve Brand offer'}),
  ];
  const facts=[...asciiFacts,...unicodeFacts];
  const items:ReconciliationFact[]=[
    item({itemId:'1',name:'Snap x Creator One',supplemental:true}),
    item({itemId:'2',name:'Coursera x Creator One',supplemental:true}),
    item({itemId:'3',name:'München Media x Judd Albring',supplemental:true}),
    item({itemId:'4',name:'Café Public x CC',supplemental:true}),
    item({itemId:'5',name:'Snap x Creator One',closeNotes:'oppo_unicode_1',supplemental:true}),
    item({itemId:'6',name:'Book Bolt x Charlie Chang',supplemental:true,override:{matches:true,disposition:'included',references:['reviewed invoice']}}),
  ];
  assert.deepEqual(reconcileMonday(items,facts,ALIASES,DATE),referenceReconcileMonday(items,facts,ALIASES,DATE));
  const prior=facts.map(row=>({...row}));
  assert.doesNotThrow(()=>assertOverrideEvidenceStable(items,facts,prior,ALIASES));
  assert.doesNotThrow(()=>referenceAssertOverrideEvidenceStable(items,facts,prior,ALIASES));
  const changed=[...facts,fact({id:'oppo_new_snap',lead_name:'Snap™ Extra',note:'Snap™ Extra x Creator One',creators:['Creator One']})];
  const optimizedThrows=(()=>{try{assertOverrideEvidenceStable(items,changed,prior,ALIASES);return false;}catch{return true;}})();
  const referenceThrows=(()=>{try{referenceAssertOverrideEvidenceStable(items,changed,prior,ALIASES);return false;}catch{return true;}})();
  assert.equal(optimizedThrows,referenceThrows);

  const index=inspectCloseBrandIndex(facts,ALIASES);
  assert.equal(index.total,46);
  assert.equal(index.nonAscii,6);
  assert.equal(index.ascii,40);
  const snapCandidates=index.candidateIndexes('Snap');
  assert.ok(snapCandidates.length<facts.length,'ASCII brand lookup must not fall back to a full Close scan');
  assert.ok(unicodeFacts.every(row=>snapCandidates.includes(facts.findIndex(factRow=>factRow.id===row.id))),
    'non-ASCII Close leads stay in the candidate scan set');
  const munich=index.candidateIndexes('München Media');
  assert.ok(munich.length<facts.length,'non-ASCII brand lookup still uses normalized ASCII hits plus the Unicode scan set');
  assert.equal(reconcileMonday([item({itemId:'1',name:'Snap x Creator One',supplemental:true})],facts,ALIASES,DATE)[0].disposition,
    referenceReconcileMonday([item({itemId:'1',name:'Snap x Creator One',supplemental:true})],facts,ALIASES,DATE)[0].disposition);
});

test('production-scale mixed ASCII and non-ASCII Close leads stay equivalent to the reference matcher',()=>{
  const {items,facts}=scaleFixture(3500,1600,400);
  for(let i=0;i<6;i++){
    facts[i]={...facts[i],lead_name:`${facts[i].lead_name}™`,note:`${facts[i].note} café`};
  }
  const expected=referenceReconcileMonday(items,facts,ALIASES,DATE);
  assert.deepEqual(reconcileMonday(items,facts,ALIASES,DATE),expected);
  const index=inspectCloseBrandIndex(facts,ALIASES);
  assert.equal(index.nonAscii,6);
  assert.ok(index.candidateIndexes('Partner 1 Holdings').length<facts.length);
  const prior=facts.map(row=>({...row}));
  assert.doesNotThrow(()=>assertOverrideEvidenceStable(items,facts,prior,ALIASES));
  const hotPath=()=>{
    assertOverrideEvidenceStable(items,facts,prior,ALIASES);
    const rows=reconcileMonday(items,facts,ALIASES,DATE);
    if(canonical(rows)!==canonical(expected))throw Error('parity');
    canonical(deriveCloseDays(facts,DATE));
  };
  const elapsed=time(hotPath);
  console.log(`3500x1600 mixed-script hot path median ${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed<150,`expected mixed-script reconciliation under 150ms, got ${elapsed.toFixed(1)}ms`);
});

test('double-scale reconciliation keeps headroom under the Convex one-second mutation budget',()=>{
  const {items,facts}=scaleFixture(7000,3200,800);
  const prior=facts.map(row=>({...row}));
  const expected=referenceReconcileMonday(items,facts,ALIASES,DATE);
  assert.deepEqual(reconcileMonday(items,facts,ALIASES,DATE),expected);
  const hotPath=()=>{
    assertOverrideEvidenceStable(items,facts,prior,ALIASES);
    const rows=reconcileMonday(items,facts,ALIASES,DATE);
    canonical(rows);canonical(expected);
    canonical(deriveCloseDays(facts,DATE));
  };
  const elapsed=time(hotPath,3);
  console.log(`7000x3200 mutation hot path median ${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed<500,`expected 2x-scale mutation CPU work under 500ms, got ${elapsed.toFixed(1)}ms`);
});
