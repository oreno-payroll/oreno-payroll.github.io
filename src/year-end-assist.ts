import {noticeReason,recordNotification,type NoticeCode,type NoticeReason} from './ui/notificationHistory';
import {createDraftReviewConsent,yearEndReviewRows,renderReviewConfirmation} from './ui/payrollReview';
import {confirmOperation,type OperationDialogRequest} from './ui/operationDialog';
import {captureOperationAuthorization} from './cloud/auth';
import type {PayrollWriteState} from './cloud/graph';
import {NAVIGATION_MUTATION_KEY,sharedNavigationEpoch} from './cloud/snapshot';
import { createAppStatus, type AppStatusKind } from './ui/appStatus';
/** UI entry for isolated year-end support. No imports from the personal payrollStore. */
import {YearEndRepository,YearMemoConflictError,YearForecastConflictError,type DirectoryPerson} from './yearEnd/repository';
import {parseAssistedPdf} from './yearEnd/pdf';
import {openYearEndPdf} from './pdf/yearEndHandoff';
import {asVerifiedPdfBlob} from './pdf/safePdf';
import {yearEndPdfName,yearEndVisiblePdfName,yearEndUpdatedPdfName} from './storage/fileNaming';
import {createYearEndPdfZip} from './yearEnd/pdfExport';
import {calculateYear,monthOf,parseYen,yearMonth,validYear,validDate,forecastPreview,editorForecastPreview,isAutomaticSalaryMonth,isManualSalaryEstimate,sameForecastContext,bonusEstimatePreview,documentAmountWarnings,inconsistentDetectedNames,normalizeDetectedName,
 type PersonId,type PersonProfile,type YearData,type DocumentRecord,type DraftDocument,type EstimateMethod} from './yearEnd/model';
import {registerPage,type ScreenScope} from './ui/spa';

