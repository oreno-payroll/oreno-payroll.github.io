/** Year-end direct-save UI regression: synthetic data only, no Graph access. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
const html=read('public/year-end-assist/index.html'),ui=read('src/year-end-assist.ts');
const css=read('public/styles/year-end-assist.css'),standard=read('public/styles/style.css');
const repo=read('src/yearEnd/repository.ts');
const model=read('src/yearEnd/model.ts');
const m=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(model,{mode:'strip'})).toString('base64'));
const id=m.randomPersonId();
const empty=m.emptyYear(id,2026);
const doc={id:m.randomDocumentId(),personId:id,kind:'salary',paymentDate:'2026-10-25',targetMonth:'2026-10',taxable:250000,
 gross:250000,transportation:0,nonTaxable:0,healthInsurance:0,pension:0,employmentInsurance:0,incomeTax:0,residentTax:0,
 fileName:'fake.pdf',pdfSize:1000,fileHash:'a'.repeat(64),confirmedAt:'2026-10-25',updatedAt:'2026-10-25',source:'pdf-reviewed',revision:1};
const legacy={...empty,documents:[doc],noPaymentMonths:['2026-11'],estimates:[{month:'2026-12',amount:200000,method:'manual',references:[],updatedAt:'2026-11-01'}]};
assert.equal(m.calculateYear(legacy).total,450000);
const clean={...legacy,noPaymentMonths:[]};
const zero=m.forecastPreview(clean,'manual',['2026-11','2026-12'],{'2026-11':0,'2026-12':100000});
assert.deepEqual(zero.estimated.map(x=>x.amount),[0,100000]);
const migrated={...legacy,estimates:zero.estimated,noPaymentMonths:[]};
assert.equal(m.validateYear(migrated,id,2026),migrated);
assert.equal(m.calculateYear(migrated).total,350000);
assert.throws(()=>m.forecastPreview(legacy,'manual',['2026-11'],{'2026-11':0}),/支給なし/);
assert.match(html,/class="segmented-choice segmented-choice--three yea-method-options"/);
assert.match(standard,/\.segmented-choice input:checked \+ span/);
assert.match(standard,/\.segmented-choice--three\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,1fr\)\)/);
assert.equal((html.match(/type="radio" name="yea-method"/g)||[]).length,3);
assert.doesNotMatch(html,/id="yea-preview"|id="yea-preview-result"|id="yea-bonus-preview"|id="yea-no-pay"/);
assert.doesNotMatch(ui,/noPayCheck|repo\.setNoPay\(/);
// Manual input and auto-reset behavior are exercised by the forecast-method E2E.
assert.match(ui,/methodChoices\.addEventListener\('change'/);
const start=ui.indexOf('function markForecastDirty('),end=ui.indexOf('function resetBonusForm(',start);
assert.ok(start>=0&&end>start,'forecast and bonus input handlers exist');
const local=ui.slice(start,end);
assert.doesNotMatch(local,/\brepo\.|\baction\(|\bloadYear\(/);
assert.match(ui,/showYearPlaceholders\(\)/);
const loadSection=ui.slice(ui.indexOf('async function loadYear('),ui.indexOf('function renderYear('));
assert.doesNotMatch(loadSection,/yearContent\.hidden=true/);
assert.match(ui,/const editSnapshot=forecastDirty&&data\?captureForecastInput\(\):null/);
assert.match(ui,/function restoreForecastInput\(/);
assert.match(ui,/commit\.addEventListener\('click',saveForecast\)/);
assert.match(repo,/async replaceForecast\(/);
assert.match(repo,/previousEstimates:Estimate\[\],previousNoPaymentMonths:string\[\]/);
assert.match(repo,/noPaymentMonths:\[\],confirmedAt:null/);
assert.doesNotMatch(ui,/bonusCommit\.addEventListener\('click'/);
assert.match(ui,/repo\.replaceIncomeForecasts\(/);
assert.doesNotMatch(ui,/yea-bonus-preview|clearBonusPreview/);
console.log('PASS: shared radio cards, no autosave while editing, direct save, zero-yen migration, snapshot protection, loading-only view');
