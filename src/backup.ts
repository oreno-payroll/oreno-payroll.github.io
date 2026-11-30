import {mountNotificationHistory} from './ui/notificationHistoryView';
import {noticeCode,recordNotification,noticeReason,type NoticeReason} from './ui/notificationHistory';
import {confirmOperation,type OperationDialogRequest} from './ui/operationDialog';
import {mountSettingsNavigation} from './ui/settingsNavigation';
import { createAppStatus } from './ui/appStatus';
import {microsoftDiagnostic} from './cloud/msalPolicy';
import {operationFeedback,type OperationResult} from './ui/operationOutcome';
/** 暗号化完全バックアップの書出・PDF.jsでの復元前検査・全件置換。 */
import type {OrphanAnnualYear,DetachedOriginal} from './cloud/vault';
import {migrateFromLegacyIndexedDb, inspectLegacyIndexedDb, verifyLegacyIndexedDbCloudBeforeDelete, deleteLegacyIndexedDb, loadRecords, inspectReplacementRestoreBaseline, type ReplacementRestoreBaseline, replaceAllRecords,inspectAdditiveRestore,restoreAdditiveRecords,type AdditiveRestorePreview, inspectEmployerAssignment, assignEmployers, recordSignature, type SavedPayrollSummary } from './storage/payrollStore';
import {employerDirectorySignature,upsertEmployer,type EmployerEntry} from './storage/employerDirectory';
import {defaultEmployerForecast,validateEmployerForecast,SALARY_FORECAST_LABELS,type EmployerForecastPreferences} from './storage/employerForecast';
import {PayrollPartialSuccessError} from './storage/operationError';
import {createEmployerId} from './storage/employerIdentity';
import {legacyEmployers,employerDisplayName,employerNumber,type LegacyEmployer} from './ui/employerSelection';
import { createBackup, readBackup, type LoadedBackup } from './storage/payrollBackup';
import { encryptBackup, decryptBackup, isEncryptedBackup } from './storage/encryptedBackup';
import {captureOperationAuthorization,capturePdfHandoffAuthorization,cloudVault,tryResumeCloudVault,refreshSessionAfterKeyRotation,cloudConnectionState,saveCloudClientId,chooseMicrosoftAccount,signOutMicrosoftAccount,reconnectMicrosoftAccount,cloudRedirectUri,currentBrowserRememberState,rememberCurrentBrowser,forgetCurrentBrowser} from './cloud/auth';
import {clearNavigationSnapshot} from './cloud/snapshot';
import {openYearEndPdf} from './pdf/yearEndHandoff';
import {asVerifiedPdfBlob} from './pdf/safePdf';
import type {CloudFolderItem} from './cloud/graph';
import {YearEndRepository,type YearEndRestorePreview} from './yearEnd/repository';
import {createYearEndBackup,readYearEndBackup,type YearEndBackupData} from './yearEnd/backup';

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`画面の要素が見つかりません: ${id}`);
  return element as T;
};
const exportButton = $<HTMLButtonElement>('export-button');
const exportPassword = $<HTMLInputElement>('export-password');
const exportConfirm = $<HTMLInputElement>('export-confirm');
const filePicker = $<HTMLInputElement>('restore-file');
const restorePasswordRow = $<HTMLElement>('restore-password-row');
const restorePassword = $<HTMLInputElement>('restore-password');
const verifyButton = $<HTMLButtonElement>('verify-button');
const restorePreview = $<HTMLElement>('restore-preview');
const restoreButton = $<HTMLButtonElement>('restore-button');
const addInspect=$<HTMLButtonElement>('restore-add-inspect');
const addPreview=$<HTMLElement>('restore-add-preview');
const addButton=$<HTMLButtonElement>('restore-add-button');
let addPlan:AdditiveRestorePreview|undefined;
let addPlanAuthorized:(()=>boolean)|undefined;
const status = $<HTMLElement>('backup-status');
const changeCurrent=$<HTMLInputElement>('change-current');
const changeNew=$<HTMLInputElement>('change-new');
const changeConfirm=$<HTMLInputElement>('change-confirm');
const changeButton=$<HTMLButtonElement>('change-passphrase-button');
const changeStatus=$<HTMLElement>('change-passphrase-status');
const browserKeyState=$<HTMLElement>('remember-browser-state');
const browserKeyRegister=$<HTMLButtonElement>('remember-browser-register');
const browserKeyForget=$<HTMLButtonElement>('remember-browser-forget');
const browserKeyFeedback=$<HTMLElement>('remember-browser-feedback');
let browserKeyStateValue:'pending'|'saved'|'missing'|'unavailable'='pending';