function mountScreen(scope:ScreenScope):void{
const repo=new YearEndRepository();
const $=<T extends HTMLElement>(id:string):T=>{const e=document.getElementById(id);if(!e)throw new Error('画面構成が不正です。');return e as T;};
const status=$<HTMLParagraphElement>('yea-status');
const directory=$<HTMLElement>('yea-directory');
const personList=$<HTMLElement>('yea-person-list');
const yearSelect=$<HTMLSelectElement>('yea-calendar-year');
const yearContent=$<HTMLElement>('yea-content');
const uiPdf=$<HTMLInputElement>('yea-pdfs');
const drafts=$<HTMLUListElement>('yea-drafts');
const commit=$<HTMLButtonElement>('yea-commit');
const forecastError=$<HTMLElement>('yea-forecast-error');
const forecastState=$<HTMLElement>('yea-forecast-state');
const bonusList=$<HTMLElement>('yea-bonus-rows');
const bonusAdd=$<HTMLButtonElement>('yea-bonus-add');
const bonusTotal=$<HTMLElement>('yea-bonus-total');
const bonusError=$<HTMLElement>('yea-bonus-error');
const estimateMonths=$<HTMLElement>('yea-estimate-months');
const methodChoices=$<HTMLElement>('yea-method');
const selectedMethod=():EstimateMethod=>(methodChoices.querySelector<HTMLInputElement>('input[type=radio]:checked')?.value??'latest') as EstimateMethod;
const currentName=$<HTMLElement>('yea-current-name');
const backDirectory=$<HTMLButtonElement>('yea-back-directory');
const currentYear=new Date().getFullYear();
let people:DirectoryPerson[]=[];
let selected:PersonId|null=null;
let activeYear=currentYear;
let data:YearData|null=null;
let otherYearNames:string[]=[];
let loadOtherYearNames:(()=>Promise<string[]>)|undefined;
let forecastDirty=false;
let bonusDirty=false;
/** Keep the same comparison base as the unsaved editor, even when another save reloads data. */
let forecastBaseline:YearData|null=null;

let busy=false;
let viewReading=false;
const screenActive=()=>scope.active;
/** OneDriveへの明細保存操作だけを表す。PDF解析や読み込みには使わない。 */
let savingDocuments=false;
type QueueItem={id:number;file:File;draft:DraftDocument|null;personId:PersonId;year:number;hash:string;status:'reading'|'ready'|'duplicate'|'error';error:string;fieldErrors:Set<string>;nameCheckPending?:boolean};
let fileQueue:QueueItem[]=[];
let activeDraft:number|null=null;
let activeSavedId:string|null=null;
type SavedEdit={draft:DraftDocument;fieldErrors:Set<string>;expectedRevision:number;baseline:DraftDocument};
const savedEdits=new Map<string,SavedEdit>();
/** A cross-tab-safe deletion draft; no remote write happens until Save. */
const pendingDeletions=new Map<string,number>();
/** Multi-delete stays compact even when replacing a full year of PDFs. */
let pendingGroupExpanded=false;
let draftSerial=0;
let uploadContext='';
const uploadAccordion=$<HTMLDetailsElement>('yea-upload-accordion');
const forecastAccordion=$<HTMLDetailsElement>('yea-forecast-accordion');
let peopleLoaded=false;
let peopleStale=false;
let directoryObservedEpoch=sharedNavigationEpoch();
const peopleFreshness=$<HTMLElement>('yea-people-freshness');
const yearRetry=$<HTMLButtonElement>('yea-year-retry');
const yearError=$<HTMLElement>('yea-year-error');
function updateDirectoryControls():void{
 const editing=Boolean(personList.querySelector('.yea-person-rename'));
 const blocked=busy||!peopleLoaded||peopleStale;
 directory.setAttribute('aria-busy',String(busy));
 for(const control of Array.from(directory.querySelectorAll<HTMLButtonElement|HTMLInputElement>('button,input'))){
  const inEditor=Boolean(control.closest('.yea-person-rename'));
  control.disabled=control.id==='yea-people-refresh'?busy||editing:
   (inEditor&&control.type==='button'?busy:blocked||(editing&&!inEditor));
 }
 for(const control of Array.from($('yea-create-dialog').querySelectorAll<HTMLButtonElement|HTMLInputElement>('button,input')))control.disabled=busy||(peopleStale&&control.id!=='yea-create-close');
}
function updateYearControls():void{
 scope.syncNavigation();
 updateMemoControls();
 uiPdf.disabled=busy||!data;
 $<HTMLButtonElement>('yea-mobile-file-picker').disabled=uiPdf.disabled;
 const drop=$('yea-pdf-dropzone');drop.setAttribute('aria-disabled',String(uiPdf.disabled));drop.tabIndex=uiPdf.disabled?-1:0;
 yearSelect.disabled=busy;backDirectory.disabled=busy;yearRetry.disabled=busy;
 for(const radio of Array.from(methodChoices.querySelectorAll<HTMLInputElement>('input[type=radio]')))radio.disabled=busy||!data;
}
const reviewForm=$<HTMLFormElement>('yea-review-form');
const reviewValidation=$<HTMLParagraphElement>('yea-review-validation');
const reviewConfirmation=$<HTMLElement>('yea-review-confirmation');
const reviewConfirm=$<HTMLInputElement>('yea-review-confirm');
const amountConsent=createDraftReviewConsent<DraftDocument>();
const saveAll=$<HTMLButtonElement>('yea-save-all');
const saveResult=$<HTMLElement>('yea-save-result');
const saveRecovery=$<HTMLElement>('yea-save-recovery');
const saveRecoveryStatus=$<HTMLElement>('yea-save-recovery-status');
const saveRecheck=$<HTMLButtonElement>('yea-save-recheck');
let saveRecoveryRequired:PayrollWriteState|null=null;
let documentSaveError="";
function resetSaveRecovery(){
 saveRecoveryRequired=null;documentSaveError="";
 saveRecovery.hidden=true;saveRecoveryStatus.textContent='';saveRecoveryStatus.setAttribute('role','status');saveResult.hidden=true;saveResult.replaceChildren();
}
function resetSaveRecoveryStateAfterSuccess(){
 saveRecoveryRequired=null;documentSaveError="";
 saveRecovery.hidden=true;saveRecoveryStatus.textContent='';saveRecoveryStatus.setAttribute('role','status');
}
function showSkippedResult(savedCount:number,updatedCount:number,excluded:Array<{name:string;reason:string}>){
 saveResult.replaceChildren();
 if(!excluded.length){saveResult.hidden=true;return;}
 saveResult.hidden=false;
 saveResult.append(el('strong','',`保存完了：新規 ${savedCount}件・変更 ${updatedCount}件、重複除外 ${excluded.length}件`));
 const heading=el('p','', '保存対象外となったPDF');
 const list=el('ul','yea-excluded-list');
 for(const item of excluded){
  const row=el('li');row.append(el('strong','',item.name),el('span','',item.reason));list.append(row);
 }
 saveResult.append(heading,list);
}

const reviewFields=['kind','paymentDate','targetMonth','taxable','gross','transportation','nonTaxable','healthInsurance','pension','employmentInsurance','incomeTax','residentTax'] as const;
type ReviewField=typeof reviewFields[number];

const displayDate=(value:string):string=>value.replace(/-/g,'/');
const formatBytes=(bytes:number):string=>bytes<1024*1024?`${Math.max(1,Math.round(bytes/1024))} KB`:`${(bytes/1024/1024).toFixed(1)} MB`;
function uploadIcon(name:'file'|'close'):SVGSVGElement{
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
 svg.classList.add('icon');svg.setAttribute('aria-hidden','true');
 const use=document.createElementNS('http://www.w3.org/2000/svg','use');
 use.setAttribute('href',`#icon-${name}`);svg.append(use);return svg;
}
let memoKey='';
let memoBaseline='';
let memoDirty=false;
const memoInput=$<HTMLTextAreaElement>('yea-year-memo');
const memoButton=$<HTMLButtonElement>('yea-save-memo');
const memoState=$<HTMLElement>('yea-memo-state');
const memoConflictPanel=$<HTMLElement>('yea-memo-conflict');
const memoLatest=$<HTMLTextAreaElement>('yea-memo-latest');
const memoReview=$<HTMLButtonElement>('yea-memo-review');
let memoConflict:{latest:string;authorized:()=>boolean}|null=null;
function clearMemoConflict(){memoConflict=null;memoConflictPanel.hidden=true;memoLatest.value='';memoReview.disabled=true;}
function updateMemoControls(){
 if(memoConflict&&!memoConflict.authorized())clearMemoConflict();
 memoInput.disabled=busy||!data;
 memoButton.disabled=busy||Boolean(saveRecoveryRequired)||!data||!memoDirty||Boolean(memoConflict);
 memoReview.disabled=busy||Boolean(saveRecoveryRequired)||!data||!memoConflict;
 memoState.textContent=memoConflict?'最新のメモを確認してください。':memoDirty?'未保存の変更があります。':'';
}
function showMemoConflict(latest:string,authorized:()=>boolean){
 if(!authorized())return;
 memoConflict={latest,authorized};memoDirty=true;
 memoLatest.value=latest;memoConflictPanel.hidden=false;updateMemoControls();
}
function reviewMemoConflict(){
 if(busy||saveRecoveryRequired||!selected||!data||!memoConflict||!memoConflict.authorized())return;
 // Reviewing does not write. The next explicit Save still checks the reviewed value remotely.
 memoBaseline=memoConflict.latest;clearMemoConflict();
 memoDirty=memoInput.value!==memoBaseline;updateMemoControls();
}
const yen=(amount:number)=>`${Math.round(amount).toLocaleString('ja-JP')}円`;
const totalDetails=$<HTMLElement>('yea-taxable-breakdown');
const zipDownload=$<HTMLButtonElement>('yea-download-pdfs');
const appStatus=createAppStatus(status,'yearEnd');
let recoveryNoticeTarget:object|undefined;
function say(message:string,kind:Exclude<AppStatusKind,'loading'>='info',reason?:NoticeReason){if(message)appStatus.show(kind,message,false,{reason});else appStatus.clear();}
function showBusy(message:string,scope?:ReturnType<typeof appStatus.begin>){appStatus.show('loading',`${message}…`,false,{scope});}
function el<K extends keyof HTMLElementTagNameMap>(tag:K,klass='',label=''):HTMLElementTagNameMap[K]{const node=document.createElement(tag);if(klass)node.className=klass;if(label)node.textContent=label;return node;}
function setLocalError(node:HTMLElement,message=''){node.hidden=!message;node.textContent=message;if(message)node.setAttribute('role','alert');else node.removeAttribute('role');}
function proposedForecastChanged():boolean{
 if(!data)return false;
 if(data.noPaymentMonths.length)return true;
 const months=Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'));
 const proposal=months.filter(x=>x.value.trim()).map(x=>({month:x.dataset.override!,amount:parseYen(x.value)}));
 if(proposal.length!==data.estimates.length)return true;
 const method=selectedMethod();
 return proposal.some(e=>!data!.estimates.some(old=>old.month===e.month&&old.amount===e.amount&&(!forecastDirty||!isAutomaticSalaryMonth(e.month)||old.method===method)));
}
function salaryUpdateRequested():boolean{
 // A bonus-only edit must never rebuild salary estimates merely because the
 // unedited auto-preview differs from a stored manual/latest mixed-year entry.
 return forecastDirty||(!bonusDirty&&proposedForecastChanged());
}
/** One validation contract for live button state and the save handler.
 * Keep per-month errors visible and reject number-input badInput/overflow. */
function validateForecastEditor():boolean{
 if(!data)return true;
 let salaryInvalid=false;
 for(const input of Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'))){
  const raw=input.value.trim();
  const invalid=input.validity.badInput||!input.validity.valid||(raw!==''&&parseYen(raw)===null);
  input.setAttribute('aria-invalid',String(invalid));
  const monthError=input.closest('.yea-month')?.querySelector<HTMLElement>('[data-month-error]');
  if(monthError)setLocalError(monthError,invalid?'0円以上の整数を入力してください。':'');
  if(invalid)salaryInvalid=true;
 }
 const bonusMessage=bonusInputError();
 if(bonusMessage)setLocalError(bonusError,bonusMessage);
 else if(!busy)setLocalError(bonusError);
 return !salaryInvalid&&!bonusMessage;
}
function updateForecastSaveState(){
 if(forecastConflict&&!forecastConflict.authorized())clearForecastConflict();
 const valid=validateForecastEditor();
 commit.disabled=Boolean(forecastConflict)||busy||Boolean(saveRecoveryRequired)||!selected||!data||!(salaryUpdateRequested()||bonusDirty)||!valid;
 forecastState.textContent=forecastConflict?'最新の見込みを確認してください。':forecastDirty||bonusDirty?'未保存の変更があります。':'';
 $<HTMLButtonElement>('yea-forecast-review').disabled=busy||Boolean(saveRecoveryRequired)||!forecastConflict;
 updateUnsavedForecastPreview();
 for(const input of Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'))){
  input.disabled=busy||!data;
  updateAutomaticReset(input);
 }
 for(const field of Array.from(bonusList.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLButtonElement>('input,select,button')))field.disabled=busy||!data;
 bonusAdd.disabled=busy||!data||bonusList.childElementCount>=12;
 const bonusRows=captureBonusInput();
 bonusTotal.textContent=bonusInputError()?'—':yen(bonusRows.reduce((sum,row)=>sum+(parseYen(row.amount)??0),0));
}
/** Read-only arithmetic: never publish unsaved figures as the annual taxable total. */
function updateUnsavedForecastPreview():void {
 const salaryNote=$<HTMLElement>('yea-draft-forecast');
 const annualNote=$<HTMLElement>('yea-draft-annual');
 salaryNote.hidden=true;annualNote.hidden=true;
 if(!data||busy)return;
 const saved=calculateYear(data);
 const salaryDraft=salaryUpdateRequested();
 let proposedSalary=salaryDraft?0:saved.salaryForecast;
 let valid=true;
 for(const input of Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'))){
  const raw=input.value.trim();
  if(!salaryDraft)continue;
  if(input.validity.badInput||!input.validity.valid){valid=false;break;}
  if(!raw)continue;
  const amount=parseYen(raw);
  if(amount===null){valid=false;break;}
  proposedSalary+=amount;
 }
 const bonusRows=captureBonusInput();
 if(bonusInputError())valid=false;
 if(!valid){
  return;
 }
 const proposedForecast=proposedSalary+bonusRows.reduce((sum,row)=>sum+(parseYen(row.amount)??0),0);
 if(proposedForecast===saved.forecast&&!salaryDraft&&!bonusDirty)return;
 salaryNote.textContent=`未保存の試算：${yen(proposedForecast)}${proposedForecast===saved.forecast?'（月別内訳・計算根拠に変更あり）':''}`;
 annualNote.textContent=proposedForecast===saved.forecast?'年間合計は同額ですが、月別内訳・計算根拠は未保存です。':`保存すると ${yen(saved.actual+proposedForecast)}（現在の年間合計には未反映）`;
 salaryNote.hidden=false;annualNote.hidden=false;
}
function markForecastDirty(){forecastDirty=true;setLocalError(forecastError);updateForecastSaveState();}
type BonusInputRow={month:string;amount:string;invalid:boolean};
type BonusInputSnapshot=BonusInputRow[];
function captureBonusInput():BonusInputSnapshot{
 return Array.from(bonusList.querySelectorAll<HTMLElement>('[data-bonus-row]')).map(row=>{
  const month=row.querySelector<HTMLSelectElement>('select')!,amount=row.querySelector<HTMLInputElement>('input')!;
  return {month:month.value,amount:amount.value,invalid:amount.validity.badInput||!amount.validity.valid||amount.dataset.invalid==='true'};
 });
}
function bonusInputError():string{
 if(!data)return '';
 const seen=new Set<string>();let message='';
 const rows=captureBonusInput();
 Array.from(bonusList.querySelectorAll<HTMLElement>('[data-bonus-row]')).forEach((row,i)=>{
  const {month,amount,invalid}=rows[i];
  const badMonth=!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)||!month.startsWith(String(activeYear)+'-')||seen.has(month)||data!.documents.some(d=>d.kind==='bonus'&&monthOf(d.paymentDate)===month);
  const badAmount=invalid||parseYen(amount)===null;
  row.querySelector('select')!.setAttribute('aria-invalid',String(badMonth));
  row.querySelector('input')!.setAttribute('aria-invalid',String(badAmount));
  seen.add(month);
  if(!message)message=badMonth?'賞与の支給予定月が未選択、重複、または登録済みです。':badAmount?'賞与の見込み額は0円以上の整数で入力してください。':'';
 });
 return message;
}
function appendBonusRow(value:BonusInputRow){
 const row=el('div','yea-bonus-fields');row.dataset.bonusRow='';
 const monthLabel=el('label','', '支給予定月'),month=el('select','select');
 month.setAttribute('aria-label','賞与の支給予定月');
 const blank=el('option','','選択');blank.value='';month.append(blank);
 for(let n=1;n<=12;n++){const opt=el('option','',`${n}月`);opt.value=yearMonth(activeYear,n);month.append(opt);}
 month.value=value.month;monthLabel.append(month);
 const amountLabel=el('label','','課税支給見込み'),unit=el('span','unit-field'),amount=el('input','input');
 amount.type='number';amount.inputMode='numeric';amount.min='0';amount.max='999999999';amount.step='1';amount.value=value.amount;amount.dataset.invalid=String(value.invalid);amount.setAttribute('aria-label','賞与の見込み額');
 unit.append(amount,el('span','','円'));amountLabel.append(unit);
 const remove=el('button','btn btn--ghost');remove.type='button';remove.setAttribute('aria-label','賞与見込みを削除');remove.append(uploadIcon('close'));
 row.append(monthLabel,amountLabel,remove);bonusList.append(row);
 month.addEventListener('change',markBonusDirty);
 amount.addEventListener('input',()=>{amount.dataset.invalid='false';markBonusDirty();});
 remove.addEventListener('click',()=>{if(busy)return;row.remove();markBonusDirty();});
}
function renderBonusRows(rows:BonusInputSnapshot){bonusList.replaceChildren();for(const row of rows)appendBonusRow(row);}
function markBonusDirty(){bonusDirty=true;setLocalError(bonusError);updateForecastSaveState();}
function resetBonusForm(){bonusDirty=false;renderBonusRows([]);setLocalError(bonusError);updateForecastSaveState();}
function restoreBonusInput(snapshot:BonusInputSnapshot){renderBonusRows(snapshot);bonusDirty=true;updateForecastSaveState();}
type BonusForecastChange={month:string;amount:number}|{month:string;remove:true};
function requestedBonusChanges():BonusForecastChange[]{
 if(bonusInputError())throw new Error('賞与見込みの入力内容を確認してください。');
 const rows=captureBonusInput(),months=new Set(rows.map(row=>row.month));
 return [...(forecastBaseline?.bonusEstimates??[]).filter(e=>!months.has(e.month)).map(e=>({month:e.month,remove:true as const})),
  ...rows.map(row=>({month:row.month,amount:parseYen(row.amount)!}))];
}
let forecastConflict:{latest:YearData;authorized:()=>boolean}|null=null;
function clearForecastConflict(){
 forecastConflict=null;$('yea-forecast-conflict').hidden=true;$<HTMLTextAreaElement>('yea-forecast-latest').value='';
}
function showForecastConflict(latest:YearData,authorized:()=>boolean){
 if(!authorized()||selected!==latest.personId||activeYear!==latest.calendarYear)return;
 forecastConflict={latest,authorized};
 const lines:string[]=[];
 for(let m=1;m<=12;m++){
  const month=yearMonth(activeYear,m);
  const values=(kind:'salary'|'bonus')=>{
   const actual=latest.documents.filter(d=>d.kind===kind&&monthOf(d.paymentDate)===month);
   const estimate=(kind==='salary'?latest.estimates:latest.bonusEstimates).find(e=>e.month===month);
   return actual.length?`${yen(actual.reduce((sum,d)=>sum+d.taxable,0))}（実績）`:estimate?yen(estimate.amount):kind==='salary'&&latest.noPaymentMonths.includes(month)?'0円':'未登録';
  };
  lines.push(`${m}月　給与：${values('salary')}　賞与：${values('bonus')}`);
 }
 $('yea-forecast-conflict').hidden=false;$<HTMLTextAreaElement>('yea-forecast-latest').value=lines.join('\n');updateForecastSaveState();
}
/** Preserve only intentional changes while taking the reviewed latest values for untouched rows. */
function rebaseBonusDraft(baseline:YearData,latest:YearData,rows:BonusInputSnapshot):BonusInputSnapshot{
 const result:BonusInputSnapshot=[],seen=new Set(rows.map(r=>r.month));
 const actual=new Set(latest.documents.filter(d=>d.kind==='bonus').map(d=>monthOf(d.paymentDate)));
 for(const row of rows){
  if(actual.has(row.month))continue;
  const old=baseline.bonusEstimates.find(e=>e.month===row.month),fresh=latest.bonusEstimates.find(e=>e.month===row.month);
  if(old&&!row.invalid&&parseYen(row.amount)===old.amount&&rows.filter(r=>r.month===row.month).length===1){
   if(fresh)result.push({month:fresh.month,amount:String(fresh.amount),invalid:false});
  }else result.push(row);
 }
 for(const fresh of latest.bonusEstimates)if(!seen.has(fresh.month)&&!baseline.bonusEstimates.some(e=>e.month===fresh.month))result.push({month:fresh.month,amount:String(fresh.amount),invalid:false});
 return result;
}
function reviewForecastConflict(){
 if(busy||saveRecoveryRequired||!selected||!data||!forecastBaseline||!forecastConflict||!forecastConflict.authorized())return;
 const id=selected,year=activeYear,conflict=forecastConflict,baseline=forecastBaseline;
 const salary=salaryUpdateRequested()?captureForecastInput():null,bonus=bonusDirty?captureBonusInput():null;
 void action('最新の見込みを確認',async()=>{
  const latest=await repo.year(id,year);
  if(!conflict.authorized()||selected!==id||activeYear!==year||forecastConflict!==conflict)throw new Error('接続状態または表示年度が変更されました。');
  if(!sameForecastContext(conflict.latest,latest)){showForecastConflict(latest,conflict.authorized);return;}
  clearForecastConflict();forecastDirty=false;bonusDirty=false;data=latest;renderYear();
  if(salary){
   // Unedited fields come from the reviewed latest year. Explicit edits and
   // manual-reset intent survive; actual months are no longer editable.
   for(const [month,field] of Object.entries(salary.months))if(!field.edited&&!field.autoReset)delete salary.months[month];
   restoreForecastInput(salary);syncForecastAmounts(true);
  }
  if(bonus)restoreBonusInput(rebaseBonusDraft(baseline,latest,bonus));
  updateForecastSaveState();
 },false);
}
function resetForecastForm(){
 clearForecastConflict();forecastDirty=false;forecastBaseline=null;setLocalError(forecastError);
 const first=methodChoices.querySelector<HTMLInputElement>('input[type=radio]');if(first)first.checked=true;
 updateForecastSaveState();
}
type ForecastInputSnapshot={method:EstimateMethod;months:Record<string,{value:string;edited:boolean;autoReset:boolean}>};
function captureForecastInput():ForecastInputSnapshot{
 const months:ForecastInputSnapshot['months']={};
 for(const input of Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'))){
  months[input.dataset.override!]={value:input.value,edited:input.dataset.userEdited==='true',autoReset:input.dataset.autoReset==='true'};
 }
 return {method:selectedMethod(),months};
}
function restoreForecastInput(snapshot:ForecastInputSnapshot){
 const radio=methodChoices.querySelector<HTMLInputElement>(`input[value="${snapshot.method}"]`);if(radio)radio.checked=true;
 for(const input of Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'))){
  const saved=snapshot.months[input.dataset.override!];if(!saved)continue;
  input.value=saved.value;input.dataset.userEdited=String(saved.edited);input.dataset.autoReset=String(saved.autoReset);
 }
 forecastDirty=true;updateForecastSaveState();
}
function clearDrafts(){documentSaveError="";fileQueue=[];activeDraft=null;activeSavedId=null;savedEdits.clear();pendingDeletions.clear();pendingGroupExpanded=false;drafts.replaceChildren();uiPdf.value='';updateDrafts();}
function pendingEdits(){return Boolean(fileQueue.length||pendingDeletions.size||savedEdits.size);}
async function action(description:string,fn:()=>Promise<void>,_showSuccess=true,code:NoticeCode='yearEnd',target?:object|string,modalStatus?:HTMLElement,showProgress=true,readOnlyView=false){
 if(busy)return;
 busy=true;viewReading=readOnlyView;const authorized=captureOperationAuthorization(),scope=appStatus.begin(code,target);
 if(modalStatus){
  appStatus.clear();modalStatus.textContent=`${description}中…`;modalStatus.setAttribute('role','status');modalStatus.dataset.state='loading';
 }else if(showProgress)showBusy(description,scope);
 updateDirectoryControls();updateYearControls();updateForecastSaveState();
 let failed=false;
 try{await fn();}
 catch(err){
  failed=true;
  if(!screenActive())return;
  if(authorized()){
   const message=`失敗：${err instanceof Error?err.message:'通信または処理エラー'}`;
   if(modalStatus){
    const reason=noticeReason(err),uncertain=reason==='unknown';
    if(uncertain){peopleStale=true;peopleFreshness.hidden=false;peopleFreshness.textContent='登録結果を確認するため、最新データを確認してください。';}
    modalStatus.textContent=`${message}。${uncertain?'閉じて最新データを確認してください。':'入力内容は保持しています。登録結果が不明な場合は最新データを確認してから再試行してください。'}`;
    modalStatus.setAttribute('role','alert');modalStatus.dataset.state='error';recordNotification(code,'error',reason);
   }else appStatus.show('error',message,false,{scope,reason:noticeReason(err)});
  }else if(modalStatus){
   modalStatus.textContent='認証状態が変更されました。閉じて接続状態を確認してください。';modalStatus.setAttribute('role','alert');modalStatus.dataset.state='error';
  }
 }
 finally{
  busy=false;viewReading=false;
  if(screenActive()){
  if(!failed&&authorized()){if(_showSuccess)appStatus.show('success',`${description.replace(/を保存中$/,'の保存').replace(/を削除中$/,'の削除')}が完了しました`,false,{scope});else appStatus.clear(scope);}
  if(failed&&!selected)directory.hidden=false;
  if(selected&&data)updateDrafts(true);
  updateDirectoryControls();updateYearControls();updateForecastSaveState();
  }
 }
}
/** One decision for all draft categories; never ask again for the same navigation. */
function captureDetailConsent():()=>boolean{
 const authorized=captureOperationAuthorization(),id=selected,year=activeYear,loaded=data;
 const files=fileQueue.map(q=>q.file);
 const state=()=>JSON.stringify({memo:memoInput.value,memoDirty,forecastDirty,bonusDirty,forecast:captureForecastInput(),bonus:captureBonusInput(),
  queue:fileQueue.map(q=>[q.id,q.personId,q.year,q.hash,q.status,q.draft,q.error,[...q.fieldErrors]]),edits:[...savedEdits].map(([id,e])=>[id,e.expectedRevision,e.draft,[...e.fieldErrors]]),deletions:[...pendingDeletions]});
 const snapshot=state();
 return ()=>authorized()&&!busy&&selected===id&&activeYear===year&&data===loaded&&files.length===fileQueue.length&&files.every((file,i)=>fileQueue[i].file===file)&&state()===snapshot;
}
async function approveYearEnd(request:OperationDialogRequest,guard:()=>boolean):Promise<boolean>{
 return await confirmOperation(request,guard)&&guard();
}
async function checkDetailExit(guard:()=>boolean):Promise<boolean>{
 const unsaved:string[]=[];
 if(pendingEdits())unsaved.push('明細');
 if(forecastDirty||bonusDirty)unsaved.push('給与・賞与の見込み');
 if(memoDirty)unsaved.push('年別メモ');
 return guard()&&(unsaved.length===0||await approveYearEnd({title:'未保存の変更を破棄',subject:`対象：${unsaved.join('・')}`,details:['未保存の変更を破棄して移動します。'],tone:'warning',acceptLabel:'破棄して移動'},guard));
}
function canKeepQueuedPdfs(year:number):boolean{
 return Boolean(selected&&fileQueue.length&&!saveRecoveryRequired&&!savedEdits.size&&!pendingDeletions.size&&!forecastDirty&&!bonusDirty&&!memoDirty&&
  fileQueue.every(q=>q.personId===selected&&q.status==='ready'&&q.draft&&validDate(q.draft.paymentDate)&&Number(q.draft.paymentDate.slice(0,4))===year));
}
async function changeActiveYear(){
 const y=Number(yearSelect.value);
 if(busy||!selected||!validYear(y)||y===activeYear){yearSelect.value=String(activeYear);return;}
 const current=captureDetailConsent(),guard=()=>current()&&yearSelect.value===String(y);
 const keep=canKeepQueuedPdfs(y);
 if((!keep&&!await checkDetailExit(guard))||!guard()){yearSelect.value=String(activeYear);return;}
 resetSaveRecovery();activeYear=y;clearMemo();data=null;
 if(keep){for(const q of fileQueue)q.year=y;activeSavedId=null;}
 else clearDrafts();
 resetForecastForm();resetBonusForm();void action('暦年データの読み込み',loadYear,false,'yearEnd',undefined,undefined,true,true);
}
const displayPerson=(p:PersonProfile):string=>p.alias?`${p.displayName}（${p.alias}）`:p.displayName;
function clearMemo(){memoKey='';memoBaseline='';memoDirty=false;clearMemoConflict();memoInput.value='';memoButton.disabled=true;memoState.textContent='';}
function resetSelection(){clearMemo();selected=null;data=null;otherYearNames=[];loadOtherYearNames=undefined;yearContent.hidden=true;yearContent.dataset.empty="false";yearContent.dataset.loading='false';directory.hidden=false;backDirectory.hidden=true;clearDrafts();resetForecastForm();resetBonusForm();}
function renderPeople(){
 directoryObservedEpoch=sharedNavigationEpoch();
 const initial=selected;
 personList.replaceChildren();
 const active=people.filter(p=>p.state==='active');
 const empty=$<HTMLElement>('yea-person-empty');empty.hidden=active.length>0;empty.textContent='従業員が登録されていません。';
 for(const p of active){
  const row=el('div','yea-person-row');
  const button=el('button','yea-person-option');button.type='button';
  button.append(el('span','',displayPerson(p)),el('span','yea-person-chevron','›'));
  button.addEventListener('click',()=>{if(busy||peopleStale||selected||!people.includes(p)||personList.querySelector('.yea-person-rename'))return;void action('従業員の選択',()=>selectPerson(p.id),false,'yearEnd',undefined,undefined,true,true);});
  const rename=el('button','btn btn--ghost btn--small','編集');rename.type='button';rename.setAttribute('aria-label',`${displayPerson(p)}の名前を編集`);
  const remove=el('button','btn btn--ghost btn--small yea-person-delete','削除');remove.type='button';remove.setAttribute('aria-label',`${displayPerson(p)}を削除`);
  rename.addEventListener('click',()=>{
   if(busy||peopleStale||selected||!people.includes(p))return;
   const existing=personList.querySelector<HTMLFormElement>('.yea-person-rename');if(existing)return;
   const authorized=captureOperationAuthorization();
   const form=el('form','yea-person-rename');const input=el('input','input');input.required=true;input.maxLength=80;input.autocomplete='off';input.value=p.displayName;input.setAttribute('aria-label','表示名');
   const cancel=el('button','btn btn--ghost btn--small','キャンセル');cancel.type='button';
   const save=el('button','btn btn--primary btn--small','保存');save.type='submit';
   cancel.addEventListener('click',()=>{if(!busy){form.remove();row.hidden=false;updateDirectoryControls();rename.focus();}});
   form.addEventListener('submit',e=>{e.preventDefault();if(busy||peopleStale||selected||!authorized()||!people.includes(p)||!form.isConnected)return;
    const id=p.id,name=input.value;void action('従業員名の変更',async()=>{const updated=await repo.renamePerson(id,name,p.alias,p.displayName);if(!authorized())throw new Error('認証状態が変更されました。');people=people.map(row=>row.id===id?{...updated,state:row.state}:row);renderPeople();},true,'ye-person-rename');
   });
   form.append(input,cancel,save);row.after(form);row.hidden=true;updateDirectoryControls();input.focus();
  });
  remove.addEventListener('click',async()=>{
   if(busy||peopleStale||selected||!people.includes(p)||personList.querySelector('.yea-person-rename'))return;
   const authorized=captureOperationAuthorization(),id=p.id,name=displayPerson(p);
   const guard=()=>authorized()&&!busy&&!selected&&people.includes(p)&&!peopleStale&&displayPerson(p)===name&&!personList.querySelector('.yea-person-rename');
   if(!await approveYearEnd({title:'従業員データを削除',subject:name,details:['PDF原本・暦年データ・見込みを含む従業員データを削除します。','OneDriveのごみ箱やバージョン履歴には残る場合があります。'],tone:'danger',requiredText:name,acceptLabel:'従業員を削除'},guard))return;
   void action('従業員を削除中',async()=>{await repo.deletePerson(id,p);if(!authorized())throw new Error('認証状態が変更されました。');people=people.filter(row=>row.id!==id);renderPeople();},true,'ye-person-delete',id);
  });
  row.append(button,rename,remove);personList.append(row);
 }
 const pending=$<HTMLElement>('yea-pending-deletes');pending.replaceChildren();
 for(const p of people.filter(x=>x.state==='deleting')){
  const button=el('button','btn btn--danger',`${displayPerson(p)}：削除を再試行`);button.type='button';
  button.addEventListener('click',async()=>{if(busy||peopleStale||selected||personList.querySelector('.yea-person-rename'))return;const authorized=captureOperationAuthorization();const guard=()=>authorized()&&!busy&&!selected&&people.includes(p)&&!peopleStale&&p.state==='deleting'&&!personList.querySelector('.yea-person-rename');if(!await approveYearEnd({title:'従業員の削除を再試行',subject:displayPerson(p),details:['削除未完了の従業員データを再検査し、削除を続けます。'],tone:'danger',acceptLabel:'削除を再試行'},guard))return;void action('削除の再試行',async()=>{await repo.deletePerson(p.id,p);if(!authorized())throw new Error('認証状態が変更されました。');people=people.filter(row=>row.id!==p.id);renderPeople();},true,'ye-person-delete',p.id);});
  pending.append(button);
 }
 pending.hidden=!pending.childElementCount;
 if(active.some(p=>p.indexLabelMissing)){
  const migrate=el('button','btn btn--secondary btn--small','従業員一覧を高速化（初回のみ）');migrate.type='button';
  migrate.addEventListener('click',()=>{
   if(busy||peopleStale||selected||personList.querySelector('.yea-person-rename'))return;
   const authorized=captureOperationAuthorization();
   void action('従業員一覧の高速化',async()=>{await repo.upgradePeopleIndex();if(!authorized())throw new Error('認証状態が変更されました。');await loadPeople(true);});
  });
  personList.append(migrate);
 }
 if(initial&&!active.some(p=>p.id===initial))resetSelection();
 updateDirectoryControls();
}
function person(){const p=people.find(x=>x.id===selected&&x.state==='active');if(!p)throw new Error('従業員を選択してください。');return p;}
function renderYearOptions(){
 const p=person();const pdfYears=fileQueue.flatMap(q=>q.draft&&validDate(q.draft.paymentDate)&&validYear(Number(q.draft.paymentDate.slice(0,4)))?[Number(q.draft.paymentDate.slice(0,4))]:[]);
 const min=Math.max(1990,Math.min(currentYear-5,activeYear,...Object.keys(p.yearFiles).map(Number),...pdfYears));const max=Math.min(2120,Math.max(currentYear+2,activeYear,...Object.keys(p.yearFiles).map(Number),...pdfYears));
 yearSelect.replaceChildren();for(let y=max;y>=min;y--){const opt=el('option','',`${y}年`);opt.value=String(y);yearSelect.append(opt);}
 if(activeYear<min||activeYear>max)activeYear=currentYear;yearSelect.value=String(activeYear);
}
async function selectPerson(id:string){
 resetSaveRecovery();data=null;otherYearNames=[];clearDrafts();resetForecastForm();resetBonusForm();clearMemo();
 if(!id){resetSelection();return;}
 const p=people.find(x=>x.id===id&&x.state==='active');if(!p){say('削除中・未登録の従業員は編集できません。','error');resetSelection();return;}
 selected=p.id;activeYear=currentYear;uploadContext='';
 currentName.textContent=displayPerson(p);renderYearOptions();directory.hidden=true;yearContent.hidden=false;backDirectory.hidden=false;
 await loadYear();
}
async function loadPeople(forceFresh=false){
 const empty=$<HTMLElement>('yea-person-empty');
 let receiving=true;
 if(!peopleLoaded&&!personList.childElementCount){empty.hidden=false;empty.textContent='読み込み中…';}
 try{
  const next=await repo.people(true,forceFresh||peopleLoaded,(done,total)=>{
   if(screenActive()&&receiving&&!peopleLoaded)empty.textContent=`従業員を読み込み中… ${done}/${total}件`;
  });
  if(!screenActive())return;
  people=next;peopleLoaded=true;peopleStale=false;peopleFreshness.hidden=true;renderPeople();
 }catch(error){
  if(!screenActive())return;
  peopleStale=true;peopleFreshness.hidden=false;peopleFreshness.textContent=peopleLoaded?'最新データを取得できませんでした。以前の一覧を表示しています。':'従業員一覧を取得できませんでした。';
  if(!peopleLoaded&&!personList.childElementCount){empty.hidden=false;empty.textContent='最新データを確認してください。';}throw error;
 }finally{receiving=false;}
}
function showYearPlaceholders(){
 yearContent.hidden=false;yearContent.dataset.loading='true';yearError.hidden=true;yearRetry.hidden=true;yearError.textContent='暦年データを取得できませんでした。';
 for(const id of ['yea-salary','yea-bonus','yea-forecast','yea-total'])$(id).textContent='—';
 $('yea-total-missing').hidden=true;
 $('yea-total-missing-note').hidden=true;
 zipDownload.disabled=true;totalDetails.replaceChildren();
 $('yea-workspace-count').textContent='読み込み中';
 $('yea-file-count').textContent='…';
 const fileEmpty=$('yea-files-empty');
 const fileTitle=fileEmpty.querySelector('strong'),fileHelp=fileEmpty.querySelector('p');
 if(fileTitle)fileTitle.textContent='明細を読み込み中';
 if(fileHelp)fileHelp.textContent='読み込みが終わると明細が表示されます。';
 $('yea-files-empty').hidden=false;drafts.hidden=true;
 $('yea-review-empty').hidden=false;$('yea-review-content').hidden=true;

 estimateMonths.replaceChildren();
 for(let m=1;m<=12;m++){
  const card=el('div','yea-month');card.dataset.state='loading';
  card.append(el('strong','',`${m}月`),el('span','yea-month__amount','—'));estimateMonths.append(card);
 }
 memoInput.value='';memoInput.disabled=true;memoButton.disabled=true;
 renderBonusRows([]);
 updateForecastSaveState();
}
async function loadYear(){
 if(!selected)return;
 const editSnapshot=forecastDirty&&data?captureForecastInput():null;
 const bonusSnapshot=bonusDirty?captureBonusInput():null;
 data=null;otherYearNames=[];loadOtherYearNames=undefined;uiPdf.disabled=true;
 showYearPlaceholders();
 try{
  const id=selected,year=activeYear,displayed=person(),authorized=captureOperationAuthorization();
  const view=await repo.yearWithOtherYearNames(id,year,displayed);
  if(!screenActive())return;
  if(!authorized()||selected!==id||activeYear!==year)throw new Error('接続状態が変更されました。読み直してください。');
  const renamed=displayPerson(displayed)!==displayPerson(view.profile);
  if(renamed)displayed.indexLabelMissing=true;
  Object.assign(displayed,{displayName:view.profile.displayName,alias:view.profile.alias,yearFiles:view.profile.yearFiles,updatedAt:view.profile.updatedAt});
  currentName.textContent=displayPerson(displayed);
  renderYearOptions();
  if(renamed){const observed=directoryObservedEpoch;renderPeople();directoryObservedEpoch=observed;}
  data=view.data;
  renderYear();
  // The verified reader is lazy: browsing and estimate/memo edits never read other years.
  loadOtherYearNames=view.otherYearNames;
  if(fileQueue.some(q=>q.status==='ready')){
   await compareQueuedNames();
   if(!screenActive())return;
   if(!authorized()||selected!==id||activeYear!==year)throw new Error('接続状態が変更されました。読み直してください。');
   updateDrafts();
  }
  if(editSnapshot)restoreForecastInput(editSnapshot);
  if(bonusSnapshot)restoreBonusInput(bonusSnapshot);
 }catch(error){
  if(!screenActive())return;
  data=null;showYearPlaceholders();yearError.hidden=false;yearRetry.hidden=false;
  const fileEmpty=$('yea-files-empty');
  const title=fileEmpty.querySelector('strong'),help=fileEmpty.querySelector('p');
  if(title)title.textContent='明細を取得できませんでした';
  if(help)help.textContent='再読み込みしてください。';
  $('yea-workspace-count').textContent='取得失敗';$('yea-file-count').textContent='—';
  throw error;
 }finally{
  if(screenActive()){yearContent.dataset.loading='false';updateYearControls();}
 }
}
function renderYear(){
 if(!selected||!data)return;
 const fileEmpty=$('yea-files-empty');
 const fileTitle=fileEmpty.querySelector('strong'),fileHelp=fileEmpty.querySelector('p');
 if(fileTitle)fileTitle.textContent='明細はまだありません';
 if(fileHelp)fileHelp.textContent='PDFを追加してください。';
 yearContent.dataset.empty=data.documents.length===0?'true':'false';
 const contextKey=`${selected}/${activeYear}`;
 if(uploadContext!==contextKey){
  uploadContext=contextKey;uploadAccordion.open=data.documents.length===0||fileQueue.length>0;
  const savedMethod=data.estimates.find(e=>isAutomaticSalaryMonth(e.month)&&e.method!=='manual')?.method??data.estimates.find(e=>isAutomaticSalaryMonth(e.month))?.method;
  const radio=savedMethod?methodChoices.querySelector<HTMLInputElement>(`input[value="${savedMethod}"]`):null;
  if(radio)radio.checked=true;
 }

 const totals=calculateYear(data);
 const nextMemoKey=`${selected}/${activeYear}`;
 if(memoKey!==nextMemoKey){memoKey=nextMemoKey;memoDirty=false;clearMemoConflict();}
 if(!memoDirty){memoBaseline=data.memo??'';memoInput.value=memoBaseline;}
 updateMemoControls();
 $('yea-salary').textContent=yen(totals.salary);$('yea-bonus').textContent=yen(totals.bonus);
 $('yea-forecast').textContent=yen(totals.forecast);$('yea-total').textContent=yen(totals.total);
 zipDownload.disabled=data.documents.length===0||pendingDeletions.size>0;renderTaxableBreakdown();
 const missing=$<HTMLElement>('yea-total-missing'),missingNote=$<HTMLElement>('yea-total-missing-note');
 missing.hidden=missingNote.hidden=totals.unknownMonths.length===0;
 if(totals.unknownMonths.length){
  const months=totals.unknownMonths.map(month=>`${Number(month.slice(5))}月`).join('・');
  missing.textContent=`未取得の月あり（${months}）`;
  missing.title='未取得月の金額は年間課税支給額に含まれていません。';
  missingNote.hidden=true;missingNote.textContent='';
 }else{missing.textContent='';missingNote.textContent='';}
 if(!bonusDirty)renderBonusRows([...data.bonusEstimates].sort((a,b)=>a.month.localeCompare(b.month)).map(e=>({month:e.month,amount:String(e.amount),invalid:false})));
 if(!forecastDirty&&!bonusDirty)forecastBaseline=data;
 forecastDirty=false;renderEstimateMonths();updateDrafts();
}
/** 支給日の暦年に属する実績・見込みを、画面表示と同じソースから月別に再集計。 */
function renderTaxableBreakdown():void {
 totalDetails.replaceChildren();
 if(!data)return;
 const totals=calculateYear(data),table=el('table','yea-taxable-table');
 const head=el('thead'),heading=el('tr');
 for(const title of ['支給月','給与（実績／見込み）','賞与（実績／見込み）','月計'])heading.append(el('th','',title));
 head.append(heading);table.append(head);
 const body=el('tbody');let check=0;
 for(let m=1;m<=12;m++){
  const month=yearMonth(activeYear,m);
  const salary=data.documents.filter(r=>r.kind==='salary'&&monthOf(r.paymentDate)===month);
  const bonus=data.documents.filter(r=>r.kind==='bonus'&&monthOf(r.paymentDate)===month);
  const salaryEstimate=data.estimates.filter(r=>r.month===month);
  const bonusEstimate=data.bonusEstimates.filter(r=>r.month===month);
  const salaryActual=salary.reduce((s,r)=>s+r.taxable,0),bonusActual=bonus.reduce((s,r)=>s+r.taxable,0);
  const salaryForecast=salaryEstimate.reduce((s,r)=>s+r.amount,0),bonusForecast=bonusEstimate.reduce((s,r)=>s+r.amount,0);
  const monthly=salaryActual+bonusActual+salaryForecast+bonusForecast;check+=monthly;
  const row=el('tr');row.append(el('th','',`${m}月`));
  const salaryCell=salary.length?`${yen(salaryActual)}（実績）`:salaryEstimate.length?`${yen(salaryForecast)}（見込み）`:
   data.noPaymentMonths.includes(month)?'支給なし':'未取得';
  const bonusCell=bonus.length?`${yen(bonusActual)}（実績）`:bonusEstimate.length?`${yen(bonusForecast)}（見込み）`:'—';
  row.append(el('td','',salaryCell),el('td','',bonusCell),el('td','',yen(monthly)));body.append(row);
 }
 if(check!==totals.total)throw new Error('年間集計と月別内訳が一致しません。データを再読み込みしてください。');
 const foot=el('tr','yea-taxable-table__total');
 foot.append(el('th','','合計'),el('td','',yen(totals.salary+totals.salaryForecast)),
  el('td','',yen(totals.bonus+totals.bonusForecast)),el('td','',yen(check)));body.append(foot);
 table.append(body);totalDetails.append(table);
}
/** Radio switches recalculate all unconfirmed months locally, never through OneDrive. */
function syncForecastAmounts(methodChanged=false){
 if(!data)return;
 const method=selectedMethod();
 const fields=Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'));
 const months=fields.filter(input=>{
  const month=input.dataset.override!,existing=data!.estimates.find(e=>e.month===month);
  return isAutomaticSalaryMonth(month)&&input.dataset.userEdited!=='true'&&(input.dataset.autoReset==='true'||(!data!.noPaymentMonths.includes(month)&&!(existing&&isManualSalaryEstimate(data!,existing))));
 }).map(x=>x.dataset.override!);
 let calculated=new Map<string,number>();
 if(method!=='manual'&&months.length){
  try{
   const preview=forecastPreview({...data,noPaymentMonths:[]},method,months,{});
   calculated=new Map(preview.estimated.map(e=>[e.month,e.amount]));
  }catch{
   setLocalError(forecastError,'確定給与がないため自動計算できません。手動入力を選択してください。');
  }
 }
 for(const input of fields){
  const month=input.dataset.override!;
  // Changing estimation method must never discard an edited monthly draft.
  if(input.dataset.userEdited==='true')continue;
  const existing=data.estimates.find(e=>e.month===month);
  const oldZero=data.noPaymentMonths.includes(month);
  // Keep saved values on initial render; only an explicit switch recalculates
  // automatic estimates. Manual overrides and confirmed zero are independent.
  if(input.dataset.autoReset==='true'&&method!=='manual'&&isAutomaticSalaryMonth(month))input.value=calculated.has(month)?String(calculated.get(month)!):'';
  else if(input.dataset.autoReset==='true'&&method==='manual'){/* Keep the visible amount until the user edits or chooses automatic again. */}
  else if(oldZero)input.value='0';
  else if(existing&&(!isAutomaticSalaryMonth(month)||!methodChanged||method==='manual'||isManualSalaryEstimate(data,existing)))input.value=String(existing.amount);
  else if(method==='manual'||!isAutomaticSalaryMonth(month))input.value=methodChanged?'':input.value;
  else input.value=calculated.has(month)?String(calculated.get(month)!):'';
  input.placeholder=method==='manual'||!isAutomaticSalaryMonth(month)?'金額を入力':'推定できません';
 }
 updateForecastSaveState();
 for(const input of fields)updateAutomaticReset(input);
}
function updateAutomaticReset(input:HTMLInputElement){
 const button=input.closest?.('.yea-month')?.querySelector<HTMLButtonElement>('[data-auto-reset]');
 if(!button||!data)return;
 const month=input.dataset.override!,existing=data.estimates.find(e=>e.month===month);
 button.hidden=selectedMethod()==='manual'||!isAutomaticSalaryMonth(month)||input.dataset.autoReset==='true'||!(input.dataset.userEdited==='true'||data.noPaymentMonths.includes(month)||Boolean(existing&&isManualSalaryEstimate(data,existing)));
 button.disabled=input.disabled;
}
function renderEstimateMonths(){
 if(!data)return;
 estimateMonths.replaceChildren();
 for(let m=1;m<=12;m++){
  const month=yearMonth(activeYear,m);
  const salary=data.documents.find(d=>d.kind==='salary'&&monthOf(d.paymentDate)===month);
  const oldNoPay=data.noPaymentMonths.includes(month);
  const existing=data.estimates.find(e=>e.month===month);
  const card=el('div','yea-month');
  const heading=el('strong','yea-month__head',`${m}月`);card.append(heading);
  if(salary){
   card.dataset.state='actual';
   const amount=el('b','yea-month__amount',yen(salary.taxable));
   card.append(amount);
  }else{
   card.dataset.state='draft';
   const input=el('input','input') as HTMLInputElement;
   input.type='number';input.inputMode='numeric';input.min='0';input.step='1';input.max='999999999';input.dataset.override=month;
   input.value=oldNoPay?'0':existing?String(existing.amount):'';
   input.dataset.userEdited='false';
   input.setAttribute('aria-label',`${m}月の給与見込み額`);
    const monthError=el('span','yea-month__error');monthError.dataset.monthError='';monthError.hidden=true;
    monthError.id=`yea-month-error-${m}`;input.setAttribute('aria-describedby',monthError.id);
    input.addEventListener('input',()=>{input.dataset.userEdited='true';input.dataset.autoReset='false';markForecastDirty();updateAutomaticReset(input);});
    const reset=el('button','btn btn--ghost btn--small yea-auto-reset','自動に戻す');reset.type='button';reset.dataset.autoReset='';reset.hidden=true;reset.setAttribute('aria-label',`${m}月の給与見込みを自動に戻す`);
    reset.addEventListener('click',()=>{
     if(input.disabled||reset.hidden||!data)return;
     if(!data.documents.some(d=>d.kind==='salary')){setLocalError(forecastError,'確定給与がないため自動計算できません。');return;}
     input.dataset.userEdited='false';input.dataset.autoReset='true';markForecastDirty();syncForecastAmounts(true);
    });
    heading.append(reset);card.append(input,monthError);
  }
  estimateMonths.append(card);
 }
 syncForecastAmounts();
}
function forecastSelection():{months:string[];overrides:Record<string,number>;manualMonths:string[];retainedMonths:string[]}{
 const months:string[]=[],overrides:Record<string,number>={},manualMonths:string[]=[],retainedMonths:string[]=[];
 for(const input of Array.from(estimateMonths.querySelectorAll<HTMLInputElement>('input[data-override]'))){
  if(!input.value.trim())continue;
  const amount=parseYen(input.value);
  if(amount===null)throw new Error('見込み額は0円以上の整数で入力してください。');
  const month=input.dataset.override!;months.push(month);overrides[month]=amount;
  const existing=data?.estimates.find(e=>e.month===month);
  const edited=input.dataset.userEdited==='true';
  const reset=input.dataset.autoReset==='true'&&isAutomaticSalaryMonth(month)&&selectedMethod()!=='manual';
  if(existing&&!edited&&!reset&&existing.amount===amount&&(!isAutomaticSalaryMonth(month)||selectedMethod()==='manual'||(data&&isManualSalaryEstimate(data,existing))))retainedMonths.push(month);
  if(edited||(!reset&&(data?.noPaymentMonths.includes(month)||(existing&&data&&isManualSalaryEstimate(data,existing))))||!isAutomaticSalaryMonth(month))manualMonths.push(month);
 }
 return {months,overrides,manualMonths,retainedMonths};
}
function saveForecast(){
 if(!selected||!data||busy||commit.disabled)return;
 try{
   if(!validateForecastEditor())return;
   const salaryUpdate=salaryUpdateRequested();
   const {months,overrides,manualMonths,retainedMonths}=salaryUpdate?forecastSelection():{months:[] as string[],overrides:{} as Record<string,number>,manualMonths:[] as string[],retainedMonths:[] as string[]};
   const method=selectedMethod();
  const bonusChange=bonusDirty?requestedBonusChanges():undefined;
  if(!forecastBaseline)throw new Error('見込みの編集開始時点を確認できません。再読み込みしてください。');
  const clean={...data,noPaymentMonths:[]};
   const snapshot=salaryUpdate&&months.length?editorForecastPreview({...forecastBaseline,noPaymentMonths:[]},method,months,overrides,manualMonths,retainedMonths):null;
  for(const change of bonusChange??[])if('amount' in change)bonusEstimatePreview(clean,change.month,change.amount);
  const id=selected,year=activeYear,authorized=captureOperationAuthorization();
  setLocalError(forecastError);setLocalError(bonusError);
  const oldEstimates=forecastBaseline.estimates,oldNoPay=forecastBaseline.noPaymentMonths,oldBonus=forecastBaseline.bonusEstimates;
  const previousInput=captureForecastInput();
  void action('給与・賞与の見込みを保存中',async()=>{
   let saved:YearData;
   try{saved=await repo.replaceIncomeForecasts(id,year,method,months,overrides,oldEstimates,oldNoPay,snapshot?.references??[],oldBonus,
     bonusChange,salaryUpdate,manualMonths,retainedMonths);}
   catch(error){if(error instanceof YearForecastConflictError)showForecastConflict(error.latest,authorized);throw error;}
   if(!authorized()||selected!==id||activeYear!==year)throw new Error('認証状態または表示年度が変更されました。');
   clearForecastConflict();forecastDirty=false;bonusDirty=false;
   data=saved;renderYear();
   // Retain the explicit editor method and zero amounts after the save.
   if(previousInput.method!==selectedMethod()){
    const radio=methodChoices.querySelector<HTMLInputElement>(`input[value="${previousInput.method}"]`);if(radio)radio.checked=true;
    renderEstimateMonths();
   }
   updateForecastSaveState();
  },true,'ye-forecast-save');
 }catch(err){setLocalError(forecastError,err instanceof Error?err.message:'見込み額の入力内容を確認してください。');}
}
function openBlobPdf(blob:Blob,displayedName?:string){
 try{
  const id=crypto.randomUUID();
  openYearEndPdf(id,async()=>({pdf:await asVerifiedPdfBlob(blob),fileName:displayedName??(blob instanceof File?blob.name:'確認用原本.pdf')}));
 }catch(error){say(error instanceof Error?error.message:'PDF原本を開けません。','error',noticeReason(error));}
}
function openStoredPdf(id:string){
 if(!selected)return;
 const person=selected,year=activeYear;
 const record=data?.documents.find(row=>row.id===id);
 try{
  openYearEndPdf(id,async()=>({pdf:await asVerifiedPdfBlob(await repo.original(person,year,id)),fileName:record?yearEndVisiblePdfName(record.kind,record.paymentDate,record.fileName):'給与明細原本.pdf'}));
 }catch(error){say(error instanceof Error?error.message:'PDF原本を開けません。','error',noticeReason(error));}
}
const selectedQueueItem=():QueueItem|undefined=>fileQueue.find(x=>x.id===activeDraft);
const recordDraft=(r:DocumentRecord):DraftDocument=>({
 kind:r.kind,paymentDate:r.paymentDate,targetMonth:r.targetMonth,taxable:r.taxable,gross:r.gross,transportation:r.transportation,
 nonTaxable:r.nonTaxable,healthInsurance:r.healthInsurance,pension:r.pension,employmentInsurance:r.employmentInsurance,
 incomeTax:r.incomeTax,residentTax:r.residentTax,detectedName:r.detectedName??null,warnings:[]
});
const selectedRecord=()=>data?.documents.find(r=>r.id===activeSavedId&&!pendingDeletions.has(r.id));
const effectiveSavedDraft=(r:DocumentRecord)=>savedEdits.get(r.id)?.draft??recordDraft(r);
function isChanged(r:DocumentRecord,e:SavedEdit):boolean{
 return r.revision!==e.expectedRevision||e.fieldErrors.size>0||reviewFields.some(k=>e.baseline[k]!==e.draft[k]);
}
function validateSavedEdit(record:DocumentRecord,edit:SavedEdit):string|null{
 const d=edit.draft;
 if(record.revision!==edit.expectedRevision)return '別の端末で明細が更新されました。入力内容は保持しています。変更を取り消すと最新の明細を確認できます。';
 if(edit.fieldErrors.size)return '金額は円単位の整数で入力してください。';
 if(!validDate(d.paymentDate)||Number(d.paymentDate.slice(0,4))!==activeYear)return '支給日が対象年と一致しません。';
 if(!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(d.targetMonth))return '対象年月が正しくありません。';
 if(d.taxable===null)return '課税支給額を入力してください。';
 if(d.kind==='salary'&&data?.documents.some(other=>other.id!==record.id&&!pendingDeletions.has(other.id)&&effectiveSavedDraft(other).kind==='salary'&&effectiveSavedDraft(other).paymentDate.slice(0,7)===d.paymentDate.slice(0,7)))
  return '同じ支給月の給与がほかにあります。';
 if(d.kind==='salary'&&fileQueue.some(q=>q.status==='ready'&&q.draft?.kind==='salary'&&q.draft.paymentDate.slice(0,7)===d.paymentDate.slice(0,7)))
  return '新規PDFと同じ支給月です。';
 return null;
}
/** Each import starts one live comparison, concurrently with local parsing.
 * A failed comparison leaves the verified annual view and drafts intact;
 * the existing retry control repeats only this read, not the whole year. */
