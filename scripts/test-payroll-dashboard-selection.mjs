import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
import {selectDashboardPeriod,selectDashboardIncome,selectDashboardStatements} from '../src/forecast/dashboardSelection.ts';
import {employerDisplayName} from '../src/ui/employerSelection.ts';
import {summary,withEstimates} from '../src/forecast/summary.ts';
import {estimateFromSamples,estimateMainBonus,calculateAnnualForecast} from '../src/forecast/annualForecast.ts';
import {annualForecastReferenceYears} from '../src/forecast/payrollCalendar.ts';
const rec=(id,job,kind,targetMonth,paymentDate,gross,taxable,nonTaxable)=>({id,form:{job,kind,targetMonth,paymentDate,gross:String(gross),net:String(gross*0.8),taxable,nonTaxable,transportation:'0',reimbursedExpenses:'0'}});
const records=[rec(1,'main','salary','2026-04','2026-05-01',100000,'90000','10000'),rec(2,'main','bonus','2026-08','2026-08-01',50000,'50000','0'),rec(3,'side','salary','2026-12','2027-01-01',20000,'',''),rec(4,'side','bonus','2026-12','2026-12-01',10000,'10000','0'),rec(5,'side','salary','2027-04','2027-04-01',30000,'30000','0')];
const fiscal=selectDashboardPeriod(records,2026,'fiscal');
const calendar=selectDashboardPeriod(records,2026,'calendar');
const ids=items=>Array.from(items,r=>r.id);
assert.deepEqual(ids(fiscal),[1,2,3,4]);
assert.deepEqual(ids(calendar),[1,2,4]);
assert.deepEqual(ids(selectDashboardIncome(fiscal,false)),[1,3]);
assert.deepEqual(ids(selectDashboardStatements(fiscal,'bonus')),[2,4]);
const actual=summary(fiscal);
assert.equal(actual.sums.taxable,150000);
assert.equal(actual.sums.nonTaxable,10000);
assert.equal(actual.missingCounts.taxable,1);
assert.equal(actual.missingCounts.nonTaxable,1);
assert.equal(summary([records[2]]).observed.taxable,false);
assert.equal(summary([records[3]]).observed.nonTaxable,true);
assert.equal(summary([records[3]]).partial.nonTaxable,false);
const zero=rec(6,'main','bonus','2026-08','2026-08-01',0,'','');
assert.equal(summary([zero]).missingCounts.taxable,1);
const known=rec(7,'main','salary','2026-10','2026-10-01',100000,'90000','10000');known.form.reimbursedExpenses='2000';
const sample=estimateFromSamples('main','2026-11',[known]);
assert.equal(sample.values.taxable,90000);assert.equal(sample.values.nonTaxable,8000);
const unknown=estimateFromSamples('side','2026-11',[records[2]]);
assert.equal(unknown.values.taxable,null);assert.equal(unknown.values.nonTaxable,null);
assert.equal(withEstimates(actual,[sample,unknown]).missingCounts.taxable,2);
assert.equal(withEstimates(actual,[sample,unknown]).sums.taxable,240000);
const bonus=estimateMainBonus('2027-02',[{form:{...known.form,transportation:'8000'}}]);
assert.equal(bonus.values.taxable,90000);assert.equal(bonus.values.nonTaxable,0);
const unknownBonus=estimateMainBonus('2027-02',[{form:{...known.form,taxable:'',transportation:'8000'}}]);
assert.equal(unknownBonus.values.taxable,null);assert.equal(unknownBonus.values.nonTaxable,null);
// Execute the actual production render function and selector, without any real account.
const src=readFileSync(new URL('../src/main.ts',import.meta.url),'utf8');
const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
// An indexed but unloaded year must be selectable; a calendar payment year
// outside the stored fiscal years is added only after complete coverage.
{
 const source=src.slice(src.indexOf('function updateYearOptions('),src.indexOf('function renderForecastExplanation('));
 const options=[],select={value:'2026',replaceChildren(){options.length=0;},append(node){options.push(node.value);},setAttribute(){}};
 const button={setAttribute(){}};
 const context={currentPeriodYear:()=>2026,registeredYears:['2023','2024','2025','2026'],saved:[{form:{targetMonth:'2026-04',paymentDate:'2028-01-01'}}],periodMode:'fiscal',yearSelect:select,initialYear:2026,yearLabel:{},forecastLabel:{},forecastToggle:{closest:()=>null},fiscalModeButton:button,calendarModeButton:button,document:{createElement:()=>({})},calendarYearOfPaymentDate:date=>Number(date.slice(0,4))};
 const updateYears=runInNewContext(stripTypeScriptTypes(source,{mode:'strip'})+'\nupdateYearOptions',context);
 updateYears();assert.deepEqual(options,['2027','2026','2025','2024','2023']);
 context.periodMode='calendar';updateYears();assert.deepEqual(options,['2028','2027','2026','2025','2024','2023']);
}
assert.ok(html.indexOf('class="period-switcher"')<html.indexOf('class="card total-card"'));
assert.match(html,/name="statement-kind" value="all" checked/);
for(const prefix of ['total','main','side'])for(const key of ['taxable','non-taxable'])assert.ok(html.includes(`id="${prefix}-${key}"`));
const selector=src.slice(src.indexOf('function selectedPeriodRecords()'),src.indexOf("sideZipButton.addEventListener('click'"));
const render=src.slice(src.indexOf('function render(): void'),src.indexOf('function changeMode('));
const update=src.slice(src.indexOf('function updateSummary('),src.indexOf('function renderList('));
const coverageFunctions=src.slice(src.indexOf('function dashboardReadYears('),src.indexOf('function clearDashboardFigures('));
const fields=new Map(),lists=new Map();
const A='emp_'+'a'.repeat(32),B='emp_'+'b'.repeat(32);records[0].employerId=A;records[1].employerId=A;records[2].employerId=B;
const el=id=>{if(!fields.has(id))fields.set(id,{textContent:''});return fields.get(id);};
const button={disabled:false,title:''};
const bonusToggle={checked:true};
const ctx={restoreReconnectScroll(){},annualForecastReferenceYears,currentFiscalYear:()=>2026,forecastDetails:{replaceChildren(){}},dashboardHasView:false,dashboardLoadedYears:[],registeredYears:[],cacheAccess:null,saved:records,yearSelect:{value:'2026'},periodMode:'fiscal',statementKind:'all',bonusToggle,forecastToggle:{checked:false},periodLabel:el('period'),registrationPanel:{},renderMonthlyRegistration(){},updateDeletionControls(){},sideZipButton:button,sideZipStatus:el('zip-status'),exportingSideZip:false,dashboardLoading:false,dashboardStale:false,forecastPanel:{},forecastStatus:{},forecastHeading:el('forecast-heading'),selectDashboardPeriod,selectDashboardIncome,selectDashboardStatements,employerDirectory:[{id:A,name:'Synthetic A',role:'main',current:true},{id:B,name:'Synthetic B',role:'side',current:true}],legacyDirectory:[],employerDisplayName,summary,withEstimates,document:{querySelectorAll:()=>[],getElementById:el,createElement:()=>({value:'',textContent:''})},required:s=>el(s.slice(1)),setMissingIndicator(){},yen:n=>String(n),renderList:(job,items)=>lists.set(job,ids(items))};
runInNewContext(stripTypeScriptTypes(selector+render+update+coverageFunctions,{mode:'strip'})+'\nglobalThis.doRender=render;globalThis.exportSelection=()=>selectedPeriodRecords().filter(r=>r.form.job===\'side\');',ctx);
ctx.doRender();assert.equal(el('total-gross').textContent,'180000');assert.deepEqual(lists.get('main'),[1,2]);assert.deepEqual(ids(ctx.exportSelection()),[3,4]);assert.equal(button.textContent,'PDFをZIP保存（全2件）');
bonusToggle.checked=false;ctx.doRender();assert.equal(el('total-gross').textContent,'120000');assert.deepEqual(lists.get('main'),[1,2]);assert.deepEqual(lists.get('side'),[3,4]);assert.deepEqual(ids(ctx.exportSelection()),[3,4]);
ctx.statementKind='bonus';ctx.doRender();assert.deepEqual(lists.get('main'),[2]);assert.deepEqual(lists.get('side'),[4]);assert.equal(el('total-gross').textContent,'120000');assert.equal(el('total-taxable').textContent,'90000');assert.equal(el('total-deductions').textContent,'24000');assert.doesNotMatch(html,/id="total-net-rate"/);assert.deepEqual(ids(ctx.exportSelection()),[3,4]);assert.equal(button.disabled,false);assert.equal(button.textContent,'PDFをZIP保存（全2件）');
ctx.dashboardStale=true;ctx.doRender();assert.equal(button.disabled,true);
ctx.statementKind='all';ctx.doRender();assert.deepEqual(lists.get('main'),[1,2]);assert.deepEqual(lists.get('side'),[3,4]);assert.equal(el('total-gross').textContent,'120000');assert.deepEqual(ids(ctx.exportSelection()),[3,4]);
ctx.dashboardStale=false;ctx.periodMode='calendar';ctx.doRender();assert.equal(button.textContent,'PDFをZIP保存（全1件）');assert.equal(button.disabled,false);
ctx.yearSelect.value='2025';ctx.doRender();assert.equal(button.textContent,'PDFをZIP保存（全0件）');assert.equal(button.disabled,true);
ctx.yearSelect.value='2026';ctx.periodMode='fiscal';
assert.doesNotMatch(html,/id="statement-employer"/);assert.doesNotMatch(src,/employerFilter/);
assert.match(html,/class="statement-filter segmented-choice segmented-choice--three segmented-choice--small"/);
// Render both salary/bonus switches using the actual forecast engine and synthetic employers.
ctx.saved=[{...rec(11,'main','salary','2026-10','2026-10-20',100000,'100000','0'),employerId:A},{...rec(12,'side','salary','2026-10','2026-10-20',20000,'20000','0'),employerId:B},rec(13,'side','bonus','2026-08','2026-08-20',5000,'5000','0')];
ctx.employerDirectory=[{id:A,name:'Synthetic A',role:'main',current:true,forecast:{salaryMethod:'none',bonusMonths:[]}},{id:B,name:'Synthetic B',role:'side',current:true,forecast:{salaryMethod:'none',bonusMonths:[12]}}];
ctx.calculateAnnualForecast=(saved,year,_date,bonus,directory)=>calculateAnnualForecast(saved,year,new Date(2026,10,24),bonus,directory);
ctx.renderForecastExplanation=()=>{};ctx.dashboardStale=false;ctx.forecastToggle.checked=true;bonusToggle.checked=true;ctx.doRender();
assert.equal(el('main-gross').textContent,'100000');assert.equal(el('side-gross').textContent,'45000');assert.equal(el('total-gross').textContent,'145000');assert.deepEqual(lists.get('side'),[12,13]);
ctx.forecastToggle.checked=false;ctx.doRender();assert.equal(el('total-gross').textContent,'125000');
ctx.forecastToggle.checked=true;bonusToggle.checked=false;ctx.doRender();assert.equal(el('total-gross').textContent,'120000');assert.deepEqual(lists.get('side'),[12,13]);
// A registered but unfetched year is not zero. Fiscal actuals require only
// the selected shard; forecast coverage is bounded independently.
const cacheSource=readFileSync(new URL('../src/cloud/displayCache.ts',import.meta.url),'utf8');
const hasDisplayCoverage=runInNewContext(stripTypeScriptTypes(cacheSource.slice(cacheSource.indexOf('export function hasDisplayCoverage('),cacheSource.indexOf('export function cachedDisplayRecords(')).replace('export ',''),{mode:'strip'})+'\nhasDisplayCoverage',{});
assert.equal(hasDisplayCoverage(['2025','2026'],['2026'],2025,false),false);
assert.equal(hasDisplayCoverage(['2025','2026'],['2026'],2026,false),true);
assert.equal(hasDisplayCoverage(['2025','2026'],['2026'],2024,false),true);
assert.equal(hasDisplayCoverage(['2025','2026'],['2026'],2026,true),false);
assert.equal(hasDisplayCoverage(['2025','2026'],['2025','2026'],2026,true),true);
let unavailable='';Object.assign(ctx,{dashboardHasView:true,registeredYears:['2025','2026'],dashboardLoadedYears:['2026'],cacheAccess:{current:()=>true,snapshot:{years:['2025','2026'],annual:[{year:'2026'}]}},displayedYear:2025,hasDisplayCoverage,clearDashboardFigures:message=>{unavailable=message;}});
ctx.doRender();assert.match(unavailable,/未取得/);
// An incomplete older cache must not erase verified actuals or present a partial forecast.
ctx.displayedYear=2026;ctx.yearSelect.value='2026';ctx.forecastToggle.checked=true;bonusToggle.checked=true;unavailable='';
ctx.doRender();assert.equal(unavailable,'');assert.equal(el('total-gross').textContent,'125000');assert.match(ctx.periodLabel.textContent,/見込みデータ未取得/);assert.match(ctx.forecastStatus.textContent,/未取得/);
ctx.dashboardLoadedYears=['2025','2026'];ctx.registeredYears=['2001','2025','2026'];ctx.doRender();assert.equal(el('total-gross').textContent,'145000');assert.doesNotMatch(ctx.periodLabel.textContent,/未取得/);
ctx.periodMode='calendar';ctx.doRender();assert.match(unavailable,/未取得/,'calendar must not silently omit an old retroactive payment');
ctx.periodMode='fiscal';ctx.cacheAccess=null;ctx.dashboardHasView=false;
// Execute the real detail action: actual records, forecast-only values and the guarded edit route.
const drilldown=src.slice(src.indexOf('function showMissingRecords('),src.indexOf('function updateSummary('));
let request,guard,authorized=true;
const drillCtx={summary,withEstimates,periodMode:'fiscal',yearSelect:{value:'2026'},dashboardLoading:false,dashboardStale:false,deletionBusy:()=>false,
 captureOperationAuthorization:()=>()=>authorized,employerName:()=>'<synthetic>',
 fiscalYearOfTargetMonth:()=>2026,editPeriodQuery:()=> 'mode=fiscal&year=2026',showOperationMessage:(req,g)=>{request=req;guard=g;}};
