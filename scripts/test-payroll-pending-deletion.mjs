/** Execute both direct-confirmation paths with synthetic data, never OneDrive. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {annualForecastReferenceYears} from '../src/forecast/payrollCalendar.ts';
const source=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const main=source('src/main.ts'),edit=source('src/edit.ts');
assert.doesNotMatch(main+edit,/pendingDeletion|deletionPending|commitPendingDeletion/);
assert.doesNotMatch(source('public/index.html'),/id="pending-deletion/);
assert.match(source('public/edit/index.html'),/class="[^"]*edit-home" type="button" data-payroll-screen="main"/);
assert.doesNotMatch(edit,/a\[href=|link\.setAttribute\('href', homeHref\)/);
assert.match(edit,/const homeHref='\.\/index\.html';/);
assert.match(edit,/renderRecord\(preview.record,preview.directory\);appStatus.clear\(\)/);
assert.doesNotMatch(edit,/明細を表示しました/);
assert.doesNotMatch(source('public/edit/index.html'),/data-status-inline="always"/);
assert.match(source('public/backup/index.html'),/class="btn btn--secondary btn--small" id="employer-directory-add"/);
assert.match(source('src/year-end-assist.ts'),/pendingDeletions\.set\(r\.id,r\.revision\)/);
const extract=(s,end)=>s.slice(s.indexOf('async function confirmRecordDeletion('),s.indexOf(end,s.indexOf('async function confirmRecordDeletion(')));
for(const page of ['home','edit']){
 const src=page==='home'?extract(main,'const sideZipButton'):extract(edit,"scope.on(window,'beforeunload'");
 for(const scenario of ['cancel','stale','revoked','approve','failure','partial']){
  const record={id:7,revision:1,fileName:'synthetic.pdf',form:{job:'main',kind:'salary',targetMonth:'2026-05'}};
  let auth=true,resolve,guard,modal=0,writes=0,refreshes=0,nav=0,errors=0;
  const confirmed={records:[],directory:[],epoch:"synthetic",isCurrent:()=>true};
  class Partial extends Error{stage='original-trash';}
  const trigger={isConnected:true,disabled:false,focus(){}};
  const ctx={scope:{syncNavigation(){}},record,saved:[record],saving:false,deletionConfirming:false,confirmingDeletion:false,deletionNeedsReload:false,saveNeedsReload:false,leavingAfterSave:false,pdfDownloading:false,employerRefreshing:false,employerDirectory:[],dashboardLoading:false,dashboardStale:false,exportingSideZip:false,deletingRecordIds:new Set(),deletionBusy:()=>ctx.confirmingDeletion||ctx.deletingRecordIds.size>0,
   captureOperationAuthorization:()=>()=>auth,editAuthorized:()=>auth,canUseRecord:()=>auth,authEpoch:()=>1,recordSignature:r=>JSON.stringify(r),deletionLabel:()=>record.fileName,employerDisplayName:()=> 'Synthetic',deleteButton:trigger,updateUI(){},updateDeletionControls(){},render(){},
   confirmOperation:(request,g)=>{modal++;assert.equal(request.title,'給与明細を削除');guard=g;return new Promise(r=>resolve=r);},
   deleteRecords:async targets=>{writes++;assert.equal(targets.length,1);assert.equal(targets[0].id,7);assert.equal(targets[0].signature,JSON.stringify(record));if(scenario==='failure')throw new Error('fixture');if(scenario==='partial')throw new Partial('fixture');return confirmed;},
   PayrollPartialSuccessError:Partial,incompleteDeleteIncomeNotice:()=> 'partial',incompleteDeleteOriginalNotice:()=> 'partial',noticeReason:()=>undefined,showOperationMessage:async()=>true,authorizationFailure:()=>false,appStatus:{loading(){},show(){}},recordNotification(){},rememberNavigationNotice(){},homeHref:'./index.html',navigatePage(){nav++;},window:{location:{assign(){nav++;}}},refreshDashboard:async(_fresh,completion,view)=>{refreshes++;assert.equal(view,scenario==='approve'?confirmed:null);assert.equal(completion.kind,scenario==='approve'?'success':scenario==='partial'?'partial':'error');},showError(){errors++;},discardUnauthorizedRecord(){ctx.record=undefined;},Error};
  runInNewContext(stripTypeScriptTypes(src,{mode:'strip'})+'\nglobalThis.run=confirmRecordDeletion;',ctx);
  const invoke=()=>page==='home'?ctx.run(record,trigger):ctx.run();
  const pending=invoke();assert.equal(modal,1);assert.equal(writes,0);assert.equal(guard(),true);await invoke();assert.equal(modal,1,'duplicate click');
  if(scenario==='stale'){if(page==='home')ctx.saved=[{...record,revision:2}];else ctx.record={...record,revision:2};assert.equal(guard(),false);}
  if(scenario==='revoked'){auth=false;assert.equal(guard(),false);}
  resolve(scenario!=='cancel');await pending;
  assert.equal(writes,['approve','failure','partial'].includes(scenario)?1:0);assert.equal(ctx.confirmingDeletion,false);assert.equal(ctx.deletionConfirming,false);
  if(page==='home')assert.equal(refreshes,writes);
  else {assert.equal(nav,['approve','partial'].includes(scenario)?1:0);assert.equal(ctx.deletionNeedsReload,scenario==='failure');assert.equal(errors,scenario==='failure'?1:0);}
 }
}
console.log('PASS: immediate confirm, cancellation, stale/auth rejection, double click guard, exact signed target, partial and unknown outcome; year-end staging unchanged');

// Use the actual home rendering path. Only a current, successful deletion
// bypasses the cloud reload; the same render path updates the empty state,
// employer labels, filters, totals and freshness metadata.
const refreshSource=main.slice(main.indexOf('function dashboardReadYears('),main.indexOf('function clearDashboardFigures('))+main.slice(main.indexOf('async function refreshDashboard('),main.indexOf('// Foreground events'));
for(const mode of ['current','invalidated','partial','explicit','selection-failure','selection-invalidated']){
 let loads=0,cacheReads=0,renders=0,epoch='after';
 const directory=[{id:'synthetic-employer'}],rows=[{id:8,form:{job:'main'}}];
 const indicator={dataset:{}},control={disabled:false};
 const selecting=mode.startsWith('selection-');
 const ctx={annualForecastReferenceYears,navigator:{onLine:true},hasDisplayCoverage:(years,loaded,year,all)=>all?years.every(y=>loaded.includes(y)):!years.includes(String(year))||loaded.includes(String(year)),selectCachedPeriod(){throw Error('unexpected local selection');},dashboardReconnecting:false,captureOperationAuthorization:()=>()=>true,completeDashboardReconnect(){},recordSignature:r=>JSON.stringify(r),dashboardLoadedYears:[],dashboardRenderedDay:'',cacheAccess:null,cacheSelectionRevision:0,dashboardNeedsReconnect:false,lastDashboardAttemptEpoch:'',networkRestoredDuringRead:false,isCachedDisplayRevoked:()=>false,isCachedDisplayReauth:()=>false,scope:{active:true},capturePdfHandoffAuthorization:()=>()=>true,dashboardLoading:false,dashboardHasView:true,dashboardStale:false,dashboardMutationEpoch:selecting?epoch:'before',saved:[{id:7,form:{job:'side'}}],employerDirectory:[],legacyDirectory:[],initialYear:2026,displayedYear:2026,registeredYears:['2023','2026'],periodMode:'fiscal',exportingSideZip:false,
  appStatus:{element:{dataset:{}},begin:()=>({}),show(){},clear(){}},document:{getElementById:()=>indicator,querySelector:()=>control,querySelectorAll:()=>[]},
  periodLabel:{setAttribute(){},removeAttribute(){},style:{removeProperty(){}}},yearSelect:{disabled:false},bonusToggle:{},forecastToggle:{},sideZipButton:{},registrationPanel:{},
  deletionBusy:()=>false,renderList(){},dashboardFreshnessLabel:x=>x,updateDeletionControls(){},currentPeriodYear:()=>2026,currentFiscalYear:()=>2026,updatePeriodControls(){},
  loadRecordSummaries:async options=>{loads++;if(selecting){if(mode==='selection-invalidated')epoch='changed';throw Error('fixture missing year');}options.onEmployerDirectory(directory);return rows;},legacyEmployers:()=>[],updateYearOptions(){},persistPeriodSelection(){},render(){renders++;},mutationEpoch:()=>epoch,
  assertSummaryDisplayCurrent:async()=>{cacheReads++;},takeNavigationNotice:()=>null,authEpoch:()=>'',navigationFeedback:()=>null,selectedPeriodRecords:()=>ctx.saved,
  console,noticeReason:()=>undefined};
 runInNewContext(stripTypeScriptTypes(refreshSource,{mode:'strip'})+'\nglobalThis.run=refreshDashboard;',ctx);
 const view={records:[],directory,years:['2026'],epoch,isCurrent:()=>mode==='current'||mode==='partial'};
 if(selecting){await ctx.run(false,undefined,undefined,{year:2023,mode:'fiscal'});assert.equal(ctx.saved[0].id,7);assert.equal(ctx.displayedYear,2026);assert.equal(ctx.dashboardStale,mode==='selection-invalidated');assert.equal(indicator.dataset.freshness,mode==='selection-invalidated'?'stale':'verified');assert.equal(ctx.dashboardLoading,false);continue;}
 await ctx.run(true,mode==='explicit'?undefined:{kind:mode==='partial'?'partial':'success',message:'synthetic'},mode==='explicit'?undefined:view);
 assert.equal(loads,mode==='current'?0:1);assert.equal(cacheReads,loads);assert.equal(renders,1);
 assert.equal(ctx.saved.length,mode==='current'?0:1);assert.equal(ctx.employerDirectory,directory);
 assert.equal(ctx.dashboardMutationEpoch,epoch);assert.equal(indicator.dataset.freshness,'verified');
}
console.log('PASS: confirmed deletion view updates dashboard without remote reload; invalidated, partial and explicit refresh remain live');
