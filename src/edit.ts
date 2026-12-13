import {recordNotification,noticeReason,type NoticeReason} from './ui/notificationHistory';
import {openRecordDiagnostic} from './ui/recordDiagnostic';
import {personalReviewRows,renderReviewConfirmation,editedReviewRecord,PERSONAL_INPUT_CHECK,PERSONAL_ORIGINAL_CHECK} from './ui/payrollReview';
import {confirmOperation,showOperationMessage} from './ui/operationDialog';
import {rememberNavigationNotice} from './ui/navigationNotice';
import {authEpoch,sharedNavigationEpoch,NAVIGATION_MUTATION_KEY} from './cloud/snapshot';
import { createAppStatus } from './ui/appStatus';
import { safePdfFileName } from './storage/fileNaming';
import {preparePdfHandoff} from './pdf/handoff';
import {readNavigationParams,migrateLegacyNavigation,resolveScreenHref} from './ui/navigationParams';
import {capturePdfHandoffAuthorization,captureOperationAuthorization,cloudVault,tryResumeCloudVault} from './cloud/auth';
/** 保存済みレコードの検査・編集。PDF原本と保存IDは保持する。 */
import {deleteRecords,getRecordSummary,previewRecordSummary,getOriginalForVerifiedEdit,updateRecordMetadata,recoverRecordMetadata,inspectReplacementConflicts,recordSignature,needsEditConflictReview,PayrollEditConflictError,type ReplacementConflict,type SavedPayrollSummary} from './storage/payrollStore';
import {emptyOptionalAmounts,reconcilePayrollZeroResolution} from './storage/payrollZeroResolution';
import {validEmployerId} from './storage/employerIdentity';
import {employerDirectorySignature,type EmployerEntry} from './storage/employerDirectory';
import {beginPerfOperation,observePdfSender} from './cloud/perf';
import {GraphError,type PayrollWriteState} from './cloud/graph';
import {MicrosoftSignInRequiredError} from './cloud/msalPolicy';
import {InterruptedRotationError,type EditRecoveryPlan,type EditRecoveryResult} from './cloud/vault';
import {renderEmployerSelect,employerAssignmentAllowed,employerDisplayName} from './ui/employerSelection';
import { validatePayrollForm, normalizeWorkDays, applicablePayrollForm, badPayrollNumberInputs, invalidPayrollValue } from './storage/payrollValidation';
import { storedPdfName } from './storage/fileNaming';
import { showInlineError, clearInlineError } from './ui/feedback';
import {PayrollPartialSuccessError} from './storage/operationError';
import {incompleteDeleteOriginalNotice} from './ui/deleteOutcome';

import {registerPage,navigatePage,type ScreenScope} from './ui/spa';

function mountScreen(scope:ScreenScope):void{
const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`画面の要素が見つかりません: ${id}`);
  return element as T;
};
const form = $<HTMLFormElement>('review-form');
const errorView = $<HTMLElement>('edit-error');
const editor = $<HTMLElement>('editor');
const appStatus=createAppStatus(undefined,'edit');
const status = $<HTMLElement>('edit-status');
const saveButton = $<HTMLButtonElement>('edit-save');
const zeroCheckbox = $<HTMLInputElement>('zero-missing-amounts');
const zeroApproval = $<HTMLElement>('edit-zero-approval');
const deleteButton = $<HTMLButtonElement>('edit-delete');
const confirmDiff = $<HTMLInputElement>('confirm-diff');
const reviewConfirmation=$<HTMLElement>('edit-review-confirmation');
let reviewApproval:string|null=null;
const diagnosticButton=$<HTMLButtonElement>('record-diagnostic-open');
const currentReview=$<HTMLElement>('edit-current-review');
const historyReview=$<HTMLElement>('edit-review-history');
// ホームで選択した集計モードと年を、編集・削除後の戻り先にも引き継ぐ。
// 旧形式の ?fy=2025 もそのまま利用できる。
const editKeys=['id','mode','year','fy','hintYear','bonus','forecast','kind'] as const;
const originParams = readNavigationParams(window.location,editKeys);
migrateLegacyNavigation(originParams,editKeys);
// The common router restores the home presentation route for both header and
// operation-completion navigation. No rewriting of relative header links.
const homeHref='./index.html';
let record: SavedPayrollSummary | undefined;
let saveFailure="";
let saveNeedsReload=false;
let editRecovery:{state:PayrollWriteState;plan?:EditRecoveryPlan;prior:SavedPayrollSummary;fingerprint:string;authorized:()=>boolean;epoch:string}|null=null;
let verification:'checking'|'preview'|'ready'|'failed'|'conflict'='checking';
let draftTouched=false;
let editAuthorized:()=>boolean=()=>false;
const recheckButton=$<HTMLButtonElement>('edit-recheck');
const originalLink=$<HTMLAnchorElement>('original-pdf');
const downloadLink=$<HTMLAnchorElement>('download-pdf');
// A preview permits initiating an operation, not bypassing its live verification.
function canUseRecord():boolean{return (verification==='ready'||verification==='preview')&&editAuthorized();}
function discardUnauthorizedRecord():void{
 scope.syncNavigation();
 record=undefined;saveFailure="";saveNeedsReload=false;editRecovery=null;editor.hidden=true;recheckButton.hidden=true;form.reset();
 $('record-name').textContent='';$('record-details').textContent='';
 historyReview.querySelector('ul')!.replaceChildren();historyReview.hidden=true;
 employerDirectory=[];employerInput.replaceChildren();appStatus.clear();
 showInlineError(errorView,'保管庫の状態が変更されました。画面を開き直してください。');
}
function authorizationFailure(error:unknown):boolean{
 for(let cause=error;cause instanceof Error;cause=cause.cause){
  if(cause instanceof MicrosoftSignInRequiredError||cause instanceof InterruptedRotationError||
    cause instanceof GraphError&&(cause.status===401||cause.status===403)||
    /保管庫の鍵が変更|保管庫の保存世代が変更|保管庫の索引が別のもの/.test(cause.message))return true;
  if(cause.cause===cause)break;
 }
 return false;
}
let pdfDownloading=false;
let saving = false;
let deletionConfirming=false;
let deletionNeedsReload=false;
let leavingAfterSave = false;

