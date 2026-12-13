/** Phase 5: deterministic UX regressions, no personal records or Microsoft access. */
import assert from 'node:assert/strict';
import {noticeReason} from '../src/ui/notificationHistory.ts';
import {runInNewContext} from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
import {readFileSync} from 'node:fs';
import {navigationFeedback} from '../src/ui/navigationNotice.ts';
import {dashboardFreshnessLabel} from '../src/ui/operationFeedback.ts';
import {annualForecastReferenceYears} from '../src/forecast/payrollCalendar.ts';
const src=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
for(const state of ['checking','rechecking','verified','stale','unavailable']){
 assert.ok(dashboardFreshnessLabel(state).length>3);
}
assert.match(dashboardFreshnessLabel('stale'),/変更操作は停止/);
assert.match(dashboardFreshnessLabel('unavailable'),/未表示/);
const dashboard=src('src/main.ts'),upload=src('src/upload.ts');
const store=src('src/storage/payrollStore.ts');
assert.match(upload,/明細・PDFの書き込みは開始していません/);
assert.match(upload,/選択したPDFと入力内容は保持しています/);
// Keep the store-to-vault progress forwarding contract; the editor UI is
// covered by the real-handler E2E instead of matching its callback syntax.
assert.match(store,/onProgress\?\:\(stage:string\)=>void/,'metadata-only edit exposes progress callback without fetching PDF');
assert.match(store,/await vault\.save\(record,onProgress,/);
assert.doesNotMatch(dashboard,/localStorage\.setItem\(|sessionStorage\.setItem\(/);
assert.doesNotMatch(upload,/localStorage\.setItem\(|sessionStorage\.setItem\(/);

// Exercise the real renderer: an out-of-order phase must preserve both the
// current stage AND its progress bar, not only the stage title.
{
 const source=upload.slice(upload.indexOf('function showSaveProgress('),upload.indexOf('function notice('));
 const node=()=>({textContent:'',dataset:{},style:{},attrs:new Map(),classList:{add(){},remove(){}},setAttribute(k,v){this.attrs.set(k,v)},removeAttribute(k){this.attrs.delete(k)}});
 const ctx={savePhase:0,savePhaseLabel:'',savePerf:undefined,saveStage:node(),saveProgress:node(),saveProgressFill:node(),saveGuidance:node(),updateSaveClock(){}};
 const show=runInNewContext(stripTypeScriptTypes(source,{mode:'strip'})+'\nshowSaveProgress',ctx);
 show({phase:2,title:'年度保存',count:'',percent:60});
 show({phase:1,title:'原本送信',count:'',percent:25});
 assert.equal(ctx.saveStage.textContent,'年度保存');assert.equal(ctx.saveProgress.attrs.get('aria-valuenow'),'60');assert.equal(ctx.saveProgressFill.style.width,'60%');
 show({phase:4,title:'保存結果を確認中',count:'',percent:null});
 assert.equal(ctx.saveStage.dataset.phase,'4');assert.equal(ctx.saveProgress.attrs.has('aria-valuenow'),false);
}

// Execute the dashboard's actual refresh function against a synthetic, account-free
// UI. A failed fresh recheck must leave the last complete screen visible but lock
// cloud mutations until a later successful recheck.
{
 const begin=dashboard.indexOf("let dashboardMutationEpoch='';");
 const finish=dashboard.indexOf('// Foreground events',begin);
 assert.ok(begin>=0&&finish>begin);
 const controls=dashboard.slice(dashboard.indexOf('function updateDeletionControls()'),dashboard.indexOf("scope.on(window,'beforeunload'"));
 const foreground=dashboard.slice(dashboard.indexOf('function recheckOnReturn(',finish),dashboard.indexOf('// Keep the freshness indicator',finish));
 const body=stripTypeScriptTypes(controls+dashboard.slice(begin,finish)+foreground,{mode:'strip'})+
  '\nglobalThis.phase5Refresh=refreshDashboard;globalThis.phase5State=()=>({dashboardHasView,dashboardStale,dashboardLoading,cacheAccess,dashboardLoadedYears});globalThis.phase5Restore=restoreCachedDashboard;globalThis.phase5UpdateDeletion=updateDeletionControls;globalThis.phase5Return=recheckOnReturn;globalThis.phase5Forecast=changeForecastDisplay;';
 const handlers=new Map();let now=Date.now();
 class TestDate extends Date{static now(){return now;}}
 const indicator={textContent:'',dataset:{}};
 const button={disabled:false,dataset:{recordId:'17'},closest:()=>null};
 const refresh={disabled:false};
 const periodLabel={textContent:'',attributes:new Map(),style:{color:'',removeProperty(){}},
  setAttribute(k,v){this.attributes.set(k,v);},removeAttribute(k){this.attributes.delete(k);}};
 const registrationPanel={hidden:false};
 const yearSelect={disabled:false,value:'2026'},bonusToggle={disabled:false},forecastToggle={disabled:false,checked:false};
 const sideZipButton={disabled:false},fiscalModeButton={disabled:false},calendarModeButton={disabled:false};
 const radios=[{disabled:false},{disabled:false},{disabled:false}];
 const periodControls=[yearSelect,bonusToggle,forecastToggle,fiscalModeButton,calendarModeButton,...radios];
 let warmRead=false,tries=0,failInitial=true,renders=0,requested=[],failSelection=false;
 const notifications=[];const toastElement={dataset:{}};let activeScope,generation=0,pauseRead,releaseRead;let nextNotice={operation:'upload-saved',count:3};
 const coverageSource=src('src/cloud/displayCache.ts');
 const coverage=runInNewContext(stripTypeScriptTypes(coverageSource.slice(coverageSource.indexOf('export function hasDisplayCoverage('),coverageSource.indexOf('export function cachedDisplayRecords(')).replace('export ',''),{mode:'strip'})+'\nhasDisplayCoverage',{});
 const ctx={annualForecastReferenceYears,hasDisplayCoverage:coverage,forecastPanel:{open:false},navigator:{onLine:true},captureOperationAuthorization:()=>()=>true,completeDashboardReconnect(){},recordSignature:r=>JSON.stringify(r),isCachedDisplayRevoked:()=>false,isCachedDisplayReauth:()=>false,revokeDashboardAccess(){},scope:{active:true,syncNavigation(){},on(_target,name,fn){handlers.set(name,fn);}},window:{scrollY:0,innerHeight:800,scrollBy(){}},Date:TestDate,NAVIGATION_MUTATION_KEY:'fixture-mutation',capturePdfHandoffAuthorization:()=>()=>true,noticeReason,notificationGeneration:()=>generation,
  dashboardFreshnessLabel,registrationPanel,periodLabel,yearSelect,bonusToggle,forecastToggle,sideZipButton,fiscalModeButton,calendarModeButton,
  selectedPeriodRecords:()=>[{form:{job:'side'}}],exportingSideZip:false,
  deletionBusy:()=>false,renderList(){},initialYear:2026,displayedYear:2026,registeredYears:['2026'],periodMode:'fiscal',visibleCounts:{main:50,side:50},persistPeriodSelection(){},currentPeriodYear:()=>2026,currentFiscalYear:()=>2026,
  saved:[],employerDirectory:[],legacyDirectory:[],legacyEmployers:()=>[],employerFilter:{disabled:true},mutatingSnapshot:null,
  document:{visibilityState:'visible',getElementById:()=>indicator,querySelector:()=>refresh,querySelectorAll:selector=>selector.includes("statement-kind")?radios:[button]},
  appStatus:{element:toastElement,begin(){return {generation,dismissed:false};},clear(scope){if(activeScope!==scope)return;delete toastElement.dataset.state;activeScope=undefined;notifications.push(['clear']);},dismiss(){if(activeScope)activeScope.dismissed=true;delete toastElement.dataset.state;activeScope=undefined;},show(k,m,_persistent,options){const scope=options?.scope;if(scope&&(scope.dismissed||scope.generation!==generation))return;activeScope=scope;toastElement.dataset.state=k;notifications.push([k,m]);}},
  authEpoch:()=> 'fixture-epoch',takeNavigationNotice:()=>{const n=nextNotice;nextNotice=null;return n;},navigationFeedback,
  loadRecordSummaries:async opts=>{
   if(failInitial)throw new Error('synthetic initial failure');
   requested.push({years:Array.from(opts.priorityYears),all:opts.allYears});
   if(failSelection)throw new Error('synthetic absent year');
   opts.onRegisteredYears?.(['2023','2024','2025','2026']);
   opts.onLoadedYears?.(opts.allYears?['2023','2024','2025','2026']:Array.from(new Set([...(opts.forceFresh?[]:ctx.phase5State().dashboardLoadedYears),...opts.priorityYears])));
   tries++;if(!warmRead)opts.onProgress?.('模擬: OneDrive読込中');
   if(pauseRead)await new Promise(resolve=>{releaseRead=resolve;});
   if(tries===2)throw new Error('synthetic HTTP 503');
   opts.onEmployerDirectory?.([{id:'fixture',name:tries===1?'Synthetic old':'Synthetic new',role:'side',current:true}]);
   return [{id:17,form:{job:'side'}}];
  },
  updateYearOptions(){},render(){renders++;registrationPanel.hidden=false;periodLabel.textContent='2026年度の前回確認済みデータ';},
  mutationEpoch:()=> 'fixture-epoch',assertSummaryDisplayCurrent:async()=>{},
  console:{error(){}},
 };
 runInNewContext(body,ctx);
 await ctx.phase5Refresh();
 assert.equal(ctx.phase5State().dashboardHasView,false);assert.equal(renders,0,'unavailable records must never be aggregated');
 assert.ok(periodControls.every(x=>x.disabled));assert.equal(sideZipButton.disabled,true);assert.equal(indicator.dataset.freshness,'unavailable');assert.equal(refresh.disabled,false);
 ctx.appStatus.dismiss();
 failInitial=false;
 await ctx.phase5Refresh();
 assert.ok(periodControls.every(x=>!x.disabled));
 assert.equal(ctx.phase5State().dashboardHasView,true);assert.equal(ctx.employerDirectory[0].name,'Synthetic old');
 assert.deepEqual(notifications.at(-1),['success','明細3件を保存しました。']);
 assert.equal(nextNotice,null,'one-time handoff consumed after successful load');
 assert.equal(indicator.dataset.freshness,'verified');
 assert.equal(registrationPanel.hidden,false);assert.equal(button.disabled,false);
 const priorLabel=periodLabel.textContent;
 await ctx.phase5Refresh(true);
 assert.equal(ctx.phase5State().dashboardStale,true);assert.equal(ctx.employerDirectory[0].name,'Synthetic old');
 assert.equal(registrationPanel.hidden,false,'recheck error must not blank the previous complete screen');
 assert.equal(periodLabel.textContent,priorLabel,'recheck progress must not destroy visible fiscal period');
 assert.match(indicator.textContent,/変更操作は停止/);
 assert.equal(button.disabled,true,'a failed recheck disables deletion');
 assert.equal(sideZipButton.disabled,true,'a failed recheck disables bulk PDF ZIP');
 assert.equal(yearSelect.disabled,false,'local year filtering remains available');
 ctx.appStatus.dismiss();
 ctx.appStatus.show('partial','削除完了・原本整理未完了');
 await ctx.phase5Refresh(true,{kind:'partial',message:'削除完了・原本整理未完了'});
 assert.deepEqual(notifications.at(-1),['partial','削除完了・原本整理未完了'],'refresh cannot overwrite operation outcome');
 assert.equal(ctx.phase5State().dashboardStale,false);assert.equal(ctx.employerDirectory[0].name,'Synthetic new');
 assert.equal(button.disabled,false,'successful Graph confirmation restores mutation controls');
 assert.equal(sideZipButton.disabled,false);
 assert.equal(indicator.textContent,'取得済みデータ');
 await ctx.phase5Refresh(true);
 assert.deepEqual(notifications.at(-1),['partial','削除完了・原本整理未完了'],'ordinary read must preserve unresolved partial notice');
 ctx.appStatus.dismiss();
 await ctx.phase5Refresh(true);
 assert.deepEqual(notifications.at(-1),['clear'],'ordinary read completion must not show a success toast');
 assert.ok(notifications.some(([kind,message])=>kind==='loading'&&message==='模擬: OneDrive読込中'),'dashboard progress uses shared toast');
 assert.equal(toastElement.dataset.state,undefined,'successful read clears progress only');
 assert.equal(tries,5,'each explicit refresh performs exactly one load');
 pauseRead=true;const pending=ctx.phase5Refresh(true);
 assert.equal(toastElement.dataset.state,'loading');assert.equal(registrationPanel.hidden,false,'refresh preserves previous screen');
 ctx.appStatus.dismiss();releaseRead();await pending;assert.equal(toastElement.dataset.state,undefined);
 pauseRead=false;await ctx.phase5Refresh(true);assert.equal(toastElement.dataset.state,undefined);
 assert.equal(notifications.at(-1)[0],'clear');
 assert.deepEqual(requested[0],{years:['2026'],all:false},'forecast off reads only the selected fiscal shard');
 failSelection=true;const priorRows=ctx.saved,priorRenders=renders;
 await ctx.phase5Refresh(false,undefined,undefined,{year:2024,mode:'fiscal'});
 assert.equal(ctx.displayedYear,2026);assert.equal(ctx.yearSelect.value,'2026');assert.equal(ctx.saved,priorRows);
 assert.equal(renders,priorRenders,'failed selection keeps the existing complete DOM');
 assert.equal(ctx.phase5State().dashboardStale,false);assert.equal(button.disabled,false);assert.equal(sideZipButton.disabled,false);assert.equal(indicator.dataset.freshness,'verified');
 failSelection=false;await ctx.phase5Refresh(false,undefined,undefined,{year:2024,mode:'fiscal'});
 assert.equal(ctx.displayedYear,2024);assert.equal(ctx.yearSelect.value,'2024');assert.deepEqual(Array.from(ctx.registeredYears),['2023','2024','2025','2026']);
 await ctx.phase5Refresh(false,undefined,undefined,{year:2026,mode:'calendar'});
 assert.equal(ctx.periodMode,'calendar');assert.equal(requested.at(-1).all,true);
 let beforeForecastReads=requested.length,beforeForecastRenders=renders;
 ctx.forecastToggle.checked=true;ctx.phase5Forecast();ctx.forecastToggle.checked=false;ctx.phase5Forecast();
 assert.equal(requested.length,beforeForecastReads,'calendar toggle performs no online read');assert.equal(renders,beforeForecastRenders+2);
 const coveredReads=requested.length;
 await ctx.phase5Refresh(false,undefined,undefined,{year:2026,mode:'fiscal'});
 assert.equal(requested.length,coveredReads,'a fully covered fiscal selection requires no store invocation');
 beforeForecastReads=requested.length;beforeForecastRenders=renders;
 ctx.forecastToggle.checked=true;ctx.phase5Forecast();assert.equal(requested.length,beforeForecastReads,'fiscal toggle performs no online read');assert.equal(renders,beforeForecastRenders+1);
 await ctx.phase5Refresh(false,undefined,undefined,{year:2024,mode:'fiscal'});
 assert.equal(requested.length,coveredReads,'covered historical fiscal selection is local');assert.equal(ctx.forecastToggle.checked,true);
 await ctx.phase5Refresh(false,undefined,undefined,{year:2024,mode:'calendar'});
 assert.equal(requested.length,coveredReads,'covered historical calendar selection is local');
 warmRead=true;const noticeCount=notifications.length;await ctx.phase5Refresh(false,undefined,undefined,{year:2024,mode:'fiscal'});
 assert.equal(notifications.slice(noticeCount).some(([kind])=>kind==='loading'),false,'cached selection is rendered without loading toast');
 // Run the same dashboard state machine with a durable local observation and
 // explicitly suspended remote read, including a selection made mid-sync.
 const originalRender=ctx.render;ctx.render=()=>{originalRender();ctx.phase5UpdateDeletion();};
 let permit=true,revocations=0,resolveRemote,rejectRemote,remoteCalls=0;
 const cacheRows=[{id:124,form:{job:'main'}},{id:126,form:{job:'main'}}];
 const access={snapshot:{confirmedAt:Date.now(),years:['2024','2025','2026'],directory:[{name:'Synthetic cache'}],annual:[{year:'2024'},{year:'2026'}]},current:()=>permit,revoke(){permit=false;revocations++;}};
 Object.assign(ctx,{readCachedDashboard:async()=>access,cachedDisplayRecords:()=>cacheRows,hasDisplayCoverage:coverage,
  isCachedDisplayRevoked:error=>error.message==='revoked',isCachedDisplayReauth:error=>error.message==='reauth',
  updateSummary(){},summary:()=>({}),registrationGrid:{replaceChildren(){}},forecastPanel:{},forecastDetails:{replaceChildren(){}},forecastStatus:{},required:()=>({}),
  loadRecordSummaries:opts=>{remoteCalls++;assert.equal(opts.background,access);return new Promise((resolve,reject)=>{rejectRemote=reject;resolveRemote=()=>{opts.onRegisteredYears(['2024','2025','2026']);opts.onLoadedYears(['2024','2026']);opts.onEmployerDirectory([{name:'Synthetic live'}]);resolve([{id:226,form:{job:'main'}}]);};});}});
 assert.equal(await ctx.phase5Restore(),true);
 assert.equal(ctx.saved,cacheRows);assert.equal(remoteCalls,0,'local display does not invoke online access');
 assert.equal(ctx.phase5State().dashboardStale,true);assert.equal(button.disabled,true);
 ctx.forecastToggle.checked=false;ctx.phase5Forecast();assert.equal(remoteCalls,0,'forecast off never starts sync');
 const remotePending=ctx.phase5Refresh();assert.equal(remoteCalls,1);assert.equal(ctx.phase5State().dashboardLoading,true);
 ctx.forecastToggle.checked=true;ctx.phase5Forecast();assert.equal(remoteCalls,1,'forecast toggle joins pending sync');
 assert.equal(toastElement.dataset.state,'loading','cached background sync immediately reports progress');
 assert.ok(periodControls.every(x=>!x.disabled),'cached local controls stay enabled while sync is pending');
 ctx.phase5Return();ctx.phase5Return();assert.equal(remoteCalls,1,'foreground events cannot duplicate the pending sync');
 await ctx.phase5Refresh(false,undefined,undefined,{year:2026,mode:'fiscal'});assert.equal(ctx.yearSelect.value,'2026');
 await ctx.phase5Refresh(false,undefined,undefined,{year:2024,mode:'fiscal'});assert.equal(ctx.yearSelect.value,'2024');assert.equal(remoteCalls,1,'local selection joins, not duplicates, sync');
 rejectRemote(Error('reauth'));await remotePending;
 assert.equal(ctx.saved,cacheRows);assert.equal(indicator.dataset.freshness,'stale');assert.equal(revocations,0);assert.equal(button.disabled,true);
 assert.deepEqual(notifications.at(-1),['warning','Microsoftアカウントへの再接続が必要です。']);
 // Select a cached fiscal year whose forecast needs a missing reference shard.
 ctx.forecastToggle.checked=false;ctx.phase5Forecast();
 ctx.displayedYear=2026;ctx.yearSelect.value='2026';
 ctx.forecastToggle.checked=true;const recovered=ctx.phase5Forecast();
 assert.equal(remoteCalls,2,'incomplete forecast starts its own read when idle');
 assert.equal(toastElement.dataset.state,'loading');
 ctx.phase5Forecast();assert.equal(remoteCalls,2,'pending forecast read is not duplicated');
 await ctx.phase5Refresh(false,undefined,undefined,{year:2024,mode:'fiscal'});
 ctx.phase5Return(true);resolveRemote();await recovered;
 assert.equal(remoteCalls,2,'online event during successful read must not start another read');
 ctx.phase5Return();assert.equal(remoteCalls,2,'immediately following foreground event is coalesced');
 assert.equal(ctx.displayedYear,2024);assert.equal(ctx.saved[0].id,226);assert.equal(ctx.phase5State().cacheAccess,null);assert.equal(indicator.dataset.freshness,'verified');
 Object.assign(ctx,{loadRecordSummaries:opts=>{remoteCalls++;return new Promise(resolve=>{resolveRemote=()=>{opts.onRegisteredYears(['2024','2025','2026']);opts.onLoadedYears(['2024','2025','2026']);resolve([{id:327,form:{job:'main'}}]);};});}});
 const livePending=ctx.phase5Refresh(true);assert.ok(periodControls.every(x=>!x.disabled),'online verified view remains filterable during sync');
 const readsBeforeToggle=remoteCalls;ctx.forecastToggle.checked=false;ctx.phase5Forecast();ctx.forecastToggle.checked=true;ctx.phase5Forecast();assert.equal(remoteCalls,readsBeforeToggle);
 await ctx.phase5Refresh(false,undefined,undefined,{year:2026,mode:'fiscal'});assert.equal(ctx.displayedYear,2026);
 resolveRemote();await livePending;assert.equal(ctx.displayedYear,2026,'late sync must preserve newer live selection');assert.equal(ctx.saved[0].id,327);assert.equal(ctx.forecastToggle.checked,true,'late sync must preserve the local forecast choice');
 // A successful refresh of exactly the same records and coverage updates the
 // freshness/mutation controls without rebuilding the currently displayed DOM.
 const unchanged=ctx.saved,unchangedYears=ctx.registeredYears,unchangedCoverage=ctx.phase5State().dashboardLoadedYears,unchangedDirectory=ctx.employerDirectory;
 Object.assign(ctx,{loadRecordSummaries:opts=>{remoteCalls++;return new Promise(resolve=>{resolveRemote=()=>{opts.onRegisteredYears([...unchangedYears].reverse());opts.onLoadedYears([...unchangedCoverage].reverse());opts.onEmployerDirectory(unchangedDirectory);resolve(structuredClone(unchanged));};});}});
 const unchangedRenders=renders;
 ctx.visibleCounts.main=100;ctx.forecastPanel.open=true;
 const samePending=ctx.phase5Refresh(true);
 assert.equal(renders,unchangedRenders);assert.equal(button.disabled,true);
 resolveRemote();await samePending;
 assert.equal(renders,unchangedRenders,'unchanged verified sync must not replace data DOM');
 assert.equal(ctx.visibleCounts.main,100);assert.equal(ctx.forecastPanel.open,true);assert.equal(button.disabled,false);assert.equal(indicator.dataset.freshness,'verified');
 // Returning shortly after a long session is not a long absence. Neither BFCache
 // nor an offline transition replaces an authorized in-memory view.
 const returnReads=remoteCalls,returnRenders=renders;
 now+=600_000;handlers.get('blur')();now+=60_000;handlers.get('focus')();handlers.get('pageshow')({persisted:true});
 assert.equal(remoteCalls,returnReads);assert.equal(renders,returnRenders);
 ctx.navigator.onLine=false;handlers.get('offline')();assert.equal(renders,returnRenders);assert.equal(remoteCalls,returnReads);assert.equal(ctx.saved.length,unchanged.length);assert.equal(button.disabled,true);
 ctx.navigator.onLine=true;handlers.get('online')();assert.equal(remoteCalls,returnReads+1);resolveRemote();await Promise.resolve();await Promise.resolve();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(ctx.phase5State().dashboardLoading,false);assert.equal(indicator.dataset.freshness,'verified');
 handlers.get('blur')();now+=300_001;handlers.get('focus')();assert.equal(remoteCalls,returnReads+2);resolveRemote();await new Promise(resolve=>setImmediate(resolve));
 handlers.get('focus')();handlers.get('pageshow')({persisted:true});assert.equal(remoteCalls,returnReads+2);assert.equal(renders,returnRenders);
 // An unconfirmed remote read must not replace a prior valid observation.
 assert.equal(await ctx.phase5Restore(),true);
 Object.assign(ctx,{loadRecordSummaries:async opts=>{opts.onUnconfirmedDisplay(()=>true);return [{id:999,form:{job:'main'}}];}});
 const beforeUnconfirmed=renders;
 await ctx.phase5Refresh(true);
 assert.equal(ctx.saved,cacheRows);assert.equal(ctx.phase5State().cacheAccess,access);assert.equal(renders,beforeUnconfirmed);assert.equal(indicator.dataset.freshness,'stale');assert.equal(button.disabled,true);
 Object.assign(ctx,{loadRecordSummaries:opts=>{remoteCalls++;assert.equal(opts.background,access);return new Promise((resolve,reject)=>{rejectRemote=reject;});}});
 const denied=ctx.phase5Refresh(true);rejectRemote(Error('revoked'));await denied;
 assert.equal(revocations,1);assert.equal(ctx.saved.length,0);assert.equal(ctx.phase5State().dashboardHasView,false);assert.equal(indicator.dataset.freshness,'unavailable');

}

console.log('PASS: phase 5 actual-stage UX, partial-sync truth, recheck preserving view, stale mutation lock, no new storage or network');