runInNewContext(stripTypeScriptTypes(drilldown,{mode:'strip'})+'\nglobalThis.open=showMissingRecords;',drillCtx);
const trigger={isConnected:true};
records[2].fileName='synthetic-statement.pdf';
drillCtx.open('total','taxable',fiscal,[sample,unknown],trigger);
assert.equal(request.links.length,1);assert.match(request.links[0].params,/^id=3&mode=fiscal&year=2026&hintYear=2026$/);
assert.equal(request.links[0].label,'synthetic-statement.pdf');assert.match(request.links[0].description,/2026年12月 · 副業 · <synthetic> · 給与/);assert.deepEqual(Array.from(request.details),['未入力の明細：1件']);assert.match(request.afterLinks.join('\n'),/見込みの算出不足：1件/);
assert.equal(request.afterLinks.length,1);assert.doesNotMatch(request.afterLinks.join('\n'),/0を入力/);
assert.equal(guard(),true);trigger.isConnected=false;assert.equal(guard(),false);trigger.isConnected=true;authorized=false;assert.equal(guard(),false);authorized=true;
drillCtx.open('main','taxable',[records[0]],[unknown],trigger);assert.equal(request.links.length,0);assert.match(request.details[0],/未入力はありません/);assert.match(request.afterLinks[0],/見込みの算出不足：1件/);
drillCtx.open('side','nonTaxable',[records[2],records[3]],[],trigger);assert.equal(request.links.length,1);assert.match(request.links[0].params,/^id=3&/);assert.equal(request.afterLinks.length,0);
drillCtx.dashboardStale=true;request=undefined;drillCtx.open('total','taxable',fiscal,[],trigger);assert.equal(request,undefined);
console.log('PASS: dashboard period/income/list separation, all-period ZIP, actual and forecast taxable amounts, missing values, employer forecast and global switches');
// Exercise the actual forecast explanation renderer, not a duplicated formatter.
const explanationSource=src.slice(src.indexOf('function renderForecastExplanation('),src.indexOf('/** Reuse the actual aggregation rules'));
const domNode=()=>({textContent:'',children:[],append(...nodes){this.children.push(...nodes);},replaceChildren(){this.children=[];},querySelector(){return this.children.find(node=>node.className==='forecast-methodology')??null;}});
const forecastDetails=domNode();
const explanationCtx={forecastPanel:{},forecastDetails,forecastStatus:{},periodMode:'fiscal',bonusToggle:{checked:true},SALARY_FORECAST_LABELS:{latest:'latest'},yen:n=>`${n}円`,document:{createElement:domNode}};
runInNewContext(stripTypeScriptTypes(explanationSource,{mode:'strip'})+'\nglobalThis.renderExplanation=renderForecastExplanation;',explanationCtx);
const makeEstimate=(gross,i,kind,partial=false)=>({month:`2026-${String(i+10).padStart(2,'0')}`,job:'main',kind,values:{gross,net:null,taxable:null,nonTaxable:null,incomeTax:null,residentTax:null,socialInsurance:null,transportation:0,reimbursedExpenses:0},incomplete:{gross:partial}});
for(const mode of ['fiscal','calendar']){
 explanationCtx.periodMode=mode;
 const period=mode==='fiscal'?'年度':'暦年';
 for(const [values,partial,expected] of [[[null,null],false,'算出不可'],[[0,0],false,'0円'],[[100,200],false,'300円'],[[null,200],false,'200円 ※'],[[0,null],false,'0円 ※'],[[100,200],true,'300円 ※']]){
  const estimates=values.map((v,i)=>makeEstimate(v,i,'salary',partial));
  const bonusEstimates=values.map((v,i)=>makeEstimate(v,i,'bonus',partial));
  const main={salaryMethod:'latest',sampleMonths:['2026-09'],pendingMonths:estimates.map(e=>e.month),estimates,bonusEstimates,bonusMonths:[10,11],bonusSampleMonth:'2026-09'};
  const side={salaryMethod:'latest',reason:'対象なし',bonusEstimates:[],bonusMonths:[],estimates:[]};
  const previousMethodology=forecastDetails.querySelector();
  if(previousMethodology)previousMethodology.open=true;
  explanationCtx.renderExplanation({jobs:{main,side},estimates:[...estimates,...bonusEstimates]});
  assert.equal(forecastDetails.querySelector().open,Boolean(previousMethodology),'a refreshed explanation keeps its expanded state');
  const rows=forecastDetails.children.filter(e=>e.className==='forecast-job-row');
  assert.ok(rows[0].children[1].textContent.includes(`${period}への加算 ${expected}｜参照`));
  assert.ok(rows[1].children[1].textContent.includes(`額面合計 ${expected}｜1回`));
  if(values[0]===null)assert.match(rows[0].children[1].textContent,/月額総支給額 算出不可/);
  assert.equal(rows[2].children[1].textContent,'latest｜対象なし');
 }
}
console.log('PASS: actual salary and bonus explanation distinguishes unavailable, zero, known and partial totals in fiscal/calendar modes');