type OldCloudPlan={generation:string;indexEtag:string;targets:Array<{parent:string[];item:CloudFolderItem}>;files:number;bytes:number};
let oldCloudPlan:OldCloudPlan|undefined;
const cloudCheck=$<HTMLButtonElement>('cloud-cleanup-check');
const cloudDelete=$<HTMLButtonElement>('cloud-cleanup-delete');
const cloudStatus=$<HTMLElement>('cloud-cleanup-status');
const localCheck=$<HTMLButtonElement>('legacy-cleanup-check');
const localDelete=$<HTMLButtonElement>('legacy-cleanup-delete');
const localStatus=$<HTMLElement>('legacy-cleanup-status');
let orphanYears:OrphanAnnualYear[]|undefined;
const orphanCheck=$<HTMLButtonElement>('orphan-year-check');
const orphanRecover=$<HTMLButtonElement>('orphan-year-recover');
const orphanStatus=$<HTMLElement>('orphan-year-status');
const detachedCheck=$<HTMLButtonElement>('detached-original-check');
const detachedYearEndCheck=$<HTMLButtonElement>('detached-yearend-check');
const detachedStatus=$<HTMLElement>('detached-original-status');
const detachedList=$<HTMLElement>('detached-original-list');
type DetachedRow={label:string;size:number;filename:string;retrieve:()=>Promise<Blob>;trash:()=>Promise<void>};
type DetachedDisplayReport={rows:DetachedRow[];yearEnd:boolean;authorized:()=>boolean};
let detachedReport:DetachedDisplayReport|undefined;
let detachedPage=0;
let preview: LoadedBackup | undefined;
let initialSnapshot: ReplacementRestoreBaseline | undefined;
let busy = false;
let settingsNavigation:ReturnType<typeof mountSettingsNavigation>|undefined;
let employers:EmployerEntry[]|undefined;
let legacyDirectory:LegacyEmployer[]=[];
const employerDirectoryLoad=$<HTMLButtonElement>('employer-directory-load');
const employerDirectoryStatus=$<HTMLElement>('employer-directory-status');
const employerDirectoryList=$<HTMLElement>('employer-directory-list');
const employerDirectoryDialog=$<HTMLDialogElement>('employer-directory-dialog');
const employerDirectoryHeading=$<HTMLElement>('employer-directory-heading');
const employerDirectoryForm=$<HTMLFormElement>('employer-directory-form');
const employerDirectoryName=$<HTMLInputElement>('employer-directory-name');
const employerDirectoryRole=$<HTMLFieldSetElement>('employer-directory-role');
const employerRoles=Array.from(employerDirectoryRole.querySelectorAll<HTMLInputElement>('input[name="employer-role"]'));
const employerDirectoryCurrent=$<HTMLInputElement>('employer-directory-current');
const employerCurrentHint=$<HTMLElement>('employer-current-hint');
const employerDirectoryError=$<HTMLElement>('employer-directory-error');
const employerForecastSettings=$<HTMLFieldSetElement>('employer-forecast-settings');
const employerSalaryMethod=$<HTMLSelectElement>('employer-salary-method');
const employerBonusHint=$<HTMLElement>('employer-bonus-month-hint');
const employerBonusMonths=Array.from(employerForecastSettings.querySelectorAll<HTMLInputElement>('input[name="employer-bonus-month"]'));
const employerDirectorySave=$<HTMLButtonElement>('employer-directory-save');
const employerDirectoryAdd=$<HTMLButtonElement>('employer-directory-add');
const employerDirectoryCancel=$<HTMLButtonElement>('employer-directory-cancel');
const employerDirectoryClose=$<HTMLButtonElement>('employer-directory-close');
const bulkPanel=$<HTMLElement>('employer-bulk-panel');
const bulkTotal=$<HTMLElement>('employer-bulk-total');
const bulkGuide=$<HTMLElement>('employer-bulk-guide');
const bulkOpen=$<HTMLButtonElement>('employer-bulk-open');
const bulkDialog=$<HTMLDialogElement>('employer-bulk-dialog');
const bulkClose=$<HTMLButtonElement>('employer-bulk-close');
const bulkCancel=$<HTMLButtonElement>('employer-bulk-cancel');
type EmployerDraft={id:string;noticeTarget:object;expected:EmployerEntry[];legacy?:LegacyEmployer;authorized:()=>boolean;origin:HTMLElement};
let employerDraft:EmployerDraft|undefined;
let employerFocusTarget:string|undefined;
let bulkRestoreFocus=false;
const employerEditButtons=new Map<string,HTMLButtonElement>();
const selectedEmployerRole=()=>employerRoles.find(input=>input.checked)?.value??'';
const setEmployerRole=(role:string)=>{for(const input of employerRoles)input.checked=input.value===role;};
function fillEmployerForecast(preferences:EmployerForecastPreferences):void{
 employerSalaryMethod.value=preferences.salaryMethod;
 for(const input of employerBonusMonths)input.checked=preferences.bonusMonths.includes(Number(input.value));
}
function draftEmployerForecast():EmployerForecastPreferences {
 return validateEmployerForecast({salaryMethod:employerSalaryMethod.value,bonusMonths:employerBonusMonths.filter(input=>input.checked).map(input=>Number(input.value))});
}
function setEmployerError(message:string,invalid=false):void{
 employerDirectoryError.textContent=message;employerDirectoryError.hidden=!message;
 employerDirectoryName.setAttribute('aria-invalid',String(invalid));
}
function closeEmployerDraft(restoreFocus=true):void{
 const origin=employerDraft?.origin;employerDraft=undefined;
 if(employerDirectoryDialog.open)employerDirectoryDialog.close();
 employerDirectoryForm.reset();setEmployerError('');employerCurrentHint.textContent='';employerCurrentHint.hidden=true;
 updateEmployerButtons();
 if(restoreFocus&&origin?.isConnected)origin.focus();
}
function closeBulkDialog(restoreFocus=true):void{
 if(bulkDialog.open)bulkDialog.close();
 bulkSelected.clear();bulkTarget.value='';bulkStatus.textContent='';bulkStatus.setAttribute('role','status');renderBulkList();
 if(restoreFocus&&!bulkPanel.hidden)bulkOpen.focus();
}
const bulkTarget=$<HTMLSelectElement>('employer-bulk-target');
const bulkList=$<HTMLElement>('employer-bulk-list');
const bulkCount=$<HTMLElement>('employer-bulk-count');
const bulkStatus=$<HTMLElement>('employer-bulk-status');
const bulkAll=$<HTMLButtonElement>('employer-bulk-all');
const bulkNone=$<HTMLButtonElement>('employer-bulk-none');
const bulkSave=$<HTMLButtonElement>('employer-bulk-save');
let bulkRecords:SavedPayrollSummary[]=[];
let bulkInventoryLoaded=false;
let bulkAuthorized:(()=>boolean)|undefined;
const bulkSelected=new Set<number>();
function bulkCandidates():SavedPayrollSummary[]{
 const role=employers?.find(e=>e.id===bulkTarget.value)?.role;
 return bulkRecords.filter(r=>r.employerId===undefined&&r.form.job===role).sort((a,b)=>b.form.targetMonth.localeCompare(a.form.targetMonth)||a.id-b.id);
}
function updateBulkControls():void{
 const enabled=!busy&&!!bulkAuthorized?.()&&!!employers&&bulkDialog.open;
 bulkOpen.disabled=busy||!bulkAuthorized?.()||!employers||(bulkInventoryLoaded&&!employers.length);bulkClose.disabled=busy;bulkCancel.disabled=busy;
 const candidates=bulkCandidates();
 bulkTarget.disabled=!enabled;bulkAll.disabled=!enabled||!candidates.length||bulkSelected.size===candidates.length;
 bulkNone.disabled=!enabled||!bulkSelected.size;bulkSave.disabled=!enabled||!bulkSelected.size||!bulkTarget.value;
 bulkList.querySelectorAll<HTMLInputElement>('input').forEach(el=>el.disabled=!enabled);
 bulkCount.textContent=`対象 ${candidates.length}件・選択 ${bulkSelected.size}件`;
}
function renderBulkList():void{
 bulkList.replaceChildren();
 for(const r of bulkCandidates()){
  const label=document.createElement('label'),box=document.createElement('input'),text=document.createElement('span');
  box.type='checkbox';box.checked=bulkSelected.has(r.id);
  const title=document.createElement('strong'),detail=document.createElement('small'),amount=document.createElement('span');
  title.textContent=`${r.form.targetMonth} ${r.form.kind==='bonus'?'賞与':'給与'}`;
  detail.textContent=`支給日 ${r.form.paymentDate} / ${r.fileName}`;
  amount.className='employer-bulk__amount';amount.textContent=String(r.form.gross??'').trim()?`${Number(r.form.gross).toLocaleString('ja-JP')}円`:'金額未取得';
  text.className='employer-bulk__record';text.append(title,detail);
  box.addEventListener('change',()=>{if(busy||!bulkAuthorized?.())return;if(box.checked)bulkSelected.add(r.id);else bulkSelected.delete(r.id);updateBulkControls();});
  label.append(box,text,amount);bulkList.append(label);
 }
 updateBulkControls();
}
function renderBulkPanel():void{
 const count=bulkRecords.filter(r=>r.employerId===undefined).length;
 bulkPanel.hidden=employers===undefined||(bulkInventoryLoaded&&count===0);
 bulkTotal.textContent=bulkInventoryLoaded?`勤務先未設定の明細 ${count}件`:'未設定・名称未登録の明細';
 bulkGuide.hidden=!bulkInventoryLoaded||Boolean(employers?.length);
 bulkOpen.hidden=bulkInventoryLoaded&&!employers?.length;
 bulkOpen.textContent=bulkInventoryLoaded?'整理する':'確認する';
 bulkSelected.clear();bulkTarget.replaceChildren();
 const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='勤務先を選択';bulkTarget.append(placeholder);
 for(const entry of employers??[]){const option=document.createElement('option');option.value=entry.id;option.textContent=`${employerDisplayName(employers??[],entry.id)}（${roleLabel(entry.role)}）`;bulkTarget.append(option);}
 bulkStatus.textContent='';bulkStatus.setAttribute('role','status');renderBulkList();
}
const roleLabel=(role:string)=>role==='main'?'本業':'副業';
function updateEmployerButtons():void{
 const verified=!!employers&&!!bulkAuthorized?.();
 employerDirectoryLoad.disabled=busy;
 employerDirectoryAdd.hidden=!verified;employerDirectoryAdd.disabled=busy||!verified;
 employerDirectoryCancel.disabled=busy;employerDirectoryClose.disabled=busy;
 const draft=employerDraft;
 const enabled=!busy&&verified&&!!draft&&draft.expected===employers&&draft.authorized();
 if(draft&&!busy&&!enabled)setEmployerError('認証状態が変更されました。閉じて勤務先一覧を更新してください。');
 employerDirectoryName.disabled=!enabled;
 const entry=draft?.expected.find(x=>x.id===draft.id);
 for(const input of employerRoles)input.disabled=!enabled||Boolean(entry)||(!!draft?.legacy&&!draft.legacy.roles.includes(input.value as 'main'|'side'))||draft?.legacy?.roles.length===1;
 employerDirectoryCurrent.disabled=!enabled;
 const role=selectedEmployerRole(),roleValid=role==='main'||role==='side';
 employerForecastSettings.disabled=!enabled||!roleValid;
 const months=employerBonusMonths.filter(input=>input.checked).length;
 employerBonusHint.textContent=months?`年${months}回`:'算出しない';
 const old=draft?.expected.find(x=>x.current&&x.role===role&&x.id!==draft.id);
 employerCurrentHint.hidden=!(old&&employerDirectoryCurrent.checked);
 employerCurrentHint.textContent=old&&employerDirectoryCurrent.checked?`保存すると「${employerDisplayName(draft!.expected,old.id)}」の現在指定を解除します。既存の明細は変更しません。`:'';
 employerDirectorySave.disabled=!enabled||!employerDirectoryName.value.trim()||!roleValid||!Object.hasOwn(SALARY_FORECAST_LABELS,employerSalaryMethod.value);
 employerDirectorySave.textContent=busy&&draft?'保存しています…':'勤務先を保存';
}
function openEmployerDraft(id:string,origin:HTMLElement):void{
 if(busy||!employers||!bulkAuthorized?.()||employerDirectoryDialog.open||bulkDialog.open)return;
 const entry=employers.find(x=>x.id===id),legacy=legacyDirectory.find(x=>x.id===id);
 if(id&&!entry&&!legacy)return;
 employerDraft={id,noticeTarget:{},expected:employers,legacy,authorized:bulkAuthorized,origin};
 employerDirectoryHeading.textContent=entry?'勤務先を編集':legacy?'勤務先の名称を設定':'勤務先を追加';
 employerDirectoryName.value=entry?.name??'';
 setEmployerRole(entry?.role??(legacy?(legacy.roles.length===1?legacy.roles[0]:''):'main'));
 employerDirectoryCurrent.checked=entry?.current??false;
 fillEmployerForecast(entry?.forecast??defaultEmployerForecast(selectedEmployerRole()==='side'?'side':'main'));
 setEmployerError('');updateEmployerButtons();
 employerDirectoryDialog.showModal();employerDirectoryName.focus();
}
function renderEmployerDirectory():void{
 const pastOpen=employerDirectoryList.querySelector('details')?.open??false;
 closeEmployerDraft(false);closeBulkDialog(false);
 employerDirectoryList.hidden=employers===undefined;
 employerDirectoryList.replaceChildren();employerEditButtons.clear();
 if(!employers){renderBulkPanel();return;}
 const sorted=[...employers].sort((a,b)=>a.role.localeCompare(b.role)||Number(b.current)-Number(a.current)||a.name.localeCompare(b.name,'ja')||a.id.localeCompare(b.id));
 const makeRow=(entry:EmployerEntry,showRole:boolean)=>{
  const number=employerNumber(employers!,entry);
  const li=document.createElement('li'),identity=document.createElement('div'),name=document.createElement('strong'),edit=document.createElement('button');
  identity.className='employer-settings__identity';name.textContent=entry.name+(number?`（${number}）`:'');
  edit.type='button';edit.className='btn btn--icon';edit.innerHTML='<svg class="icon" aria-hidden="true"><use href="#icon-edit"></use></svg>';edit.title='勤務先を編集';edit.setAttribute('aria-label',`${roleLabel(entry.role)} ${name.textContent}を編集`);
  edit.addEventListener('click',()=>openEmployerDraft(entry.id,edit));employerEditButtons.set(entry.id,edit);identity.append(name,edit);li.append(identity);
  if(showRole){const meta=document.createElement('p');meta.className='employer-settings__meta';meta.textContent=`${roleLabel(entry.role)}・現在の勤務先ではない`;li.append(meta);}
  const forecast=entry.forecast??defaultEmployerForecast(entry.role),dl=document.createElement('dl');dl.className='employer-settings__forecast';
  for(const [label,value] of [['給与見込み',SALARY_FORECAST_LABELS[forecast.salaryMethod]],['賞与見込み',forecast.bonusMonths.length?[...forecast.bonusMonths].sort((a,b)=>a-b).map(m=>`${m}月`).join('・'):'算出しない']]){
   const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value;row.append(dt,dd);dl.append(row);
  }
  li.append(dl);return li;
 };
 for(const role of ['main','side'] as const){
  const group=document.createElement('section'),heading=document.createElement('h4');group.className='employer-settings__group';heading.textContent=roleLabel(role);group.append(heading);
  const entry=sorted.find(x=>x.role===role&&x.current);
  if(entry){const list=document.createElement('ul');list.className='employer-settings__entries';list.append(makeRow(entry,false));group.append(list);}
  else{const empty=document.createElement('p');empty.className='vault-info';empty.textContent='現在の勤務先は未設定です。';group.append(empty);}
  employerDirectoryList.append(group);
 }
 const past=sorted.filter(x=>!x.current);
 if(past.length){const details=document.createElement('details'),summary=document.createElement('summary'),list=document.createElement('ul');details.className='employer-settings__past';details.open=pastOpen;summary.textContent=`その他・過去の勤務先（${past.length}件）`;list.className='employer-settings__entries';list.append(...past.map(entry=>makeRow(entry,true)));details.append(summary,list);employerDirectoryList.append(details);}
 if(legacyDirectory.length){
  const group=document.createElement('section'),heading=document.createElement('h4'),list=document.createElement('ul');group.className='employer-settings__group';heading.textContent='名称未登録の勤務先';list.className='employer-settings__entries';
  legacyDirectory.forEach((entry,i)=>{
   const li=document.createElement('li'),identity=document.createElement('div'),text=document.createElement('span'),edit=document.createElement('button');identity.className='employer-settings__identity';text.textContent=`未登録の勤務先 ${i+1}（${entry.roles.map(roleLabel).join('・')} / ${entry.first}〜${entry.last} / ${entry.count}件）`;
   edit.type='button';edit.className='btn btn--icon';edit.innerHTML='<svg class="icon" aria-hidden="true"><use href="#icon-edit"></use></svg>';edit.setAttribute('aria-label','名称を設定');edit.title='名称を設定';edit.addEventListener('click',()=>openEmployerDraft(entry.id,edit));employerEditButtons.set(entry.id,edit);identity.append(text,edit);li.append(identity);list.append(li);
  });group.append(heading,list);employerDirectoryList.append(group);
 }
 renderBulkPanel();
}

async function approveSettings(request:OperationDialogRequest,current:()=>boolean=()=>!busy,authorized=captureOperationAuthorization()):Promise<boolean>{
 const guard=()=>authorized()&&current();
 return await confirmOperation(request,guard)&&guard();
}
let encryptedFile = false;
const appStatus=createAppStatus(undefined,'settings');
type Operation = {label:string;result:string};
let operationResult:OperationResult|null=null;
let operationReason:NoticeReason|undefined;
let operationCancelled=false;
function finishOperation(status:OperationResult['status'],message?:string,reason?:NoticeReason):void{operationResult={status,message:message??''};operationReason=reason??(status==='success'?undefined:operationReason);}
function cancelOperation():void{operationCancelled=true;}
let currentOperation: Operation|null=null;
let wasBusy=false;
let notificationScope:ReturnType<typeof appStatus.begin>|undefined;
const operations: Record<string,Operation>={
 'employer-directory-load':{label:'勤務先一覧を確認',result:'employer-directory-status'},
 'employer-inventory-load':{label:'勤務先未設定の明細を確認',result:'employer-directory-status'},
 'employer-directory-save':{label:'勤務先を保存',result:'employer-directory-status'},
 'employer-bulk-save':{label:'勤務先の一括設定',result:'employer-bulk-status'},
 'export-button':{label:'バックアップを作成',result:'backup-status'},
 'verify-button':{label:'バックアップを検証',result:'backup-status'},
 'restore-button':{label:'バックアップを復元',result:'backup-status'},
 'restore-add-inspect':{label:'追加復元の対象を確認',result:'backup-status'},
 'restore-add-button':{label:'明細を追加復元',result:'backup-status'},
 'change-passphrase-button':{label:'パスフレーズを変更',result:'change-passphrase-status'},
 'cloud-cleanup-check':{label:'旧暗号データを確認',result:'cloud-cleanup-status'},
 'cloud-cleanup-delete':{label:'旧暗号データを整理',result:'cloud-cleanup-status'},
 'orphan-year-check':{label:'年度データを検査',result:'orphan-year-status'},
 'orphan-year-recover':{label:'年度データを復旧',result:'orphan-year-status'},
 'write-lock-check':{label:'保存状態を確認・復旧',result:'write-lock-status'},
 'detached-original-check':{label:'本人の未参照PDFを検査',result:'detached-original-status'},
 'detached-yearend-check':{label:'年末調整の未参照PDFを検査',result:'detached-original-status'},
 'detached-original-trash':{label:'未参照PDF原本を整理',result:'detached-original-status'},
 'detached-original-download':{label:'PDF原本を回収',result:'detached-original-status'},
 'migrate-legacy-cloud':{label:'旧データを移行',result:'migrate-legacy-cloud-status'},
 'legacy-cleanup-check':{label:'旧データを検査',result:'legacy-cleanup-status'},
 'legacy-cleanup-delete':{label:'旧データを削除',result:'legacy-cleanup-status'},
 'ye-backup-export':{label:'従業員バックアップを保存',result:'ye-backup-status'},
 'ye-restore-verify':{label:'従業員バックアップを検証',result:'ye-backup-status'},
 'ye-restore-commit':{label:'従業員データを復元',result:'ye-backup-status'},
 'ye-restore-resume':{label:'従業員データの復元を再開',result:'ye-backup-status'},
 'ye-restore-recheck':{label:'従業員データの復元状態を確認',result:'ye-backup-status'},
};
function selectSettingsOperation(code:string):void{
 currentOperation=operations[code]??null;operationResult=null;operationCancelled=false;
}
// Retry identity is local to the active tab and never serialized into history.
// Only use a shared target for operations which cover the entire vault or dataset.
function settingsRetryTarget(code:string):object|string|undefined {
 switch(code){
  case 'employer-directory-save':return employerDraft?.id||employerDraft?.noticeTarget;
  case 'employer-bulk-save':{
   const ids=bulkCandidates().filter(r=>bulkSelected.has(r.id)).map(r=>r.id).sort((a,b)=>a-b);
   return bulkTarget.value&&ids.length?JSON.stringify([bulkTarget.value,ids]):undefined;
  }
  case 'verify-button':case 'restore-add-inspect':return filePicker.files?.[0];
  case 'ye-restore-verify':return yearEndFile.files?.[0];
  case 'employer-directory-load':case 'employer-inventory-load':case 'export-button':
  case 'cloud-cleanup-check':case 'orphan-year-check':case 'detached-original-check':case 'detached-yearend-check':
  case 'write-lock-check':case 'legacy-cleanup-check':case 'ye-backup-export':return 'whole-dataset';
  // Destructive or partially completed operations need proof of the same target;
  // without it, keep the old important notice rather than clearing it incorrectly.
  default:return undefined;
 }
}
function reportStatusTransition(){
 if(busy&&!wasBusy){
  const code=noticeCode(Object.keys(operations).find(key=>operations[key]===currentOperation)??'settings');
  notificationScope=appStatus.begin(code,settingsRetryTarget(code));
  // Modal actions already display their progress inside the native top layer.
  if((code==='employer-directory-save'&&employerDirectoryDialog.open)||(code==='employer-bulk-save'&&bulkDialog.open))appStatus.clear();
  else appStatus.show('loading',`${currentOperation?.label??'設定を処理'}しています…`,false,{scope:notificationScope});
 }
 if(!busy&&wasBusy){
  const operation=currentOperation;
  // The operation sets its result explicitly; UI wording never decides success/failure.
  if(operationCancelled||!operation)appStatus.clear(notificationScope);
  else {
   const notification=operationFeedback(operation.label,operationResult);
   const modalFailure=notification.kind!=='success'&&((notificationScope?.code==='employer-directory-save'&&employerDirectoryDialog.open)||(notificationScope?.code==='employer-bulk-save'&&bulkDialog.open));
   if(modalFailure){
    if(notificationScope)recordNotification(notificationScope.code,notification.kind,operationReason);
    appStatus.clear();
   }else appStatus.show(notification.kind,notification.message,false,{scope:notificationScope,reason:operationReason});
  }
  currentOperation=null;operationResult=null;operationReason=undefined;operationCancelled=false;notificationScope=undefined;
 }
 wasBusy=busy;
}

