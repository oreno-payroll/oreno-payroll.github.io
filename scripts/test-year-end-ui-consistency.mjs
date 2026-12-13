/** Year-end UI, draft-only edits, forecast and safe PDF deletion regressions. Synthetic records only. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const ui = read('src/year-end-assist.ts');
const html = read('public/year-end-assist/index.html');
const css = read('public/styles/year-end-assist.css');
const standard=read('public/styles/style.css');
const graph=read('src/cloud/graph.ts');
const repo = read('src/yearEnd/repository.ts');
const model = read('src/yearEnd/model.ts');
const normal = read('public/upload/index.html');

// Activity is transient; errors remain visible until a later action.
assert.match(html, /id="yea-status"[^>]*hidden/);
assert.match(ui, /function showBusy\(message:string,scope\?/);
assert.match(ui, /if\(!failed&&authorized\(\)\)\{if\(_showSuccess\)appStatus.show\('success'/);
assert.doesNotMatch(ui, /が完了しました。/);
assert.match(standard, /\.app-status\[data-state=\"loading\"\]::before/);
assert.match(html, /class="app-status yea-status"/);

// The original button uses the same upload-page icon-only button class, icon and accessible label.
const originalButton=/<button[^>]*class="btn btn--soft btn--small btn--square"[^>]*id="yea-open-draft-pdf"[^>]*><svg[^>]*><use href="#icon-external"><\/use><\/svg><\/button>/;
assert.match(html, originalButton);
assert.match(normal, /id="open-pdf"[^>]*aria-label="原本を見る"[^>]*><svg[^>]*><use href="#icon-external"><\/use><\/svg><\/button>/);
assert.doesNotMatch(html, /yea-replace|yea-copy|yea-copy-raw/);
assert.doesNotMatch(ui, /await repo\.deleteDocument\(id,year,r\.id\)/);
assert.match(ui, /pendingDeletions\.set\(r\.id,r\.revision\)/);
assert.match(ui, /pendingDeletions\.delete\(record\.id\)/);
assert.match(ui, /repo\.saveDocumentsBatch\(id,year,/);
assert.match(ui, /remove\.append\(uploadIcon\('close'\)\)/);
assert.match(ui, /fileQueue=fileQueue\.filter\(x=>x!==item\)/);

// Forecasts reuse the standard upload page's three-option radio cards.
assert.equal((html.match(/type="radio" name="yea-method"/g)??[]).length,3);
assert.doesNotMatch(html, /<select[^>]*id="yea-method"/);
assert.match(html, /<input class="input" id="yea-new-name"/);
assert.match(ui, /el\('input','input'\)/);
assert.match(html, /<span class="unit-field"><input class="input" data-field="taxable"/);
assert.match(html, /class="segmented-choice segmented-choice--three yea-method-options"/);
assert.match(standard, /\.segmented-choice input:checked \+ span/);
for(const id of ['yea-select-all-months','yea-clear-months','yea-bonus-commit'])assert.doesNotMatch(html,new RegExp(`id="${id}"`));
assert.equal((html.match(/<input[^>]*type="checkbox"[^>]*>/g)??[]).length,1);
assert.match(html,/<input type="checkbox" id="yea-review-confirm" disabled>/);
assert.doesNotMatch(html.slice(html.indexOf('id="yea-forecast-accordion"')),/<input[^>]*type="checkbox"/);
assert.doesNotMatch(ui, /noPayCheck|repo\.setNoPay\(/);
assert.match(ui, /const oldNoPay=data\.noPaymentMonths\.includes\(month\)/);
assert.match(ui, /input\.value=oldNoPay\?'0':existing\?String\(existing\.amount\):''/);
assert.match(repo, /async replaceForecast\(/);
assert.match(ui, /await repo\.replaceIncomeForecasts\(/);
assert.doesNotMatch(html, /id="yea-preview"|id="yea-bonus-preview"|id="yea-preview-result"/);
assert.match(ui, /function markForecastDirty\(\)/);
assert.match(ui, /commit\.addEventListener\('click',saveForecast\)/);
assert.match(ui, /showYearPlaceholders\(\)/);
assert.match(html, /class="yea-directory" aria-labelledby/);
assert.equal((html.match(/class="yea-forecast-actions"/g)??[]).length,1);
assert.equal((html.match(/class="yea-forecast-work"/g)??[]).length,1);

// ETag protected delete: annual data comes first; original trash follows.
const del=repo.slice(repo.indexOf('async deleteDocument('),repo.indexOf('async correctDocument('));
assert.match(del,/documents:context\.data\.documents\.filter\(r=>r\.id!==documentId\)/);
assert.match(del,/estimates:context\.data\.estimates\.filter\(e=>!e\.references\.includes\(record\.id\)\)/);
assert.match(del,/await this\.saveYear\(a,id,year,context\.file,next,context\.yearFile,context\)/);
assert.doesNotMatch(del,/await a\.graph\.trashFile/);
assert.match(del,/const cleanupPending=true/);
assert.match(model,/kind:'estimate-replaced'\|'document-corrected'\|'document-deleted'/);
const m=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(model,{mode:'strip'})).toString('base64'));
const id=m.randomPersonId(),year=m.emptyYear(id,2026);
assert.equal(m.validateYear({...year,history:[{at:'2026-11-19',kind:'document-deleted',month:'2026-11',oldValue:100,newValue:0}]},id,2026).history.length,1);

// Legacy zero-yen migration and draft-only forecast controls.
const empty=year;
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
assert.match(standard,/\.segmented-choice--three\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,1fr\)\)/);
assert.doesNotMatch(html,/id="yea-no-pay"/);
// Manual input and auto-reset behavior are exercised by the forecast-method E2E.
assert.match(ui,/methodChoices\.addEventListener\('change'/);
const start=ui.indexOf('function markForecastDirty('),end=ui.indexOf('function resetBonusForm(',start);
assert.ok(start>=0&&end>start,'forecast and bonus input handlers exist');
const local=ui.slice(start,end);
assert.doesNotMatch(local,/\brepo\.|\baction\(|\bloadYear\(/);
const loadSection=ui.slice(ui.indexOf('async function loadYear('),ui.indexOf('function renderYear('));
assert.doesNotMatch(loadSection,/yearContent\.hidden=true/);
assert.match(ui,/const editSnapshot=forecastDirty&&data\?captureForecastInput\(\):null/);
assert.match(ui,/function restoreForecastInput\(/);
assert.match(repo,/previousEstimates:Estimate\[\],previousNoPaymentMonths:string\[\]/);
assert.match(repo,/noPaymentMonths:\[\],confirmedAt:null/);
assert.doesNotMatch(ui,/bonusCommit\.addEventListener\('click'/);
assert.doesNotMatch(ui,/yea-bonus-preview|clearBonusPreview/);

// Unified PDF review and staged edits/deletions.
for(const id of ['yea-pdfs','yea-drafts','yea-discard-edit','yea-save-all','yea-forecast-accordion','yea-commit'])assert.ok(html.includes(`id="${id}"`));
assert.match(ui,/const savedEdits=new Map<string,SavedEdit>/);
assert.match(ui,/savedRecords=\(data\?\.documents\?\?\[\]\)\.filter\(r=>!pendingDeletions\.has\(r\.id\)\)/);
assert.match(ui,/function validateSavedEdit\(/);
assert.match(repo,/async saveDocumentsBatch\(/);
assert.match(ui,/input\[data-override\]/);
assert.doesNotMatch(ui,/input\[data-month\]/);
assert.doesNotMatch(ui,/repo\.deleteDocument\(id,year,r\.id\)/);
assert.doesNotMatch(html,/id="yea-pending-deletions"/);
assert.doesNotMatch(html,/yea-replace-pdf|yea-replace-trigger/);
assert.match(ui,/displayDate=\(value:string\):string=>value\.replace\(\/-\/g,'\/'\)/);
assert.doesNotMatch(ui,/window\.open\('about:blank'/);
assert.doesNotMatch(ui,/yea-pdf-dialog|PDF原本の取得/);
assert.doesNotMatch(html,/<iframe|yea-upload-target|yea-docs|yea-months|yea-unknown/);
assert.match(html,/class="upload-left yea-upload-left"/);
assert.match(ui,/count\.textContent=pendingCount\?/);
assert.match(ui,/file-list__select/);
assert.match(ui,/uploadIcon\('file'\)/);
assert.doesNotMatch(ui,/file-list__current|表示中/);
assert.doesNotMatch(ui,/file-list__icon','PDF'/);
assert.doesNotMatch(css,/\.yea-upload-left \.zone-content\{min-height/);
assert.match(repo,/async updateDocument\(/);
assert.match(repo,/await a\.graph\.write\(path,nextId\+'\.enc',/);
assert.match(repo,/await this\.saveYear\(a,id,year,context\.file,next,context\.yearFile,context\)/);
const normalMutation=repo.slice(repo.indexOf('async saveDocumentsBatch('),repo.indexOf('async correctDocument('));
assert.doesNotMatch(normalMutation,/await a\.graph\.trashFile/);
assert.match(repo,/async trashDetachedOriginal[\s\S]*?await a\.graph\.trashFile/);
assert.match(graph,/async trashFile\(/);
assert.match(repo,/const cleanupPending=Boolean\(bytes\)/);
console.log('PASS: year-end UI, legacy zero-yen forecast, draft protection, unified review and safe deletion');
