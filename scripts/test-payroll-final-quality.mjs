import {noticeReason} from '../src/ui/notificationHistory.ts';
/** Final quality regression: actual state transitions and read-only Graph requests. Synthetic only. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {PayrollGraph} from '../src/cloud/graph.ts';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const section=(s,a,b)=>{const start=s.indexOf(a),end=s.indexOf(b,start+1);assert.ok(start>=0&&end>start,a);return s.slice(start,end);};
const execute=(source,ctx,exportCode)=>runInNewContext(stripTypeScriptTypes(source,{mode:'strip'})+'\n'+exportCode,ctx);
const year=read('src/year-end-assist.ts');
const node=()=>({hidden:true,disabled:false,textContent:'',dataset:{},value:'',setAttribute(k,v){this[k]=v;},querySelector(){return null;}});
// H02: failed year acquisition must keep inputs locked until a successful retry.
{
 const nodes=new Map();const $=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
 const memoInput=node(),memoButton=node(),uiPdf=node(),yearSelect=node(),backDirectory=node(),yearRetry=node(),yearError=node(),radio=node();
 let fail=true,rendered=0,nameReads=0,nameFailure=false;
 const profile={id:"fixture",displayName:"synthetic",alias:"",yearFiles:{}};
 const ctx={scope:{syncNavigation(){}},screenActive:()=>true,noticeReason,$ ,memoInput,memoButton,memoConflict:null,memoReview:node(),memoState:node(),uiPdf,yearSelect,backDirectory,yearRetry,yearError,methodChoices:{querySelectorAll:()=>[radio]},busy:false,data:null,memoDirty:false,saveRecoveryRequired:null,selected:'fixture',activeYear:2026,forecastDirty:false,bonusDirty:false,fileQueue:[],uploadAccordion:{},otherYearNames:[],loadOtherYearNames:undefined,yearContent:node(),
  person:()=>profile,captureOperationAuthorization:()=>()=>true,displayPerson:p=>p.displayName,currentName:node(),renderYearOptions(){},
  showYearPlaceholders(){yearError.hidden=true;yearRetry.hidden=true;},renderYear(){rendered++;},updateDrafts(){},say(){},
  repo:{async yearWithOtherYearNames(){if(fail)throw new Error('synthetic failure');return {data:{memo:'fixture',documents:[]},profile:{...profile},otherYearNames:async()=>{nameReads++;if(nameFailure)throw Error('synthetic name read failure');return ['合成氏名'];}};}}};
 execute(section(year,'function updateMemoControls()','function showMemoConflict(')+section(year,'function updateYearControls()','const reviewForm=')+section(year,'async function loadYear()','function renderYear()')+section(year,'async function compareQueuedNames()','function namesInWorkspace()'),ctx,'globalThis.load=loadYear;globalThis.sync=updateYearControls;globalThis.retryNames=compareQueuedNames;');
 await assert.rejects(ctx.load(),/synthetic failure/);
 assert.equal(ctx.data,null);assert.equal(rendered,0);assert.equal(ctx.yearContent.dataset.loading,'false');assert.equal(yearRetry.hidden,false);assert.equal(yearRetry.disabled,false);assert.equal(yearError.hidden,false);
 for(const el of [memoInput,memoButton,uiPdf,radio,$('yea-mobile-file-picker')])assert.equal(el.disabled,true);
 assert.equal($('yea-pdf-dropzone').tabIndex,-1);
 fail=false;await ctx.load();assert.equal(rendered,1);assert.equal(nameReads,0);assert.equal(typeof ctx.loadOtherYearNames,'function');assert.equal(yearRetry.hidden,true);assert.equal(yearError.hidden,true);
 for(const el of [memoInput,uiPdf,radio,$('yea-mobile-file-picker')])assert.equal(el.disabled,false);
 assert.equal(memoButton.disabled,true);ctx.memoDirty=true;ctx.sync();assert.equal(memoButton.disabled,false);
 ctx.busy=true;ctx.sync();for(const el of [memoInput,memoButton,uiPdf,radio,yearSelect,backDirectory,yearRetry])assert.equal(el.disabled,true);
 // A failed name comparison is not a failed annual load. Keep the actual draft.
 ctx.busy=false;const queued={status:'ready',file:{},draft:{taxable:123}};ctx.fileQueue.push(queued);nameFailure=true;
 await ctx.load();assert.equal(ctx.data.memo,'fixture');assert.equal(ctx.fileQueue[0],queued);assert.equal(queued.nameCheckPending,true);
 assert.equal(yearRetry.hidden,false);assert.equal(uiPdf.disabled,false);
 const displayed=ctx.data;const renderedBefore=rendered;nameFailure=false;await ctx.retryNames();
 assert.equal(ctx.data,displayed);assert.equal(rendered,renderedBefore);assert.equal(ctx.fileQueue[0],queued);assert.equal(queued.nameCheckPending,false);assert.equal(yearRetry.hidden,true);
 console.log('PASS P06: name-only failure preserves the annual view and retry does not reload the PDF or year');
}
// Changing only the selected payment year retains the exact PDF and draft, not a new parse.
{
 const file={},draft={paymentDate:'2025-12-25',taxable:123};const q={file,draft,personId:'fixture',year:2026,status:'ready'};
 const ctx={selected:'fixture',activeYear:2026,yearSelect:{value:'2025'},fileQueue:[q],savedEdits:new Map(),pendingDeletions:new Map(),forecastDirty:false,bonusDirty:false,memoDirty:false,saveRecoveryRequired:null,busy:false,activeSavedId:'old',data:{},validYear:y=>y>=1990&&y<=2120,validDate:d=>/^\d{4}-\d{2}-\d{2}$/.test(d),captureDetailConsent:()=>()=>true,checkDetailExit:async()=>false,resetSaveRecovery(){},clearMemo(){},clearDrafts(){throw Error('must retain');},resetForecastForm(){},resetBonusForm(){},loadYear(){},action(){ctx.loads++;},loads:0};
 execute(section(year,'function canKeepQueuedPdfs(','const displayPerson='),ctx,'globalThis.keep=canKeepQueuedPdfs;globalThis.change=changeActiveYear;');
 assert.equal(ctx.keep(2025),true);assert.equal(ctx.keep(2024),false);
 for(const flag of ['forecastDirty','bonusDirty','memoDirty','saveRecoveryRequired']){ctx[flag]=true;assert.equal(ctx.keep(2025),false);ctx[flag]=false;}
 ctx.savedEdits.set('old',{});assert.equal(ctx.keep(2025),false);ctx.savedEdits.clear();ctx.pendingDeletions.set('old',1);assert.equal(ctx.keep(2025),false);ctx.pendingDeletions.clear();
 ctx.fileQueue.push({...q,draft:{paymentDate:'2024-12-25'}});assert.equal(ctx.keep(2025),false);await ctx.change();assert.equal(ctx.activeYear,2026);assert.equal(ctx.loads,0);ctx.fileQueue.pop();
 ctx.yearSelect.value='2025';await ctx.change();assert.equal(ctx.activeYear,2025);assert.equal(q.year,2025);assert.equal(q.file,file);assert.equal(q.draft,draft);assert.equal(ctx.loads,1);
}
// M02: preserve the previously verified list on a failed refresh; do not confuse empty and unavailable.
{
 const empty=node(),freshness=node(),old=[{id:'first'}],next=[{id:'second'}];let result=null,renderCount=0;
 const ctx={screenActive:()=>true,noticeReason,$:()=>empty,people:[],peopleLoaded:false,peopleStale:false,peopleFreshness:freshness,personList:{childElementCount:0},renderPeople(){renderCount++;},repo:{async people(_read,force,progress){progress(0,1);if(!result)throw new Error('synthetic unavailable');progress(1,1);return result;}}};
 execute(section(year,'async function loadPeople(','function showYearPlaceholders()'),ctx,'globalThis.load=loadPeople;');
 await assert.rejects(ctx.load(),/synthetic unavailable/);assert.equal(ctx.peopleLoaded,false);assert.equal(ctx.peopleStale,true);assert.equal(freshness.hidden,false);assert.equal(renderCount,0);
 result=old;await ctx.load(true);assert.equal(ctx.people,old);assert.equal(ctx.peopleLoaded,true);assert.equal(ctx.peopleStale,false);assert.equal(freshness.hidden,true);
 result=null;await assert.rejects(ctx.load(true),/synthetic unavailable/);assert.equal(ctx.people,old);assert.equal(ctx.peopleStale,true);assert.equal(freshness.hidden,false);assert.match(freshness.textContent,/以前の一覧/);assert.equal(renderCount,1);
 result=next;await ctx.load(true);assert.equal(ctx.people,next);assert.equal(ctx.peopleStale,false);assert.equal(freshness.hidden,true);assert.equal(renderCount,2);
 ctx.peopleLoaded=false;ctx.people=[];const priorRenders=renderCount;
 ctx.repo.people=async()=>old;
 await ctx.load();assert.equal(ctx.people,old);assert.equal(ctx.peopleLoaded,true);assert.equal(ctx.peopleStale,false);assert.equal(renderCount,priorRenders+1,'authenticated memory is the final display, not a stale preview');
 ctx.peopleLoaded=false;ctx.people=[];ctx.repo.people=async()=>{throw Error('fixture root verification failed');};
 await assert.rejects(ctx.load(),/root verification failed/);assert.equal(ctx.people.length,0);assert.equal(ctx.peopleLoaded,false);assert.equal(ctx.peopleStale,true);
}
// M03: run the actual directory fetch and the relevant controls from updateSaveState.
{
 const upload=read('src/upload.ts'),employerLoad=node(),employerInput=node(),employerStatus=node();const prior=[{id:'fixture',role:'main'}];let fail=true;
 const ctx={scope:{active:true,syncNavigation(){}},noticeReason,employerLoading:false,employerLoadFailed:false,employerRefreshRequested:false,appStatus:{clear(){}},recordNotification(){},employerDirectory:prior,employerLoad,employerInput,employerStatus,entries:[{form:{job:'main'},employerId:'fixture'}],selectedEntry:()=>ctx.entries[0],saving:false,uploadSaveRecoveryChecking:false,selectedId:null,duplicated:()=>new Set(),reviewForm:{querySelectorAll:()=>[]},captureOperationAuthorization:()=>()=>true,defaultEmployer(){},setReviewed(){},render(){},notice(){},cloudVault:async()=>({captureUploadDisplay:()=>({records:[],complete:true,current:()=>true}),isUnlocked:()=>true,loadDisplayYears:async()=>{if(fail)throw new Error('fixture');return {directory:prior,records:[]};},readEmployerDirectory:async()=>{if(fail)throw new Error('fixture');return prior;}}),duplicateBaseline:{complete:true,current:()=>true,authorized:()=>true,records:[]},mutationEpoch:()=>'fixture',sharedNavigationEpoch:()=>'fixture',employerObservedEpoch:'fixture',recoveryUpload:()=>false,duplicateBaselineCurrent:()=>Boolean(ctx.duplicateBaseline)};
 const controls=section(upload,'function updateSaveState(): void {','  updateFilePickerState();')+'\n}';
 execute(section(upload,'async function loadUploadDisplay(','function defaultEmployer(')+section(upload,'async function refreshEmployerChoices(','const readResult =')+controls,ctx,'globalThis.load=refreshEmployerChoices;globalThis.sync=updateSaveState;');
 let attempts=0;const waits=[];
 ctx.setTimeout=(resolve,ms)=>{waits.push(ms);resolve();};
 ctx.sync();assert.equal(employerLoad.hidden,true);ctx.employerRefreshRequested=true;ctx.sync();assert.equal(employerLoad.hidden,false);assert.equal(employerLoad.textContent,'勤務先一覧を更新');
 assert.equal(await ctx.load(),false);assert.equal(ctx.employerDirectory,prior);assert.equal(employerLoad.hidden,false);assert.equal(employerLoad.disabled,false);assert.equal(employerLoad.textContent,'再読み込み');
 assert.deepEqual(waits,[250,900]);
 fail=false;assert.equal(await ctx.load(),true);assert.equal(employerLoad.hidden,true);assert.equal(employerStatus.textContent,'');
 waits.length=0;
 ctx.employerDirectory=undefined;ctx.tryResumeCloudVault=async()=>{attempts++;return undefined;};assert.equal(await ctx.load(false),false);assert.equal(employerLoad.hidden,false);assert.equal(employerLoad.textContent,'保管庫を開く');assert.equal(ctx.employerLoading,false);
 assert.equal(attempts,3);assert.deepEqual(waits,[250,900]);
}
// Settings: directory-only reads and explicit organization inventory, with independent failure recovery.
{
 const backup=read('src/backup.ts'),employerDirectoryLoad=node(),employerDirectoryStatus=node();
 let silent=0,prompt=0,reads=0,refreshes=0,authorized=true,fail=false,failInventory=false,changed=false,available=true,selectedOperation,result;
 const list=[{id:'fixture',role:'main'}];const records=[{id:1}];
 const vault={async readEmployerDirectory(){reads++;if(fail)throw new Error('fixture');return changed?[]:list;},async refresh(options){refreshes++;if(failInventory)throw new Error('fixture inventory');options.onEmployerDirectory(list);return records;}};
 const bulkDialog={open:false,showModal(){this.open=true;}},bulkTarget={value:'',focus(){}};
 const ctx={scope:{active:true},directoryReading:false,noticeReason,busy:false,employers:undefined,legacyDirectory:[],bulkRecords:[],bulkInventoryLoaded:false,bulkAuthorized:undefined,currentOperation:null,operationResult:null,operationCancelled:false,selectSettingsOperation(code){selectedOperation=code;ctx.operationCancelled=false;result=undefined;},employerDirectoryLoad,employerDirectoryStatus,setEmployerLoadLabel(label){employerDirectoryLoad.textContent=label;},
 captureOperationAuthorization:()=>()=>authorized,renderEmployerDirectory(){},updateButtons(){},finishOperation(status,message,reason){result={status,message,reason};},legacyEmployers:()=>[],employerDirectorySignature:JSON.stringify,
 tryResumeCloudVault:async()=>{silent++;return available?vault:undefined;},cloudVault:async()=>{prompt++;return vault;},
 bulkPanel:{hidden:false},bulkDialog,bulkTarget,bulkSelected:new Set(),bulkStatus:node(),renderBulkList(){}};
 execute(section(backup,'async function readEmployerSnapshot(','employerDirectoryLoad.addEventListener')+section(backup,'async function openBulkInventory(','bulkOpen.addEventListener'),ctx,'globalThis.load=loadEmployerDirectory;globalThis.organize=openBulkInventory;');
 available=false;await ctx.load(false);assert.equal(silent,1);assert.equal(prompt,0);assert.equal(reads,0);assert.equal(ctx.busy,false);assert.equal(employerDirectoryLoad.textContent,'保管庫を開く');assert.equal(ctx.operationCancelled,true);
 available=true;const pending=ctx.load(false);await ctx.load(false);await pending;assert.equal(silent,2);assert.equal(prompt,0);assert.equal(reads,1);assert.equal(refreshes,0);assert.equal(ctx.employers,list);assert.equal(ctx.bulkInventoryLoaded,false);assert.equal(employerDirectoryLoad.textContent,'最新データを確認');
 // A failed annual read must not erase a separately verified directory or claim zero records.
 failInventory=true;await ctx.organize();assert.equal(selectedOperation,'employer-inventory-load');assert.equal(result.status,'error');assert.equal(ctx.employers,list);assert.equal(ctx.bulkInventoryLoaded,false);assert.equal(bulkDialog.open,false);assert.equal(ctx.busy,false);
 failInventory=false;changed=true;await ctx.organize();assert.equal(result.status,'error');assert.equal(ctx.bulkInventoryLoaded,false);assert.equal(bulkDialog.open,false);
 changed=false;await ctx.organize();assert.equal(ctx.bulkRecords,records);assert.equal(ctx.bulkInventoryLoaded,true);assert.equal(bulkDialog.open,true);assert.equal(refreshes,3);
 bulkDialog.open=false;const beforeRefresh=refreshes;await ctx.organize();assert.equal(refreshes,beforeRefresh);assert.equal(bulkDialog.open,true);
 fail=true;await ctx.load(false);assert.equal(selectedOperation,'employer-directory-load');assert.equal(ctx.operationCancelled,false);assert.equal(result.status,'error');assert.match(result.message,/通知履歴/);assert.equal(ctx.employers,undefined);assert.equal(ctx.busy,false);assert.equal(employerDirectoryLoad.textContent,'再読み込み');
 fail=false;await ctx.load(true);assert.equal(ctx.employers,list);assert.equal(ctx.bulkInventoryLoaded,false);
 const before=reads;const stale=ctx.load(false);authorized=false;await stale;assert.equal(reads,before);assert.equal(ctx.employers,undefined);assert.equal(ctx.bulkAuthorized,undefined);assert.equal(ctx.busy,false);
}
// Bulk assignment: preserve visible failure information and never replay a stale selection.
{
 const backup=read('src/backup.ts');let handler,mode='preview',result,authorized=true,readFails=false,reads=0,writes=0;
 const record={id:1},entry={id:'fixture'},bulkStatus=node(),employerDirectoryStatus=node(),employerDirectoryLoad=node();
 const vault={async refresh(options){reads++;if(readFails)throw new Error('fixture');options.onEmployerDirectory([entry]);return [{...record,employerId:entry.id}];},async readEmployerDirectory(){return [entry];}};
 class Partial extends Error{}
 const bulkDialog={open:true,close(){this.open=false;},showModal(){this.open=true;}};
 const ctx={noticeReason,Error,busy:false,bulkDialog,bulkRestoreFocus:false,selectSettingsOperation(){},setEmployerLoadLabel(label){employerDirectoryLoad.textContent=label;},employers:[entry],legacyDirectory:[],bulkRecords:[record],bulkInventoryLoaded:true,bulkAuthorized:()=>authorized,bulkSelected:new Set([1]),bulkTarget:{value:'fixture'},bulkStatus,employerDirectoryStatus,employerDirectoryLoad,tryResumeCloudVault:async()=>vault,bulkSave:{disabled:false,addEventListener(_type,fn){handler=fn;}},bulkCandidates:()=>[record],recordSignature:()=> 'fixture',employerDirectorySignature:JSON.stringify,employerDisplayName:()=> 'Fixture',updateButtons(){},cancelOperation(){},approveSettings:async()=>true,inspectEmployerAssignment:async()=>{if(mode==='preview')throw new Error('同じ期間の明細が重複');return {count:1,signature:'plan'};},assignEmployers:async()=>{writes++;if(mode==='success')return [{...record,employerId:entry.id}];throw new Partial('勤務先設定は一部確定した可能性があります。');},legacyEmployers:()=>[],renderEmployerDirectory(){bulkDialog.close();bulkStatus.textContent='';ctx.bulkSelected.clear();ctx.bulkTarget.value='';},renderBulkList(){},finishOperation(status){result=status;},PayrollPartialSuccessError:Partial};
 execute(section(backup,'async function readEmployerSnapshot(','async function loadEmployerDirectory(')+section(backup,"bulkSave.addEventListener('click'",'// Activate navigation'),ctx,'');
 await handler();assert.match(bulkStatus.textContent,/重複/);assert.equal(result,'error');assert.equal(ctx.bulkSelected.size,1);assert.equal(ctx.busy,false);
 mode='success';await handler();assert.equal(result,'success');assert.equal(ctx.employers[0],entry);assert.equal(ctx.bulkRecords[0].employerId,entry.id);assert.equal(ctx.bulkSelected.size,0);assert.equal(ctx.bulkTarget.value,'');assert.equal(bulkDialog.open,false);assert.equal(ctx.busy,false);
 ctx.bulkRecords=[record];ctx.bulkSelected.add(1);ctx.bulkTarget.value=entry.id;bulkDialog.showModal();mode='write';await handler();assert.match(employerDirectoryStatus.textContent,/一部確定/);assert.equal(ctx.employers[0],entry);assert.equal(ctx.bulkRecords[0].employerId,entry.id);assert.equal(ctx.bulkSelected.size,0);assert.match(employerDirectoryStatus.textContent,/最新の一覧を反映/);assert.equal(result,'partial');assert.equal(ctx.busy,false);assert.equal(reads,1);assert.equal(writes,2);
 ctx.bulkRecords=[record];ctx.bulkSelected.add(1);ctx.bulkTarget.value=entry.id;bulkDialog.showModal();readFails=true;await handler();assert.equal(ctx.employers,undefined);assert.match(employerDirectoryStatus.textContent,/勤務先一覧を更新/);assert.equal(ctx.bulkAuthorized,undefined);assert.equal(ctx.busy,false);assert.equal(writes,3);
}

// M04: exercise the actual ZIP handler, retaining original signature checks and one notification channel.
{
 const main=read('src/main.ts');let handler,failed=false,downloads=0,valid=true,lockDuringZip=false;const notices=[];const rec={id:1,form:{job:'side'}};
 const ctx={noticeReason,sideZipButton:{addEventListener(_name,fn){handler=fn;}},exportingSideZip:false,dashboardLoading:false,dashboardStale:false,deletionBusy:()=>false,yearSelect:{value:'2026'},periodMode:'fiscal',selectedPeriodRecords:()=>[rec],updateDeletionControls(){},updatePeriodControls(){},scope:{active:true},captureOperationAuthorization:()=>()=>valid,capturePdfHandoffAuthorization:()=>()=>valid,mutationEpoch:()=> 'fixture',appStatus:{begin:()=>({}),show:(kind,m)=>notices.push([kind,m])},loadRecordSummaries:async()=>{throw Error('unexpected full inventory');},recordSignature:r=>String(r.id),getOriginalForBatchExport:async()=>{if(failed)throw new Error('fixture');return new Blob(['fixture']);},createSidePdfZip:async()=>{if(lockDuringZip)valid=false;return new Blob(['fixture']);},URL:{createObjectURL:()=> 'blob:fixture',revokeObjectURL(){}},document:{createElement:()=>({click(){downloads++;},remove(){}}),body:{append(){}}},setTimeout(){}};
 execute(section(main,"sideZipButton.addEventListener('click'",'function updateYearOptions()'),ctx,'');
 await handler();assert.equal(downloads,1);assert.equal(notices.filter(x=>x[0]==='success').length,1);assert.equal(notices.filter(x=>x[0]==='error').length,0);
 failed=true;notices.length=0;await handler();assert.equal(downloads,1);assert.equal(notices.filter(x=>x[0]==='success').length,0);assert.equal(notices.filter(x=>x[0]==='error').length,1);
 failed=false;lockDuringZip=true;notices.length=0;await handler();assert.equal(downloads,1,'lock after ZIP creation must suppress download');assert.equal(notices.filter(x=>x[0]==='success').length,0);
 assert.equal(ctx.exportingSideZip,false);assert.doesNotMatch(read('public/index.html'),/id="side-zip-status"/);
}
// M05: actual Graph client, shared parent lookup, per-profile cache, strict path and auth checks.
{
 const a='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',b='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 const signed='https://my.microsoftpersonalcontent.com/fixture';const content='ciphertext-fixture';const requests=[];let failId='',authorized=true,notModified=false,oversize=false;
 const graph=new PayrollGraph('fixture',async(url,init={})=>{
  assert.equal(init.method??'GET','GET');requests.push(url);
  if(url===signed){assert.equal(new Headers(init.headers).has('authorization'),false);return new Response(content,{headers:{'Content-Type':'application/octet-stream'}});}
  const path=new URL(url).pathname;
  if(path.endsWith('/special/approot'))return Response.json({id:'root'});
  if(path.endsWith('/items/root:/persons'))return Response.json({id:'persons',folder:{}});
  const id=[a,b].find(x=>path.endsWith(`/items/persons:/${x}/profile.enc`)||path.endsWith(`/items/persons:/${x}/years/${b}.enc`));assert.ok(id,`unexpected path ${path}`);
  if(id===failId)return new Response('',{status:404});
  if(notModified&&new Headers(init.headers).get('if-none-match')===`tag-${id}`)return new Response(null,{status:304});
  return Response.json({id,eTag:`tag-${id}`,size:oversize?9999:content.length,'@microsoft.graph.downloadUrl':signed});
 },()=>{},undefined,()=>{if(!authorized)throw new Error('fixture authorization revoked');}, false);
 const files=await Promise.all([a,b].map(id=>graph.read(['persons',id],'profile.enc',1000,true)));
 assert.deepEqual(files.map(x=>x.id),[a,b]);assert.ok(files.every(x=>x.text===content));
 assert.equal(requests.filter(x=>new URL(x).pathname.endsWith('/items/root:/persons')).length,1);assert.equal(requests.length,8);
 notModified=true;assert.equal((await graph.read(['persons',a],'profile.enc',1000,true)).id,a);assert.equal(requests.length,9);
 failId=b;assert.equal(await graph.read(['persons',b],'profile.enc',1000,true),null);
 const count=requests.length;
 for(const [path,name] of [[['persons','../fixture'],'profile.enc'],[['other',a],'profile.enc'],[['persons',a],'other.enc']])await assert.rejects(graph.read(path,name,1000,true),/参照先が不正/);
 assert.equal(requests.length,count);failId='';notModified=false;oversize=true;await assert.rejects(graph.read(['persons',b],'profile.enc',1000,true),/容量が上限/);
 oversize=false;
 const beforeAnnual=requests.length;
 const annual=await graph.read(['persons',a,'years'],b+'.enc',1000,true);
 assert.equal(annual?.id,a);assert.equal(requests.length-beforeAnnual,3,'direct annual read does not resolve employee/years folders');
 const beforeProbe=requests.length;
 assert.equal(await graph.readIfChanged(['persons',a,'years'],b+'.enc',1000,annual,true),undefined);
 assert.equal(requests.length-beforeProbe,1);
 const beforeInvalid=requests.length;
 for(const [path,name] of [[['persons','../fixture','years'],b+'.enc'],[['other',a,'years'],b+'.enc'],[['persons',a,'originals'],b+'.enc'],[['persons',a,'years'],'other.enc']])await assert.rejects(graph.read(path,name,1000,true),/参照先が不正/);
 assert.equal(requests.length,beforeInvalid);
 authorized=false;await assert.rejects(graph.read(['persons',a],'profile.enc',1000,true),/authorization revoked/);
}
// L01-L03: retain accessible markup, no old status selectors and the common modal shell.
assert.match(read('public/index.html'),/data-payroll-screen="upload" aria-label="PDFを追加"/);
assert.doesNotMatch(read('public/styles/dashboard.css'),/\.side-zip-status|#side-zip-status/);
assert.match(read('public/year-end-assist/index.html'),/id="yea-create-dialog" class="operation-dialog yea-create-dialog"/);
console.log('PASS: final quality error recovery, stale list, employer retry, ZIP notification, direct Graph profile reads and shared UI contracts');