const sizes = (n: number) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${Math.max(0, Math.round(n / 1024))} KiB`;
const yearEndRepo=new YearEndRepository();
const yearEndExport=$<HTMLButtonElement>('ye-backup-export');
const yearEndPassword=$<HTMLInputElement>('ye-backup-password');
const yearEndConfirm=$<HTMLInputElement>('ye-backup-confirm');
const yearEndFile=$<HTMLInputElement>('ye-restore-file');
const yearEndRestorePassword=$<HTMLInputElement>('ye-restore-password');
const yearEndVerify=$<HTMLButtonElement>('ye-restore-verify');
const yearEndCommit=$<HTMLButtonElement>('ye-restore-commit');
const yearEndPreviewLabel=$<HTMLElement>('ye-restore-preview');
const yearEndStatus=$<HTMLElement>('ye-backup-status');
const yearEndDiagnosis=$<HTMLElement>('ye-restore-diagnosis');
const yearEndResume=$<HTMLButtonElement>('ye-restore-resume');
const yearEndRecheck=$<HTMLButtonElement>('ye-restore-recheck');
const yearEndPeople=$<HTMLDetailsElement>('ye-restore-people');
const yearEndPeopleSummary=$<HTMLElement>('ye-restore-people-summary');
const yearEndPeopleList=$<HTMLUListElement>('ye-restore-people-list');
let yearEndPreview:YearEndBackupData|undefined;
let yearEndPlan:YearEndRestorePreview|undefined;
function showYearEndPlan(plan:YearEndRestorePreview){
 yearEndPlan=plan;
 yearEndPeople.hidden=false;
 yearEndPeople.open=plan.items.length<=8||plan.sameNameCollisions>0;
 yearEndPeopleSummary.textContent=`復元対象 ${plan.restorable}名・登録済み ${plan.skipped}名${plan.blocked?`・要確認 ${plan.blocked}名`:''}${plan.sameNameCollisions?`・同名注意 ${plan.sameNameCollisions}名`:''}`;
 yearEndPeopleList.replaceChildren();
 for(const entry of plan.items){
  const row=document.createElement('li');
  const label=document.createElement('strong');label.textContent=entry.label;
  const state=document.createElement('span');state.textContent=entry.reason;
  state.dataset.state=entry.status;
  if(entry.sameNameCollision)state.dataset.nameCollision='true';
  row.append(label,state);yearEndPeopleList.append(row);
 }
 if(plan.warning){
  const row=document.createElement('li');row.textContent=plan.warning;
  row.classList.add('ye-restore-warning');yearEndPeopleList.append(row);
 }
 updateButtons();
}


function passwordPairReady(password:HTMLInputElement,confirmation:HTMLInputElement):boolean{
 const short=[...password.value].length<12;
 const mismatch=password.value!==confirmation.value;
 const passwordError=password.value&&short?'12文字以上で入力してください。':'';
 const confirmationError=confirmation.value&&mismatch?'パスワードが一致しません。':'';
 setPasswordFieldError(password,passwordError);setPasswordFieldError(confirmation,confirmationError);
 return !short&&!mismatch;
}
function setPasswordFieldError(input:HTMLInputElement,message:string):void{
 const hint=document.getElementById(`${input.id}-error`);
 if(hint)hint.textContent=message;
 input.setAttribute('aria-invalid',String(Boolean(message)));
}
function passphraseReady():boolean{
 const pair=passwordPairReady(changeNew,changeConfirm);
 const short=[...changeCurrent.value].length<12;
 const same=Boolean(changeNew.value)&&changeNew.value===changeCurrent.value;
 setPasswordFieldError(changeCurrent,changeCurrent.value&&short?'12文字以上で入力してください。':'');
 if(same)setPasswordFieldError(changeNew,'現在と異なるパスフレーズを指定してください。');
 return pair&&!short&&!same;
}
function updateButtons(): void {
  settingsNavigation?.setBusy(busy);
  updateEmployerButtons();
  updateBulkControls();
  employerDirectoryList.querySelectorAll<HTMLButtonElement>('button').forEach(button=>button.disabled=busy||!bulkAuthorized?.());
  if(!busy&&bulkRestoreFocus){bulkRestoreFocus=false;(bulkPanel.hidden||bulkOpen.hidden?(employerDirectoryAdd.hidden?employerDirectoryLoad:employerDirectoryAdd):bulkOpen).focus();}
  if(!busy&&employerFocusTarget!==undefined){const target=employerEditButtons.get(employerFocusTarget);employerFocusTarget=undefined;const details=target?.closest('details');if(details)details.open=true;(target??(employerDirectoryAdd.hidden?employerDirectoryLoad:employerDirectoryAdd)).focus();}
  reportStatusTransition();
  orphanCheck.disabled=busy;orphanRecover.disabled=busy||!orphanYears?.length;
  detachedCheck.disabled=busy;detachedYearEndCheck.disabled=busy;
  $<HTMLButtonElement>('write-lock-check').disabled=busy;
  detachedList.querySelectorAll<HTMLButtonElement>('button').forEach(button=>button.disabled=busy||!detachedReport?.authorized()||button.dataset.pageBoundary==='true');
  exportButton.disabled = !passwordPairReady(exportPassword,exportConfirm)||busy;
  exportPassword.disabled=exportConfirm.disabled=busy;
  yearEndExport.disabled=!passwordPairReady(yearEndPassword,yearEndConfirm)||busy;yearEndVerify.disabled=busy||!yearEndFile.files?.length||!yearEndRestorePassword.value;
  yearEndCommit.disabled=busy||!yearEndPreview||!yearEndPlan?.canRestore||!yearEndPlan.restorable;
  yearEndResume.disabled=busy||Boolean(yearEndResume.hidden)||!yearEndPreview;
  yearEndRecheck.disabled=busy||Boolean(yearEndRecheck.hidden)||!yearEndPreview;
  for(const item of [yearEndPassword,yearEndConfirm,yearEndFile,yearEndRestorePassword])item.disabled=busy;
  changeButton.disabled=!passphraseReady()||busy;
  browserKeyRegister.hidden=browserKeyStateValue!=='missing';
  browserKeyForget.hidden=browserKeyStateValue!=='saved';
  browserKeyRegister.disabled=busy||browserKeyStateValue!=='missing';
  browserKeyForget.disabled=busy||browserKeyStateValue!=='saved';
  const logoutControl=document.getElementById('backup-cloud-logout') as HTMLButtonElement|null;
  if(logoutControl)logoutControl.disabled=busy||Boolean(logoutControl.hidden);
  cloudCheck.disabled=busy;cloudDelete.disabled=busy||!oldCloudPlan;localCheck.disabled=busy;localDelete.disabled=busy;
  for(const item of [changeCurrent,changeNew,changeConfirm])item.disabled=busy;
  filePicker.disabled = busy;
  document.querySelector<HTMLButtonElement>('#migrate-legacy-cloud')?.toggleAttribute('disabled',busy);
  restorePassword.disabled = busy || !encryptedFile;
  verifyButton.disabled = busy || !filePicker.files?.length || (encryptedFile && !restorePassword.value);
  document.querySelectorAll<HTMLElement>('[data-personal-restore-stage]').forEach(panel=>panel.hidden=!preview);
  $<HTMLElement>('ye-restore-actions').hidden=!yearEndPreview||!yearEndPlan;
  restoreButton.disabled = busy || !preview;
  addInspect.disabled=busy||!preview;
  addButton.disabled=busy||!preview||!addPlan||!addPlanAuthorized?.()||!(addPlan.add||addPlan.employersAdded);
}
for(const input of [exportPassword,exportConfirm,yearEndPassword,yearEndConfirm,changeCurrent,changeNew,changeConfirm]){
 input.addEventListener('input',updateButtons);input.addEventListener('change',updateButtons);
}
function info(message: string, isError = false, detail = false, reason?:NoticeReason): void {
  status.textContent = isError||detail ? message : "";
  status.style.color = isError ? 'var(--color-danger)' : 'var(--color-success)';
  if(isError){if(busy&&currentOperation)finishOperation('error',message,reason);else appStatus.show('error',message,false,{reason});}
  else if(busy&&!detail)appStatus.show('loading',message,false,{scope:notificationScope});
  else if(!busy&&message&&!detail)appStatus.success(message);
}
function resetPreview(): void {
  preview = undefined;
  addPlan=undefined;addPlanAuthorized=undefined;addPreview.textContent='ファイルを検証してから対象を確認してください。';
  updateButtons();
}
exportButton.addEventListener('click', async () => {
  if (busy) return;
  const password=exportPassword.value;
  if (password !== exportConfirm.value) { info('2つのパスワードが一致しません。',true,false,'input'); return; }
  if ([...password].length < 12) { info('パスワードは12文字以上にしてください。',true,false,'input'); return; }
  selectSettingsOperation('export-button');busy = true; updateButtons(); info('暗号化バックアップを作成しています…');
  const started = performance.now();
  let step='OneDriveの原本PDFを確認しています…';
  let timer:ReturnType<typeof setInterval>|undefined;
  const display=()=>info(`${step}（経過 ${Math.round((performance.now()-started)/1000)}秒）`);
  timer=setInterval(display,1000);
  try {
    display();
    const vault=await cloudVault();
    const employers=await vault.readEmployerDirectory();
    const records=await loadRecords((completed,total)=>{
      step=`PDF原本 ${completed}/${total}件を取得・照合しました`;
      display();
    });
    step='ZIPファイルを作成しています…';display();
    if(employerDirectorySignature(await vault.readEmployerDirectory())!==employerDirectorySignature(employers))throw new Error('バックアップ中に勤務先一覧が更新されました。再実行してください。');
    const zip=await createBackup(records,employers);
    step='バックアップを暗号化しています…';display();
    const blob = await encryptBackup(zip, password);
    const today = new Date();
    const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2,'0')}-${String(today.getHours()).padStart(2,'0')}${String(today.getMinutes()).padStart(2,'0')}${String(today.getSeconds()).padStart(2,'0')}`;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `payroll-backup-${stamp}.payroll`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    exportPassword.value = '';
    exportConfirm.value = '';
    finishOperation('success',`暗号化バックアップを作成しました（${sizes(blob.size)}）。保存先でファイルがあることを確認してください。`);
  } catch (error) { info(`バックアップに失敗しました: ${error instanceof Error ? error.message : String(error)}`,true,false,noticeReason(error)); }
  finally { if(timer)clearInterval(timer);busy = false;updateButtons(); }
});