const employerInput=$<HTMLSelectElement>('employer-id');
const employerStatus=$<HTMLElement>('employer-status');
const employerRefresh=$<HTMLButtonElement>('employer-refresh');
const employerManage=$<HTMLAnchorElement>('employer-manage');
let employerRefreshing=false;
let employerManageOpened=false;
let employerObservedEpoch=sharedNavigationEpoch();
let employerDirectory:EmployerEntry[]=[];
let employerRoleSelectionRequired=false;
function refreshEmployerSelect(selected?:string):void{
 renderEmployerSelect(employerInput,employerDirectory,getValues().job,selected);
}
employerManage.addEventListener('click',event=>{if(!canUseRecord()||saving||deletionConfirming||deletionNeedsReload||employerRefreshing){event.preventDefault();return;}employerManageOpened=true;employerRefresh.hidden=false;});
async function refreshEmployerDirectory(allowPrompt:boolean){
 if(!record||!canUseRecord()||saving||deletionConfirming||deletionNeedsReload||employerRefreshing)return;
 const authorized=captureOperationAuthorization(),target=record,epoch=sharedNavigationEpoch();
 employerRefreshing=true;employerRefresh.disabled=true;employerStatus.textContent='勤務先一覧を確認しています…';updateUI();
 try{
  const vault=allowPrompt?await cloudVault():await tryResumeCloudVault();
  if(!vault){employerStatus.textContent='保管庫を開いて勤務先一覧を更新してください。';return;}
  if(!scope.active)return;
  const fresh=await vault.readEmployerDirectory();
  if(!scope.active||!authorized()||record!==target)return;
  const selected=employerInput.value||undefined;
  employerDirectory=fresh;
  if(!employerRoleSelectionRequired&&employerAssignmentAllowed(fresh,getValues().job,selected,target))refreshEmployerSelect(selected);
  else {refreshEmployerSelect();const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='勤務先を選択してください';placeholder.disabled=true;employerInput.prepend(placeholder);employerInput.selectedIndex=0;employerRoleSelectionRequired=true;reviewApproval=null;}
  employerStatus.textContent='';employerRefresh.hidden=true;employerObservedEpoch=epoch;
 }catch(error){if(scope.active&&authorized()){employerStatus.textContent='勤務先一覧を確認できませんでした。もう一度お試しください。';recordNotification('edit','error',noticeReason(error));}}
 finally{employerRefreshing=false;if(scope.active){employerRefresh.disabled=false;updateUI();if(epoch!==sharedNavigationEpoch())refreshEmployerOnReturn();}}
}
employerRefresh.addEventListener('click',()=>{void refreshEmployerDirectory(true);});
function refreshEmployerOnReturn():void{
 if(document.hidden||!employerManageOpened||(employerRefresh.hidden&&employerObservedEpoch===sharedNavigationEpoch()))return;
 void refreshEmployerDirectory(false);
}
scope.on(window,'focus',refreshEmployerOnReturn);
scope.on(window,'online',()=>{if(record&&!employerRefresh.hidden)void refreshEmployerDirectory(false);});
scope.on(window,'storage',event=>{if(event.key===NAVIGATION_MUTATION_KEY)refreshEmployerOnReturn();});
scope.on(document,'visibilitychange',refreshEmployerOnReturn);
employerInput.addEventListener('change',()=>{clearRetryableSaveFailure();employerRoleSelectionRequired=false;reviewApproval=null;clearInlineError(errorView);updateUI();});
function hideConditional(kind: string): void {
  form.querySelectorAll<HTMLElement>('[data-bonus-only]').forEach(el => { el.hidden = kind !== 'bonus'; });
  form.querySelectorAll<HTMLElement>('[data-salary-only]').forEach(el => { el.hidden = kind === 'bonus'; });
}
function fillForm(values: Record<string, string>): void {
  for (const control of Array.from(form.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input[name],select[name]'))) {
    if (control.type === 'radio' && control instanceof HTMLInputElement) control.checked = values[control.name] === control.value;
    else control.value = values[control.name] ?? '';
  }
  hideConditional(values.kind);
  refreshEmployerSelect(record?.employerId);
}
function getValues(): Record<string, string> {
  const values: Record<string, string> = { ...(record?.form ?? {}) };
  for (const element of Array.from(form.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input[name],select[name]'))) {
    if (element instanceof HTMLInputElement && element.type === 'radio' && !element.checked) continue;
    values[element.name] = element.value;
  }
  values.workDays = normalizeWorkDays(values.workDays ?? '');
  return values;
}
/** 既存PDFはそのまま。フォームの実質的な編集がある時だけ離脱警告。 */
function hasUnsavedChanges(): boolean {
  if (!record) return false;
  const current = applicablePayrollForm(effectiveValues());
  const previous = applicablePayrollForm(record.form);
  const keys = new Set([...Object.keys(current), ...Object.keys(previous)]);
  for (const key of keys) {
    const oldValue = key === 'workDays' ? normalizeWorkDays(previous[key] ?? '') : (previous[key] ?? '');
    if ((current[key] ?? '') !== oldValue) return true;
  }
  return (employerInput.value.trim()||undefined)!==record.employerId;
}
function approvalFingerprint():string{return JSON.stringify([effectiveValues(),employerInput.value.trim(),zeroCheckbox.checked]);}
function hasApproval():boolean{return reviewApproval!==null&&reviewApproval===approvalFingerprint();}
/** HTML number inputs can expose an empty value for an invalid draft. Do not
 * turn that into a confirmed zero, or touch inactive/non-money controls. */
function zeroInputTargets(values:Record<string,string>):HTMLInputElement[] {
  const active = Array.from(form.querySelectorAll<HTMLInputElement>('input[type="number"]'))
    .filter(input=>!input.closest('[hidden]'));
  if(active.some(input=>input.validity.badInput))return [];
  const fields=new Set<string>(emptyOptionalAmounts(values));
  return active.filter(input=>!input.disabled&&fields.has(input.name)&&input.value.trim()==='');
}
/** Preview the values that would be saved without changing the input controls. */
function effectiveValues():Record<string,string>{
 const values=getValues();
 if(zeroCheckbox.checked)for(const input of zeroInputTargets(values))values[input.name]='0';
 return values;
}
function clearRetryableSaveFailure():void{if(!saveNeedsReload)saveFailure="";}
function updateUI(): void {
  scope.syncNavigation();
  if (!scope.active||!record) return;
  if(!editAuthorized()){verification='failed';discardUnauthorizedRecord();return;}
  const zeroCount=zeroInputTargets(getValues()).length;
  if(zeroCount===0)zeroCheckbox.checked=false;
  zeroApproval.hidden=deletionNeedsReload||zeroCount===0;
  zeroCheckbox.disabled=saving||employerRefreshing||deletionConfirming||deletionNeedsReload||zeroCount===0;
  const values = effectiveValues();
  const { errors, warnings } = validatePayrollForm(values);
  errors.unshift(...badPayrollNumberInputs(form).map(input=>invalidPayrollValue(input.name)));
  const selected=employerInput.value||undefined;
  if(employerRoleSelectionRequired||!validEmployerId(selected)||!employerAssignmentAllowed(employerDirectory,values.job,selected,record))errors.unshift('勤務区分に対応する勤務先（または未設定）を選び直してください。');
  const changed = hasUnsavedChanges();
  form.inert=saving||deletionConfirming||deletionNeedsReload;
  renderReviewConfirmation(reviewConfirmation,confirmDiff,{required:changed&&warnings.length>0,approved:hasApproval(),disabled:saving||errors.length>0,warnings,rows:personalReviewRows(values)});
  currentReview.textContent=errors.length?errors[0]:warnings.length?`現在の検算警告：${warnings.length}件${changed?'（保存前の入力内容）':'（保存済みの入力内容）'}`:'検算警告なし（未入力項目を除く）';
  // Show the same calculated rows for saved warnings, without asking for a new approval until edited.
  if(!changed&&warnings.length){
    renderReviewConfirmation(reviewConfirmation,confirmDiff,{required:true,approved:false,disabled:true,warnings,rows:personalReviewRows(values)});
  }
  reviewConfirmation.querySelector('h3')!.textContent=changed?'原本との照合が必要です':'現在の検算警告';
  confirmDiff.closest('label')!.hidden=!changed;
  status.setAttribute('role','status');
  status.toggleAttribute('data-routine',!errors.length&&!(changed&&warnings.length&&!hasApproval()));
  status.setAttribute('data-compact','');
  status.textContent = errors.length ? PERSONAL_INPUT_CHECK : (changed&&warnings.length&&!hasApproval() ? PERSONAL_ORIGINAL_CHECK : changed
    ? '未保存の変更があります。'
    : '');
  saveButton.disabled = saving || deletionConfirming || employerRefreshing || !changed || errors.length > 0 || Boolean(warnings.length && !hasApproval());
  employerInput.disabled=saving||employerRefreshing||deletionNeedsReload;
  if(deletionNeedsReload){
    reviewConfirmation.hidden=true;currentReview.hidden=true;
    status.removeAttribute('data-routine');status.removeAttribute('data-compact');
    status.textContent='最新データを確認するため画面を開き直してください。';
    saveButton.disabled=true;
  }
  currentReview.hidden=deletionNeedsReload;
  deleteButton.disabled=saving||pdfDownloading||employerRefreshing||deletionConfirming||deletionNeedsReload||saveNeedsReload;
  diagnosticButton.disabled=saving||employerRefreshing||deletionConfirming||deletionNeedsReload;
  const ready=canUseRecord();
  originalLink.inert=!ready;downloadLink.inert=!ready;employerManage.inert=!ready;employerRefresh.disabled=!ready||employerRefreshing;
  if(ready){originalLink.href=resolveScreenHref(`./view/index.html#id=${encodeURIComponent(String(record.id))}`);downloadLink.href='#';}
  else {originalLink.removeAttribute('href');downloadLink.removeAttribute('href');saveButton.disabled=true;deleteButton.disabled=true;diagnosticButton.disabled=true;
   status.removeAttribute('data-routine');status.removeAttribute('data-compact');
   status.textContent=verification==='checking'?'最新の明細を確認しています… 入力はできます。':verification==='conflict'?'明細が更新されています。入力内容は保持しています。保存せず最新の明細を開き直してください。':'最新の明細を確認できませんでした。入力内容は保持しています。再確認してください。';
  }
  if(saveNeedsReload)saveButton.disabled=true;
  if(ready&&!saving&&!deletionNeedsReload&&saveFailure&&(saveNeedsReload||(!errors.length&&!(changed&&warnings.length&&!hasApproval())))){
    status.removeAttribute('data-routine');status.removeAttribute('data-compact');status.setAttribute('role','alert');status.textContent=saveFailure;
  }
  recheckButton.hidden=!saveNeedsReload&&verification!=='failed'&&verification!=='preview';
  recheckButton.textContent=saveNeedsReload?'保存結果を確認':'最新を取得';
  recheckButton.disabled=saving||pdfDownloading||deletionConfirming||employerRefreshing;
}
diagnosticButton.addEventListener('click',()=>{
  if(!record||diagnosticButton.disabled)return;
  const target=record,session=captureOperationAuthorization(),unlocked=capturePdfHandoffAuthorization();
  openRecordDiagnostic(()=>JSON.stringify({...target,pdf:{size:target.pdfSize,type:target.pdfType,loaded:false}},null,2),()=>session()&&unlocked()&&record===target&&!diagnosticButton.disabled);
});
function showError(message: string,reason?:NoticeReason): void {
  if(editor.hidden){appStatus.clear();showInlineError(errorView,message);recordNotification('edit','error',reason);}
  else {clearInlineError(errorView);appStatus.show('error',message,false,{reason});}
}
form.addEventListener('input', event => {
  clearRetryableSaveFailure();draftTouched=true;
  const el = event.target;
  if (el instanceof HTMLInputElement && el.name === 'kind') hideConditional(el.value);
  if (el instanceof HTMLInputElement && el.name === 'job') {
    const selected=employerInput.value||undefined;
    // Preserve unchanged legacy IDs; on a role change require an explicit choice.
    if(selected&&!employerAssignmentAllowed(employerDirectory,el.value,selected,record)){
      refreshEmployerSelect();
      const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='勤務先を選択してください';placeholder.disabled=true;
      employerInput.prepend(placeholder);employerInput.selectedIndex=0;employerRoleSelectionRequired=true;
    }else if(employerRoleSelectionRequired){
      refreshEmployerSelect();const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='勤務先を選択してください';placeholder.disabled=true;employerInput.prepend(placeholder);employerInput.selectedIndex=0;
    }else refreshEmployerSelect(selected);
  }
  clearInlineError(errorView);
  reviewApproval=null;
  updateUI();
});
form.addEventListener('change', event => {
  clearRetryableSaveFailure();draftTouched=true;
  const el = event.target;
  if (el instanceof HTMLInputElement && el.name === 'workDays' && !el.validity.badInput) {
    const next=normalizeWorkDays(el.value);if(next!==el.value)reviewApproval=null;el.value=next;
  }
  clearInlineError(errorView);
  updateUI();
});
form.addEventListener('submit', event => event.preventDefault());
confirmDiff.addEventListener('change', () => { clearRetryableSaveFailure();draftTouched=true;reviewApproval=confirmDiff.checked&&!confirmDiff.disabled?approvalFingerprint():null;clearInlineError(errorView); updateUI(); });
zeroCheckbox.addEventListener('change',()=>{clearRetryableSaveFailure();draftTouched=true;reviewApproval=null;clearInlineError(errorView);updateUI();});
saveButton.addEventListener('click', async () => {
  if(!canUseRecord())return;
  if (!record || saving || deletionConfirming || employerRefreshing || deletionNeedsReload || saveNeedsReload || !hasUnsavedChanges()) return;
  const employerId=employerInput.value.trim()||undefined;
  const formValues = applicablePayrollForm(effectiveValues());
  if(employerRoleSelectionRequired||!validEmployerId(employerId)||!employerAssignmentAllowed(employerDirectory,formValues.job,employerId,record)){updateUI();return;}
  const checked = validatePayrollForm(formValues);
  if(badPayrollNumberInputs(form).length){updateUI();return;}
  if (checked.errors.length) { updateUI(); return; }
  if (checked.warnings.length && !hasApproval()) return;
  const operationEpoch=authEpoch(),authorized=captureOperationAuthorization();
  const perf=beginPerfOperation('payroll-edit');
  let completed=false;
  perf.mark('save-prepare');
  const writeState:PayrollWriteState={attempted:false,uncertain:false,completed:false,lock:'none'};
  const attempt:NonNullable<typeof editRecovery>={state:writeState,prior:record,fingerprint:JSON.stringify([formValues,employerId,zeroCheckbox.checked]),authorized,epoch:operationEpoch};
  saving = true;saveFailure="";editRecovery=null;
  appStatus.loading('保存中…');
  updateUI();
  try {
    const updated: SavedPayrollSummary = {
      ...record,
      fileName: storedPdfName(formValues.job, formValues.kind, formValues.paymentDate, record.originalFileName ?? record.fileName),
      form: formValues,
      employerId,
      zeroResolution: reconcilePayrollZeroResolution(record.zeroResolution,formValues),
      ...editedReviewRecord(record,checked.warnings,hasApproval(),new Date().toISOString()),
    };
    let reviewConflicts=needsEditConflictReview(record,updated);
    for(;;){
      let conflicts:ReplacementConflict[]=[];
      if(reviewConflicts){
        perf.mark('save-duplicates');
        let freshDirectory:EmployerEntry[]|undefined;
        conflicts=await inspectReplacementConflicts([updated],updated.id,directory=>{freshDirectory=directory;});
        if(!freshDirectory)throw new Error('勤務先一覧を確認できませんでした。');
        if(!authorized()){saving=false;updateUI();return;}
        employerDirectory=freshDirectory;
        if(!employerAssignmentAllowed(employerDirectory,formValues.job,employerId,record)){
          refreshEmployerSelect(employerId);reviewApproval=null;saving=false;appStatus.warning('勤務区分に対応する勤務先を選び直してください。',true);updateUI();return;
        }
      }
      if (conflicts.length) {
        const lines = conflicts.map(c => `・${employerDisplayName(employerDirectory,c.employerId,c.period.split('|')[0])} / ${c.fileName}（${c.period.split('|').slice(0,3).join(' / ')}）`).join('\n');
        appStatus.clear();
        if(!await confirmOperation({title:'重複する明細を整理',subject:`残す明細：${employerDisplayName(employerDirectory,updated.employerId,updated.form.job)} / ${updated.fileName}`,tone:'danger',acceptLabel:'保存して重複明細を除外',details:[
          `一覧・収入情報から除外する明細：${conflicts.length}件\n${lines}`,
          '明細を更新します。除外対象の暗号化PDF原本は保全し、設定から別途整理できます。',
        ]},authorized)||!authorized()) {
          saving=false;appStatus.clear();updateUI();return;
        }
      }
      if(!authorized()){saving=false;appStatus.clear();updateUI();return;}
      // Modal confirmation is asynchronous: do not save a draft changed during confirmation.
      if(employerRoleSelectionRequired||JSON.stringify(applicablePayrollForm(effectiveValues()))!==JSON.stringify(formValues)||(employerInput.value.trim()||undefined)!==employerId||(checked.warnings.length&&!hasApproval())){
        saving=false;appStatus.warning('入力内容が変わりました。もう一度確認してください。');updateUI();return;
      }
      appStatus.loading('保存中…');
      perf.mark('save-records');
      try{
        await updateRecordMetadata(updated, conflicts, recordSignature(record),stage=>{
          if(stage.startsWith('解析済み給与データ'))perf.mark('save-annual');
          else if(stage.startsWith('クラウド保存と検証'))perf.mark('save-finish');
          appStatus.loading(stage);
        },employerDirectorySignature(employerDirectory),writeState,plan=>{attempt.plan=plan;});
        break;
      }catch(error){
        // The preflight error can only escape after a safe lock release. Prompt
        // outside the lock, then revalidate every approval in the next attempt.
        if(!(error instanceof PayrollEditConflictError)||reviewConflicts||!authorized())throw error;
        reviewConflicts=true;
      }
    }
    completed=true;
    if(!authorized()){saving=false;updateUI();return;}
    if(operationEpoch===authEpoch())rememberNavigationNotice({operation:'edit-saved'},operationEpoch);
    leavingAfterSave = true;
    navigatePage(homeHref);
  } catch (error) {
    leavingAfterSave = false;
    saving = false;
    if(!authorized()||(!(error instanceof PayrollPartialSuccessError)&&authorizationFailure(error))){discardUnauthorizedRecord();return;}
    const detail=error instanceof Error?error.message:String(error);
    if(error instanceof PayrollPartialSuccessError&&(error.stage==='duplicate-cleanup'||error.stage==='year-move')){
      const heading=error.stage==='duplicate-cleanup'
        ? '編集内容は保存済みですが、重複明細・PDF原本の整理は一部未確認です。'
        : '編集内容は移動先年度に保存済みですが、移動元年度の明細整理が未完了の可能性があります。';
      recordNotification(error.stage==='duplicate-cleanup'?'edit-cleanup-partial':'edit-year-partial','partial',noticeReason(error));
      appStatus.clear();saving=true;updateUI();
      await showOperationMessage({title:'明細編集・一部完了',details:[heading,detail],tone:'warning',acceptLabel:'閉じる'},authorized);
      if(!authorized()){saving=false;updateUI();return;}
      if(operationEpoch===authEpoch())rememberNavigationNotice({operation:error.stage==='duplicate-cleanup'?'edit-cleanup-partial':'edit-year-partial'},operationEpoch,true);
      leavingAfterSave=true;navigatePage(homeHref);return;
    }
    appStatus.clear();
    saveNeedsReload=writeState.attempted||writeState.uncertain||writeState.completed||writeState.lock==='held'||writeState.lock==='unknown';
    editRecovery=saveNeedsReload?attempt:null;
    const guidance=saveNeedsReload?'「保存結果を確認」から最新の状態を確認してください。':'内容や通信状態を確認して再試行してください。';
    saveFailure=`保存処理を完了できませんでした。入力内容は保持しています。${guidance}\n${detail}`;
    recordNotification('edit','error',noticeReason(error));
    updateUI();
  }finally{perf.finish(completed);}
});
async function recoverEdit():Promise<void>{
 if(!saveNeedsReload||!editRecovery||!record||saving||pdfDownloading||employerRefreshing||deletionConfirming||!editRecovery.authorized())return;
 const attempt=editRecovery,prior=record;
 saving=true;updateUI();appStatus.loading('保存結果を確認しています…');
 const guard=()=>attempt.authorized()&&editAuthorized()&&editRecovery===attempt&&record===prior;
 try{
  let result:EditRecoveryResult;
  if(attempt.plan)result=await recoverRecordMetadata(attempt.state,attempt.plan);
  else{
   // No prepared edit: lock acquisition/preflight may have failed. No
   // business write can be classified from a summary alone.
   await (await cloudVault()).reconcileUploadLock(attempt.state);
   if(attempt.state.attempted||attempt.state.uncertain||attempt.state.completed||attempt.state.lock==='held'||attempt.state.lock==='unknown')throw new Error('保存内容の確定を確認できません。');
   let directory:EmployerEntry[]|undefined;
   const fresh=await getRecordSummary(prior.id,undefined,entries=>{directory=entries;});
   if(!directory||!fresh||recordSignature(fresh)!==recordSignature(attempt.prior))throw new Error('明細が変更されたため保存状態を確定できません。');
   result={status:'retry',record:fresh,directory};
  }
  if(!guard())return;
  if(result.status==='unknown'||!result.record)throw new Error('保存結果を確定できません。重複や未完了の年度移動を避けるため再保存していません。');
  const fresh=result.record;
  if(result.status==='saved'&&attempt.fingerprint===JSON.stringify([applicablePayrollForm(effectiveValues()),employerInput.value.trim()||undefined,zeroCheckbox.checked])&&!badPayrollNumberInputs(form).length){
   if(attempt.epoch===authEpoch())rememberNavigationNotice({operation:'edit-saved'},attempt.epoch);
   leavingAfterSave=true;navigatePage(homeHref);return;
  }
  if(result.status==='conflict'){
   if(badPayrollNumberInputs(form).length)throw new Error('編集中の数値を確認してから再確認してください。');
   const current=getValues();
   const labels:Record<string,string>={job:'勤務区分',kind:'明細種別',targetMonth:'対象年月',paymentDate:'支給日'};
   const details=Object.keys(fresh.form).filter(k=>(fresh.form[k]??'')!==(current[k]??'')).map(k=>`${labels[k]??invalidPayrollValue(k).replace('を確認してください。','')}：保存済み ${fresh.form[k]||'未入力'} ／ 入力中 ${current[k]||'未入力'}`);
   if(fresh.employerId!== (employerInput.value||undefined))details.push(`勤務先：保存済み ${employerDisplayName(result.directory,fresh.employerId,fresh.form.job)} ／ 入力中 ${employerDisplayName(result.directory,employerInput.value||undefined,current.job)}`);
   const approved=await confirmOperation({title:'最新の明細を確認',subject:fresh.fileName,details:['別の端末で明細が変更されました。入力中の内容は保持します。次に保存する前に差分を確認してください。',...details],tone:'warning',acceptLabel:'確認して編集を続ける'},guard);
   if(!approved||!guard())return;
  }
  // Preserve the DOM draft (including newer edits and the zero checkbox).
  // Changed baseline/role requires a fresh warning approval; the next save
  // will still verify the newly reviewed revision and employer directory.
  const selected=employerInput.value||undefined;
  if(result.status!=='retry'||employerDirectorySignature(employerDirectory)!==employerDirectorySignature(result.directory))reviewApproval=null;
  record=fresh;employerDirectory=result.directory;refreshEmployerSelect(selected);
  $('record-name').textContent=fresh.fileName;
  saveNeedsReload=false;editRecovery=null;saveFailure='';verification='ready';
  appStatus.show('success',result.status==='saved'?'保存済みの変更を確認しました。新しい入力は保持しています。':'最新の保存状態を確認しました。入力を保持したまま編集を続けられます。',false,{record:false});
 }catch(error){
  if(!attempt.authorized()||authorizationFailure(error)){discardUnauthorizedRecord();return;}
  saveFailure=`保存結果を確認できませんでした。入力内容は保持しています。再確認してください。\n${error instanceof Error?error.message:'通信エラー'}`;appStatus.clear();
 }finally{saving=false;if(!leavingAfterSave){if(editRecovery)appStatus.clear();updateUI();}}
}
recheckButton.addEventListener('click',()=>{if(saveNeedsReload)void recoverEdit();});
deleteButton.addEventListener('click',()=>{void confirmRecordDeletion();});
async function confirmRecordDeletion():Promise<void>{
  if (!record || !canUseRecord() || saving || pdfDownloading || employerRefreshing || deletionConfirming || deletionNeedsReload || saveNeedsReload) return;
  const job = record.form.job === 'main' ? '本業' : '副業';
  const kind = record.form.kind === 'bonus' ? '賞与' : '給与';
  const target=record,signature=recordSignature(record),operationEpoch=authEpoch(),authorized=captureOperationAuthorization();
  if(!authorized())return;
  deletionConfirming=true;updateUI();
  const guard=()=>authorized()&&canUseRecord()&&record===target&&recordSignature(record)===signature&&!saving&&!employerRefreshing&&!deletionNeedsReload;
  const approved=await confirmOperation({title:'給与明細を削除',subject:`${job} / ${employerDisplayName(employerDirectory,target.employerId,target.form.job)} / ${target.form.targetMonth}分 / ${kind}\n${target.fileName}`,tone:'danger',acceptLabel:'明細を削除',details:[
    '保存済みの明細を収入集計から除外します。',
    '明細を更新し、暗号化PDF原本は保全します。不要な原本は設定の未参照PDF原本の管理から別途整理できます。',
    '編集中の未保存内容も破棄されます。復元には削除前のバックアップなどが必要です。',
  ]},guard);
  deletionConfirming=false;
  if(!approved||!guard()){updateUI();if(editAuthorized()&&!deleteButton.disabled)deleteButton.focus({preventScroll:true});return;}
  saving = true;
  appStatus.loading('明細を削除しています…');
  updateUI();
  try {
    await deleteRecords([{id:target.id,signature}]);
    if(!authorized()){saving=false;updateUI();return;}
    if(operationEpoch===authEpoch())rememberNavigationNotice({operation:'delete-saved'},operationEpoch);
    leavingAfterSave = true;
    navigatePage(homeHref);
  } catch (error) {
    leavingAfterSave = false;
    saving = false;
    if(!authorized()||(!(error instanceof PayrollPartialSuccessError)&&authorizationFailure(error))){discardUnauthorizedRecord();return;}
    const detail=error instanceof Error?error.message:String(error);
    if(error instanceof PayrollPartialSuccessError&&error.stage==='original-trash'){
      recordNotification('delete-original-partial','partial',noticeReason(error));
      saving=true;updateUI();
      await showOperationMessage({title:'PDF原本の整理・一部完了',details:[incompleteDeleteOriginalNotice()],tone:'warning',acceptLabel:'閉じる'},authorized);
      if(!authorized()){saving=false;updateUI();return;}
      if(operationEpoch===authEpoch())rememberNavigationNotice({operation:'delete-original-partial'},operationEpoch,true);
      leavingAfterSave=true;navigatePage(homeHref);return;
    }
    deletionNeedsReload=true;
    showError(`削除処理を完了できませんでした。処理が一部確定した可能性があるため、最新の明細一覧を確認してください。\n${detail}`,noticeReason(error));
    updateUI();
  }
}
scope.on(window,'beforeunload', event => {
  if (leavingAfterSave || (!hasUnsavedChanges()&&!saving&&!deletionConfirming&&!badPayrollNumberInputs(form).length)) return;
  event.preventDefault();
  event.returnValue = '';
});
scope.on(window,'pageshow',event=>{if(event.persisted)updateUI();});
scope.on(window,'focus',()=>{if(record&&!editAuthorized())discardUnauthorizedRecord();});
/** Populate only on initial load or when no user draft would be overwritten. */
function renderRecord(next:SavedPayrollSummary,directory:EmployerEntry[]):void{
 record=next;draftTouched=false;employerDirectory=directory;employerStatus.textContent='';employerRoleSelectionRequired=false;reviewApproval=null;
 zeroCheckbox.checked=false;
 $('record-name').textContent=next.fileName;
 $('record-details').textContent=`PDF ${next.pdfSize < 1024 * 1024 ? `${Math.max(1, Math.round(next.pdfSize / 1024))} KB` : `${(next.pdfSize / 1024 / 1024).toFixed(1)} MB`}`;
 fillForm(next.form);
 const issues=next.reviewedIssues??[],list=historyReview.querySelector<HTMLElement>('ul')!;
 list.replaceChildren();historyReview.hidden=!issues.length&&!next.reviewedAt;
 if(!historyReview.hidden){
  historyReview.querySelector<HTMLElement>('[data-review-history-date]')!.textContent=next.reviewedAt?`確認日時：${new Date(next.reviewedAt).toLocaleString('ja-JP')}`:'確認日時：未記録';
  for(const issue of issues){const li=document.createElement('li');li.textContent=issue;list.append(li);}
 }
 clearInlineError(errorView);editor.hidden=false;updateUI();
}
// The original bytes are fetched and verified on demand, including from a
// preview. The one-use handoff still binds the current vault authorization.
const startHandoff=(event:MouseEvent)=>{if(record&&canUseRecord()){const target=record;preparePdfHandoff(originalLink,target.id,async()=>({
 fileName:target.fileName,pdf:await getOriginalForVerifiedEdit(target.id,recordSignature(target)),
}),capturePdfHandoffAuthorization(),event,observePdfSender);}};
originalLink.addEventListener('click',event=>{if(!canUseRecord()){event.preventDefault();return;}if(!event.defaultPrevented)startHandoff(event);});
originalLink.addEventListener('auxclick',event=>{if(!canUseRecord()){event.preventDefault();return;}if(event.button===1&&!event.defaultPrevented)startHandoff(event);});
downloadLink.addEventListener('click',async event=>{
 event.preventDefault();
 if(!record||!canUseRecord()||saving||pdfDownloading)return;
 const authorized=editAuthorized,target=record;
 pdfDownloading=true;appStatus.loading('PDF原本を取得しています…');
 try{
  const pdf=await getOriginalForVerifiedEdit(target.id,recordSignature(target));
  if(!authorized()||record!==target)return;
  const objectUrl=URL.createObjectURL(pdf);
  try{const anchor=document.createElement('a');anchor.href=objectUrl;anchor.download=safePdfFileName(target.fileName);document.body.append(anchor);anchor.click();anchor.remove();}
  finally{window.setTimeout(()=>URL.revokeObjectURL(objectUrl),60_000);}
  if(scope.active)appStatus.success('PDFのダウンロードを開始しました');
 }catch(error){if(!scope.active)return;if(!authorized()||authorizationFailure(error)){discardUnauthorizedRecord();return;}showError(`PDF原本を取得できませんでした：${error instanceof Error?error.message:String(error)}`,noticeReason(error));}
 finally{pdfDownloading=false;}
});
async function verifyRecord(id:number,yearHint?:string,initialDisplay=false):Promise<void>{
 verification='checking';updateUI();appStatus.loading('最新の明細を確認しています…');
 try{
  let freshDirectory:EmployerEntry[]|undefined;
  const fresh=await getRecordSummary(id,yearHint,directory=>{freshDirectory=directory;},initialDisplay);
  if(!scope.active)return;
  if(!editAuthorized()){verification='failed';discardUnauthorizedRecord();return;}
  if(!freshDirectory)throw new Error('勤務先一覧を確認できませんでした。');
  if(!fresh){
   verification='failed';
   if(record&&(draftTouched||hasUnsavedChanges())){verification='conflict';appStatus.warning('明細が更新されています。最新の明細を開き直してください。',true);updateUI();return;}
   record=undefined;editor.hidden=true;showError('保存済み明細が見つかりません。');return;
  }
  if(record&&recordSignature(record)===recordSignature(fresh)){

   // Preserve every current input, including an explicitly unset employer.
   const selected=employerInput.value||undefined;
   if(JSON.stringify(employerDirectory)!==JSON.stringify(freshDirectory)){
    reviewApproval=null;employerDirectory=freshDirectory;refreshEmployerSelect(selected);
    // Preserve an explicit unresolved role assignment.
    if(employerRoleSelectionRequired){const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='勤務先を選択してください';placeholder.disabled=true;employerInput.prepend(placeholder);employerInput.selectedIndex=0;}
   }
   record=fresh;verification='ready';updateUI();
  }else if(record&&(draftTouched||hasUnsavedChanges())){verification='conflict';appStatus.warning('明細が更新されています。最新の明細を開き直してください。',true);updateUI();return;}
  else{verification='ready';renderRecord(fresh,freshDirectory);}
  if(initialDisplay)appStatus.clear();
  else appStatus.show('success','明細を読み込みました',false,{record:false});
 }catch(error){
  if(!scope.active)return;
  if(!editAuthorized()||authorizationFailure(error)){verification='failed';discardUnauthorizedRecord();return;}
  verification='failed';
  if(record){updateUI();showError('最新の明細を確認できませんでした。入力内容は保持しています。',noticeReason(error));}
  else showError(error instanceof Error?error.message:'明細の読み込みに失敗しました。',noticeReason(error));
 }
}
async function initializeEditor():Promise<void>{
 verification='checking';
 const rawId=originParams.get('id')??'',id=Number(rawId);
 if(originParams.getAll('id').length!==1||!/^\d+$/.test(rawId)||!Number.isSafeInteger(id)||id<=0){verification='failed';showError('明細IDが不正です。ホームに戻って選び直してください。');return;}
 const yearHint=originParams.get('hintYear')??undefined;
 const perf=beginPerfOperation('payroll-edit-preview');let completed=false;
 try{
  await perf.measure('edit-access',()=>cloudVault(()=>{
   if(scope.active)appStatus.loading('OneDriveへの接続を確認しています…');
  }));
  if(!scope.active)return;
  const session=captureOperationAuthorization(),unlocked=capturePdfHandoffAuthorization();
  editAuthorized=()=>session()&&unlocked();
  const preview=await perf.measure('edit-preview',()=>previewRecordSummary(id));
  if(!scope.active)return;
  if(!editAuthorized()){verification='failed';discardUnauthorizedRecord();return;}
  if(preview){verification='preview';renderRecord(preview.record,preview.directory);appStatus.clear();}
  completed=true;
 }catch(error){if(!scope.active)return;verification='failed';showError(error instanceof Error?error.message:'明細の読み込みに失敗しました。',noticeReason(error));return;}
 finally{perf.finish(completed);}
 if(verification!=='preview')await verifyRecord(id,yearHint,true);
}
const recheckRecord=()=>{
 if((verification!=='failed'&&verification!=='preview')||saving||pdfDownloading||deletionConfirming||employerRefreshing)return;
 if(editAuthorized())void verifyRecord(Number(originParams.get('id')),originParams.get('hintYear')??undefined);
 else if(!record)void initializeEditor();
};
recheckButton.addEventListener('click',recheckRecord);
scope.on(window,'online',recheckRecord);
void initializeEditor();
scope.blockWhile(()=>!leavingAfterSave&&(saving||deletionConfirming));
}
registerPage('edit',mountScreen);