async function compareQueuedNames():Promise<void>{
 const reader=loadOtherYearNames,id=selected,year=activeYear,authorized=captureOperationAuthorization();
 if(!reader)return;
 const current=()=>screenActive()&&authorized()&&selected===id&&activeYear===year&&reader===loadOtherYearNames;
 for(const item of fileQueue)item.nameCheckPending=true;
 try{
  const names=await reader();
  if(!current())return;
  otherYearNames=names;
  for(const item of fileQueue)item.nameCheckPending=false;
  yearError.hidden=true;yearRetry.hidden=true;
 }catch{
  if(!current())return;
  yearError.textContent='他年度のPDF氏名照合が完了していません。入力内容は保持しています。再読み込みしてください。';
  yearError.hidden=false;yearRetry.hidden=false;
 }
}
/** Display names may be pseudonyms. Only compare names extracted from PDFs. */
function namesInWorkspace():Array<string|null|undefined>{
 return [...otherYearNames,...(data?.documents.filter(d=>!pendingDeletions.has(d.id)).map(d=>d.detectedName)??[]),
  ...fileQueue.filter(q=>q.status==='ready').map(q=>q.draft?.detectedName)];
}
function possibleNameMismatch(item:QueueItem):boolean{
 const observed=normalizeDetectedName(item.draft?.detectedName);
 if(!observed)return false;
 return namesInWorkspace().some(name=>{const other=normalizeDetectedName(name);return Boolean(other&&other!==observed);});
}
function updateNameWarning(){
 const notice=$<HTMLElement>('yea-name-warning');
 const mismatch=inconsistentDetectedNames(namesInWorkspace());
 notice.hidden=!mismatch;
 notice.textContent=mismatch?'登録されたPDF間で読み取り氏名が一致していません。原本を確認してください。':'';
}
function validateQueueItem(item:QueueItem):string|null{
 const d=item.draft;
 if(item.status!=='ready'||!d)return 'PDFを正常に読み取れていません。';
 if(item.nameCheckPending)return '他年度のPDF氏名照合を完了してください。';
 if(item.fieldErrors.size)return '金額は円単位の整数で入力してください。';
 if(!['salary','bonus'].includes(d.kind))return '給与・賞与の区分を確認してください。';
 if(!validDate(d.paymentDate))return '支給日を確認してください。';
 const paymentYear=Number(d.paymentDate.slice(0,4));
 if(paymentYear!==item.year)return `支給日は${paymentYear}年です。対象年を${paymentYear}年に変更してください。`;
 if(!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(d.targetMonth))return '対象年月を入力してください。';
 if(d.taxable===null)return '課税支給額を原本から確認してください。';
 if(data?.documents.some(record=>!pendingDeletions.has(record.id)&&record.fileHash===item.hash))return 'このPDFは保存済みです。';
 const duplicates=fileQueue.filter(x=>x!==item&&x.status==='ready'&&x.hash===item.hash);
 if(duplicates.some(x=>x.id<item.id))return '同一PDFが取り込み一覧にあります。';
 const month=d.paymentDate.slice(0,7);
 if(d.kind==='salary'){
  if(data?.documents.some(r=>{if(pendingDeletions.has(r.id))return false;const e=effectiveSavedDraft(r);return e.kind==='salary'&&e.paymentDate.slice(0,7)===month;}))return 'この支給月の給与は登録済みです。';
  if(fileQueue.some(x=>x!==item&&x.status==='ready'&&x.draft?.kind==='salary'&&x.draft.paymentDate.slice(0,7)===month))return '同じ支給月の給与が複数選択されています。';
 }
 return null;
}
function requiresAmountApproval(draft:DraftDocument):boolean{return documentAmountWarnings(draft).length>0&&!amountConsent.has(draft);}
function renderAmountReview(){
 const queue=selectedQueueItem(),record=selectedRecord(),edit=record?savedEdits.get(record.id):undefined;
 const draft=queue?.status==='ready'?queue.draft:record&&edit&&isChanged(record,edit)?edit.draft:null;
 const warnings=draft?documentAmountWarnings(draft):[];
 const invalid=record&&edit?validateSavedEdit(record,edit):queue?validateQueueItem(queue):null;
 for(const control of Array.from(reviewForm.querySelectorAll<HTMLInputElement|HTMLSelectElement>('[data-field]')))control.disabled=busy||Boolean(activeSavedId&&!record&&savedEdits.has(activeSavedId));
 renderReviewConfirmation(reviewConfirmation,reviewConfirm,{required:Boolean(draft&&warnings.length),approved:Boolean(draft&&amountConsent.has(draft)),disabled:busy||Boolean(invalid),warnings,rows:draft?yearEndReviewRows(draft):[]});
}
function updateSaveState(){
 const ready=fileQueue.filter(item=>item.status==='ready'&&item.draft);
 const updates=data?.documents.filter(r=>{const e=savedEdits.get(r.id);return Boolean(!pendingDeletions.has(r.id)&&e&&isChanged(r,e));})??[];
 const pending=fileQueue.some(item=>item.status==='reading');
 const errors=fileQueue.some(item=>item.status==='error');
 const duplicates=fileQueue.filter(item=>item.status==='duplicate').length;
 const invalidNew=ready.map(item=>({draft:item.draft!,reason:validateQueueItem(item)})).find(item=>item.reason!==null);
 const invalidEdit=updates.map(r=>({draft:savedEdits.get(r.id)!.draft,reason:validateSavedEdit(r,savedEdits.get(r.id)!)})).find(item=>item.reason!==null);
 const invalid=invalidNew??invalidEdit;
 const missing=Boolean(data&&([...savedEdits.keys(),...pendingDeletions.keys()].some(id=>!data!.documents.some(r=>r.id===id))));
 const blocked=Boolean(invalid)||missing;
 const unreviewed=ready.filter(item=>requiresAmountApproval(item.draft!)).length+updates.filter(r=>requiresAmountApproval(savedEdits.get(r.id)!.draft)).length;
 renderAmountReview();
 saveAll.disabled=busy||Boolean(saveRecoveryRequired)||!selected||!data||pending||errors||blocked||unreviewed>0||(ready.length===0&&updates.length===0&&pendingDeletions.size===0);
 saveAll.hidden=Boolean(saveRecoveryRequired);
 saveAll.setAttribute('aria-busy',String(savingDocuments));
 saveRecheck.disabled=busy;
 const progress=$('yea-upload-progress');
 progress.hidden=savingDocuments||Boolean(saveRecoveryRequired);
 progress.setAttribute('role',documentSaveError?'alert':'status');
 progress.textContent=savingDocuments||saveRecoveryRequired?'':documentSaveError||(
  missing?'別の端末で削除された明細があります。未保存の編集・削除指定を確認してください。':
  !ready.length&&!updates.length&&!pendingDeletions.size&&!errors&&!pending&&!duplicates?'':pending?'PDFを読み取り中…':
  errors?'読み取れないPDFを確認して一覧から外してください。':invalid?`${invalid.draft.targetMonth||'対象年月未入力'} ${invalid.draft.kind==='bonus'?'賞与':'給与'}：${invalid.reason}`:
  unreviewed?`${unreviewed}件の検算結果を原本と照合してください。`:
  !ready.length&&!updates.length&&duplicates?`重複${duplicates}件は保存対象外です。`:
  `新規${ready.length}件・変更${updates.length}件・削除${pendingDeletions.size}件${duplicates?`・重複除外${duplicates}件`:''}`);
}
/** When the primary queued copy is removed, the next identical file is no longer a duplicate.
 * Reparse it instead of leaving every remaining copy permanently excluded. */