async function verifyRestore(file: File, password?: string): Promise<void> {
  selectSettingsOperation('verify-button');busy = true; resetPreview(); updateButtons();
  info('バックアップの整合性とPDF原本を検査しています…');
  try {
    const content = password === undefined ? file : await decryptBackup(file, password);
    const loaded = await readBackup(content);
    preview = loaded;
    restorePassword.value = '';
    restorePreview.textContent = `検証完了：${loaded.records.length}件 ・ PDF ${sizes(loaded.bytes)}\n作成日時：${new Date(loaded.exportedAt).toLocaleString('ja-JP')}${loaded.unreviewedWarnings ? `\n旧データの検算未承認：${loaded.unreviewedWarnings}件` : ''}${loaded.legacyDuplicates ? `\n旧データの重複候補：${loaded.legacyDuplicates}件` : ''}${loaded.employers!==undefined?`\n勤務先一覧：${loaded.employers.length}件（既存の勤務先情報は維持）`:''}`;
    status.textContent='';finishOperation('success');
  } catch (error) {
    preview = undefined;
    restorePreview.textContent = '検証失敗。既存データは変更されていません。';
    info(`復元ファイルを検証できませんでした: ${error instanceof Error ? error.message : String(error)}`,true,false,noticeReason(error));
  } finally { busy = false; updateButtons(); }
}
filePicker.addEventListener('change', async () => {
  resetPreview();
  restorePassword.value = '';
  encryptedFile = false;
  const file = filePicker.files?.[0];
  if (!file) { restorePreview.textContent = 'バックアップファイルを選択してください。'; updateButtons(); return; }
  busy = true; updateButtons();
  try {
    encryptedFile = await isEncryptedBackup(file);
    restorePasswordRow.dataset.backupFormat = encryptedFile ? 'encrypted' : 'legacy-zip';
    if (encryptedFile) {
      restorePreview.textContent = '暗号化バックアップ。パスワードを入力して検証してください。';
      status.textContent='';
    } else {
      restorePreview.textContent = '旧ZIPバックアップ。パスワードは不要です。「ファイルを検証」を押してください。';
    }
  } catch (error) {
    info(`ファイルを読み取れませんでした: ${error instanceof Error ? error.message : String(error)}`,true,false,noticeReason(error));
    return;
  } finally { busy = false; updateButtons(); }
});
restorePassword.addEventListener('input', () => { resetPreview(); updateButtons(); });
verifyButton.addEventListener('click', async () => {
  const file = filePicker.files?.[0];
  if (!file || busy || (encryptedFile && !restorePassword.value)) return;
  await verifyRestore(file, encryptedFile ? restorePassword.value : undefined);
});
restoreButton.addEventListener('click', async () => {
  if (busy || !preview) return;
  const data = preview;
  let authorized:()=>boolean=()=>false;
  // The strict replacement baseline belongs to this destructive operation,
  // not the ordinary count, unrelated settings or additive restore.
  initialSnapshot=undefined;
  selectSettingsOperation('restore-button');busy=true;updateButtons();
  try {
    info('置き換え対象の明細と勤務先を確認しています…');
    await cloudVault();
    authorized=captureOperationAuthorization();
    const baseline=await inspectReplacementRestoreBaseline();
    if(!authorized()||preview!==data)throw new Error('復元対象または認証状態が変更されました。再確認してください。');
    initialSnapshot=baseline;
    cancelOperation();
  } catch(error) {
    info(`置き換え対象を確認できませんでした: ${error instanceof Error?error.message:String(error)}`,true,false,noticeReason(error));
  } finally {busy=false;updateButtons();}
  if(!initialSnapshot||!authorized()||preview!==data)return;
  const snapshot = {...initialSnapshot};
  const count=snapshot.count,sourceSnapshot=initialSnapshot;
  if (!await approveSettings({title:'本人用バックアップを置き換えて復元',subject:`現在 ${count}件 → バックアップ ${data.records.length}件`,details:['現在の明細を削除し、バックアップの全件で完全に置き換えます。','全明細を照合します。置換対象外の暗号化PDF原本は保全し、設定から別途整理できます。','現在のデータを別途バックアップしたことを確認してください。'],tone:'danger',acceptLabel:'置き換えて復元'},()=>!busy&&preview===data&&initialSnapshot===sourceSnapshot,authorized)) return;
  selectSettingsOperation('restore-button');busy = true; updateButtons(); info('全件復元中です。操作完了を確認してください…');
  try {
    await replaceAllRecords(data.records, snapshot,data.employers,authorized);finishOperation('success');
    if(authorized())recordNotification('restore-button','success');
    window.location.assign('../index.html');
  } catch (error) {
    // 別タブで変更されていた場合も、古い復元確認を再利用できないようにする。
    resetPreview();
    restorePreview.textContent = '復元を中断しました。バックアップの検証からやり直してください。';
    info(`復元が途中で停止しました。OneDriveの明細を確認してください: ${error instanceof Error ? error.message : String(error)}`,true,false,noticeReason(error));finishOperation('partial');
    busy = false; updateButtons();
  }
});
async function refreshBrowserKeyState():Promise<void>{
 const state=await currentBrowserRememberState();
 browserKeyStateValue=state;
 browserKeyState.textContent=state==='saved'?'このブラウザ：記憶済み':state==='missing'?'このブラウザ：未登録':'保存鍵を確認できません';
 updateButtons();
}
function describeAddPlan(plan:AdditiveRestorePreview):string{
 return `追加 ${plan.add}件 / 除外 ${plan.samePdf+plan.sameId+plan.samePeriod+plan.ambiguous+plan.backupConflict}件\n同じPDF ${plan.samePdf}件・同じID ${plan.sameId}件・同じ期間 ${plan.samePeriod}件・勤務先未確定 ${plan.ambiguous}件・バックアップ内競合 ${plan.backupConflict}件\n勤務先情報の追加 ${plan.employersAdded}件（既存名称・設定は維持）`;
}
addInspect.addEventListener('click',async()=>{
 if(busy||!preview)return;
 const data=preview;addPlan=undefined;addPlanAuthorized=undefined;selectSettingsOperation('restore-add-inspect');busy=true;updateButtons();info('追加復元の対象を照合しています…');
 try{
  await cloudVault();const authorized=captureOperationAuthorization();
  const plan=await inspectAdditiveRestore(data.records,data.employers);
  if(!authorized()||preview!==data)throw new Error('バックアップが変更されました。');
  addPlan=plan;addPlanAuthorized=authorized;addPreview.textContent=describeAddPlan(plan);status.textContent='';finishOperation('success');
 }catch(error){addPreview.textContent='追加復元の検査を中断しました。';info(error instanceof Error?error.message:String(error),true,false,noticeReason(error));}
 finally{busy=false;updateButtons();}
});
addButton.addEventListener('click',async()=>{
 if(busy||!preview||!addPlan||!addPlanAuthorized?.()||!(addPlan.add||addPlan.employersAdded))return;
 const data=preview,plan=addPlan,authorized=addPlanAuthorized;
 if(!await approveSettings({title:'本人用バックアップを追加復元',subject:`明細 ${plan.add}件・勤務先 ${plan.employersAdded}件を追加`,details:[describeAddPlan(plan),'既存の明細は上書き・削除しません。',...(data.unreviewedWarnings?['旧データの検算未承認情報はそのまま保持します。']:[])],acceptLabel:'明細を追加復元'},()=>!busy&&preview===data&&addPlan===plan,authorized))return;
 selectSettingsOperation('restore-add-button');busy=true;updateButtons();info('追加復元の対象を再検査しています…');
 try{
  const result=await restoreAdditiveRecords(data.records,plan.signature,data.employers,authorized,stage=>info(stage));
  addPlan=undefined;addPlanAuthorized=undefined;
  addPreview.textContent=`追加復元完了：明細 ${result.add}件・勤務先 ${result.employersAdded}件。再確認する場合は対象を検査してください。`;
  status.textContent='';finishOperation('success');
 }catch(error){
  addPlan=undefined;addPlanAuthorized=undefined;
  addPreview.textContent='追加復元を中断しました。既に追加された明細がある可能性があります。最新の対象を確認してください。未参照PDFがある場合は設定から復旧してください。';
  info(`${addPreview.textContent} ${error instanceof Error?error.message:String(error)}`,true,false,noticeReason(error));finishOperation('partial');
 }finally{busy=false;updateButtons();}
});
browserKeyRegister.addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 busy=true;updateButtons();browserKeyFeedback.textContent='現在のOneDrive索引と鍵を確認しています…';
 try{
  await rememberCurrentBrowser();
  browserKeyFeedback.textContent='このブラウザを記憶しました。次回から同じMicrosoftアカウントで自動解除できます。';
 }catch(error){browserKeyFeedback.textContent=`登録できませんでした：${error instanceof Error?error.message:String(error)}`;}
 finally{busy=false;await refreshBrowserKeyState();updateButtons();}
})()});
browserKeyForget.addEventListener('click',()=>{void(async()=>{
 if(busy||browserKeyStateValue!=='saved')return;
 if(!await approveSettings({title:'このブラウザの記憶を解除',details:['このブラウザの保存鍵を削除し、開いているPayrollのすべてのタブをロックします。','次回は保管庫のパスフレーズで解除してください。'],tone:'warning',acceptLabel:'記憶を解除'},()=>!busy&&browserKeyStateValue==='saved'))return;
 busy=true;updateButtons();browserKeyFeedback.textContent='保存鍵を削除しています…';
 try{await forgetCurrentBrowser();busy=false;window.location.reload();}
 catch(error){browserKeyFeedback.textContent=`記憶を解除できませんでした：${error instanceof Error?error.message:String(error)}`;busy=false;await refreshBrowserKeyState();updateButtons();}
})()});

