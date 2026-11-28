/** Regression: immutable write proofs, changed ETags, safe cutover, bounded PDF ZIP. No user data/network. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const strip=s=>stripTypeScriptTypes(s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,''),{mode:'strip'});
const root=['payroll','versions','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','year-end-assist'];
const k=(path,name)=>[...path,name].join('/');
const data=new Map(),calls={indexRead:0,profileRead:0,indexMeta:0,profileMeta:0,yearWrites:0,yearReads:0};
let revision=0,makeIndexDeleting=false,makeProfileMoved=false,changeGeneration=false,generationCalls=0,collision=false;
const stableKey={},rootPath=root.join('/');
const graph={
 async withWriteLock(operation){return operation();},
 async read(path,name){
  const key=k(path,name),v=data.get(key);
  if(name==='index.enc'&&path.join('/')===rootPath)calls.indexRead++;
  if(name==='profile.enc')calls.profileRead++;
  if(path.includes('years'))calls.yearReads++;
  return v?{...v}:null;
 },
 async metadata(path,name){
  const key=k(path,name);
  if(name==='index.enc'&&path.join('/')===rootPath){
   calls.indexMeta++;
   if(makeIndexDeleting){makeIndexDeleting=false;const old=JSON.parse(data.get(key).text);old.persons[0].state='deleting';put(path,name,old);}
  }
  if(name==='profile.enc'){
   calls.profileMeta++;
   if(makeProfileMoved){makeProfileMoved=false;const old=JSON.parse(data.get(key).text);old.yearFiles['2026']='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';put(path,name,old);}
  }
  const v=data.get(key);return v?{id:v.id,etag:v.etag,size:v.size}:null;
 },
 async write(path,name,text,prior){
  if(collision&&path.includes('years')){collision=false;throw Error('ETag collision');}
  const key=k(path,name),before=data.get(key);
  if(prior?before?.etag!==prior.etag:!!before)throw Error('ETag collision');
  if(path.includes('years'))calls.yearWrites++;
  put(path,name,JSON.parse(text));
 },
 async listFolder(){return []}
};
const put=(path,name,value)=>{const text=JSON.stringify(value);data.set(k(path,name),{id:k(path,name),etag:`etag-${++revision}`,size:new TextEncoder().encode(text).length,text});};
const access={path:root,key:stableKey,salt:'synthetic',graph};
const sandbox={crypto:webcrypto,Blob,TextEncoder,TextDecoder,Uint8Array,Map,Set,Number,Date,Error,JSON,Buffer,Promise,structuredClone,
 cloudVault:async()=>({yearEndAccess:async()=>changeGeneration&&++generationCalls>1?{...access,path:[...root,'changed']}:access}),
 encryptJson:async(_,value)=>JSON.stringify(value),decryptJson:async(_,text)=>JSON.parse(text),
 encryptBytes:async()=>'',decryptBytes:async()=>new Uint8Array(),isCollision:e=>/collision/.test(e.message)};
const api=runInNewContext(strip(read('src/yearEnd/model.ts'))+'\n'+strip(read('src/yearEnd/repository.ts'))+'\n({YearEndRepository,YearMemoConflictError,randomPersonId,randomDocumentId,emptyYear,calculateYear,forecastPreview,bonusEstimatePreview,parseYen})',sandbox);
const id=api.randomPersonId(),yearId=api.randomDocumentId(),timestamp='2026-11-20T00:00:00Z';
const indexPath=root,profilePath=[...root,'persons',id],yearPath=[...profilePath,'years'];
put(indexPath,'index.enc',{format:'payroll-year-end-index-v1',persons:[{id,state:'active',createdAt:timestamp,updatedAt:timestamp}]});
put(profilePath,'profile.enc',{format:'payroll-year-end-person-v1',id,displayName:'架空',alias:'',createdAt:timestamp,updatedAt:timestamp,yearFiles:{'2026':yearId}});
put(yearPath,yearId+'.enc',api.emptyYear(id,2026));
const repo=new api.YearEndRepository();
await repo.saveYearMemo(id,2026,'memo-one','');
assert.equal(calls.indexRead,1,'unchanged index must not re-download its encrypted JSON');
assert.equal(calls.profileRead,1,'unchanged profile must not re-download its encrypted JSON');
assert.equal(calls.indexMeta,1);assert.equal(calls.profileMeta,1);
assert.equal(calls.yearWrites,1,'single ETag annual write');
assert.equal((await repo.year(id,2026)).memo,'memo-one');
console.log('PASS: metadata-only ETag reuse avoids duplicate index/profile body loads');
await assert.rejects(repo.saveYearMemo(id,2026,'stale-draft',''),/別の端末で年別メモが更新/);
assert.equal(calls.yearWrites,1,'stale memo cannot overwrite a later device');
assert.equal((await repo.year(id,2026)).memo,'memo-one');
assert.equal((await repo.saveYearMemo(id,2026,'memo-one','')).memo,'memo-one','identical retry is a no-op');
assert.equal(calls.yearWrites,1);
await assert.rejects(repo.saveYearMemo(id,2027,'stale-draft','old memo'),/別の端末で年別メモが更新/);
assert.equal(calls.yearWrites,1,'stale draft must not create a new year');
console.log('PASS: stale memo, identical retry and absent-year conflict never overwrite or create data');
makeIndexDeleting=true;
await assert.rejects(repo.saveYearMemo(id,2026,'memo-two','memo-one'),/削除処理中|未登録/);
assert.equal(calls.yearWrites,1,'deleting person cannot publish year memo');
const existingIndex=JSON.parse(data.get(k(indexPath,'index.enc')).text);existingIndex.persons[0].state='active';put(indexPath,'index.enc',existingIndex);
makeProfileMoved=true;
await assert.rejects(repo.saveYearMemo(id,2026,'memo-two','memo-one'),/参照先が更新/);
assert.equal(calls.yearWrites,1,'changed year reference cannot be overwritten');
const existingProfile=JSON.parse(data.get(k(profilePath,'profile.enc')).text);existingProfile.yearFiles['2026']=yearId;put(profilePath,'profile.enc',existingProfile);
generationCalls=0;changeGeneration=true;
await assert.rejects(repo.saveYearMemo(id,2026,'memo-two','memo-one'),/暗号世代|鍵/);
assert.equal(calls.yearWrites,1,'different vault generation never writes');
changeGeneration=false;
collision=true;
await assert.rejects(repo.saveYearMemo(id,2026,'memo-two','memo-one'),/ETag collision/);
assert.equal(calls.yearWrites,1,'annual ETag conflict blocks save');
console.log('PASS: changed active index, year reference, vault generation, annual ETag all fail closed');

// Exercise real UI render/save/snapshot handlers against the actual repository.
// No remote account: both devices use the same synthetic annual-file Graph fixture.
const ui=read('src/year-end-assist.ts');
const section=(a,b)=>{const start=ui.indexOf(a),end=ui.indexOf(b,start+1);assert.ok(start>=0&&end>start,a);return ui.slice(start,end);};
const documentApply=section('  const forecastSnapshot=forecastDirty?captureForecastInput():null;', '  if(result.data.documents.length)uploadAccordion.open=');
const functions=section('function clearMemoConflict()', 'const yen=')+
 section('function markForecastDirty()', 'function clearDrafts()')+
 section('function renderYear()', '/** 支給日の暦年')+
 section('function forecastSelection()', 'function openBlobPdf(')+
 section(" memoInput.addEventListener('input'", " window.addEventListener('beforeunload'")+
 'function applyDocumentResult(result){const additions=[],updates=[],excluded=[];'+documentApply+'}';
const node=(value='')=>({value,hidden:false,disabled:false,textContent:'',dataset:{},handlers:{},querySelector(){return null;},addEventListener(name,fn){this.handlers[name]=fn;},setAttribute(){}});
function makeEditor(loaded){
 const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
 const memoInput=node(),memoButton=node(),memoState=node(),memoReview=node(),memoConflictPanel=node(),memoLatest=node(),bonusMonthInput=node(),bonusValueInput=node(),commit=node();
 const ctx={...api,repo,$,data:loaded,selected:id,activeYear:2026,forecastBaseline:null,forecastDirty:false,bonusDirty:false,memoDirty:false,memoKey:'',memoBaseline:'',memoConflict:null,
  memoInput,memoButton,memoState,memoReview,memoConflictPanel,memoLatest,bonusMonthInput,bonusValueInput,commit,bonusClearedMonth:'',bonusLastMonth:'',busy:false,saveRecoveryRequired:null,
  yearContent:node(),uploadContext:'',uploadAccordion:node(),forecastError:node(),bonusError:node(),zipDownload:node(),pendingDeletions:new Map(),methodChoices:{querySelector:()=>null},
  fields:[],estimateMonths:{querySelectorAll:()=>ctx.fields},selectedMethod:()=> 'manual',setLocalError(n,v=''){n.textContent=v;},renderTaxableBreakdown(){},updateForecastSaveState(){},updateDrafts(){},
  renderEstimateMonths(){ctx.fields=ctx.data.estimates.map(e=>({...node(String(e.amount)),dataset:{override:e.month,userEdited:'false'}}));},
  validateForecastEditor:()=>true,salaryUpdateRequested:()=>ctx.forecastDirty,displayDate:v=>v,yen:String,captureOperationAuthorization:()=>()=>ctx.authorized,authorized:true,
  action(_description,fn){ctx.pending=fn();},window:{addEventListener(){}},people:[],fileQueue:[],savedEdits:new Map(),pendingGroupExpanded:false,activeDraft:null,activeSavedId:null,uiPdf:node(),showSkippedResult(){}};
 runInNewContext(strip(functions)+'\nObject.assign(globalThis,{renderYear,saveForecast,applyDocumentResult,markForecastDirty,markBonusDirty,clearMemoConflict,updateMemoControls});renderYear();',ctx);
 return ctx;
}
const estimate=(month,amount)=>({month,amount,method:'manual',references:[],updatedAt:timestamp});
const initial=()=>({...api.emptyYear(id,2026),estimates:[estimate('2026-11',250000),estimate('2026-12',250000)],bonusEstimates:[estimate('2026-12',100000)],memo:'initial synthetic note'});
const annualName=yearId+'.enc';
for(const refresh of ['memo','documents']){
 put(yearPath,annualName,initial());const editor=makeEditor(await repo.year(id,2026));
 const baseline=editor.forecastBaseline;
 editor.fields[1].value='260000';editor.fields[1].dataset.userEdited='true';editor.markForecastDirty();
 editor.bonusMonthInput.value='2026-12';editor.bonusValueInput.value='120000';editor.markBonusDirty();
 // Other device updates both saved forecasts before the first device saves something else.
 const remote={...initial(),estimates:[estimate('2026-11',280000),estimate('2026-12',250000)],bonusEstimates:[estimate('2026-12',130000)]};
 put(yearPath,annualName,remote);
 if(refresh==='memo'){
  editor.memoInput.value='edited synthetic note';editor.memoInput.handlers.input();editor.memoButton.handlers.click();await editor.pending;
 }else editor.applyDocumentResult({data:await repo.year(id,2026),yearFiles:{'2026':yearId}});
 assert.equal(editor.forecastBaseline,baseline,'other save must retain the original forecast baseline');
 assert.equal(editor.fields[0].value,'250000');assert.equal(editor.fields[1].value,'260000');assert.equal(editor.bonusValueInput.value,'120000');
 const writes=calls.yearWrites;editor.saveForecast();await assert.rejects(editor.pending,/別の画面で見込みが変更/);
 assert.equal(calls.yearWrites,writes,'conflicting UI save must not write the annual file');
 const actual=await repo.year(id,2026);assert.equal(actual.estimates[0].amount,280000);assert.equal(actual.estimates[1].amount,250000);assert.equal(actual.bonusEstimates[0].amount,130000);
 assert.equal(editor.fields[1].value,'260000','rejected save preserves input');
}
// Bonus-only removal (including the cleared month/last month) survives a memo save.
put(yearPath,annualName,initial());const bonusEditor=makeEditor(await repo.year(id,2026));
bonusEditor.bonusClearedMonth='2026-12';bonusEditor.bonusLastMonth='';bonusEditor.markBonusDirty();
bonusEditor.memoInput.value='new note';bonusEditor.memoInput.handlers.input();bonusEditor.memoButton.handlers.click();await bonusEditor.pending;
assert.equal(bonusEditor.bonusClearedMonth,'2026-12');assert.equal(bonusEditor.bonusLastMonth,'');
bonusEditor.saveForecast();await bonusEditor.pending;assert.equal((await repo.year(id,2026)).bonusEstimates.length,0);
assert.equal(bonusEditor.forecastBaseline,bonusEditor.data,'successful forecast save establishes a new baseline');
// A memo conflict must show the saved text without changing the draft or writing.
put(yearPath,annualName,initial());const memoEditor=makeEditor(await repo.year(id,2026));
memoEditor.memoInput.value='my synthetic draft';memoEditor.memoInput.handlers.input();
const latest='latest synthetic note <b>literal</b>';
put(yearPath,annualName,{...initial(),memo:latest});const beforeConflict=calls.yearWrites;
memoEditor.memoButton.handlers.click();await assert.rejects(memoEditor.pending,e=>{
 assert.ok(e instanceof api.YearMemoConflictError);assert.equal(e.latestMemo,latest);assert.ok(!e.message.includes(latest));assert.ok(!JSON.stringify(e).includes(latest));return true;
});
assert.equal(memoEditor.memoLatest.value,latest);assert.equal(memoEditor.memoConflictPanel.hidden,false);assert.equal(memoEditor.memoInput.value,'my synthetic draft');assert.equal(memoEditor.memoButton.disabled,true);assert.equal(calls.yearWrites,beforeConflict);
memoEditor.memoReview.handlers.click();assert.equal(memoEditor.memoBaseline,latest);assert.equal(memoEditor.memoConflictPanel.hidden,true);assert.equal(memoEditor.memoLatest.value,'');assert.equal(memoEditor.memoInput.value,'my synthetic draft');assert.equal(calls.yearWrites,beforeConflict);
// A second remote update between review and explicit Save is another conflict.
put(yearPath,annualName,{...initial(),memo:'second synthetic note'});memoEditor.memoButton.handlers.click();await assert.rejects(memoEditor.pending,/別の端末で年別メモが更新/);
assert.equal(memoEditor.memoLatest.value,'second synthetic note');assert.equal(calls.yearWrites,beforeConflict);
memoEditor.memoReview.handlers.click();memoEditor.memoButton.handlers.click();await memoEditor.pending;
assert.equal((await repo.year(id,2026)).memo,'my synthetic draft');assert.equal(calls.yearWrites,beforeConflict+1);
assert.equal(memoEditor.memoConflictPanel.hidden,true);assert.equal(memoEditor.memoLatest.value,'');
console.log('PASS: actual editor/Repository conflict after memo or document refresh, bonus removal, repeated memo review without automatic write');

// Extract the real worker body and run it with deterministic synthetic PDFs.
const main=read('src/main.ts');
const start=main.indexOf('    const originals = new Array<SavedPayrollRecord>(side.length);');
const end=main.indexOf('    const after=await loadRecordSummaries();',start);
assert.ok(start>0&&end>start,'bounded ZIP worker exists');
const source=strip('async function exportSide(side: Array<{id:number;fileName:string}>) {\n'+main.slice(start,end)+'\n return originals;\n}');
async function simulate(failId=0){
 let inFlight=0,max=0,completed=0;
 const side=Array.from({length:8},(_,i)=>({id:i+1,fileName:`mock${i+1}.pdf`}));
 const scope={
  sideZipStatus:{textContent:''},noticeScope:{},authorized:()=>true,appStatus:{show:()=>{}},exportMode:'calendar',exportYear:'2026',
  recordSignature:x=>String(x.id),getOriginalForBatchExport:async(id,sig)=>{
   assert.equal(sig,String(id));inFlight++;max=Math.max(max,inFlight);
   await new Promise(resolve=>setTimeout(resolve,(9-id%3)*2));inFlight--;
   if(id===failId)throw Error('synthetic PDF read failed');
   completed++;return {syntheticId:id};
  },
  Array,Math,Error,
 };
 runInNewContext(source+'\nthis.exportSide=exportSide;',scope);
 try{
  const originals=await scope.exportSide(side);
  return {originals,max,completed,error:null};
 }catch(error){return {originals:null,max,completed,error};}
}
const happy=await simulate();
assert.equal(happy.max,2,'must never exceed two parallel original downloads');
assert.equal(happy.completed,8);
assert.deepEqual(happy.originals.map(x=>x.pdf.syntheticId),[1,2,3,4,5,6,7,8],'result order is stable');
const failed=await simulate(3);
assert.equal(failed.originals,null,'failed download must not return a partial ZIP payload');
assert.match(String(failed.error),/synthetic PDF read failed/);
assert.ok(failed.max<=2);
assert.match(main,/const before=await loadRecordSummaries\(\)/);
assert.match(main,/const after=await loadRecordSummaries\(\)/);
console.log('PASS: side ZIP bounded concurrency, stable order, partial-failure suppression, final full verification gate');
