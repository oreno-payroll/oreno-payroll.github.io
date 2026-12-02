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
 async markUploadCheckpoint(){},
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
const api=runInNewContext(strip(read('src/yearEnd/model.ts'))+'\n'+strip(read('src/storage/fileNaming.ts'))+'\n'+strip(read('src/yearEnd/repository.ts'))+'\n({YearEndRepository,YearMemoConflictError,YearForecastConflictError,randomPersonId,randomDocumentId,emptyYear,calculateYear,forecastPreview,editorForecastPreview,isAutomaticSalaryMonth,isManualSalaryEstimate,sameForecastContext,bonusEstimatePreview,parseYen,documentAmountWarnings,normalizeDetectedName,inconsistentDetectedNames,validDate,yearEndVisiblePdfName,yearEndPdfName,yearEndUpdatedPdfName})',sandbox);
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
const documentApply=section('  const forecastSnapshot=forecastDirty?captureForecastInput():null;', "  appStatus.show('success',result.cleanupPending?");
const functions=section('function clearMemoConflict()', 'const yen=')+
 section('function markForecastDirty()', 'function clearDrafts()')+
 section('function renderYear()', '/** 支給日の暦年')+
 section('function forecastSelection()', 'function openBlobPdf(')+
 section(" memoInput.addEventListener('input'", " scope.on(window,'beforeunload'")+
 'function applyDocumentResult(result){const additions=[],updates=[],excluded=[];'+documentApply+'}';