const cloudState=$<HTMLElement>('backup-cloud-status');
const cloudDiagnostic=$<HTMLElement>('backup-cloud-diagnostic');
const cloudLogin=$<HTMLButtonElement>('backup-cloud-login');
const cloudReconnect=$<HTMLButtonElement>('backup-cloud-reconnect');
const cloudLogout=$<HTMLButtonElement>('backup-cloud-logout');
const cloudId=$<HTMLInputElement>('backup-cloud-client-id');
const cloudSave=$<HTMLButtonElement>('backup-cloud-save');
$<HTMLElement>('backup-cloud-redirect-uri').textContent=cloudRedirectUri();
async function refreshCloudSettings():Promise<boolean>{
 const originalInput=cloudId.value;
 const state=await cloudConnectionState();
 if(cloudId.value===originalInput)cloudId.value=state.clientId;
 $<HTMLDetailsElement>('backup-cloud-advanced').open=!state.clientId;
 cloudState.textContent=state.status==='connected'?`Microsoft認証済み · ${state.user??'Microsoftアカウント'}`:
  state.status==='reauth'?`${state.error??'Microsoftアカウントの再認証が必要です。'} · ${state.user??''}`:
  state.status==='temporary'?(state.error??'Microsoft認証を確認できませんでした。再接続してください。'):
  state.clientId?'Microsoftアカウントが未接続':'Client ID未設定';
 cloudState.dataset.error=String(state.status==='reauth'||state.status==='temporary');
 cloudDiagnostic.hidden=!state.diagnosticCode;
 cloudDiagnostic.textContent=state.diagnosticCode?`診断コード：${state.diagnosticCode}（認証情報・個人情報は含みません）`:'';
 cloudLogin.disabled=!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(state.clientId);
 cloudLogin.textContent=state.user?'別のアカウントに切り替え':'Microsoftに接続';
 cloudReconnect.hidden=state.status==='connected'||!state.clientId;
 cloudReconnect.disabled=busy||!state.clientId;
 cloudReconnect.textContent=state.status==='temporary'?'接続を再確認':'Microsoftに再接続';
 // MSAL may cache multiple identities even when none is selected.
 // Allow an explicit all-account sign-out whenever the Client ID is valid.
 const canSignOut=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(state.clientId);
 cloudLogout.hidden=!canSignOut;
 cloudLogout.disabled=busy||!canSignOut;
 return state.status==='connected';
}
cloudSave.addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 cloudSave.disabled=true;
 try{
  const changed=await saveCloudClientId(cloudId.value);
  if(changed==='changed'){location.reload();return;}
  cloudState.textContent='Client IDは設定済みです。';
 }catch{
  // Client ID settings failures are not necessarily MSAL errors. Never echo raw
  // exceptions: local storage, worker and auth failures may include unsafe details.
  const malformed=!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(cloudId.value.trim());
  cloudState.textContent=malformed
   ? 'Client IDの形式が正しくありません。UUID形式を入力してください。'
   : '接続設定を保存できませんでした。ページを再読み込みして再試行してください。';
  cloudState.dataset.error='true';
  cloudDiagnostic.hidden=malformed;
  cloudDiagnostic.textContent=malformed?'':'診断コード：AUTH_SETTINGS';
 }
 finally{cloudSave.disabled=false;}
})()});
cloudReconnect.addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 cloudReconnect.disabled=true;
 try{await reconnectMicrosoftAccount();await refreshCloudSettings();}
 catch(error){const info=microsoftDiagnostic(error,typeof navigator!=='undefined'&&navigator.onLine===false);cloudState.textContent=info.message;cloudDiagnostic.hidden=false;cloudDiagnostic.textContent=`診断コード：${info.code}`;cloudState.dataset.error='true';}
 finally{cloudReconnect.disabled=false;}
})()});
cloudLogin.addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 // This action locks ALL Payroll tabs, revokes in-memory keys and can discard unsaved edits.
 // Do not even start MSAL initialization or the lock flow before the user agrees.
 if(!await approveSettings({title:'Microsoftアカウントを切り替える',details:['開いているPayrollのすべてのタブをロックし、メモリ上の復号鍵を消去します。','他のタブの未保存の編集内容は失われます。保存を確認してください。'],tone:'warning',acceptLabel:'アカウントを切り替える'},()=>!busy&&!cloudLogin.disabled))return;
 cloudLogin.disabled=true;
 try{await chooseMicrosoftAccount();}
 catch(error){const info=microsoftDiagnostic(error,typeof navigator!=='undefined'&&navigator.onLine===false);cloudState.textContent=info.message;cloudDiagnostic.hidden=false;cloudDiagnostic.textContent=`診断コード：${info.code}`;cloudState.dataset.error='true';cloudLogin.disabled=false;}
})()});
let logoutRedirectReady=false;
cloudLogout.addEventListener('click',()=>{void(async()=>{
 if(busy||cloudLogout.disabled)return;
 if(!await approveSettings({title:'Microsoftからサインアウト',details:['このブラウザに記憶したPayrollの鍵をすべて削除します。','開いているPayrollのタブをロックし、Microsoftのサインアウト画面に移動します。'],tone:'warning',acceptLabel:'サインアウト'},()=>!busy&&!cloudLogout.disabled))return;
 busy=true;updateButtons();cloudLogout.disabled=true;
 cloudState.textContent='Payrollをロックし、鍵の消去を確認しています…';
 try{await signOutMicrosoftAccount(()=>{logoutRedirectReady=true;});}
 catch(error){
  logoutRedirectReady=false;busy=false;updateButtons();
  // Once the vault is locked, do not redisplay old decrypted DOM content.
  // A locked document must stay hidden; do not unmask salary data to display a modal.
  window.alert('サインアウトを完了できませんでした。Payrollはロックしたまま再読み込みします。\n鍵の削除が確認できなかった場合は、再読み込み後にもう一度サインアウトを実行してください。');
  window.location.reload();
 }
})()});
// Only the authentication category starts background preparation. Backup reads on explicit operations.
let authPreparation:Promise<void>|undefined;
function prepareAuthView():void{
 if(authPreparation)return;
 const task=Promise.all([refreshCloudSettings(),refreshBrowserKeyState()]).then(()=>{}).catch(()=>{
  cloudState.textContent='接続状態を確認できませんでした。再読み込みしてください。';
  cloudState.dataset.error='true';
 });
 authPreparation=task;
 void task.finally(()=>{if(authPreparation===task)authPreparation=undefined;});
}
$<HTMLButtonElement>('write-lock-check').addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 selectSettingsOperation('write-lock-check');busy=true;updateButtons();
 const label=$<HTMLElement>('write-lock-status');
 label.textContent='保存ロックの状態を確認しています…';
 try{
  const vault=await cloudVault();
  const authorized=captureOperationAuthorization();
  const result=await vault.graph.recoverWriteLock();
  if(!authorized())throw new Error('認証状態が変更されました。');
  if(result==='unconfirmed'){
   label.textContent='保存中、または保存結果を確認できないロックが残っています。解除せず、保存が終了してから再確認してください。';
   finishOperation('error');
  }else{
   label.textContent=result==='released'?'安全性を確認し、保存ロックを解除しました。最新の明細と保存結果を確認してください。':'現在、書き込みロックは見つかりません。保存結果が不明な場合は最新の明細を確認してください。';
   finishOperation('success');
  }
 }catch(error){label.textContent='保存状態を確認できませんでした。通信・認証状態を確認して再試行してください。';finishOperation('error',undefined,noticeReason(error));}
 finally{busy=false;updateButtons();}
})()});
// Existing saved salaries can be republished without editing or duplicating their PDF records.
orphanCheck.addEventListener('click',()=>{void(async()=>{
 if(busy)return;selectSettingsOperation('orphan-year-check');busy=true;orphanYears=undefined;orphanRecover.hidden=true;updateButtons();
 orphanStatus.textContent='OneDriveの索引未登録年度を検査しています…';
 try {
  const vault=await cloudVault();
  orphanYears=await vault.inspectOrphanYears();
  orphanStatus.textContent=orphanYears.length
   ? `孤立した年度：${orphanYears.map(v=>`${v.year}年度（${v.records}件${v.records===0?"・空の年度ファイル":""}）`).join('、')}。内容を確認してから復旧してください。`
   : '索引未登録の明細データは見つかりませんでした。';
  orphanRecover.hidden=!orphanYears.length;finishOperation('success');
 }catch(error){finishOperation('error',undefined,noticeReason(error));orphanStatus.textContent=`検査できませんでした：${error instanceof Error?error.message:String(error)}`;}
 finally{busy=false;updateButtons();}
})()});
orphanRecover.addEventListener('click',()=>{void(async()=>{
 if(busy||!orphanYears?.length)return;
 const expected=orphanYears;
 if(!await approveSettings({title:'年度索引を復旧',subject:`対象：${expected.length}年度`,details:[...expected.map(v=>`${v.year}年度（${v.records}件${v.records===0?'・空の年度ファイル':''}）`),'暗号化ファイルを照合して年度索引に追加し、収入情報を同期します。'],tone:'warning',acceptLabel:'年度索引を復旧'},()=>!busy&&orphanYears===expected))return;
 selectSettingsOperation('orphan-year-recover');busy=true;updateButtons();orphanStatus.textContent='年度索引を復旧しています…';
 try{
  const vault=await cloudVault();
  const count=await vault.recoverOrphanYears(expected);
  orphanYears=undefined;orphanRecover.hidden=true;
  orphanStatus.textContent=`${count}年度を復旧しました。最新の明細一覧を確認してください。`;
  finishOperation('success');
 }catch(error){finishOperation('partial',undefined,noticeReason(error));orphanYears=undefined;orphanRecover.hidden=true;orphanStatus.textContent=`復旧を完了できませんでした。年度索引が一部更新済みの可能性があります：${error instanceof Error?error.message:String(error)}`;}
 finally{busy=false;updateButtons();}
})()});
// 表示状態は入力欄ごとに独立。パスワード値をログ・保存領域に出さない。
for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-toggle-password]'))) {
  const targetId = button.dataset.togglePassword;
  const target = targetId ? document.getElementById(targetId) : null;
  if (!(target instanceof HTMLInputElement)) continue;
  button.addEventListener('click', () => {
    const visible = target.type === 'password';
    target.type = visible ? 'text' : 'password';
    button.textContent = visible ? '隠す' : '表示';
    button.setAttribute('aria-pressed', String(visible));
    button.setAttribute('aria-label', visible ? 'パスワードを隠す' : 'パスワードを表示');
  });
}

const migrateButton=document.querySelector<HTMLButtonElement>('#migrate-legacy-cloud');
const migrateStatus=document.querySelector<HTMLElement>('#migrate-legacy-cloud-status');
migrateButton?.addEventListener('click',()=>{void(async()=>{
 if(!migrateStatus||busy)return;
 if(!await approveSettings({title:'旧ブラウザ保存データを移行',details:['旧ブラウザ保存データをOneDriveへ移行します。','移行前のバックアップを保管したことを確認してください。'],tone:'warning',acceptLabel:'移行を開始'}))return;
 selectSettingsOperation('migrate-legacy-cloud');busy=true;updateButtons();
 try{
  const result=await migrateFromLegacyIndexedDb(message=>{migrateStatus.textContent=message;});
  migrateStatus.textContent=`旧データ ${result.found}件中、新規に${result.migrated}件を移行しました。旧ブラウザ保存データは保持しています。`;
  finishOperation('success');
 }catch(error){finishOperation('partial',undefined,noticeReason(error));migrateStatus.textContent=`移行を中断しました：${error instanceof Error?error.message:String(error)}`;}
 finally{busy=false;updateButtons();}
 })();});

// データ書換中はタブを閉じる前に確認。ページ遷移ではロックと転送状況を守る。
window.addEventListener('beforeunload',event=>{
 if(busy&&!logoutRedirectReady){event.preventDefault();event.returnValue='';}
});
changeButton.addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 if(!passphraseReady())return;
 const currentPass=changeCurrent.value,newPass=changeNew.value;
 if(!await approveSettings({title:'保管庫のパスフレーズを変更',details:['OneDriveの全暗号ファイルを新しい鍵へ移行します。','完了まで画面移動はできません。バックアップと他タブの終了を確認してください。'],tone:'warning',acceptLabel:'鍵の変更を開始'},()=>!busy&&changeCurrent.value===currentPass&&changeNew.value===newPass&&changeConfirm.value===newPass))return;
 selectSettingsOperation('change-passphrase-button');busy=true;updateButtons();
 const started=performance.now();let stage='変更の準備中…';
 changeStatus.textContent='';
 const report=()=>appStatus.show('loading',`${stage}（経過 ${Math.round((performance.now()-started)/1000)}秒）`,false,{scope:notificationScope});
 const timer=setInterval(report,1000);
 try{
  const vault=await cloudVault();
  clearNavigationSnapshot();
  report();await vault.changePassphrase(currentPass,newPass,value=>{stage=value;report();});
  // 移行はこの時点でOneDriveに確定済み。旧タブ鍵を消し、メモリ鍵を更新する。
  changeCurrent.value='';changeNew.value='';changeConfirm.value='';
  let remembered:'updated'|'not-registered'|'storage-warning';
  try{remembered=await refreshSessionAfterKeyRotation();notificationScope=appStatus.begin('change-passphrase-button');}
  catch{changeStatus.textContent='OneDriveの変更は完了しました。セッションの引継ぎに失敗したため、次回は新しいパスフレーズで解除してください。';finishOperation('partial');return;}
  const message=remembered==='updated'?'パスフレーズを変更し、このブラウザの記憶鍵も更新しました。':
   remembered==='storage-warning'?'パスフレーズの変更は完了しましたが、ブラウザ記憶の更新・削除を確認できませんでした。設定から確認してください。':
   'パスフレーズを変更しました。次回の解除には新しいパスフレーズを使用してください。';
  if(remembered==='storage-warning')changeStatus.textContent=message;
  finishOperation(remembered==='storage-warning'?'partial':'success',remembered==='storage-warning'?undefined:message);
  await refreshBrowserKeyState();
 }catch(error){finishOperation('partial',undefined,noticeReason(error));changeStatus.textContent=`変更を完了できませんでした: ${error instanceof Error?error.message:String(error)}`;}
 finally{clearInterval(timer);busy=false;updateButtons();}
})()});