function promoteRemainingDuplicate(removed:QueueItem){
 if(removed.nameCheckPending&&!fileQueue.some(item=>item.nameCheckPending)){yearError.hidden=true;yearRetry.hidden=true;}
 const hash=removed.hash;
 if(!hash||data?.documents.some(record=>!pendingDeletions.has(record.id)&&record.fileHash===hash)){updateDrafts();return;}
 const next=fileQueue.filter(item=>item.hash===hash&&item.status==='duplicate')
  .sort((a,b)=>a.id-b.id)
  .find(item=>!fileQueue.some(other=>other!==item&&other.id<item.id&&other.hash===hash));
 if(!next){updateDrafts();return;}
 const authorized=captureOperationAuthorization(),id=selected,year=activeYear;
 next.status='reading';next.error='';next.draft=null;
 updateDrafts();
 void action('重複PDFの再読み取り',async()=>{
  try{
   const parsed=await parseAssistedPdf(next.file);
   if(!fileQueue.includes(next))return;
   next.draft=parsed;next.status='ready';
  }catch(error){
   next.status='error';next.error=error instanceof Error?error.message:'PDFの読み取りに失敗しました。';
  }finally{updateDrafts();}
  if(next.status==='ready'&&loadOtherYearNames&&authorized()&&selected===id&&activeYear===year){
   await compareQueuedNames();
   if(authorized()&&selected===id&&activeYear===year)updateDrafts();
  }
 },false);
}
function renderSelectedReview(){
 const queue=selectedQueueItem(),record=selectedRecord(),saved=activeSavedId?savedEdits.get(activeSavedId):undefined;
 const missing=Boolean(data&&!record&&saved);
 const d=queue?.draft??saved?.draft??(record?recordDraft(record):null);
 const visible=Boolean(queue||record||missing);
 $('yea-review-empty').hidden=visible;$('yea-review-content').hidden=!visible;
 if(!visible)return;
 $('yea-selected-name').textContent=missing&&saved?`${saved.draft.targetMonth} ${saved.draft.kind==='bonus'?'賞与':'給与'}（削除済み）`:record?yearEndUpdatedPdfName(record.kind,record.paymentDate,record.fileName,d?.kind??record.kind,d?.paymentDate??record.paymentDate):queue?.draft?yearEndPdfName(queue.draft.kind,queue.draft.paymentDate,queue.file.name):queue?.file.name??'';
 $('yea-selected-meta').textContent=missing?'別端末で削除済み・未保存':record?(saved&&isChanged(record,saved)?'変更あり':'保存済み'):
  queue?.status==='ready'?'新規・保存待ち':queue?.status==='reading'?'読み取り中':queue?.status==='duplicate'?'重複・保存対象外':'読み取りエラー';
 const warningAmounts=d?documentAmountWarnings(d):[];
 const message=missing?'別の端末で削除された明細です。入力内容は保持しています。確認後、変更を取り消してください。':record?(saved&&isChanged(record,saved)?'':warningAmounts.join('\n')):queue?.status==='ready'&&queue?.draft?
  [possibleNameMismatch(queue)?'他のPDFと読み取り氏名が一致しません。':'',...queue.draft.warnings].filter(Boolean).join('\n'):
  queue?.status==='error'?queue.error:queue?.status==='duplicate'?queue.error||'同じPDFが登録済み、または一覧にあります。':'';
 const notice=$<HTMLElement>('yea-review-notice');notice.hidden=!message;notice.textContent=message;
 notice.classList.toggle('read-result--warning',Boolean(message));notice.classList.toggle('read-result--error',queue?.status==='error');
 $<HTMLButtonElement>('yea-discard-edit').hidden=!missing&&(!record||!saved||!isChanged(record,saved));
 $<HTMLButtonElement>('yea-open-draft-pdf').disabled=missing||queue?.status==='reading';
 reviewForm.hidden=!d||(queue?.status!=='ready'&&!record&&!missing);
 if(!d||reviewForm.hidden)return;
 for(const field of reviewFields){
  if(field==='kind'){
   const radio=reviewForm.querySelector<HTMLInputElement>(`input[data-field="kind"][value="${d.kind}"]`);
   if(radio)radio.checked=true;
   continue;
  }
  const input=reviewForm.querySelector<HTMLInputElement|HTMLSelectElement>(`[data-field="${field}"]`);
  if(input)input.value=String(d[field]??'');
 }
 const error=record&&saved?validateSavedEdit(record,saved):queue?validateQueueItem(queue):null;
 reviewValidation.hidden=!error;reviewValidation.textContent=error??'';
 reviewValidation.classList.toggle('is-error',Boolean(error));
}
function updateDrafts(preserveReview=false){
 const missingEdits=data?[...savedEdits].filter(([id])=>!data!.documents.some(r=>r.id===id)):[];
 const missingDeletes=data?[...pendingDeletions.keys()].filter(id=>!data!.documents.some(r=>r.id===id)):[];
 if(activeSavedId&&!data?.documents.some(r=>r.id===activeSavedId&&!pendingDeletions.has(r.id))&&!missingEdits.some(([id])=>id===activeSavedId))activeSavedId=null;
 if(activeDraft!==null&&!fileQueue.some(x=>x.id===activeDraft))activeDraft=null;
 if(activeSavedId===null&&activeDraft===null){activeSavedId=data?.documents.find(r=>!pendingDeletions.has(r.id))?.id??null;if(!activeSavedId)activeSavedId=missingEdits[0]?.[0]??null;if(!activeSavedId)activeDraft=fileQueue[0]?.id??null;}
 drafts.replaceChildren();
 const savedRecords=(data?.documents??[]).filter(r=>!pendingDeletions.has(r.id));
 const orderedItems:Array<{month:string;date:string;node:HTMLLIElement}>=[];
 $('yea-file-count').textContent=`${savedRecords.length+fileQueue.length}件`;
 $('yea-files-empty').hidden=savedRecords.length+fileQueue.length+missingEdits.length>0||pendingDeletions.size>0;
 drafts.hidden=savedRecords.length+fileQueue.length+missingEdits.length===0&&pendingDeletions.size===0;
 $('yea-clear-all').hidden=fileQueue.length===0;
 $<HTMLButtonElement>('yea-clear-all').disabled=busy;
 $('yea-parse-state').textContent=pendingDeletions.size?`保存済み${savedRecords.length}件 · 新規${fileQueue.length}件 · 削除待ち${pendingDeletions.size}件（保存で確定）`:savedRecords.length+fileQueue.length?`保存済み${savedRecords.length}件 · 新規${fileQueue.length}件`:'PDF追加待ち';
 updateNameWarning();
 for(const r of savedRecords){
  const chosen=r.id===activeSavedId;
  const li=el('li','file-list__item is-saved');li.classList.toggle('is-selected',chosen);
  const choose=el('button','file-list__select');choose.type='button';
  const edited=savedEdits.get(r.id),d=edited?.draft??r;
  const displayName=yearEndUpdatedPdfName(r.kind,r.paymentDate,r.fileName,d.kind,d.paymentDate);
  choose.setAttribute('aria-label',`${displayName} の内容を確認`);
  choose.setAttribute('aria-pressed',String(chosen));
  const icon=el('span','file-list__icon');icon.append(uploadIcon('file'));
  const info=el('span','file-list__text');
  const fileName=el('span','file-name',displayName);fileName.title=displayName;
  const detail=el('span','file-caption',formatBytes(r.pdfSize));
  const failed=edited&&validateSavedEdit(r,edited),changed=edited&&isChanged(r,edited);
  const unreviewed=Boolean(changed&&edited&&requiresAmountApproval(edited.draft));
  const state=el('span',`file-status file-status--${failed?'error':changed?'warning':'confirmed'}`,failed?'要修正':unreviewed?'要確認':changed?'変更あり':'保存済み');
  info.append(fileName,detail,state);choose.append(icon,info);
  choose.addEventListener('click',()=>{activeSavedId=r.id;activeDraft=null;updateDrafts();});
  const remove=el('button','file-list__remove');remove.type='button';remove.disabled=busy||Boolean(edited&&r.revision!==edited.expectedRevision);
  remove.title='保存済み明細を削除';remove.setAttribute('aria-label',`${displayName} の保存済み明細を削除`);
  remove.append(uploadIcon('close'));
  remove.addEventListener('click',()=>{
   if(busy||!selected||!data|| (edited&&r.revision!==edited.expectedRevision))return;
   pendingDeletions.set(r.id,r.revision);
   if(activeSavedId===r.id)activeSavedId=null;
   saveResult.hidden=true;saveResult.replaceChildren();
   updateDrafts();
  });
  li.append(choose,remove);orderedItems.push({month:d.targetMonth,date:d.paymentDate,node:li});
 }
 for(const item of fileQueue){
  const chosen=item.id===activeDraft;
  const li=el('li','file-list__item');li.classList.toggle('is-selected',chosen);
  const choose=el('button','file-list__select');choose.type='button';
  const pendingName=item.draft?yearEndPdfName(item.draft.kind,item.draft.paymentDate,item.file.name):item.file.name;
  choose.setAttribute('aria-label',`${pendingName} の内容を確認`);
  choose.setAttribute('aria-pressed',String(chosen));
  const icon=el('span','file-list__icon');icon.append(uploadIcon('file'));
  const info=el('span','file-list__text');
  const name=el('span','file-name',pendingName);name.title=`取込元：${item.file.name}`;
  const detail=el('span','file-caption',formatBytes(item.file.size));
  const failed=item.status==='error'||item.status==='duplicate';
  const valid=item.status==='ready'&&!validateQueueItem(item);
  const unreviewed=Boolean(valid&&item.draft&&requiresAmountApproval(item.draft));
  const label=item.status==='reading'?'読み取り中':item.status==='duplicate'?'重複・除外':item.status==='error'?'読取不可':unreviewed?'要確認':valid?'保存待ち':'要修正';
  const status=el('span',`file-status file-status--${item.status==='duplicate'?'warning':failed?'error':item.status==='reading'?'pending':valid&&!unreviewed?'ready':'warning'}`,label);
  if(item.status==='duplicate')detail.textContent=`${formatBytes(item.file.size)} · ${item.error||'同一PDF'}`;
  info.append(name,detail,status);choose.append(icon,info);
  choose.addEventListener('click',()=>{activeDraft=item.id;activeSavedId=null;updateDrafts();});
  const remove=el('button','file-list__remove');remove.type='button';
  remove.title='一覧から削除';remove.setAttribute('aria-label',`${item.file.name} を一覧から削除`);
  remove.disabled=busy;remove.append(uploadIcon('close'));
  remove.addEventListener('click',()=>{if(busy)return;documentSaveError="";fileQueue=fileQueue.filter(x=>x!==item);promoteRemainingDuplicate(item);});
  li.append(choose,remove);orderedItems.push({month:item.draft?.targetMonth??'',date:item.draft?.paymentDate??'',node:li});
 }
 // List rows match the standard PDF importer. Sorting is chronological, not grouping:
 // January comes first, December last; unparsed PDFs without a month go to the end.
 orderedItems.sort((a,b)=>{
  if(!a.month)return b.month?1:a.date.localeCompare(b.date);
  if(!b.month)return -1;
  return a.month.localeCompare(b.month)||a.date.localeCompare(b.date);
 });
 for(const item of orderedItems)drafts.append(item.node);
 // A remote deletion must not hide or silently discard an unsaved editor.
 for(const [id,edit] of missingEdits){
  const li=el('li','file-list__item');li.classList.toggle('is-selected',id===activeSavedId);
  const choose=el('button','file-list__select');choose.type='button';choose.setAttribute('aria-pressed',String(id===activeSavedId));
  const info=el('span','file-list__text');info.append(el('span','file-name',`${edit.draft.targetMonth} ${edit.draft.kind==='bonus'?'賞与':'給与'}`),el('span','file-status file-status--error','削除済み・未保存の編集'));
  const icon=el('span','file-list__icon');icon.append(uploadIcon('file'));choose.append(icon,info);
  choose.addEventListener('click',()=>{activeSavedId=id;activeDraft=null;updateDrafts();});li.append(choose);drafts.append(li);
 }
 for(const id of missingDeletes){
  const li=el('li','file-list__item yea-file-pending');li.append(el('span','file-status file-status--warning','別端末で削除済み'));
  const undo=el('button','btn btn--ghost btn--small yea-undo-delete','削除指定を取り消す');undo.type='button';undo.disabled=busy;
  undo.addEventListener('click',()=>{if(busy)return;pendingDeletions.delete(id);documentSaveError='';updateDrafts();});li.append(undo);drafts.append(li);
 }
 // Keep pending removals INSIDE the same scrollable list, not as an unbounded
 // second panel. 10 deleted + 10 re-imported files must not stretch the card.
 const pendingRecords=(data?.documents??[]).filter(record=>pendingDeletions.has(record.id));
 const pendingRow=(record:DocumentRecord):HTMLLIElement=>{
  const li=el('li','file-list__item yea-file-pending');
  const icon=el('span','file-list__icon');icon.append(uploadIcon('file'));
  const info=el('span','file-list__text');
  const filename=yearEndVisiblePdfName(record.kind,record.paymentDate,record.fileName);
  const name=el('span','file-name',filename);name.title=filename;
  const meta=el('span','file-caption',formatBytes(record.pdfSize));
  const state=el('span','file-status yea-file-pending__state','削除待ち');
  info.append(name,meta,state);
  const undo=el('button','btn btn--ghost btn--small yea-undo-delete','元に戻す');
  undo.type='button';undo.disabled=busy;undo.setAttribute('aria-label',`${filename} の削除を取り消す`);
  undo.addEventListener('click',()=>{if(busy)return;documentSaveError="";pendingDeletions.delete(record.id);if(!pendingDeletions.size)pendingGroupExpanded=false;updateDrafts();});
  li.append(icon,info,undo);
  return li;
 };
 if(pendingRecords.length===1){
  drafts.append(pendingRow(pendingRecords[0]));
 }else if(pendingRecords.length>1){
  const group=el('li','yea-pending-group');
  const header=el('div','yea-pending-group__header');
  const toggle=el('button','yea-pending-group__toggle',`削除待ち ${pendingRecords.length}件`);
  toggle.type='button';toggle.setAttribute('aria-expanded',String(pendingGroupExpanded));
  toggle.title=pendingGroupExpanded?'削除待ちを折りたたむ':'削除待ちの明細を表示';
  const restoreAll=el('button','btn btn--ghost btn--small yea-undo-all','すべて元に戻す');
  restoreAll.type='button';restoreAll.disabled=busy;
  restoreAll.addEventListener('click',()=>{if(busy)return;pendingDeletions.clear();pendingGroupExpanded=false;updateDrafts();});
  header.append(toggle,restoreAll);
  const entries=el('ul','yea-pending-group__items');entries.hidden=!pendingGroupExpanded;
  for(const record of pendingRecords)entries.append(pendingRow(record));
  toggle.addEventListener('click',()=>{pendingGroupExpanded=!pendingGroupExpanded;entries.hidden=!pendingGroupExpanded;toggle.setAttribute('aria-expanded',String(pendingGroupExpanded));toggle.title=pendingGroupExpanded?'削除待ちを折りたたむ':'削除待ちの明細を表示';});
  group.append(header,entries);drafts.append(group);
 }
 const count=$<HTMLElement>('yea-workspace-count');
 const changes=data?.documents.filter(r=>{const edit=savedEdits.get(r.id);return Boolean(!pendingDeletions.has(r.id)&&edit&&isChanged(r,edit));}).length??0;
 const pendingCount=fileQueue.length+changes+missingEdits.length+pendingDeletions.size;
 count.textContent=pendingCount?`未保存 ${pendingCount}件`:`${savedRecords.length}件`;
 zipDownload.disabled=busy||Boolean(pendingDeletions.size)||!data?.documents.length;
 if(!preserveReview)renderSelectedReview();updateSaveState();
}
/** Compare without mutating the workspace. A different remote revision is
 * never silently rebased onto an unsaved edit. */