const node=(value='')=>({value,hidden:false,disabled:false,textContent:'',dataset:{},handlers:{},querySelector(){return null;},addEventListener(name,fn){this.handlers[name]=fn;},setAttribute(){}});
function makeEditor(loaded){
 const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
 const memoInput=node(),memoButton=node(),memoState=node(),memoReview=node(),memoConflictPanel=node(),memoLatest=node(),commit=node();
 const makeElement=(tag)=>{const n={...node(),tag,children:[],validity:{badInput:false,valid:true},append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;},querySelector(tag){for(const child of this.children){if(child.tag===tag)return child;const nested=child.querySelector?.(tag);if(nested)return nested;}return null;},querySelectorAll(){return this.children;}};return n;};
 const bonusList=makeElement('div');
 const ctx={...api,repo,$,data:loaded,selected:id,activeYear:2026,forecastBaseline:null,forecastDirty:false,bonusDirty:false,memoDirty:false,memoKey:'',memoBaseline:'',memoConflict:null,
  memoInput,memoButton,memoState,memoReview,memoConflictPanel,memoLatest,bonusList,commit,el:makeElement,uploadIcon:()=>makeElement('svg'),yearMonth:(y,m)=>`${y}-${String(m).padStart(2,'0')}`,busy:false,saveRecoveryRequired:null,
  yearContent:node(),uploadContext:'',uploadAccordion:node(),forecastError:node(),bonusError:node(),zipDownload:node(),pendingDeletions:new Map(),methodChoices:{querySelector:()=>null},
  fields:[],estimateMonths:{querySelectorAll:()=>ctx.fields},selectedMethod:()=> 'manual',setLocalError(n,v=''){n.textContent=v;},renderTaxableBreakdown(){},updateForecastSaveState(){},updateDrafts(){},
  renderEstimateMonths(){ctx.fields=ctx.data.estimates.map(e=>({...node(String(e.amount)),dataset:{override:e.month,userEdited:'false'}}));ctx.updateForecastSaveState();},syncForecastAmounts(){},
  validateForecastEditor:()=>true,salaryUpdateRequested:()=>ctx.forecastDirty,displayDate:v=>v,yen:String,captureOperationAuthorization:()=>()=>ctx.authorized,authorized:true,
  action(_description,fn){ctx.pending=fn();},scope:{on(){}},window:{addEventListener(){}},people:[],fileQueue:[],savedEdits:new Map(),pendingGroupExpanded:false,activeDraft:null,activeSavedId:null,uiPdf:node(),showSkippedResult(){}};
 runInNewContext(strip(functions)+'\nObject.assign(globalThis,{renderYear,saveForecast,reviewForecastConflict,applyDocumentResult,markForecastDirty,markBonusDirty,clearMemoConflict,updateMemoControls});renderYear();',ctx);
 return ctx;
}
const estimate=(month,amount)=>({month,amount,method:'manual',references:[],updatedAt:timestamp});
const initial=()=>({...api.emptyYear(id,2026),estimates:[estimate('2026-11',250000),estimate('2026-12',250000)],bonusEstimates:[estimate('2026-12',100000)],memo:'initial synthetic note'});
const annualName=yearId+'.enc';
for(const refresh of ['memo','documents']){
 put(yearPath,annualName,initial());const editor=makeEditor(await repo.year(id,2026));
 const baseline=editor.forecastBaseline;
 editor.fields[1].value='260000';editor.fields[1].dataset.userEdited='true';editor.markForecastDirty();
 editor.bonusList.children[0].querySelector('input').value='120000';editor.markBonusDirty();
 // Other device updates both saved forecasts before the first device saves something else.
 const remote={...initial(),estimates:[estimate('2026-11',280000),estimate('2026-12',250000)],bonusEstimates:[estimate('2026-12',130000)]};
 put(yearPath,annualName,remote);
 if(refresh==='memo'){
  editor.memoInput.value='edited synthetic note';editor.memoInput.handlers.input();editor.memoButton.handlers.click();await editor.pending;
 }else editor.applyDocumentResult({data:await repo.year(id,2026),yearFiles:{'2026':yearId}});
 assert.equal(editor.forecastBaseline,baseline,'other save must retain the original forecast baseline');
 assert.equal(editor.fields[0].value,'250000');assert.equal(editor.fields[1].value,'260000');assert.equal(editor.bonusList.children[0].querySelector('input').value,'120000');
 const writes=calls.yearWrites;editor.saveForecast();await assert.rejects(editor.pending,/別の画面で見込みが変更/);
 assert.equal(calls.yearWrites,writes,'conflicting UI save must not write the annual file');
 const actual=await repo.year(id,2026);assert.equal(actual.estimates[0].amount,280000);assert.equal(actual.estimates[1].amount,250000);assert.equal(actual.bonusEstimates[0].amount,130000);
 assert.equal(editor.fields[1].value,'260000','rejected save preserves input');
 assert.equal(editor.$('yea-forecast-conflict').hidden,false);
 editor.reviewForecastConflict();await editor.pending;
 assert.equal(editor.$('yea-forecast-conflict').hidden,true);assert.equal(editor.fields[0].value,'280000');assert.equal(editor.fields[1].value,'260000');
 assert.equal(editor.bonusList.children[0].querySelector('input').value,'120000');
 editor.saveForecast();await editor.pending;
 const recovered=await repo.year(id,2026);assert.equal(recovered.estimates[0].amount,280000);assert.equal(recovered.estimates[1].amount,260000);assert.equal(recovered.bonusEstimates[0].amount,120000);

}
// Same-editor confirmed actual replaces November without rejecting the December draft.
put(yearPath,annualName,initial());
const ownEditor=makeEditor(await repo.year(id,2026)),ownBefore=ownEditor.data;
ownEditor.fields[1].value='260000';ownEditor.fields[1].dataset.userEdited='true';ownEditor.markForecastDirty();
const ownAfter={...ownBefore,estimates:ownBefore.estimates.filter(e=>e.month!=='2026-11')};
put(yearPath,annualName,ownAfter);
ownEditor.applyDocumentResult({data:ownAfter,forecastBefore:ownBefore,yearFiles:{'2026':yearId}});
assert.equal(ownEditor.forecastBaseline,ownAfter);assert.equal(ownEditor.fields[0].value,'260000');
ownEditor.saveForecast();await ownEditor.pending;
assert.equal((await repo.year(id,2026)).estimates[0].amount,260000);
// Bonus-only removal (including the cleared month/last month) survives a memo save.
put(yearPath,annualName,initial());const bonusEditor=makeEditor(await repo.year(id,2026));
bonusEditor.bonusList.replaceChildren();bonusEditor.markBonusDirty();
bonusEditor.memoInput.value='new note';bonusEditor.memoInput.handlers.input();bonusEditor.memoButton.handlers.click();await bonusEditor.pending;
assert.equal(bonusEditor.bonusList.children.length,0);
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