cloudCheck.addEventListener('click',()=>{void(async()=>{
 if(busy)return;oldCloudPlan=undefined;cloudDelete.hidden=true;selectSettingsOperation('cloud-cleanup-check');busy=true;updateButtons();
 cloudStatus.textContent='OneDriveの旧暗号領域を確認しています…';
 try{
  const vault=await cloudVault();
  const plan=await vault.inspectOldEncryptedData();
  oldCloudPlan=plan;
  cloudStatus.textContent=plan.targets.length?`旧暗号フォルダー ${plan.targets.length}件 / 暗号ファイル ${plan.files}件（約${sizes(plan.bytes)}）。現行の保存世代は対象外です。`:'整理できる旧暗号データはありません。';
  cloudDelete.hidden=!plan.targets.length;finishOperation('success');
 }catch(error){finishOperation('error',undefined,noticeReason(error));const message=error instanceof Error?error.message:String(error);cloudStatus.textContent=message.includes('が現行世代にありません')?`${message} 直前に原本をごみ箱へ移動した場合は、OneDriveで現行原本を復元し、未参照PDFを再検査してください。`:message;}
 finally{busy=false;updateButtons();}
})()});
cloudDelete.addEventListener('click',()=>{void(async()=>{
 if(busy||!oldCloudPlan)return;
 const plan=oldCloudPlan;
 if(!await approveSettings({title:'旧暗号データを整理',subject:`旧暗号フォルダー ${plan.targets.length}件`,details:['現行データ・PDFと確定済み原本整理履歴を照合してからOneDriveのごみ箱へ移動します。原本の欠落や履歴不一致がある場合は停止します。','ごみ箱には古いパスフレーズで開けるファイルが残ります。','暗号化バックアップを別途保存し、他タブを閉じたことを確認してください。'],tone:'danger',requiredText:'整理',acceptLabel:'ごみ箱へ移動'},()=>!busy&&oldCloudPlan===plan))return;
 oldCloudPlan=undefined;cloudDelete.hidden=true;selectSettingsOperation('cloud-cleanup-delete');busy=true;updateButtons();
 try{
  const vault=await cloudVault();
  const count=await vault.cleanupOldEncryptedData(plan,text=>{cloudStatus.textContent=text;});
  cloudStatus.textContent=`旧暗号フォルダー ${count}件をごみ箱に移動しました。完全に消す場合はOneDriveのごみ箱も空にしてください。`;finishOperation('success');
 }catch(error){finishOperation('partial',undefined,noticeReason(error));cloudStatus.textContent=`途中で停止しました。残りの対象を再確認してください：${error instanceof Error?error.message:String(error)}`;}
 finally{busy=false;updateButtons();}
})()});
// 共通の原本管理UI。本人と年末調整の参照判定はそれぞれの保存領域で行う。
function clearDetachedReport():void{detachedReport=undefined;detachedPage=0;detachedList.replaceChildren();}
function detachedItemLabel(item:DetachedOriginal):string{return `${item.month} / ${item.uuid.slice(0,8)}… / ${sizes(item.size)}`;}
async function downloadDetached(item:DetachedRow,report:DetachedDisplayReport):Promise<void>{
  const pdf=await item.retrieve();
  if(!report.authorized()||detachedReport!==report)throw new Error('認証状態が変更されました。');
  const link=document.createElement('a');
  const url=URL.createObjectURL(pdf);
  try{
    link.href=url;link.download=item.filename;
    document.body.append(link);link.click();link.remove();
  }finally{setTimeout(()=>URL.revokeObjectURL(url),30_000);}
}
function viewDetached(item:DetachedRow,report:DetachedDisplayReport):void{
 const handoffAuthorized=capturePdfHandoffAuthorization();
 const current=()=>handoffAuthorized()&&report.authorized()&&detachedReport===report;
 if(busy||!current())return;
 try{
  openYearEndPdf(crypto.randomUUID(),async()=>{
   if(!current())throw new Error('認証状態または検査結果が変更されました。設定から開き直してください。');
   const pdf=await asVerifiedPdfBlob(await item.retrieve());
   if(!current())throw new Error('認証状態または検査結果が変更されました。設定から開き直してください。');
   return {pdf,fileName:item.filename};
  });
 }catch{appStatus.error('PDF原本を開けませんでした。設定から開き直してください。');}
}
function renderDetachedReport(report:DetachedDisplayReport):void{
  detachedList.replaceChildren();
  const pages=Math.ceil(report.rows.length/200);
  detachedPage=Math.min(detachedPage,Math.max(0,pages-1));
  for(const item of report.rows.slice(detachedPage*200,(detachedPage+1)*200)){
    const row=document.createElement('li');row.className='detached-original-row';
    const name=document.createElement('span');name.textContent=item.label;
    const actions=document.createElement('div');actions.className='detached-original-actions';
    const view=document.createElement('button');view.type='button';view.className='btn btn--secondary';view.textContent='原本を見る';
    view.addEventListener('click',()=>viewDetached(item,report));
    const retrieve=document.createElement('button');retrieve.type='button';retrieve.className='btn btn--secondary';retrieve.textContent='PDFを回収';
    retrieve.addEventListener('click',()=>{void(async()=>{
      if(busy||detachedReport!==report||!report.authorized())return;
      selectSettingsOperation('detached-original-download');busy=true;updateButtons();
      try{await downloadDetached(item,report);finishOperation('success',`PDFをダウンロードしました。再登録する場合は${report.yearEnd?'年末調整':'アップロード'}画面から取り込んでください。`);}
      catch(error){clearDetachedReport();detachedStatus.textContent='原本の回収に失敗しました。再検査してください。';finishOperation('error',undefined,noticeReason(error));}
      finally{busy=false;updateButtons();}
    })();});
    const trash=document.createElement('button');trash.type='button';trash.className='btn btn--danger-outline';trash.textContent='ごみ箱へ移動';
    trash.addEventListener('click',()=>{void(async()=>{
      if(busy||detachedReport!==report||!report.authorized())return;
      const details=report.yearEnd?['現在の従業員の全年度明細から参照されていないPDFをOneDriveのごみ箱へ移動します。','削除済み明細だけでなく、保存中断で残ったPDFの可能性もあります。旧暗号世代の原本は別途「旧暗号データを整理」で管理してください。','バックアップを別途保存したことを確認してください。']:['現在の本人明細から参照されていないPDFをOneDriveのごみ箱へ移動します。','削除済み明細の原本だけでなく、保存中断で残ったPDFの可能性もあります。旧世代にある同じ原本の情報は暗号化索引に記録し、別途確認した旧世代整理に利用します。','バックアップを別途保存したことを確認してください。'];
      if(!await approveSettings({title:'未参照PDF原本を整理',subject:item.label,details,tone:'danger',acceptLabel:'ごみ箱へ移動'},()=>!busy&&detachedReport===report,report.authorized))return;
      selectSettingsOperation('detached-original-trash');busy=true;updateButtons();
      try{
        await item.trash();
        // A delete can change the index ETag/receipt; rebuild all row closures
        // from fresh evidence rather than reusing the old inspection report.
        try{
          await refreshDetached(report.yearEnd,report.authorized);
          finishOperation('success','PDF原本をごみ箱へ移動しました。');
        }catch(error){
          clearDetachedReport();detachedStatus.textContent='PDF原本はごみ箱へ移動しましたが、残りの一覧を更新できませんでした。再検査してください。';
          finishOperation('partial',detachedStatus.textContent,noticeReason(error));
        }
      }catch(error){clearDetachedReport();detachedStatus.textContent='原本整理を中断しました。最新の状態を再検査し、OneDriveのごみ箱も確認してください。';finishOperation('error',undefined,noticeReason(error));}
      finally{busy=false;updateButtons();}
    })();});
    actions.append(view,retrieve,trash);row.append(name,actions);detachedList.append(row);
  }
  if(pages>1){
    const pager=document.createElement('li');pager.className='detached-original-pager';
    const prev=document.createElement('button');prev.type='button';prev.className='btn btn--secondary';prev.textContent='前の200件';prev.dataset.pageBoundary=String(detachedPage===0);prev.disabled=detachedPage===0;
    const next=document.createElement('button');next.type='button';next.className='btn btn--secondary';next.textContent='次の200件';next.dataset.pageBoundary=String(detachedPage>=pages-1);next.disabled=detachedPage>=pages-1;
    const current=document.createElement('span');current.textContent=`${detachedPage+1} / ${pages}ページ`;
    prev.addEventListener('click',()=>{if(!busy&&detachedReport===report&&report.authorized()&&detachedPage>0){detachedPage--;renderDetachedReport(report);}});
    next.addEventListener('click',()=>{if(!busy&&detachedReport===report&&report.authorized()&&detachedPage<pages-1){detachedPage++;renderDetachedReport(report);}});
    pager.append(prev,current,next);detachedList.append(pager);
  }
}
async function refreshDetached(yearEnd:boolean,authorized:()=>boolean,existingVault?:Awaited<ReturnType<typeof cloudVault>>):Promise<void>{
    if(!authorized())throw new Error('認証状態が変更されました。');
    const vault=existingVault??await cloudVault();
    const rows:DetachedRow[]=yearEnd?(await yearEndRepo.inspectDetachedOriginals()).flatMap(report=>report.originals.map(item=>({
      label:`${report.label} / ${item.name.slice(0,8)}… / ${sizes(item.size)}`,size:item.size,filename:`payroll-yearend-unreferenced-${item.name.slice(0,-4)}.pdf`,
      retrieve:()=>yearEndRepo.retrieveDetachedOriginal(report,item),trash:()=>yearEndRepo.trashDetachedOriginal(report,item),
    }))):await (async()=>{
      const report=await vault.inspectDetachedOriginals();
      return report.originals.map(item=>({label:detachedItemLabel(item),size:item.size,filename:`payroll-unreferenced-${item.month}-${item.uuid}.pdf`,retrieve:()=>vault.retrieveDetachedOriginal(report,item),trash:()=>vault.trashDetachedOriginal(report,item,async()=>{if(!authorized())throw new Error('認証状態が変更されました。');})}));
    })();
    if(!authorized())throw new Error('認証状態が変更されました。');
    const report={rows,yearEnd,authorized};detachedReport=report;renderDetachedReport(report);
    const scope=yearEnd?'年末調整':'本人';
    detachedStatus.textContent=rows.length
      ?`${scope}：未参照の暗号化PDF原本 ${rows.length}件（${sizes(rows.reduce((sum,item)=>sum+item.size,0))}）。削除済み明細・中断した保存の区別はできません。${rows.length>200?'200件ずつ表示します。':''}`
      :`${scope}：未参照の暗号化PDF原本はありません。`;
}
async function inspectDetached(yearEnd:boolean):Promise<void>{
  if(busy)return;
  clearDetachedReport();detachedStatus.textContent='';selectSettingsOperation(yearEnd?'detached-yearend-check':'detached-original-check');busy=true;updateButtons();
  try{
    const vault=await cloudVault();
    await refreshDetached(yearEnd,captureOperationAuthorization(),vault);finishOperation('success');
  }catch(error){finishOperation('error',undefined,noticeReason(error));clearDetachedReport();detachedStatus.textContent='原本を検査できませんでした。保存状態を確認して再検査してください。';}
  finally{busy=false;updateButtons();}
}
detachedCheck.addEventListener('click',()=>{void inspectDetached(false);});
detachedYearEndCheck.addEventListener('click',()=>{void inspectDetached(true);});
// 旧DBは任意検査可能。削除時はOneDriveの全件照合に成功した場合のみ実行する。
localCheck.addEventListener('click',()=>{void(async()=>{
 if(busy)return;selectSettingsOperation('legacy-cleanup-check');busy=true;updateButtons();
 localStatus.textContent='旧ブラウザ保存データを確認しています…';
 try{
  const result=await inspectLegacyIndexedDb();
  finishOperation('success');localStatus.textContent=result.exists?`旧ブラウザ保存データ：${result.count}件。削除前にOneDriveの全明細・PDF原本を照合します。`:'旧ブラウザ保存データはありません。';
 }catch(error){finishOperation('error',undefined,noticeReason(error));localStatus.textContent=`旧データを確認できませんでした：${error instanceof Error?error.message:String(error)}`;}
 finally{busy=false;updateButtons();}
})()});
localDelete.addEventListener('click',()=>{void(async()=>{
 if(busy)return;const authorized=captureOperationAuthorization();selectSettingsOperation('legacy-cleanup-delete');busy=true;updateButtons();
 try{
  // 誤って空の新規DBを作らず、既存の旧DBだけを列挙する。
  const result=await inspectLegacyIndexedDb();
  if(!result.exists){localStatus.textContent='旧ブラウザ保存データはありません。';finishOperation('success');return;}
  if(!await approveSettings({title:'旧ブラウザ保存データを削除',subject:`旧明細 ${result.count}件`,details:['削除前にOneDriveへの移行済みデータとPDF原本をすべて照合します。一致しない場合は削除しません。','バックアップを確認してください。'],tone:'danger',acceptLabel:'旧データを削除'},()=>busy,authorized)){cancelOperation();return;}
  await verifyLegacyIndexedDbCloudBeforeDelete(result.count,text=>{localStatus.textContent=text;});
  if(!authorized()){cancelOperation();return;}
  const deleted=await deleteLegacyIndexedDb(result.count,text=>{localStatus.textContent=text;});
  localStatus.textContent=`旧ブラウザ保存データを削除しました（${deleted}件）。OneDriveやMicrosoftの接続情報は変更していません。`;finishOperation('success');
 }catch(error){finishOperation('partial',undefined,noticeReason(error));localStatus.textContent=`旧データは削除できませんでした：${error instanceof Error?error.message:String(error)}`;}
 finally{busy=false;updateButtons();}
})()});