function planDocumentRecovery(before:YearData,latest:YearData,confirmed:Map<File,string>,queue:QueueItem[],edits:Map<string,SavedEdit>,deletions:Map<string,number>){
 const completedQueue=new Set<number>(),completedEdits=new Set<string>(),completedDeletions=new Set<string>();
 const sameDraft=(record:DocumentRecord,draft:DraftDocument)=>reviewFields.every(k=>record[k]===draft[k])&&
  (record.detectedName??null)===(draft.detectedName??null);
 const conflict=()=>{throw new Error('別の画面で明細が変更されています。未保存の入力は保持しています。変更内容を確認してください。');};
 for(const item of queue){
  if(item.status!=='ready'||!item.draft)continue;
  const known=confirmed.get(item.file),matching=latest.documents.find(r=>r.fileHash===item.hash);
  if(!known){if(matching&&!deletions.has(matching.id))conflict();continue;}
  const saved=latest.documents.find(r=>r.id===known);
  if(!saved||saved.fileHash!==item.hash||saved.pdfSize!==item.file.size||!sameDraft(saved,item.draft)||item.fieldErrors.size)conflict();
  completedQueue.add(item.id);
 }
 for(const [id,edit] of edits){
  if(deletions.has(id))continue;
  const original=before.documents.find(r=>r.id===id),current=latest.documents.find(r=>r.id===id);
  if(!original||!current)throw new Error('編集中の明細が見つかりません。入力は保持しています。');
  if(JSON.stringify(original)===JSON.stringify(current))continue;
  if(original.revision!==edit.expectedRevision)conflict();
  if(current.revision===original.revision+1&&current.fileHash===original.fileHash&&current.pdfSize===original.pdfSize&&sameDraft(current,edit.draft)&&!edit.fieldErrors.size)completedEdits.add(id);
  else conflict();
 }
 for(const [id,revision] of deletions){
  const original=before.documents.find(r=>r.id===id),current=latest.documents.find(r=>r.id===id);
  if(!current){completedDeletions.add(id);completedEdits.add(id);continue;}
  if(!original||revision!==original.revision||JSON.stringify(original)!==JSON.stringify(current))conflict();
 }
 return {completedQueue,completedEdits,completedDeletions};
}
async function saveAllDocuments(){
 if(busy||saveAll.disabled||!selected||!data)return;
 const id=selected,year=activeYear;
 const authorized=captureOperationAuthorization();
 if([...savedEdits.keys(),...pendingDeletions.keys()].some(id=>!data!.documents.some(r=>r.id===id))){say('別の端末で削除された明細の未保存編集・削除指定を確認してください。','warning');return;}
 const updates=data.documents.filter(r=>{const e=savedEdits.get(r.id);return Boolean(!pendingDeletions.has(r.id)&&e&&isChanged(r,e));});
 const deletions=data.documents.filter(r=>pendingDeletions.has(r.id)).map(r=>({documentId:r.id,expectedRevision:pendingDeletions.get(r.id)!}));
 const additions=fileQueue.filter(x=>x.status==='ready'&&x.draft);
 const excluded=fileQueue.filter(x=>x.status==='duplicate').map(x=>({name:x.file.name,reason:x.error||'同一PDFのため除外'}));
 if(!updates.length&&!additions.length&&!deletions.length)return;
 for(const record of updates){const edit=savedEdits.get(record.id)!;
  if(validateSavedEdit(record,edit)){activeSavedId=record.id;activeDraft=null;updateDrafts();say('変更する明細の入力内容を確認してください。','warning','input');return;}
 }
 for(const item of additions){if(item.personId!==id||item.year!==year||validateQueueItem(item)){
  activeSavedId=null;activeDraft=item.id;updateDrafts();say('新規明細の入力内容を確認してください。','warning','input');return;}}
 // Recheck every exact draft at the write boundary; the repository still enforces acknowledgement.
 const changedDrafts=[...updates.map(r=>savedEdits.get(r.id)!.draft),...additions.map(i=>i.draft!)];
 if(changedDrafts.some(requiresAmountApproval)){say('未確認の検算結果があります。原本と照合してください。','warning');return;}
 const acknowledged=changedDrafts.some(d=>documentAmountWarnings(d).length>0);
 // Snapshot approved values before the first await. Repository validation and cloud writes must see the same values.
 const approvedUpdates=updates.map(record=>({documentId:record.id,expectedRevision:savedEdits.get(record.id)!.expectedRevision,draft:structuredClone(savedEdits.get(record.id)!.draft)}));
 const approvedAdditions=additions.map(item=>({file:item.file,draft:structuredClone(item.draft!)}));
 documentSaveError="";saveResult.hidden=true;saveResult.replaceChildren();
 const writeState:PayrollWriteState={attempted:false,uncertain:false,completed:false,lock:'none'};
 const noticeTarget={},noticeScope=appStatus.begin('ye-document-save',noticeTarget);
 busy=true;savingDocuments=true;showBusy('保存中',noticeScope);updateYearControls();updateSaveState();
 try{
  // Paint the busy state before repository access and local PDF work.
  await new Promise<void>(resolve=>{const timer=setTimeout(resolve,100);requestAnimationFrame(()=>{clearTimeout(timer);setTimeout(resolve,0);});});
  if(!authorized()||selected!==id||activeYear!==year)throw new Error('接続状態が変更されました。');
  const result=await repo.saveDocumentsBatch(id,year,
   approvedUpdates,approvedAdditions,acknowledged,
   (done,total)=>{if(authorized())showBusy(`保存中（原本${done}/${total}件を照合済み）`,noticeScope);},deletions,writeState);
  if(selected!==id||activeYear!==year||!authorized())throw new Error('保存中に従業員または年が変更されました。');
  const forecastSnapshot=forecastDirty?captureForecastInput():null;
  const bonusSnapshot=bonusDirty?captureBonusInput():null;
  // Only the repository's exact locked pre-save context can prove that this
  // change was ours. Do not absorb an intervening external forecast update.
  const ownForecastChange=Boolean((forecastSnapshot||bonusSnapshot)&&forecastBaseline&&result.forecastBefore&&sameForecastContext(forecastBaseline,result.forecastBefore));
  if(ownForecastChange){
   forecastBaseline=result.data;
   if(forecastSnapshot){
    // Re-render unedited fields from the new actuals and estimates. Keep the
    // explicit method and edited amounts, including zero, for remaining months.
    for(const [month,field] of Object.entries(forecastSnapshot.months))if(!field.edited&&!field.autoReset)delete forecastSnapshot.months[month];
   }
  }
  data=result.data;
  const profile=people.find(p=>p.id===id);
  if(profile)profile.yearFiles=result.yearFiles;
  savedEdits.clear();pendingDeletions.clear();pendingGroupExpanded=false;fileQueue=[];activeDraft=null;activeSavedId=null;
  uiPdf.value='';
  renderYear();
  showSkippedResult(additions.length,updates.length,excluded);
  if(forecastSnapshot){restoreForecastInput(forecastSnapshot);if(ownForecastChange)syncForecastAmounts(true);}
  if(bonusSnapshot)restoreBonusInput(ownForecastChange?bonusSnapshot.filter(row=>!result.data.documents.some(d=>d.kind==='bonus'&&monthOf(d.paymentDate)===row.month)):bonusSnapshot);
  appStatus.show('success',result.cleanupPending?`明細を保存しました。暗号化PDF原本${result.cleanupPending}件は保全しています。`:excluded.length?`明細を保存しました。重複${excluded.length}件は除外しました。`:'明細を保存しました',false,{scope:noticeScope});
  recoveryNoticeTarget=undefined;
  resetSaveRecoveryStateAfterSuccess();
 }catch(error){
  saveRecoveryRequired=(writeState.attempted||writeState.uncertain||writeState.completed||writeState.lock==='held'||writeState.lock==='unknown')?writeState:null;
  saveRecovery.hidden=!saveRecoveryRequired;
  const detail=authorized()?(error instanceof Error?error.message:'通信エラー'):'接続状態が変更されました。';
  if(saveRecoveryRequired){
   const result=writeState.completed?'明細の保存は完了しましたが、終了処理を確認できません。':writeState.attempted||writeState.uncertain?'保存状態が不明です。再保存する前にOneDriveの状態を確認してください。':'明細の書き込みは開始していません。保存ロックの状態を確認してください。';
   saveRecoveryStatus.textContent=`${result} ${detail} 入力内容は保持しています。`;saveRecoveryStatus.setAttribute('role','alert');
  }else documentSaveError=`保存できませんでした：${detail} 入力内容は保持しています。そのまま再試行できます。`;
  recoveryNoticeTarget=saveRecoveryRequired?noticeTarget:undefined;
  appStatus.clear(noticeScope);
  if(authorized())recordNotification('ye-document-save',writeState.completed?'partial':'error',writeState.uncertain?'unknown':writeState.lock==='held'||writeState.lock==='unknown'?'lock':noticeReason(error));
 }finally{
  busy=false;savingDocuments=false;updateYearControls();updateDrafts();updateForecastSaveState();
 }
}
async function recoverDocuments(){
 if(busy||!selected||!data||!saveRecoveryRequired)return;
 const id=selected,year=activeYear,before=data,state=saveRecoveryRequired,authorized=captureOperationAuthorization();
 const noticeScope=appStatus.begin('ye-document-save',recoveryNoticeTarget);
 busy=true;appStatus.clear(noticeScope);updateYearControls();updateSaveState();saveRecoveryStatus.setAttribute('role','status');saveRecoveryStatus.textContent='OneDriveの保存状態を確認しています…';
 try{
  const result=await repo.recoverDocumentsBatch(id,year,state,fileQueue.filter(q=>q.status==='ready').map(q=>q.file));
  if(!authorized()||selected!==id||activeYear!==year||data!==before)throw new Error('確認中に接続先または表示対象が変更されました。');
  const plan=planDocumentRecovery(before,result.data,result.confirmed,fileQueue,savedEdits,pendingDeletions);
  const forecastSnapshot=forecastDirty?captureForecastInput():null,bonusSnapshot=bonusDirty?captureBonusInput():null;
  const ownForecastChange=Boolean((forecastSnapshot||bonusSnapshot)&&forecastBaseline&&
   (sameForecastContext(forecastBaseline,result.data)||result.forecastBefore&&sameForecastContext(forecastBaseline,result.forecastBefore)));
  if(ownForecastChange){
   forecastBaseline=result.data;
   if(forecastSnapshot)for(const [month,field] of Object.entries(forecastSnapshot.months))if(!field.edited&&!field.autoReset)delete forecastSnapshot.months[month];
  }
  fileQueue=fileQueue.filter(q=>!plan.completedQueue.has(q.id));
  for(const id of plan.completedEdits)savedEdits.delete(id);
  for(const id of plan.completedDeletions)pendingDeletions.delete(id);
  if(activeDraft!==null&&plan.completedQueue.has(activeDraft))activeDraft=null;
  if(activeSavedId!==null&&!result.data.documents.some(r=>r.id===activeSavedId))activeSavedId=null;
  data=result.data;
  const profile=people.find(p=>p.id===id);if(profile)profile.yearFiles=result.yearFiles;
  renderYear();
  if(forecastSnapshot){restoreForecastInput(forecastSnapshot);if(ownForecastChange)syncForecastAmounts(true);}
  if(bonusSnapshot)restoreBonusInput(ownForecastChange?bonusSnapshot.filter(row=>!result.data.documents.some(d=>d.kind==='bonus'&&monthOf(d.paymentDate)===row.month)):bonusSnapshot);
  resetSaveRecoveryStateAfterSuccess();
  if((forecastSnapshot||bonusSnapshot)&&!ownForecastChange)showForecastConflict(result.data,authorized);
  if(memoDirty&&memoBaseline!==(result.data.memo??''))showMemoConflict(result.data.memo??'',authorized);
  appStatus.show('success','保存状態を確認しました。保存済みの変更は反映し、未保存の入力は保持しました。',false,{scope:noticeScope,code:'ye-document-recovery'});recoveryNoticeTarget=undefined;
 }catch(error){saveRecoveryStatus.setAttribute('role','alert');saveRecoveryStatus.textContent=`OneDriveの確認に失敗しました：${error instanceof Error?error.message:'通信エラー'}。入力内容は保持しています。`;if(authorized())recordNotification('ye-document-recovery','error',noticeReason(error));}
 finally{busy=false;updateYearControls();updateDrafts();updateForecastSaveState();}
}
function bind(){
 zipDownload.addEventListener('click',()=>{
  if(busy||!selected||pendingDeletions.size||!data?.documents.length)return;
  const id=selected,year=activeYear,personLabel=displayPerson(person());
  void action('保存済みPDFをZIPにまとめてダウンロード',async()=>{
   const verified=await repo.originalsForYear(id,year);
   if(selected!==id||activeYear!==year)throw new Error('ダウンロード中に従業員・年度が変更されました。');
   const archive=createYearEndPdfZip(verified);
   const link=document.createElement('a'),url=URL.createObjectURL(archive);
   const safePerson=personLabel.replace(/[\/\\\u0000-\u001f\u007f<>:"|?*]/g,'_').slice(0,50)||'従業員';
   link.href=url;link.download=`年末調整_${safePerson}_${year}.zip`;
   document.body.append(link);link.click();link.remove();
   window.setTimeout(()=>URL.revokeObjectURL(url),60_000);
   say(`${verified.length}件のPDFをZIPにまとめました。`,'success');
  },false);
 });
 $<HTMLButtonElement>('yea-back-directory').addEventListener('click',async()=>{if(busy)return;const guard=captureDetailConsent();if(!await checkDetailExit(guard)||!guard())return;resetSelection();updateDirectoryControls();appStatus.clear();});
 const createDialog=$<HTMLDialogElement>('yea-create-dialog'),createName=$<HTMLInputElement>('yea-new-name'),createStatus=$<HTMLElement>('yea-create-status');
 const resetCreateStatus=()=>{createStatus.textContent='';createStatus.removeAttribute('role');delete createStatus.dataset.state;};
 $<HTMLButtonElement>('yea-people-refresh').addEventListener('click',()=>{
 if(busy||selected||personList.querySelector('.yea-person-rename')||createDialog.open)return;
 void action('従業員一覧の確認',()=>loadPeople(true),false,'yearEnd',undefined,undefined,true,true);
});
 $<HTMLButtonElement>('yea-create-open').addEventListener('click',()=>{if(!busy&&peopleLoaded&&!peopleStale&&!selected&&!personList.querySelector('.yea-person-rename')){createName.value='';resetCreateStatus();createDialog.showModal();createName.focus();}});
 $<HTMLButtonElement>('yea-create-close').addEventListener('click',()=>{if(!busy)createDialog.close();});
 createDialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
 createDialog.addEventListener('close',()=>{createName.value='';resetCreateStatus();});
 scope.on(window,'pagehide',()=>{if(createDialog.open)createDialog.close();const form=personList.querySelector('.yea-person-rename');if(form){const row=form.previousElementSibling;if(row instanceof HTMLElement)row.hidden=false;form.remove();updateDirectoryControls();}});
 yearSelect.addEventListener('change',()=>{void changeActiveYear();});
 $<HTMLFormElement>('yea-person-create').addEventListener('submit',e=>{e.preventDefault();if(busy||peopleStale||!peopleLoaded||selected||!createDialog.open)return;const name=createName.value,authorized=captureOperationAuthorization();void action('従業員の登録',async()=>{const created=await repo.createPerson(name,'');if(!authorized())throw new Error('認証状態が変更されました。');createDialog.close();people=[...people,{...created,state:'active' as const}].sort((a,b)=>a.createdAt.localeCompare(b.createdAt));renderPeople();},true,'ye-person-create',undefined,createStatus);});
 yearRetry.addEventListener('click',()=>{if(!busy&&selected){if(!data)void action('暦年データの再読み込み',loadYear,false,'yearEnd',undefined,undefined,true,true);else if(fileQueue.some(q=>q.nameCheckPending))void action('他年度の氏名照合',compareQueuedNames,false);}});
 scope.on(window,'online',()=>{
  if(busy||document.querySelector('dialog[open]'))return;
  if(!selected&&(!peopleLoaded||peopleStale)&&!personList.querySelector('.yea-person-rename'))void action('従業員一覧の確認',()=>loadPeople(true),false,'yearEnd',undefined,undefined,true,true);
  else if(selected&&!data)void action('暦年データの再読み込み',loadYear,false,'yearEnd',undefined,undefined,true,true);
  else if(selected&&fileQueue.some(q=>q.nameCheckPending))void action('他年度の氏名照合',compareQueuedNames,false);
 });
 memoInput.addEventListener('input',()=>{if(busy||!data)return;memoDirty=Boolean(memoConflict)||memoInput.value!==memoBaseline;updateMemoControls();});
 memoReview.addEventListener('click',reviewMemoConflict);
 scope.on(window,'pagehide',()=>{clearMemoConflict();updateMemoControls();});
 scope.on(window,'pageshow',updateMemoControls);
 memoButton.addEventListener('click',()=>{if(!selected||!data||!memoDirty||busy||saveRecoveryRequired||memoConflict)return;const id=selected,year=activeYear,text=memoInput.value,expectedMemo=memoBaseline,authorized=captureOperationAuthorization();
  void action('年別メモの暗号化保存',async()=>{
   const draft=forecastDirty?captureForecastInput():null;
   const bonusDraft=bonusDirty?captureBonusInput():null;
   let saved:YearData;
   try{saved=await repo.saveYearMemo(id,year,text,expectedMemo);}
   catch(error){
    if(error instanceof YearMemoConflictError&&authorized()&&selected===id&&activeYear===year)showMemoConflict(error.latestMemo,authorized);
    throw error;
   }
   if(!authorized()||selected!==id||activeYear!==year)throw new Error('認証状態または表示年度が変更されました。');
   data=saved;memoDirty=false;clearMemoConflict();renderYear();
   if(draft)restoreForecastInput(draft);
   if(bonusDraft)restoreBonusInput(bonusDraft);
  },true,'ye-memo-save');
 });
 scope.on(window,'beforeunload',event=>{if(busy&&!viewReading||memoDirty||pendingEdits()||forecastDirty||bonusDirty){event.preventDefault();event.returnValue='';}});
 methodChoices.addEventListener('change',event=>{
  if(!(event.target instanceof HTMLInputElement)||event.target.type!=='radio')return;
  markForecastDirty();
  syncForecastAmounts(true);
 });
 commit.addEventListener('click',saveForecast);
 $('yea-forecast-review').addEventListener('click',reviewForecastConflict);
 const queuePdfFiles=(files:File[])=>{
  if(busy||!selected||!data){say('従業員を選択してください。','error');return;}
  if(!files.length)return;
  documentSaveError="";saveResult.hidden=true;saveResult.replaceChildren();
  if(files.length+fileQueue.length>30){say('一度に選択できるPDFは最大30件です。','warning');return;}
  const id=selected,year=activeYear,authorized=captureOperationAuthorization();
  const items:QueueItem[]=files.map(file=>({id:++draftSerial,file,draft:null,personId:id,year,hash:'',status:'reading',error:'',fieldErrors:new Set<string>()}));
  fileQueue.push(...items);activeDraft=items[0]?.id??null;activeSavedId=null;
  updateDrafts();
  void action('PDFを読み取り',async()=>{
   const namesPending=loadOtherYearNames?compareQueuedNames():Promise.resolve();
   // Keep PDF.js work bounded to two workers to reduce ten-file parsing time
   // without spawning ten decoders at once on a phone.
   let cursor=0;
   const worker=async()=>{
    while(cursor<items.length){
     const item=items[cursor++];
     if(!fileQueue.includes(item))continue;
     try{
      const bytes=await item.file.arrayBuffer();
      item.hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(b=>b.toString(16).padStart(2,'0')).join('');
      const saved=data?.documents.some(r=>!pendingDeletions.has(r.id)&&r.fileHash===item.hash);
      // With concurrent parsing, later files may finish first. Compare all
      // earlier hash results after the workers settle before allowing save.
      if(saved){item.status='duplicate';item.error='OneDriveに同じPDF原本が保存済みです。';continue;}
      item.draft=await parseAssistedPdf(item.file,bytes);item.status='ready';
     }catch(error){item.status='error';item.error=error instanceof Error?error.message:'PDFの読み取りに失敗しました。';}
     finally{updateDrafts();}
    }
   };
   await Promise.all(Array.from({length:Math.min(2,items.length)},()=>worker()));
   const firstHash=new Map<string,QueueItem>();
   for(const item of fileQueue){
    if(!item.hash)continue;
    if(firstHash.has(item.hash)&&item.status!=='error'){
     item.status='duplicate';item.error='今回選択したPDFと内容が重複しています。';
    }else if(!firstHash.has(item.hash))firstHash.set(item.hash,item);
   }
   await namesPending;
   if(selected!==id||activeYear!==year||!authorized())throw new Error('読み取り中に従業員や年が変更されました。');
   renderYearOptions();
   if(!fileQueue.some(q=>q.status==='ready')&&fileQueue.some(q=>q.nameCheckPending)){
    for(const item of fileQueue)item.nameCheckPending=false;
    yearError.hidden=true;yearRetry.hidden=true;
   }
   updateDrafts();
  },false);
 };
 uiPdf.addEventListener('change',()=>{const files=Array.from(uiPdf.files??[]);uiPdf.value='';queuePdfFiles(files);});
 const drop=$<HTMLElement>('yea-pdf-dropzone');
 drop.addEventListener('click',()=>{if(!busy&&!uiPdf.disabled)uiPdf.click();});
 drop.addEventListener('keydown',event=>{if((event.key==='Enter'||event.key===' ')&&!busy&&!uiPdf.disabled){event.preventDefault();uiPdf.click();}});
 drop.addEventListener('dragenter',event=>{event.preventDefault();drop.classList.add('is-dragging');});
 drop.addEventListener('dragover',event=>{event.preventDefault();if(event.dataTransfer)event.dataTransfer.dropEffect='copy';drop.classList.add('is-dragging');});
 drop.addEventListener('dragleave',event=>{if(!drop.contains(event.relatedTarget as Node|null))drop.classList.remove('is-dragging');});
 drop.addEventListener('drop',event=>{event.preventDefault();drop.classList.remove('is-dragging');queuePdfFiles(Array.from(event.dataTransfer?.files??[]));});
 $<HTMLButtonElement>('yea-mobile-file-picker').addEventListener('click',()=>{if(!busy&&!uiPdf.disabled)uiPdf.click();});
 $<HTMLButtonElement>('yea-open-draft-pdf').addEventListener('click',()=>{
  const item=selectedQueueItem(),record=selectedRecord();
  if(item)openBlobPdf(item.file,item.draft?yearEndPdfName(item.draft.kind,item.draft.paymentDate,item.file.name):undefined);
  else if(record)void openStoredPdf(record.id);
 });
 $<HTMLButtonElement>('yea-discard-edit').addEventListener('click',()=>{if(!activeSavedId||busy)return;savedEdits.delete(activeSavedId);documentSaveError='';updateDrafts();});
 $<HTMLButtonElement>('yea-clear-all').addEventListener('click',()=>{if(busy||!fileQueue.length)return;if(fileQueue.some(item=>item.nameCheckPending)){yearError.hidden=true;yearRetry.hidden=true;}fileQueue=[];activeDraft=null;uiPdf.value='';updateDrafts();});
 reviewConfirm.addEventListener('change',()=>{
  if(busy||reviewConfirm.disabled)return;
  const item=selectedQueueItem(),record=selectedRecord(),edit=record?savedEdits.get(record.id):undefined;
  const draft=edit?.draft??item?.draft;if(!draft||!documentAmountWarnings(draft).length)return;
  const invalid=record&&edit?validateSavedEdit(record,edit):item?validateQueueItem(item):'未選択';
  amountConsent.set(draft,reviewConfirm.checked&&!invalid);updateDrafts(true);
 });
 reviewForm.addEventListener('input',event=>{
  if(busy)return;
  const node=event.target;
  if(!(node instanceof HTMLInputElement||node instanceof HTMLSelectElement)||!node.dataset.field)return;
  const item=selectedQueueItem(),record=selectedRecord();
  if(!record&&(!item?.draft||item.status!=='ready'))return;
  const key=node.dataset.field as ReviewField;if(!reviewFields.includes(key))return;
  documentSaveError="";
  let edit:SavedEdit|undefined;
  if(record){
   edit=savedEdits.get(record.id);
   if(!edit){const baseline=recordDraft(record);edit={draft:structuredClone(baseline),baseline,expectedRevision:record.revision,fieldErrors:new Set()};savedEdits.set(record.id,edit);}
  }
  const draft=edit?.draft??item!.draft!,errors=edit?.fieldErrors??item!.fieldErrors;
  amountConsent.set(draft,false);
  if(key==='kind'||key==='paymentDate'||key==='targetMonth'){
   (draft as unknown as Record<string,string>)[key]=node.value;
  if(item&&key==='paymentDate'&&validDate(node.value))renderYearOptions();
   if(key==='kind'&&node.value==='bonus'&&draft.taxable===null&&draft.gross!==null&&
     (draft.nonTaxable===null||draft.nonTaxable===0)&&(draft.transportation===null||draft.transportation===0)){
    draft.taxable=draft.gross;
    const taxable=reviewForm.querySelector<HTMLInputElement>('input[data-field="taxable"]');
    if(taxable)taxable.value=String(draft.taxable);
   }
  }else{
   const amount=node.value.trim()?parseYen(node.value,key):null;
   (draft as unknown as Record<string,number|null>)[key]=amount;
   if((node instanceof HTMLInputElement&&node.validity.badInput)||(node.value.trim()&&amount===null))errors.add(key);else errors.delete(key);
  }
  const error=record?validateSavedEdit(record,edit!):validateQueueItem(item!);
  reviewValidation.hidden=!error;reviewValidation.textContent=error??'';reviewValidation.classList.toggle('is-error',Boolean(error));
  // Re-render warning details without wiping typed form fields.
  const warnings=[...(item&&possibleNameMismatch(item)?['他のPDFと読み取り氏名が一致しません。']:[]),
   ...(record&&edit&&!isChanged(record,edit)?documentAmountWarnings(draft):[]),...(item?.draft?.warnings??[])];
  const notice=$<HTMLElement>('yea-review-notice');
  notice.hidden=!warnings.length;notice.textContent=[...new Set(warnings)].join('\n');notice.classList.toggle('read-result--warning',Boolean(warnings.length));
  if(record&&edit){
   const changed=isChanged(record,edit);
   if(!changed)savedEdits.delete(record.id);
   $<HTMLButtonElement>('yea-discard-edit').hidden=!changed;
   $('yea-selected-meta').textContent=changed?'変更あり':'保存済み';
  }
  $('yea-selected-name').textContent=record?yearEndUpdatedPdfName(record.kind,record.paymentDate,record.fileName,draft.kind,draft.paymentDate):item?yearEndPdfName(draft.kind,draft.paymentDate,item.file.name):'';
  updateDrafts(true);
 });
 saveRecheck.addEventListener('click',()=>{void recoverDocuments();});
 saveAll.addEventListener('click',()=>{void saveAllDocuments();});
 bonusAdd.addEventListener('click',()=>{
  if(busy||!data||bonusList.childElementCount>=12)return;
  const used=new Set([...captureBonusInput().map(row=>row.month),...data.documents.filter(d=>d.kind==='bonus').map(d=>monthOf(d.paymentDate))]);
  const month=Array.from({length:12},(_,i)=>yearMonth(activeYear,i+1)).find(m=>!used.has(m))??'';
  appendBonusRow({month,amount:'',invalid:false});markBonusDirty();
 });

}
bind();

function markDirectoryStaleIfChanged():void{
 if(!peopleLoaded||directoryObservedEpoch===sharedNavigationEpoch())return;
 peopleStale=true;peopleFreshness.hidden=false;
 peopleFreshness.textContent='別の画面でデータが更新されました。最新データを確認してください。';
 updateDirectoryControls();
}
scope.on(window,'storage',event=>{if(event.key===NAVIGATION_MUTATION_KEY||event.key===null)markDirectoryStaleIfChanged();});
scope.on(window,'pageshow',markDirectoryStaleIfChanged);
scope.on(window,'focus',markDirectoryStaleIfChanged);
// The initial directory already has an inline loading state. A warm SPA
// entry needs no duplicate progress toast; explicit operations retain theirs.
void action('保管庫の読み込み',async()=>{await loadPeople();},false,'yearEnd',undefined,undefined,false,true);
scope.blockWhile(()=>busy&&!viewReading);
}
registerPage('year-end-assist',mountScreen);