// PR-06: exercise real input, workspace rendering, memo/forecast save and
// document save handlers against the same real Repository and synthetic Graph.
class Field {
 constructor(value=''){this.value=value;this.dataset={};this.validity={badInput:false};this.children=[];this.handlers={};this.classList={toggle(){},add(){},remove(){}};}
 addEventListener(n,fn){this.handlers[n]=fn;}
 append(...children){this.children.push(...children);}
 replaceChildren(...children){this.children=children;}
 setAttribute(){} removeAttribute(){} querySelector(){return null;} querySelectorAll(){return [];}
}
const documentId=api.randomDocumentId();
const original={id:documentId,personId:id,kind:'salary',paymentDate:'2026-10-25',targetMonth:'2026-10',taxable:250000,gross:null,transportation:5000,nonTaxable:null,healthInsurance:null,pension:null,employmentInsurance:null,incomeTax:null,residentTax:null,detectedName:null,fileName:'synthetic.pdf',pdfSize:10,fileHash:'a'.repeat(64),confirmedAt:timestamp,updatedAt:timestamp,source:'pdf-reviewed',revision:1};
const seedDocuments=()=>({...initial(),documents:[original]});
function attachDocumentEditor(ctx){
 const dom=new Map(),$=id=>{if(!dom.has(id))dom.set(id,new Field());return dom.get(id);};
 const reviewFields=['kind','paymentDate','targetMonth','taxable','gross','transportation','nonTaxable','healthInsurance','pension','employmentInsurance','incomeTax','residentTax'];
 const fields=new Map(reviewFields.map(key=>{const f=new Field();f.dataset.field=key;return [key,f];}));
 const reviewForm=$('yea-review-form');reviewForm.querySelector=s=>fields.get(s.match(/data-field="([^"]+)"/)?.[1])??null;reviewForm.querySelectorAll=()=>[...fields.values()];
 const notices=[];
 Object.assign(ctx,{$,reviewFields,reviewForm,reviewValidation:$('yea-review-validation'),reviewConfirm:$('yea-review-confirm'),reviewConfirmation:$('yea-review-confirmation'),
  HTMLInputElement:Field,HTMLSelectElement:Field,amountConsent:{set(){},has(){return true;}},renderReviewConfirmation(){},yearEndReviewRows:()=>[],otherYearNames:[],activeSavedId:documentId,
  drafts:$('yea-drafts'),saveAll:$('yea-save-all'),saveRecheck:$('yea-save-recheck'),saveResult:$('yea-save-result'),saveRecovery:$('yea-save-recovery'),saveRecoveryStatus:$('yea-save-recovery-status'),
  savingDocuments:false,documentSaveError:'',recoveryNoticeTarget:undefined,formatBytes:String,uploadIcon:()=>new Field(),el:(tag,klass,label)=>Object.assign(new Field(),{tag,klass,textContent:label??''}),
  appStatus:{begin:()=>({}),show(){},clear(){}},recordNotification(){},noticeReason(){},say:m=>notices.push(m),showBusy(){},updateYearControls(){},updateDirectoryControls(){},
  setTimeout,clearTimeout,requestAnimationFrame:f=>setTimeout(f,0),structuredClone,resetSaveRecoveryStateAfterSuccess(){},Error});
 const handlers=section(" $<HTMLButtonElement>('yea-discard-edit').addEventListener", " $<HTMLButtonElement>('yea-clear-all').addEventListener")+section(" reviewForm.addEventListener('input'", " saveRecheck.addEventListener");
 runInNewContext(strip(section('const selectedQueueItem=', 'function planDocumentRecovery(')+section('function pendingEdits()', 'async function action(')+section('async function saveAllDocuments()', 'async function recoverDocuments()')+handlers)+'\nObject.assign(globalThis,{updateDrafts,saveAllDocuments,pendingEdits});updateDrafts();',ctx);
 return {ctx,dom,fields,edit(key,value){const f=fields.get(key);f.value=value;reviewForm.handlers.input({target:f});},discard(){ $('yea-discard-edit').handlers.click();}};
}
for(const refresh of ['memo','forecast']){
 put(yearPath,annualName,seedDocuments());const editor=makeEditor(await repo.year(id,2026)),workspace=attachDocumentEditor(editor);
 workspace.edit('transportation','8000');const draft=editor.savedEdits.get(documentId);assert.equal(draft.expectedRevision,1);assert.equal(draft.baseline.transportation,5000);assert.equal(draft.draft.transportation,8000);
 // Another device saves the same statement while the first device edits it.
 const latest={...seedDocuments(),documents:[{...original,taxable:280000,revision:2}]};put(yearPath,annualName,latest);
 if(refresh==='memo'){editor.memoInput.value='updated synthetic memo';editor.memoInput.handlers.input();editor.memoButton.handlers.click();await editor.pending;}
 else {editor.bonusList.children[0].querySelector('input').value='120000';editor.markBonusDirty();editor.saveForecast();await editor.pending;}
 assert.equal(editor.data.documents[0].revision,2);assert.equal(editor.savedEdits.get(documentId),draft);assert.equal(draft.expectedRevision,1);
 assert.equal(workspace.fields.get('taxable').value,'250000');assert.equal(workspace.fields.get('transportation').value,'8000');assert.equal(editor.saveAll.disabled,true);
 const writes=calls.yearWrites;await editor.saveAllDocuments();assert.equal(calls.yearWrites,writes);assert.equal((await repo.year(id,2026)).documents[0].taxable,280000);
 workspace.discard();assert.equal(editor.savedEdits.size,0);assert.equal(workspace.fields.get('taxable').value,'280000');
 workspace.edit('transportation','9000');assert.equal(editor.savedEdits.get(documentId).expectedRevision,2);await editor.saveAllDocuments();
 assert.equal((await repo.year(id,2026)).documents[0].transportation,9000);assert.equal((await repo.year(id,2026)).documents[0].taxable,280000);
}
// No refresh: Repository must receive the original revision and reject the write.
put(yearPath,annualName,seedDocuments());{
 const editor=makeEditor(await repo.year(id,2026)),workspace=attachDocumentEditor(editor);workspace.edit('transportation','8000');
 put(yearPath,annualName,{...seedDocuments(),documents:[{...original,taxable:280000,revision:2}]});const writes=calls.yearWrites;
 await editor.saveAllDocuments();assert.equal(calls.yearWrites,writes);assert.match(editor.documentSaveError,/他の画面で明細が更新/);assert.equal(editor.savedEdits.get(documentId).expectedRevision,1);
}
// Remote deletion: selected draft remains visible and dirty, even when unrelated
// new records are staged. It cannot be saved or silently removed by batch save.
put(yearPath,annualName,seedDocuments());{
 const editor=makeEditor(await repo.year(id,2026)),workspace=attachDocumentEditor(editor);workspace.edit('transportation','8000');
 put(yearPath,annualName,initial());editor.memoInput.value='memo after deletion';editor.memoInput.handlers.input();editor.memoButton.handlers.click();await editor.pending;
 assert.equal(editor.savedEdits.size,1);assert.equal(editor.pendingEdits(),true);assert.equal(editor.activeSavedId,documentId);
 assert.equal(workspace.dom.get('yea-review-content').hidden,false);assert.equal(workspace.fields.get('transportation').value,'8000');assert.equal(workspace.fields.get('transportation').disabled,true);
 assert.equal(workspace.dom.get('yea-discard-edit').hidden,false);assert.equal(editor.saveAll.disabled,true);assert.match(workspace.dom.get('yea-upload-progress').textContent,/削除/);
 editor.fileQueue.push({id:99,status:'ready',draft:{...original,paymentDate:'2026-09-25',targetMonth:'2026-09'},file:{name:'synthetic-next.pdf',size:12},hash:'b'.repeat(64),fieldErrors:new Set(),personId:id,year:2026});editor.updateDrafts();assert.equal(editor.saveAll.disabled,true);
 const writes=calls.yearWrites;editor.saveAll.disabled=false;await editor.saveAllDocuments();assert.equal(calls.yearWrites,writes);assert.equal(editor.savedEdits.size,1);assert.equal(editor.fileQueue.length,1);
 editor.fileQueue=[];workspace.discard();assert.equal(editor.savedEdits.size,0);assert.equal(editor.pendingEdits(),false);assert.equal(workspace.dom.get('yea-review-content').hidden,true);
}
// Returning to the original value is not a pending edit and must not pin a
// stale revision on a subsequent refresh.
put(yearPath,annualName,seedDocuments());{
 const editor=makeEditor(await repo.year(id,2026)),workspace=attachDocumentEditor(editor);workspace.edit('transportation','8000');workspace.edit('transportation','5000');assert.equal(editor.savedEdits.size,0);assert.equal(editor.pendingEdits(),false);
}
console.log('PASS PR-06: real input and Repository across memo/forecast save, stale write rejection, remote deletion retained until explicit discard, clean re-edit');