// Year-end records belong to a separate, encrypted OneDrive namespace. Never mix
// their restore action with personal payroll's destructive replaceAllRecords().
function invalidateYearEndPreview(message='暗号化バックアップを選択してください。'){
 yearEndResume.hidden=true;yearEndRecheck.hidden=true;yearEndDiagnosis.hidden=true;yearEndDiagnosis.textContent='';
 yearEndPreview=undefined;yearEndPlan=undefined;yearEndPreviewLabel.textContent=message;
 yearEndPeople.hidden=true;yearEndPeopleList.replaceChildren();
 updateButtons();
}
yearEndFile.addEventListener('change',()=>invalidateYearEndPreview());
yearEndRestorePassword.addEventListener('input',()=>invalidateYearEndPreview('パスワードを入力し、ファイルを検証してください。'));
function reportYearEnd(message:string){appStatus.show('loading',message,false,{scope:notificationScope});}
async function diagnoseIncompleteYearEndRestore(backup:YearEndBackupData,context:'failure'|'manual'='failure'):Promise<boolean>{
 yearEndResume.hidden=true;yearEndDiagnosis.hidden=false;
 try{
  const report=await yearEndRepo.inspectRestoreOrphans(backup);
  if(!report.items.length){
   yearEndDiagnosis.textContent=context==='manual'
    ?'索引未登録の従業員フォルダーは見つかりませんでした。従業員別の復元対象を確認してください。'
    :'索引未登録の従業員フォルダーは見つかりませんでした。ネットワーク・競合状態を確認し、バックアップを再検証してください。';
   return true;
  }
  const lines=report.items.slice(0,20).map(item=>
   `・${item.label}［ID: ${item.id}］（${item.state==='deleted'?'削除済み':item.state==='deleting'?'削除途中':item.state==='unexpected'?'不明な項目':'索引未登録'}）: 原本 ${item.originals}件、年度 ${item.yearFiles}件、プロフィール ${item.profile?'あり':'なし'}${item.inBackup?' / 選択したバックアップに含まれる':' / 選択したバックアップに含まれない'}${item.unexpectedFiles?' / 想定外の項目あり':''}`);
  yearEndDiagnosis.textContent=`保存途中とみられる従業員フォルダー ${report.items.length}件を検出しました。\n${lines.join('\n')}${report.items.length>20?'\nほかの項目もあります。':''}\n\n暗号化ファイルは削除・上書きしていません。バックアップ原本を保管してください。`+
   (report.canAttemptResume?'\n保存途中のデータが見つかりました。同じバックアップを使って復元を再開できます。再開時にすべてのファイルを照合し、一致しない場合は変更せず中断します。':'\n安全に再開できないデータがあります。自動再開せず、OneDriveの年末調整領域を確認してください。手動削除はしないでください。');
  yearEndResume.hidden=!report.canAttemptResume;
  return true;
 }catch(error){
  yearEndDiagnosis.textContent=`保存状態の確認に失敗しました：${error instanceof Error?error.message:'通信エラー'}。ファイルは自動削除していません。バックアップ原本を保管してください。`;
  return false;
 }finally{updateButtons();}
}

function yearEndError(error:unknown){
 const message=error instanceof Error?error.message:'操作に失敗しました。';
 yearEndStatus.textContent=`処理を完了できませんでした：${message}`;
}
yearEndExport.addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 const password=yearEndPassword.value;
 if(password!==yearEndConfirm.value){updateButtons();return;}
 if([...password].length<12){updateButtons();return;}
 selectSettingsOperation('ye-backup-export');busy=true;updateButtons();yearEndStatus.textContent='';reportYearEnd('OneDriveの従業員情報・原本PDFを検証しています…');
 try{
  const data=await yearEndRepo.exportBackupSnapshot(reportYearEnd);
  reportYearEnd('年末調整バックアップZIPを構築・暗号化しています…');
  const zip=await createYearEndBackup(data);
  const encrypted=await encryptBackup(zip,password);
  const stamp=new Date().toISOString().replace(/[:.]/g,'').replace('T','-').slice(0,15);
  const url=URL.createObjectURL(encrypted);
  const anchor=document.createElement('a');anchor.href=url;anchor.download=`payroll-year-end-${stamp}.payroll`;
  document.body.append(anchor);anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),30_000);
  yearEndPassword.value='';yearEndConfirm.value='';
  finishOperation('success',`従業員 ${data.persons.length}名、原本 ${data.persons.reduce((n,p)=>n+p.originals.length,0)}件の暗号化バックアップを生成しました（${sizes(encrypted.size)}）。ファイルが保存されたことを確認してください。`);
 }catch(error){finishOperation('error',undefined,noticeReason(error));yearEndError(error);}
 finally{busy=false;updateButtons();}
})()});
yearEndVerify.addEventListener('click',()=>{void(async()=>{
 if(busy)return;
 const file=yearEndFile.files?.[0];if(!file)return;
 invalidateYearEndPreview('バックアップ内容を検証しています…');
 selectSettingsOperation('ye-restore-verify');busy=true;updateButtons();yearEndStatus.textContent='';reportYearEnd('年末調整のバックアップを復号・検証しています…');
 try{
  if(!await isEncryptedBackup(file))throw new Error('暗号化された.payrollファイルだけを受け付けます。');
  const decoded=await decryptBackup(file,yearEndRestorePassword.value);
  const data=await readYearEndBackup(decoded);
  const plan=await yearEndRepo.previewBackupRestore(data);
  yearEndPreview=data;yearEndRestorePassword.value='';
  showYearEndPlan(plan);
  // A browser crash loses the previous diagnosis; allow read-only inspection after any valid backup.
  yearEndRecheck.hidden=false;
  const pdfs=data.persons.reduce((n,p)=>n+p.originals.length,0);
  const years=data.persons.reduce((n,p)=>n+p.years.length,0);
  yearEndPreviewLabel.textContent=`検証済み：従業員 ${data.persons.length}名、年度 ${years}件、原本PDF ${pdfs}件。作成日時 ${new Date(data.exportedAt).toLocaleString('ja-JP')}。`+
   (plan.canRestore?(plan.restorable?`復元対象は${plan.restorable}名です。`:'復元対象の従業員はいません。'):'OneDriveに未完了・不整合の可能性があるため、復元を開始できません。')+
   (plan.sameNameCollisions?`同名の別データが${plan.sameNameCollisions}名追加されます。従業員別一覧を確認してください。`:'');
  if(!plan.canRestore){yearEndRecheck.hidden=false;await diagnoseIncompleteYearEndRestore(data);}
  finishOperation(plan.canRestore?'success':'partial',plan.canRestore?'バックアップの完全性検査が完了しました。':'バックアップは検証済みです。OneDriveの保存状態を確認してください。');
 }catch(error){finishOperation('error',undefined,noticeReason(error));yearEndError(error);invalidateYearEndPreview('バックアップの検証に失敗しました。OneDriveのデータは変更していません。');}
 finally{busy=false;updateButtons();}
})()});
yearEndCommit.addEventListener('click',()=>{void(async()=>{
 if(busy||!yearEndPreview||!yearEndPlan?.canRestore||!yearEndPlan.restorable)return;
 const data=yearEndPreview;
 const plan=yearEndPlan;
 if(!await approveSettings({title:'年末調整の従業員を追加復元',subject:`復元 ${plan.restorable}名・登録済み ${plan.skipped}名は維持`,details:[...(plan.sameNameCollisions?[`注意：同名の別データが${plan.sameNameCollisions}名追加されます。`]:[]),'登録済み従業員は上書きせず、未登録・削除済みの従業員だけを追加します。','索引不整合・孤立ファイルがあれば中止します。'],tone:'warning',acceptLabel:'従業員を追加復元'},()=>!busy&&yearEndPreview===data&&yearEndPlan===plan))return;
 selectSettingsOperation('ye-restore-commit');busy=true;updateButtons();yearEndStatus.textContent='';reportYearEnd('従業員データの復元を開始しています…');
 try{
  const result=await yearEndRepo.restoreBackupSnapshot(data,reportYearEnd);
  invalidateYearEndPreview('復元完了。年末調整画面から内容を確認してください。');
  yearEndFile.value='';finishOperation('success',`従業員 ${result.restored}名を復元しました（既存の ${result.skipped}名は変更なし）。`);
 }catch(error){finishOperation('partial',undefined,noticeReason(error));
  yearEndRecheck.hidden=false;yearEndPlan=undefined;
  yearEndPreviewLabel.textContent='復元は完了していません。下の保存状況を確認してください。';
  yearEndError(error);
  await diagnoseIncompleteYearEndRestore(data);
 }
 finally{busy=false;updateButtons();}
})()});
yearEndResume.addEventListener('click',()=>{void(async()=>{
 if(busy||!yearEndPreview||yearEndResume.hidden)return;
 const data=yearEndPreview;
 if(!await approveSettings({title:'従業員データの復元を再開',details:['保存途中の暗号化ファイルを選択中のバックアップとすべて照合します。','一致するファイルは利用し、不足分のみ新規保存して、最後に従業員索引へ登録します。','一致しないファイル・未知の項目があれば書き込まず停止します。'],tone:'warning',acceptLabel:'復元を再開'},()=>!busy&&yearEndPreview===data&&!yearEndResume.hidden))return;
 selectSettingsOperation('ye-restore-resume');busy=true;updateButtons();yearEndStatus.textContent='';reportYearEnd('復元途中のデータを照合しています…');
 try{
  const result=await yearEndRepo.restoreBackupSnapshot(data,reportYearEnd,{resumeVerifiedOrphans:true});
  invalidateYearEndPreview('復元完了。年末調整画面から内容を確認してください。');
  yearEndFile.value='';finishOperation('success',`従業員 ${result.restored}名の復元を完了しました（既存の ${result.skipped}名は変更なし）。`);
 }catch(error){finishOperation('partial',undefined,noticeReason(error));yearEndRecheck.hidden=false;yearEndError(error);await diagnoseIncompleteYearEndRestore(data);}
 finally{busy=false;updateButtons();}
})()});

// Available after backup verification, including after browser restart. Read-only: never retries the restore.
yearEndRecheck.addEventListener('click',()=>{void(async()=>{
 if(busy||!yearEndPreview||yearEndRecheck.hidden)return;
 selectSettingsOperation('ye-restore-recheck');busy=true;yearEndResume.hidden=true;yearEndPlan=undefined;yearEndStatus.textContent='';
 updateButtons();reportYearEnd('OneDriveの復元状態を確認しています…');
 try{
  const data=yearEndPreview;
  const plan=await yearEndRepo.previewBackupRestore(data);
  showYearEndPlan(plan);
  const inspected=await diagnoseIncompleteYearEndRestore(data,'manual');
  if(!inspected){
   // A read failure cannot confirm a safe restore plan.
   yearEndPlan=undefined;
   finishOperation('error','OneDriveの復元状態を確認できませんでした。通信状態を確認して再試行してください。');
  }else if(plan.canRestore){
   finishOperation('success','復元状態を確認しました。最新の復元対象を確認してから操作してください。');
  }else finishOperation('partial','安全に復元を開始できないデータがあります。診断結果を確認してください。');
 }catch(error){yearEndPlan=undefined;yearEndResume.hidden=true;yearEndError(error);finishOperation('error',undefined,noticeReason(error));}
 finally{busy=false;updateButtons();}
})()});

