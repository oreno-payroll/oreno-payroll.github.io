/** Year-end 2026-11-19 UX: shared kind cards, local forecast fill, safe one-click save. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const html=read('public/year-end-assist/index.html'),css=read('public/styles/year-end-assist.css');
const ui=read('src/year-end-assist.ts'),pdf=read('src/yearEnd/pdf.ts'),repo=read('src/yearEnd/repository.ts');
assert.match(html,/<div class="segmented-choice" role="group" aria-label="明細種別">/);
assert.match(html,/<input type="radio" name="yea-review-kind" data-field="kind" value="salary"/);
assert.match(html,/<input type="radio" name="yea-review-kind" data-field="kind" value="bonus"/);
assert.doesNotMatch(html,/<select[^>]*data-field="kind"/);
assert.match(css,/\.yea-review-kind \.segmented-choice/);
assert.match(ui,/function syncForecastAmounts\(methodChanged=false\)/);
assert.match(ui,/syncForecastAmounts\(true\)/);
assert.doesNotMatch(ui,/check\.addEventListener\('change'/);
assert.match(ui,/for\(const input of fields\)/);
// Explicit method switches recalculate automatic estimates but retain manual and zero amounts.
assert.match(ui,/if\(input\.dataset\.userEdited==='true'\)continue/,'switching method must not erase edited monthly drafts');
assert.match(ui,/isManualSalaryEstimate\(data,existing\)/);
// Exercise the actual sync function in an isolated fake DOM. Synthetic numbers only,
// without accessing a Microsoft account or storing any payroll information.
const switchStart=ui.indexOf('function syncForecastAmounts(methodChanged=false){');
const switchEnd=ui.indexOf('function renderEstimateMonths()',switchStart);
assert.ok(switchStart>=0&&switchEnd>switchStart,'forecast sync function must be available');
const syncSource=stripTypeScriptTypes(ui.slice(switchStart,switchEnd),{mode:'strip'});
const monthInput=(month,value,edited=false)=>({dataset:{override:month,userEdited:String(edited)},value,placeholder:''});
const editDraft=monthInput('2026-10','777777',true);
const savedAmount=monthInput('2026-11','',false);
const savedZero=monthInput('2026-12','',false);
const pending=monthInput('2026-09','',false);
const controls=[editDraft,savedAmount,savedZero,pending];
let selectedMode='manual';let redrawCount=0;
const manualSaved=monthInput('2026-08','',false);controls.push(manualSaved);
const model=await import('../src/yearEnd/model.ts');
const forecastSandbox={
 isManualSalaryEstimate:model.isManualSalaryEstimate,isAutomaticSalaryMonth:m=>model.isAutomaticSalaryMonth(m,new Date(2026,8,1)),
 data:{documents:[{id:'reference',kind:'salary',taxable:250000}],estimates:[{month:'2026-11',amount:250000,method:'latest',references:['reference']},{month:'2026-08',amount:12345,method:'manual',references:[]}],noPaymentMonths:['2026-12']},
 selectedMethod:()=>selectedMode,
 estimateMonths:{querySelectorAll:()=>controls},
 forecastPreview:()=>({estimated:[{month:'2026-09',amount:111111},{month:'2026-10',amount:222222},{month:'2026-11',amount:333333},{month:'2026-12',amount:444444}]}),
 setLocalError:()=>{},forecastError:{},
 updateForecastSaveState:()=>{redrawCount++;},Map,Array,String,
};
vm.runInNewContext(syncSource+'\nthis.runForecastSync=syncForecastAmounts;',forecastSandbox);
forecastSandbox.runForecastSync(true);
assert.equal(editDraft.value,'777777','manual switch keeps an explicitly typed draft');
assert.equal(savedAmount.value,'250000','manual switch keeps a saved estimate');
assert.equal(savedZero.value,'0','manual switch keeps a saved zero month');
assert.equal(pending.value,'','unfilled manual month remains blank');
selectedMode='latest';forecastSandbox.runForecastSync(true);
assert.equal(editDraft.value,'777777','auto switch keeps an explicitly typed draft');
assert.equal(savedAmount.value,'333333','auto switch recalculates a saved automatic amount');
assert.equal(manualSaved.value,'12345','saved manual amount survives auto switch');
assert.equal(savedZero.value,'0','auto switch keeps a saved zero month');
assert.equal(pending.value,'111111','auto switch fills only unsaved, untouched months');
assert.equal(redrawCount,2,'both mode switches update the forecast preview');
forecastSandbox.runForecastSync(false);assert.equal(savedAmount.value,'250000','initial render keeps saved automatic amount');
assert.equal(model.isManualSalaryEstimate(forecastSandbox.data,{method:'latest',amount:250001,references:['reference']}),true,'legacy differing amount is preserved');
assert.equal(model.isManualSalaryEstimate(forecastSandbox.data,{method:'latest',amount:0,references:['reference']}),true,'saved zero is preserved');
assert.doesNotMatch(html,/id="yea-method-help"/);
assert.match(ui,/\$<HTMLButtonElement>\('yea-discard-edit'\)\.hidden=!changed/);
const save=ui.slice(ui.indexOf('async function saveAllDocuments()'),ui.indexOf('function bind()'));
assert.match(save,/await repo\.saveDocumentsBatch/);
assert.match(save,/data=result\.data/);
assert.doesNotMatch(save,/await loadYear\(|await refreshPeopleKeepSelection\(/);
assert.match(save,/if\(changedDrafts\.some\(requiresAmountApproval\)\)/, 'every changed draft must be approved before save');
assert.match(save,/const acknowledged=changedDrafts\.some\(d=>documentAmountWarnings\(d\)\.length>0\)/);
assert.doesNotMatch(save,/approveYearEnd\(/,'live approval replaces the save-time dialog');
assert.match(save,/forecastSnapshot/);
const remove=ui.slice(ui.indexOf("remove.addEventListener('click'"),ui.indexOf('row.append(button,rename,remove)'));
assert.match(remove,/requiredText:name,acceptLabel:'従業員を削除'/);
assert.ok(remove.indexOf('await approveYearEnd')<remove.indexOf('await repo.deletePerson(id,p)'));
assert.match(remove,/authorized\(\)&&!busy&&!selected&&people\.includes\(p\)/);
assert.match(css,/\.yea-create-dialog\{width:min\(390px/);
assert.match(repo,/for\(let i=0;i<pending\.length;\)/);
assert.match(repo,/const end=groupEnd\(pending,i\);\s*const outcomes=await Promise\.allSettled/);
assert.match(repo,/end-start<3.*total\+items\[end\]\.file\.size<=MAX_UPLOAD/);
assert.doesNotMatch(repo,/pending\.push\(\{file:x\.file,bytes/);
assert.match(repo,/await this\.saveYear\(a,id,year,context\.file,working,context\.yearFile,context\)/);
// Exercise exact adapter with synthetic side-bonus and guard for non-taxable rows.
let nonTaxable=undefined,transportation=undefined,gross='120000';
const stripped=stripTypeScriptTypes(pdf.replace(/^import .*?;\s*$/gm,'').replace(/new URL\('[^']+',import\.meta\.url\)\.href/g,"'http://localhost/fake'"),{mode:'strip'})
 .replace(/export async function parseAssistedPdf/,'async function parseAssistedPdf')+'\nglobalThis.parse=parseAssistedPdf;';
const api={};
const ctx={globalThis:api,URL,TextDecoder,Uint8Array,Set,Number,RegExp,
 GlobalWorkerOptions:{workerSrc:''},getDocument:()=>({promise:Promise.resolve({numPages:1,async getPage(){return {async getTextContent(){return {items:[{str:'支給合計',transform:[1,0,0,1,50,510],width:100,height:12}]};}};}}),async destroy(){}}),
 parsePayroll:()=>({profile:'side',layout:{status:'matched'},fields:{kind:'bonus',gross,nonTaxable,transportation,paymentDate:'2026-12-20',targetMonth:'2026-12'},warnings:[],missingFields:[]})};
vm.runInNewContext(stripped,ctx);
const sample={size:32,async arrayBuffer(){return new TextEncoder().encode('%PDF-1.7 synthetic content').buffer;}};
const bonus=await api.parse(sample);
assert.equal(bonus.taxable,120000,'bonus gross becomes taxable if no non-taxable payment');
assert.equal(bonus.warnings.length,0);
nonTaxable='1000';
const suspicious=await api.parse(sample);
assert.equal(suspicious.taxable,null,'a non-taxable bonus component must block automatic gross inference');
assert.match(suspicious.warnings.join(' '),/課税支給合計を原本で確認/);
transportation=undefined;nonTaxable=undefined;gross=undefined;
const missing=await api.parse(sample);
assert.equal(missing.taxable,null);
console.log('PASS: normal-mode kind radio cards, immediate forecast fill, edit undo, compact delete, one-click batch save, conditional bonus gross');