// Extract the real worker body and run it with deterministic synthetic PDFs.
const main=read('src/main.ts');
const start=main.indexOf('    const originals = new Array<SavedPayrollRecord>(side.length);');
const end=main.indexOf('    const archive = await createSidePdfZip(originals);',start);
assert.ok(start>0&&end>start,'bounded ZIP worker exists');
const source=strip('async function exportSide(side: Array<{id:number;fileName:string}>) {\n'+main.slice(start,end)+'\n return originals;\n}');
async function simulate(failId=0){
 let inFlight=0,max=0,completed=0;
 const side=Array.from({length:8},(_,i)=>({id:i+1,fileName:`mock${i+1}.pdf`}));
 const scope={
  sideZipStatus:{textContent:''},noticeScope:{},authorized:()=>true,exportCurrent:()=>true,appStatus:{show:()=>{}},exportMode:'calendar',exportYear:'2026',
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
assert.doesNotMatch(main.slice(start,end),/loadRecordSummaries\(/);
assert.match(main,/const archive = await createSidePdfZip\(originals\);\s*if\(!exportCurrent\(\)\)/);
console.log('PASS: side ZIP bounded concurrency, stable order, partial-failure suppression, final authorization gate');

// P-02/P-06/P-09: exact version reuse in a live locked context. The mock
// readIfChanged has the same contract as Graph (undefined=exact version).
{
 const r=new api.YearEndRepository(),normalRead=graph.read,normalWrite=graph.write;
 const observations=[];
 graph.readIfChanged=async(path,name,limit,proof)=>{
  const item=data.get(k(path,name));
  observations.push({name,path:path.join('/'),same:!!item&&item.id===proof.id&&item.etag===proof.etag&&item.size===proof.size});
  if(!item)return null;
  if(item.id===proof.id&&item.etag===proof.etag&&item.size===proof.size&&item.size>0&&item.size<=limit)return undefined;
  return normalRead(path,name);
 };
 const reads=()=>calls.yearReads;
 const writes=()=>calls.yearWrites;
 put(yearPath,annualName,{...api.emptyYear(id,2026),memo:'warm'});
 await r.year(id,2026);
 let before=reads();
 assert.equal((await r.saveYearMemo(id,2026,'changed','warm')).memo,'changed');
 assert.equal(reads()-before,1,'only authenticated post-write readback remains');
 assert.ok(observations.some(o=>o.name===annualName&&o.same));
 const forecastBase=await r.year(id,2026);before=reads();
 const forecast=await r.replaceIncomeForecasts(id,2026,'manual',[],{},forecastBase.estimates,forecastBase.noPaymentMonths,[],forecastBase.bonusEstimates,{month:'2026-12',amount:12345},false);
 assert.equal(forecast.bonusEstimates[0].amount,12345);assert.equal(forecast.memo,'changed');assert.equal(reads()-before,1,'warm forecast retains authenticated post-write readback');
 // The proof is an independent clone; an intervening ETag must reload the body.
 await r.year(id,2026);put(yearPath,annualName,{...api.emptyYear(id,2026),memo:'external'});
 before=reads();let beforeWrites=writes();
 await assert.rejects(r.saveYearMemo(id,2026,'stale','changed'),/別の端末/);
 assert.equal(reads()-before,1);assert.equal(writes(),beforeWrites);
 await r.year(id,2026);data.delete(k(yearPath,annualName));
 await assert.rejects(r.saveYearMemo(id,2026,'missing','external'),/年度ファイルが見つかりません/);
 assert.equal(writes(),beforeWrites);
 put(yearPath,annualName,api.emptyYear(id,2026));
 // Initial year retains creation/readback, reference registration, fresh
 // profile and conditional update. Only the proven blank body is not re-read.
 before=reads();beforeWrites=writes();
 const created=await r.saveYearMemo(id,2027,'first','');
 assert.equal(created.memo,'first');assert.equal(reads()-before,2);assert.equal(writes()-beforeWrites,2);
 const createdName=JSON.parse(data.get(k(profilePath,'profile.enc')).text).yearFiles['2027']+'.enc';
 assert.ok(observations.some(o=>o.name===createdName&&o.same));
 assert.equal(JSON.parse(data.get(k(yearPath,createdName)).text).memo,'first');
 // Remapping after the profile write must never publish into the stale year.
 graph.write=async(path,name,text,prior,...args)=>{
  await normalWrite(path,name,text,prior,...args);
  if(name==='profile.enc'){
   const profile=JSON.parse(text);
   if(profile.yearFiles['2028']){profile.yearFiles['2028']=api.randomDocumentId();put(path,name,profile);}
  }
 };
 beforeWrites=writes();
 await assert.rejects(r.saveYearMemo(id,2028,'do not publish',''),/年度の登録確認|参照先/);
 assert.equal(writes()-beforeWrites,1,'only blank year creation, no final memo');
 graph.write=normalWrite;
 // Other-year duplicate comparison can reuse a decrypted body, but only
 // after the lock-time live probe. An altered ETag must fetch the new body.
 const foreignYear=2025,foreignName=api.randomDocumentId()+'.enc',foreignId=foreignName.slice(0,-4);
 const profile=JSON.parse(data.get(k(profilePath,'profile.enc')).text);profile.yearFiles[String(foreignYear)]=foreignId;delete profile.yearFiles['2028'];put(profilePath,'profile.enc',profile);
 const file=Object.assign(new Blob(['%PDF-1.7 synthetic cross-year'],{type:'application/pdf'}),{name:'synthetic.pdf'});
 const hash=Buffer.from(await webcrypto.subtle.digest('SHA-256',await file.arrayBuffer())).toString('hex');
 const draft={...original,paymentDate:'2026-12-25',targetMonth:'2026-12',detectedName:'合成氏名',warnings:[]};
 const foreign={...original,id:api.randomDocumentId(),paymentDate:'2025-12-25',targetMonth:'2025-12',fileHash:hash,pdfSize:file.size,detectedName:'合成氏名'};
 put(yearPath,foreignName,{...api.emptyYear(id,2025),documents:[foreign]});
 await r.otherYearDetectedNames(id,2026);
 observations.length=0;beforeWrites=writes();
 await assert.rejects(r.saveDocumentsBatch(id,2026,[],[{file,draft}]),/別年度に登録済み/);
 assert.ok(observations.some(o=>o.name===foreignName&&o.same));assert.equal(writes(),beforeWrites);
 put(yearPath,foreignName,{...api.emptyYear(id,2025),documents:[{...foreign,revision:2}]});
 observations.length=0;
 await assert.rejects(r.saveDocumentsBatch(id,2026,[],[{file,draft}]),/別年度に登録済み/);
 assert.ok(observations.some(o=>o.name===foreignName&&!o.same));assert.equal(writes(),beforeWrites);
 data.delete(k(yearPath,foreignName));
 await assert.rejects(r.saveDocumentsBatch(id,2026,[],[{file,draft}]),/別年度ファイルが見つかりません/);
 assert.equal(writes(),beforeWrites);
 delete graph.readIfChanged;
 console.log('PASS P02/P06/P09: live version reuse, one warm memo body read, initial year readback retained, stale/missing/changed version and cross-year duplicate refusal');
}