// Employer names stay in the unlocked page and encrypted index. No browser storage or console output.
employerDirectoryAdd.addEventListener('click',()=>openEmployerDraft('',employerDirectoryAdd));
for(const button of [employerDirectoryCancel,employerDirectoryClose])button.addEventListener('click',()=>{if(!busy)closeEmployerDraft();});
employerDirectoryDialog.addEventListener('cancel',event=>{event.preventDefault();if(!busy)closeEmployerDraft();});
employerDirectoryName.addEventListener('input',()=>{setEmployerError('');updateEmployerButtons();});
employerDirectoryRole.addEventListener('change',()=>{
 fillEmployerForecast(defaultEmployerForecast(selectedEmployerRole()==='side'?'side':'main'));
 updateEmployerButtons();
});
employerDirectoryCurrent.addEventListener('change',updateEmployerButtons);
employerForecastSettings.addEventListener('change',updateEmployerButtons);
function setEmployerLoadLabel(label:string):void{
 employerDirectoryLoad.textContent=label;
 const refresh=label==='最新データを確認';
 employerDirectoryLoad.classList.toggle('btn--ghost',refresh);
 employerDirectoryLoad.classList.toggle('btn--secondary',!refresh);
}
// Use the directory from the same authenticated index as the annual records.
async function readEmployerSnapshot(vault:Awaited<ReturnType<typeof cloudVault>>,authorized:()=>boolean){
 let list:EmployerEntry[]|undefined;
 const records=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,onEmployerDirectory:value=>{list=value;}});
 if(!list||!authorized()||employerDirectorySignature(await vault.readEmployerDirectory())!==employerDirectorySignature(list)||!authorized())throw Object.assign(new Error('勤務先一覧の確認中に状態が変更されました。'),{name:'EmployerSnapshotChangedError'});
 return {list,records};
}
// Never replay the failed write or its consent. Restore controls only from a
// fresh authenticated snapshot; unknown write locks are not released here.
async function recoverEmployerDirectory(authorized:()=>boolean,detail:string):Promise<void>{
 employers=undefined;legacyDirectory=[];bulkRecords=[];bulkInventoryLoaded=false;bulkAuthorized=undefined;renderEmployerDirectory();
 employerDirectoryStatus.hidden=false;employerDirectoryStatus.textContent=authorized()?detail+' 最新状態を確認しています…':'認証状態が変更されました。';
 try{
  if(!authorized())throw new Error('認証状態が変更されました。');
  const vault=await tryResumeCloudVault();
  if(!vault||!authorized())throw new Error('認証状態が変更されました。');
  const {list,records}=await readEmployerSnapshot(vault,authorized);
  if(!authorized())throw new Error('認証状態が変更されました。');
  employers=list;legacyDirectory=legacyEmployers(records,list);bulkRecords=records;bulkInventoryLoaded=true;bulkAuthorized=authorized;renderEmployerDirectory();
  setEmployerLoadLabel('最新データを確認');
  employerDirectoryStatus.textContent=detail+' 最新の一覧を反映しました。';
 }catch{
  setEmployerLoadLabel('再読み込み');
  employerDirectoryStatus.textContent=authorized()?detail+' 勤務先一覧を更新し、保存結果を確認してください。':'認証状態が変更されました。勤務先一覧を読み直してください。';
 }
}
async function loadEmployerDirectory(allowPrompt:boolean):Promise<void>{
 if(busy)return;
 selectSettingsOperation('employer-directory-load');
 const authorized=captureOperationAuthorization();
 busy=true;employers=undefined;legacyDirectory=[];bulkRecords=[];bulkInventoryLoaded=false;bulkAuthorized=undefined;renderEmployerDirectory();updateButtons();
 try{
  employerDirectoryStatus.hidden=false;employerDirectoryStatus.textContent='勤務先一覧を読み込んでいます…';
  const vault=allowPrompt?await cloudVault():await tryResumeCloudVault();
  if(!authorized())throw new Error('認証状態が変更されました。');
  if(!vault){operationCancelled=true;setEmployerLoadLabel('保管庫を開く');employerDirectoryStatus.textContent='勤務先を管理するには保管庫を開いてください。';return;}
  // The ordinary directory is entirely in the authenticated root index.
  // Only the explicit organization action needs annual statement inventory.
  const list=await vault.readEmployerDirectory(!allowPrompt);
  if(!authorized())throw new Error('認証状態が変更されました。');
  employers=list;bulkAuthorized=authorized;renderEmployerDirectory();
  setEmployerLoadLabel('最新データを確認');
  employerDirectoryStatus.textContent='';employerDirectoryStatus.hidden=true;if(!allowPrompt)operationCancelled=true;else finishOperation('success');
 }catch(error){setEmployerLoadLabel('再読み込み');employerDirectoryStatus.textContent='勤務先一覧を読み込めませんでした。通知履歴で原因を確認できます。';finishOperation('error','勤務先一覧を読み込めませんでした。詳細は通知履歴をご確認ください。',noticeReason(error));}
 finally{busy=false;updateButtons();}
}
employerDirectoryLoad.addEventListener('click',()=>{void loadEmployerDirectory(true);});
employerDirectoryForm.addEventListener('submit',async event=>{
 event.preventDefault();const draft=employerDraft;
 if(busy||!draft||!employerDirectoryDialog.open||employers!==draft.expected||!draft.authorized()||employerDirectorySave.disabled)return;
 const {expected,id:selected,legacy,authorized}=draft,existing=expected.find(x=>x.id===selected);
 if(selected&&!existing&&!legacy)return;
 const role=selectedEmployerRole();
 if((role!=='main'&&role!=='side')||(existing&&existing.role!==role)||(legacy&&!legacy.roles.includes(role)))return;
 let next:EmployerEntry[];const id=selected||createEmployerId();
 const name=employerDirectoryName.value.trim();
 if(!name||[...name].length>100||/[\p{Cc}\p{Cf}]/u.test(name)){setEmployerError('勤務先名を100文字以内で入力してください。',true);employerDirectoryName.focus();return;}
 try{
  const forecast=draftEmployerForecast();
  const custom=!!existing?.forecast||JSON.stringify(forecast)!==JSON.stringify(defaultEmployerForecast(role));
  next=upsertEmployer(expected,{id,name,role,current:employerDirectoryCurrent.checked,...(custom?{forecast}:{})});
 }catch{setEmployerError('勤務先名・見込み設定・勤務先の件数を確認してください。');return;}
 selectSettingsOperation('employer-directory-save');busy=true;setEmployerError('');updateButtons();let writing=false;
 try{
  const vault=await cloudVault();
  if(!authorized())throw new Error('認証状態が変わりました。');
  if(legacy){const records=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});if(!legacyEmployers(records,expected).some(x=>x.id===legacy.id&&x.roles.includes(role)))throw new Error('既存明細が更新されました。');}
  if(!authorized())throw new Error('認証状態が変わりました。');
  writing=true;const saved=await vault.writeEmployerDirectory(expected,next);
  if(!authorized())throw new Error('認証状態が変わりました。');
  employers=saved;legacyDirectory=legacyDirectory.filter(x=>!saved.some(y=>y.id===x.id));employerFocusTarget=id;renderEmployerDirectory();
  employerDirectoryStatus.hidden=true;employerDirectoryStatus.textContent='';finishOperation('success');
 }catch(error){
  if(writing||!authorized()||legacy){employerFocusTarget=selected;await recoverEmployerDirectory(authorized,'勤務先の保存結果を確認できませんでした。');}
  else setEmployerError('勤務先を保存できませんでした。通信状態を確認し、再試行してください。');
  finishOperation('error',undefined,noticeReason(error));
 }finally{busy=false;updateButtons();}
});

async function openBulkInventory():Promise<void>{
 if(busy||!bulkAuthorized?.()||!employers||bulkPanel.hidden)return;
 const authorized=bulkAuthorized;
 if(!bulkInventoryLoaded){
  selectSettingsOperation('employer-inventory-load');busy=true;updateButtons();
  employerDirectoryStatus.hidden=false;employerDirectoryStatus.textContent='勤務先未設定・名称未登録の明細を確認しています…';
  try{
   const vault=await cloudVault();
   if(!authorized())throw new Error('認証状態が変更されました。');
   const {list,records}=await readEmployerSnapshot(vault,authorized);
   if(!authorized())throw new Error('認証状態が変更されました。');
   employers=list;bulkRecords=records;legacyDirectory=legacyEmployers(records,list);bulkInventoryLoaded=true;renderEmployerDirectory();
   employerDirectoryStatus.textContent=bulkPanel.hidden&&!legacyDirectory.length?'整理が必要な明細はありません。':legacyDirectory.length?'名称未登録の勤務先を確認してください。':'';
   employerDirectoryStatus.hidden=!employerDirectoryStatus.textContent;finishOperation('success');
  }catch(error){
   // A failed inventory is not an empty inventory. Do not enable any bulk write.
   bulkRecords=[];legacyDirectory=[];bulkInventoryLoaded=false;
   if(!authorized()){employers=undefined;bulkAuthorized=undefined;setEmployerLoadLabel('再読み込み');}
   renderEmployerDirectory();employerDirectoryStatus.hidden=false;employerDirectoryStatus.textContent='明細を確認できませんでした。再試行してください。';
   finishOperation('error',undefined,noticeReason(error));return;
  }finally{busy=false;updateButtons();}
 }
 if(!authorized()||!employers?.length||bulkPanel.hidden)return;
 bulkSelected.clear();bulkTarget.value='';bulkStatus.textContent='';bulkStatus.setAttribute('role','status');bulkDialog.showModal();renderBulkList();bulkTarget.focus();
}
bulkOpen.addEventListener('click',()=>{void openBulkInventory();});
for(const button of [bulkClose,bulkCancel])button.addEventListener('click',()=>{if(!busy)closeBulkDialog();});
bulkDialog.addEventListener('cancel',event=>{event.preventDefault();if(!busy)closeBulkDialog();});
bulkTarget.addEventListener('change',()=>{bulkSelected.clear();bulkStatus.textContent='';bulkStatus.setAttribute('role','status');renderBulkList();});
bulkAll.addEventListener('click',()=>{if(busy||!bulkAuthorized?.())return;for(const r of bulkCandidates())bulkSelected.add(r.id);renderBulkList();});
bulkNone.addEventListener('click',()=>{if(busy)return;bulkSelected.clear();renderBulkList();});
bulkSave.addEventListener('click',async()=>{
 if(busy||!bulkDialog.open||bulkSave.disabled||!employers||!bulkAuthorized?.())return;
 const authorized=bulkAuthorized,entry=employers.find(e=>e.id===bulkTarget.value);
 if(!entry)return;
 const directory=employerDirectorySignature([entry]),targets=bulkCandidates().filter(r=>bulkSelected.has(r.id)).map(r=>({id:r.id,signature:recordSignature(r)}));
 const selectedSignature=JSON.stringify(targets),guard=()=>authorized()&&busy&&bulkTarget.value===entry.id&&!!employers&&employerDirectorySignature(employers.filter(e=>e.id===entry.id))===directory&&JSON.stringify(bulkCandidates().filter(r=>bulkSelected.has(r.id)).map(r=>({id:r.id,signature:recordSignature(r)})))===selectedSignature;
 selectSettingsOperation('employer-bulk-save');
 busy=true;bulkStatus.setAttribute('role','status');bulkStatus.textContent='選択した明細を確認しています…';updateButtons();let writing=false;
 try{
  const plan=await inspectEmployerAssignment(targets,entry.id,directory,guard);
  bulkDialog.close();
  if(!await approveSettings({title:'明細の勤務先を一括設定',subject:`未設定の明細 ${plan.count}件 → ${employerDisplayName(employers,entry.id)}`,details:['選択した明細の勤務先だけを変更します。金額・PDF原本・確認履歴は維持します。','同じ期間の重複や他端末での変更を検査してから保存します。'],acceptLabel:'勤務先を設定'},guard,authorized)){if(authorized()){bulkDialog.showModal();bulkStatus.textContent='';bulkStatus.setAttribute('role','status');}else {bulkRestoreFocus=true;await recoverEmployerDirectory(authorized,'認証状態が変更されました。');}cancelOperation();return;}
  bulkDialog.showModal();bulkStatus.textContent='勤務先を設定しています…';writing=true;
  const records=await assignEmployers(targets,entry.id,directory,plan.signature,guard);
  if(!guard())throw new Error('認証状態または対象が変更されました。保存結果を確認してください。');
  // Fresh, verified post-write snapshot. Reset consent/selection, not the directory.
  bulkRecords=records;legacyDirectory=legacyEmployers(records,employers);renderEmployerDirectory();
  bulkRestoreFocus=true;employerDirectoryStatus.hidden=true;employerDirectoryStatus.textContent='';finishOperation('success');
 }catch(error){
  const detail=authorized()&&error instanceof Error?`${error.message}${error instanceof PayrollPartialSuccessError&&error.cause instanceof Error?` 原因: ${error.cause.message}`:''}`:'認証状態または通信状態を確認してください。';
  if(writing||!authorized()){bulkRestoreFocus=true;await recoverEmployerDirectory(authorized,detail);}
  else {if(!bulkDialog.open)bulkDialog.showModal();bulkStatus.textContent=detail;bulkStatus.setAttribute('role','alert');}
  finishOperation(error instanceof PayrollPartialSuccessError?'partial':'error',undefined,noticeReason(error));
 }finally{busy=false;updateButtons();}
});

// Activate navigation only after the original settings handlers are registered.
settingsNavigation=mountSettingsNavigation($<HTMLElement>('settings-menu').closest<HTMLElement>('.settings-page')!,()=>!busy&&!document.querySelector('dialog[open]'),view=>{
 if(view==='auth')prepareAuthView();
 if(view==='employers'&&(!employers||!bulkAuthorized?.()))void loadEmployerDirectory(false);
});
settingsNavigation.setBusy(busy);
mountNotificationHistory();
