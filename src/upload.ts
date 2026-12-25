import {sharedNavigationEpoch,mutationEpoch,NAVIGATION_MUTATION_KEY} from './cloud/snapshot';
import {recordNotification,noticeReason} from './ui/notificationHistory';
import {personalReviewRows,renderReviewConfirmation,PERSONAL_INPUT_CHECK,PERSONAL_ORIGINAL_CHECK} from './ui/payrollReview';
import {registerDiagnosticClose} from './ui/recordDiagnostic';
import {rememberNavigationNotice} from './ui/navigationNotice';
import {authEpoch} from './cloud/snapshot';
import {beginPerfOperation,type SavePerfPhase} from './cloud/perf';
import { createAppStatus, type AppStatusKind } from "./ui/appStatus";
import {type PayrollSaveFeedback,type PayrollSavePhase} from './ui/operationFeedback';
/**
 * 明細アップロード画面。
 * - PDFをブラウザ内だけで読み取り、ページ数・テキスト取得可否を検証
 * - 本業・副業の確認済み給与書式に限り、当月の金額を自動入力
 * - 確認後のPDF原本と明細を端末内で暗号化しOneDriveへ保存
 */
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import { createCoordinateDiagnostic } from "./pdf/diagnostic";
import { redactCoordinateDiagnostic } from "./pdf/redactDiagnostic";
import { parsePayroll, type PdfTextCell, type PayrollParseResult } from "./pdf/payrollParser";
import { saveRecordsSkippingDuplicates, recordSignature, type SavedPayrollRecordInput } from "./storage/payrollStore";
import type {CloudRecord,PayrollVault} from "./cloud/vault";
import type {PayrollWriteState} from "./cloud/graph";
import { cloudVault,captureOperationAuthorization,tryResumeCloudVault } from "./cloud/auth";
import { inspectUploadRecovery, requireSafeUploadRecovery, uploadRecoveryAttempt, uploadRecoveryMessage, type UploadRecoveryAttempt } from "./storage/uploadRecovery";
import { PAYROLL_FIELDS, validatePayrollForm, normalizeWorkDays, applicablePayrollForm, invalidPayrollValue, validPayrollDate, validPayrollNumericValue, type PayrollFieldKey } from "./storage/payrollValidation";
import {createPayrollSemantics} from './storage/payrollSemantics';
import {validEmployerId} from './storage/employerIdentity';
import {type EmployerEntry} from './storage/employerDirectory';
import {currentEmployer,renderEmployerSelect,employerDisplayName} from './ui/employerSelection';
import {emptyOptionalAmounts,prepareOptionalZeros} from './storage/payrollZeroResolution';
import { verifyPdfBytes } from "./storage/pdfIntegrity";
import { storedPdfName } from "./storage/fileNaming";
import { duplicateOwners, previewUploadDuplicates, type UploadDuplicateReason, pdfFailureMessage, shortFileName } from "./pdf/uploadWorkflow";
import { showInlineError, clearInlineError } from "./ui/feedback";
import {describeUploadDuplicates} from "./ui/duplicateResult";

import {registerPage,navigatePage,type ScreenScope} from './ui/spa';

function mountScreen(scope:ScreenScope):void{
GlobalWorkerOptions.workerSrc = new URL("./pdf.worker.min.mjs", import.meta.url).href;

type Status = "queued" | "reading" | "ready" | "no-text" | "duplicate" | "error";
type FieldKey = PayrollFieldKey;

type FormValues = Record<FieldKey, string>;
interface Entry {
  id: number;
  file: File;
  status: Status;
  pages: number;
  textCount: number;
  hash?: string;
  error?: string;
  cancelled?: boolean;
  task?: ReturnType<typeof getDocument>;
  currentPage?: number;
  /** PDF解析で値が自動転記された欄。手動修正時に解除する。 */
  autoFields?: Set<FieldKey>;
  form: FormValues;
  /** Browser badInput is not representable by input.value. Keep it per PDF. */
  invalidNumberFields?: Set<FieldKey>;
  employerId?:string;
  employerChosen?:boolean;
  parsed?: PayrollParseResult;
  previewUrl?: string;
  /** このPDFに紐づく警告の確認。別PDFへの切り替えでは変えない。 */
  reviewed?: boolean;
  /** 確認時のフォーム・警告の指紋。中身が変われば確認を失効させる。 */
  reviewedFingerprint?: string;
}

const MAX_FILES = 30;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
// Input-byte budget, not a claim about total PDF.js heap consumption.
const PARALLEL_PARSE_BYTES = 12 * 1024 * 1024;
// 圧縮率の高い大量ページPDFで、ブラウザが無制限に解析を続けないようにする。
const MAX_PARSE_PAGES = 100;
const MAX_TEXT_ITEMS = 100_000;
const FIELDS: readonly FieldKey[] = PAYROLL_FIELDS;

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`HTML要素が見つかりません: #${id}`);
  return element as T;
};
const dropZone = $<HTMLDivElement>("drop-zone");
const mobileFilePicker = $<HTMLButtonElement>("mobile-file-picker");
const fileInput = $<HTMLInputElement>("file-input");
const fileList = $<HTMLUListElement>("file-list");
const listEmpty = $<HTMLDivElement>("file-list-empty");
const reviewEmpty = $<HTMLDivElement>("review-empty");
const reviewContent = $<HTMLDivElement>("review-content");
const reviewForm = $<HTMLFormElement>("review-form");
const employerInput = $<HTMLSelectElement>("employer-id");
const employerLoad = $<HTMLButtonElement>("employer-load");
const employerStatus = $<HTMLElement>("employer-status");
let employerDirectory:EmployerEntry[]|undefined;
let employerLoading=false;
let employerLoadFailed=false;
let employerRefreshRequested=false;
let employerManageOpened=false;
let employerObservedEpoch=sharedNavigationEpoch();
let duplicateBaseline:{records:CloudRecord[];complete:boolean;current:()=>boolean;authorized:()=>boolean}|undefined;
function recoveryUpload():boolean{return recoverAcrossMonths||Boolean(uploadLockState)||uploadSaveRecoveryRequired||uploadSaveRecoveryChecking;}
function duplicateBaselineCurrent():boolean{
 return recoveryUpload()||Boolean(duplicateBaseline&&duplicateBaseline.complete&&duplicateBaseline.current()&&duplicateBaseline.authorized());
}
function duplicateReasons():Map<number,UploadDuplicateReason>{
 if(recoveryUpload()||!duplicateBaseline||!duplicateBaseline.current()||!duplicateBaseline.authorized())return new Map();
 return previewUploadDuplicates(entries,duplicateBaseline.records,duplicateBaseline.complete);
}
function duplicateReasonLabel(reason:UploadDuplicateReason):string{
 switch(reason){
  case 'saved-pdf':return '登録済み（保存対象外）';
  case 'saved-period':return '同じ年月の明細が登録済み';
  case 'batch-period':return '今回の明細と重複（保存対象外）';
  case 'ambiguous':return '勤務先の確認が必要';
 }
}
function refreshDuplicateIfNeeded():void{
 if(scope.active&&entries.length&&!saving&&!employerLoading&&!duplicateBaselineCurrent())void refreshEmployerChoices(false);
}
async function loadUploadDisplay(vault:PayrollVault,authorized:()=>boolean,forceFresh:boolean):Promise<EmployerEntry[]>{
 const epoch=mutationEpoch();
 const cached=forceFresh?null:vault.captureUploadDisplay();
 if(cached&&authorized()&&scope.active){duplicateBaseline={...cached,authorized};if(!cached.complete)renderFileList();}
 const display=await vault.loadDisplayYears([],true,forceFresh);
 const settled=vault.captureUploadDisplay();
 if(!scope.active||!authorized()||epoch!==mutationEpoch()||!settled?.complete||!settled.current())throw new Error('登録済み明細の読み込み中に保管庫が変更されました。');
 duplicateBaseline={...settled,authorized};
 return display.directory;
}
function defaultEmployer(entry:Entry):void{
 if(entry.employerChosen||!employerDirectory)return;
 const next=currentEmployer(employerDirectory,entry.form.job);
 if(entry.employerId!==next){entry.employerId=next;setReviewed(entry,false);}
}
/** Initial display may reuse a verified snapshot. Explicit refresh and recovery are live. */
async function refreshEmployerChoices(allowPrompt=true,preserveSelection=false):Promise<boolean>{
 if(employerLoading)return false;
 if(!saving&&!recoveryUpload()&&(allowPrompt||preserveSelection))duplicateBaseline=undefined;
 employerLoading=true;updateSaveState();
 employerStatus.textContent=entries.length&&!saving&&!recoveryUpload()?'登録済み明細を確認しています…':'勤務先一覧を確認しています…';
 const authorized=captureOperationAuthorization();
 try{
  // Only retry silent reads. Never repeat a prompt or a save.
  let vault:PayrollVault|null|undefined;
  let fresh:EmployerEntry[]=[];
  for(let attempt=0;;attempt++){
   try{
    vault??=allowPrompt&&attempt===0?await cloudVault():await tryResumeCloudVault();
    if(!scope.active||!authorized())return false;
    if(!vault&&entries.length&&!allowPrompt&&attempt<2)throw new Error('保管庫の接続を確認中です。');
    if(!vault){employerStatus.textContent='保管庫を開くと勤務先を選択できます。';return false;}
    const force=preserveSelection||employerLoadFailed||employerRefreshRequested||(allowPrompt&&employerDirectory!==undefined);
    if(!entries.length||saving||recoveryUpload()||(!employerDirectory&&!force)){
     fresh=await vault.readEmployerDirectory(!allowPrompt&&!preserveSelection);
     if(!scope.active||!authorized())return false;
     // Directory availability does not depend on loading every year's records.
     if(!employerDirectory&&!saving&&!preserveSelection){
      employerDirectory=fresh;
      for(const entry of entries)defaultEmployer(entry);
      if(entries.length)render();
     }
    }
    if(entries.length&&!saving&&!recoveryUpload()){
     employerStatus.textContent='登録済み明細を確認しています…';
     fresh=await loadUploadDisplay(vault,authorized,force);
    }
    break;
   }catch(error){
    if(!scope.active||!authorized())return false;
    if(saving||recoveryUpload()||attempt>=2||(!vault&&allowPrompt))throw error;
    employerStatus.textContent='自動で再確認しています…';
    await new Promise<void>(resolve=>setTimeout(resolve,attempt===0?250:900));
    if(!scope.active||!authorized())return false;
   }
  }
  if(!scope.active||!authorized())return false;
  const before=entries.map(entry=>entry.employerId??null);
  employerDirectory=fresh;employerLoadFailed=false;employerRefreshRequested=false;employerObservedEpoch=sharedNavigationEpoch();
  for(const entry of entries){
   // An explicit choice that is no longer valid requires a new selection,
   // never substitute another employer or silently convert it to unassigned.
   if(entry.employerId&&!fresh.some(x=>x.id===entry.employerId&&x.role===entry.form.job)){
    if(entry.employerChosen||preserveSelection){entry.employerChosen=true;setReviewed(entry,false);continue;}
    entry.employerId=undefined;setReviewed(entry,false);
   }
   if(preserveSelection)entry.employerChosen=true;else defaultEmployer(entry);
  }
  const unchanged=entries.length===before.length&&entries.every((entry,i)=>(entry.employerId??null)===before[i]);
  employerStatus.textContent='';
  render();
  if(allowPrompt&&!saving&&!unchanged)notice('info','勤務先の選択が更新されました。確認して保存してください。');
  return unchanged;
 }catch(error){if(!scope.active)return false;employerLoadFailed=true;if(!saving&&!recoveryUpload()){duplicateBaseline=undefined;render();}employerStatus.textContent=employerDirectory&&entries.length?'登録済み明細を確認できませんでした。':'勤務先一覧を確認できませんでした。';if(!saving){if(allowPrompt)appStatus.clear();recordNotification('upload','error',noticeReason(error));}return false;}
 finally{employerLoading=false;if(scope.active)updateSaveState();}
}
const readResult = $<HTMLDivElement>("read-result");
const validationMessage = $<HTMLParagraphElement>("validation-message");
const reviewConfirmation = $<HTMLElement>("upload-review-confirmation");
const reviewConfirm = $<HTMLInputElement>("upload-review-confirm");
const clearButton = $<HTMLButtonElement>("clear-files");
const progressWrap = $<HTMLDivElement>("progress-wrap");
const progressFill = $<HTMLDivElement>("progress-fill");
const progressText = $<HTMLSpanElement>("progress-text");
const toast = $<HTMLDivElement>("toast");
const appStatus=createAppStatus(toast,'upload');
const diagnosticButton = $<HTMLButtonElement>("diagnostic-button");
const diagnosticDialog = $<HTMLDialogElement>("diagnostic-dialog");
const diagnosticClose = $<HTMLButtonElement>("diagnostic-close");
const diagnosticShared = $<HTMLPreElement>("diagnostic-shared");
const diagnosticCopy = $<HTMLButtonElement>("diagnostic-copy");
const diagnosticModes = $<HTMLFieldSetElement>("diagnostic-modes");
const diagnosticModeShared = $<HTMLInputElement>("diagnostic-mode-shared");
const diagnosticModeOriginal = $<HTMLInputElement>("diagnostic-mode-original");
const diagnosticModeNote = $<HTMLParagraphElement>("diagnostic-mode-note");
let diagnosticRawText = "";
const diagnosticState = $<HTMLParagraphElement>("diagnostic-state");
const analysisIssues = $<HTMLElement>("analysis-issues");
const analysisIssuesList = $<HTMLUListElement>("analysis-issues-list");
const analysisIssuesCount = $<HTMLElement>("analysis-issues-count");
const saveButton = $<HTMLButtonElement>("save-all");
const saveButtonLabel = $<HTMLSpanElement>("save-all-label");
const zeroApproval = $<HTMLElement>("zero-approval");
const zeroCheckbox = $<HTMLInputElement>("zero-missing-amounts");
let zeroConsentFingerprint: string | null = null;
zeroCheckbox.checked=false; // Never restore a sensitive batch-wide approval from browser form history.
scope.on(window,'pageshow',()=>{
  const wasChecked=zeroCheckbox.checked;
  zeroCheckbox.checked=false;zeroConsentFingerprint=null;updateSaveState();
  if(wasChecked)renderFileList();
});
function zeroCandidatesFingerprint(items: readonly Entry[],ignoreEmployer=false): string {
  return JSON.stringify(items.map(entry=>[entry.id,entry.hash??'',entry.status,
    FIELDS.map(field=>entry.form[field]),ignoreEmployer?null:entry.employerId??null,entry.parsed?.missingFields??[]]));
}
zeroCheckbox.addEventListener('change',()=>{
  resetRetryFeedback();
  zeroConsentFingerprint=zeroCheckbox.checked?zeroCandidatesFingerprint(candidates()):null;
  updateSaveState();
  renderFileList();
});
const saveStatus = $<HTMLElement>("save-status");
const workspace = document.querySelector<HTMLElement>(".workspace")!;
const saveBar = document.querySelector<HTMLElement>(".save-bar")!;
const saveFeedback = $<HTMLElement>("save-feedback");
const saveStage = $<HTMLElement>("save-stage");
const saveElapsed = $<HTMLElement>("save-elapsed");
const saveProgress = $<HTMLElement>("save-progress-track");
const saveProgressFill = $<HTMLElement>("save-progress-fill");
const saveGuidance = $<HTMLElement>("save-guidance");
const uploadRecovery = $<HTMLElement>("upload-save-recovery");
const uploadRecoveryStatus = $<HTMLElement>("upload-save-recovery-status");
const uploadRecoveryRecheck = $<HTMLButtonElement>("upload-save-recheck");
const saveDuplicates = $<HTMLElement>("save-duplicates");
const saveDuplicateList = $<HTMLUListElement>("save-duplicate-list");
const saveDuplicateTitle = $<HTMLElement>("save-duplicate-title");
const reviewPanel = document.querySelector<HTMLElement>(".review-panel");

let entries: Entry[] = [];
let selectedId: number | null = null;
let nextId = 1;
let reading = false;
let uploadInitialized = false;
let saving = false;
let leavingAfterSave = false;
let uploadSaveRecoveryRequired=false;
let uploadSaveRecoveryChecking=false;
let uploadSaveAttempt:UploadRecoveryAttempt[]=[];
let uploadLockState:PayrollWriteState|undefined;
let recoverAcrossMonths=false;
let saveTick:ReturnType<typeof setInterval>|undefined;
let saveStartedAt=0;
let savePhase:PayrollSavePhase=0;
let savePhaseLabel='保存の準備中';
let savePerf:ReturnType<typeof beginPerfOperation>|undefined;
function stopSaveClock(succeeded?:boolean):void {
 if(saveTick!==undefined){clearInterval(saveTick);saveTick=undefined;}
 if(succeeded!==undefined){savePerf?.finish(succeeded);savePerf=undefined;}
}
function updateSaveClock():void {
 if(!saveStartedAt)return;
 const seconds=Math.max(0,Math.floor((Date.now()-saveStartedAt)/1000));
 const time=`${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
 saveElapsed.textContent=`経過 ${time}`;
}
function beginSaveFeedback():void {
 appStatus.clear();
 saveFeedback.hidden=false;saveFeedback.classList.remove('is-failed','is-complete');
 saveDuplicates.hidden=true;saveDuplicateList.replaceChildren();
 saveStartedAt=Date.now();savePhase=0;savePhaseLabel='保存準備中';
 saveStage.textContent='保存準備中';saveStage.dataset.phase='0';saveProgress.setAttribute('aria-label','保存処理の進捗');
 saveGuidance.textContent='保存中はこの画面を開いたままにしてください。';
 saveProgress.classList.add('is-indeterminate');saveProgressFill.style.width='28%';
 saveProgress.removeAttribute('aria-valuenow');
 stopSaveClock();savePerf=beginPerfOperation('payroll-upload');savePerf.mark('save-prepare');updateSaveClock();saveTick=setInterval(updateSaveClock,1000);
}
function showSaveProgress(view:PayrollSaveFeedback):void {
 // A late callback from an earlier phase must not change the current bar.
 if(view.phase<savePhase)return;
 const preflight:Record<string,SavePerfPhase>={
  'OneDriveへの接続を確認中…':'save-connection','保存ロックを確認中…':'save-lock',
  '保存前のPDFを検証しています…':'save-prepare','保存済みデータを確認中…':'save-records',
  '重複を確認中…':'save-duplicates','保存ロックを取得中':'save-lock','保存済みデータを再確認中':'save-records',
  'PDF原本を確認中…':'save-inventory','PDF原本の一覧を確認中…':'save-inventory',
  '未参照PDF原本を確認中…':'save-detached','PDF原本の一覧を再確認中…':'save-inventory',
 };
 const phase:SavePerfPhase|undefined=view.phase===0?preflight[view.title]:view.phase===1?'save-original':view.phase===2?'save-annual':'save-finish';
 if(phase&&view.phase>=savePhase)savePerf?.mark(phase);
 // Parallel PDFs can report in different order. Do not move the visible stage backwards.
 if(view.phase>=savePhase){savePhase=view.phase;savePhaseLabel=`${view.count}${view.title}`;}
 saveStage.textContent=savePhaseLabel;
 saveStage.dataset.phase=String(savePhase);
 if(view.percent!==null&&view.phase===savePhase){
   saveProgress.classList.remove('is-indeterminate');
   saveProgressFill.style.width=`${view.percent}%`;
   saveProgress.setAttribute('aria-valuenow',String(view.percent));
   saveProgress.setAttribute('aria-label','現在のPDF送信率');
 }else{
   saveProgress.classList.add('is-indeterminate');
   saveProgressFill.style.width='28%';
   saveProgress.removeAttribute('aria-valuenow');
   saveProgress.setAttribute('aria-label','保存処理中（全体の完了率は未確定）');
 }
 saveGuidance.textContent='保存中はこの画面を開いたままにしてください。';
 updateSaveClock();
}
function notice(kind:Exclude<AppStatusKind,'loading'>,message: string): void {
  appStatus.show(kind,message);
}
function makeForm(): FormValues {
  return Object.fromEntries(FIELDS.map(key => [key, ""])) as FormValues;
}
/** 勤務日数は実際のPDF値から小数点以下を切り上げて管理する。未入力・不正値はそのまま検証へ回す。 */
const ceilWorkDays = normalizeWorkDays;
function selectedEntry(): Entry | undefined {
  return entries.find(entry => entry.id === selectedId);
}
function duplicated(): Map<number, number> { return duplicateOwners(entries); }
function candidates(): Entry[] {
  const dup = duplicated();
  const reasons=duplicateReasons();
  return entries.filter(entry => !dup.has(entry.id)&&(!reasons.has(entry.id)||reasons.get(entry.id)==='ambiguous'));
}
/** 削除されたファイルの処理を中断。保管済みのPDFには作用しない。 */
function abortEntry(entry: Entry): void {
  entry.cancelled = true;
  if (entry.task) void entry.task.destroy().catch(() => {});
}
/** 重複元を削除したら、残ったコピーを再解析して通常の保存候補へ戻す。 */
function activateOrphanDuplicates(): void {
  const dup = duplicated();
  let requeued = false;
  for (const entry of entries) {
    if (entry.status === 'duplicate' && !dup.has(entry.id)) {
      entry.status = 'queued';
      entry.parsed = undefined;
      entry.autoFields = undefined;
      entry.form = makeForm();
      entry.invalidNumberFields=undefined;
      entry.cancelled = false;
      requeued = true;
    }
  }
  if (requeued) void drainQueue();
}
function stillActive(entry: Entry): void {
  if (entry.cancelled || !entries.includes(entry)) throw new Error('読み取りが中断されました。');
}

/** 確認済みの対象を明細ごとに固定する。フォーム・警告が変わったら失効。 */
function reviewFingerprint(entry: Entry): string {
  return JSON.stringify([
    entry.status,
    FIELDS.map(key => entry.form[key]),
    entry.employerId??null,
    entry.parsed?.profile ?? null,
    entry.parsed?.warnings ?? [],
    entry.parsed?.missingFields ?? [],
  ]);
}
function isReviewed(entry: Entry): boolean {
  return entry.reviewed === true && entry.reviewedFingerprint === reviewFingerprint(entry);
}
function setReviewed(entry: Entry, value: boolean): void {
  entry.reviewed = value;
  entry.reviewedFingerprint = value ? reviewFingerprint(entry) : undefined;
}

function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#icon-${name}`);
  svg.append(use);
  return svg;
}
function formatBytes(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
function statusLabel(entry: Entry, zeroConflict=false, reason?:UploadDuplicateReason): { label: string; variant: string } {
  if (duplicated().has(entry.id)) return { label: "同一PDF（保存対象外）", variant: "warning" };
  if(reason)return {label:duplicateReasonLabel(reason),variant:"warning"};
  if(zeroConflict)return {label:"要確認",variant:"warning"};
  switch (entry.status) {
    case "queued": return { label: "読み取り待ち", variant: "pending" };
    case "reading": return { label: "読み取り中", variant: "pending" };
    case "ready": {
      if (formError(entry) || !validEmployerId(entry.employerId) || hasReviewIssue(entry)) {
        return isReviewed(entry) && !formError(entry) && validEmployerId(entry.employerId)
          ? { label: "確認済み", variant: "confirmed" }
          : { label: "要確認", variant: "warning" };
      }
      return { label: "自動入力済み", variant: "ready" };
    }
    case "no-text": return isReviewed(entry)&&!formError(entry)&&validEmployerId(entry.employerId)
      ? { label: "確認済み", variant: "confirmed" }
      : { label: "要確認", variant: "warning" };
    case "duplicate": return { label: "要確認", variant: "warning" };
    // 解析不能で保存不可。入力の手動確認で解消できる「要確認」と分ける。
    case "error": return { label: "読み取り失敗", variant: "error" };
  }
}
function renderReadProgress(): void {
  const hasFiles = entries.length > 0;
  listEmpty.hidden = hasFiles;
  fileList.hidden = !hasFiles;
  clearButton.hidden = !hasFiles;
  $("file-count").hidden = !hasFiles;
  $("file-count").textContent = hasFiles ? `${entries.length}件` : "";
  const completed = entries.filter(entry => entry.status !== "queued" && entry.status !== "reading").length;
  const active = entries.some(entry => entry.status === "queued" || entry.status === "reading");
  $("file-summary").textContent = "未保存";
  $("file-summary").parentElement!.hidden = !hasFiles || active;
  progressWrap.hidden = !active;
  const parsingEntries=entries.filter(entry=>entry.status==="reading");
  const parsing=parsingEntries.find(entry=>entry.id===selectedId)??parsingEntries[0];
  progressText.textContent = parsing
    ? `${completed} / ${entries.length} · ${shortFileName(parsing.file.name, 26)}${parsing.pages ? `（${parsing.currentPage ?? 0}/${parsing.pages}ページ）` : ""}`
    : `${completed} / ${entries.length}`;
  if(parsingEntries.length>1)progressText.textContent+=` · ${parsingEntries.length}件を解析中`;
  progressFill.style.width = `${hasFiles ? completed * 100 / entries.length : 0}%`;
}
function renderFileList(): void {
  renderReadProgress();
  const reasons=duplicateReasons();
  const previewZeros=zeroCheckbox.checked&&zeroConsentFingerprint===zeroCandidatesFingerprint(candidates());
  const existing=new Map(Array.from(fileList.children).map(row=>[Number((row as HTMLElement).dataset.entryId),row as HTMLLIElement]));
  const activeIds=new Set(entries.map(entry=>entry.id));
  for(const [id,row] of existing)if(!activeIds.has(id))row.remove();
  for (const entry of entries) {
    let item=existing.get(entry.id);
    if(!item){
      item=document.createElement("li");
      item.dataset.entryId=String(entry.id);
      const select=document.createElement("button");
      select.type="button";select.className="file-list__select";
      select.setAttribute("aria-label",`${entry.file.name} の内容を確認`);
      select.addEventListener("click",()=>selectFile(entry.id));
      const iconBox=document.createElement("span");iconBox.className="file-list__icon";iconBox.append(icon("file"));
      const label=document.createElement("span");label.className="file-list__text";
      const name=document.createElement("span");name.className="file-name";name.textContent=entry.file.name;name.title=entry.file.name;
      const size=document.createElement("span");size.className="file-caption";
      const status=document.createElement("span");status.className="file-status";
      label.append(name,size,status);select.append(iconBox,label);
      const remove=document.createElement("button");remove.type="button";remove.className="file-list__remove";
      remove.setAttribute("aria-label",`${entry.file.name} を一覧から削除`);remove.title="一覧から削除";
      remove.append(icon("close"));remove.addEventListener("click",()=>removeFile(entry.id));
      item.append(select,remove);fileList.append(item);
    }
    // Existing rows never move: entries only append/remove. Preserve focused
    // buttons and scroll while another PDF changes status or completes.
    const selected=entry.id===selectedId;
    const itemClass=`file-list__item${selected?" is-selected":""}`;
    if(item.className!==itemClass)item.className=itemClass;
    const select=item.querySelector<HTMLButtonElement>(".file-list__select")!;
    if(select.getAttribute("aria-pressed")!==String(selected))select.setAttribute("aria-pressed", String(entry.id === selectedId));
    const size=item.querySelector<HTMLElement>(".file-caption")!;
    const employer=employerDirectory?.find(x=>x.id===entry.employerId);
    const caption=`${formatBytes(entry.file.size)}${entry.pages?` · ${entry.pages}ページ`:""}${employer?` · ${employerDisplayName(employerDirectory??[],employer.id)}`:""}`;
    if(size.textContent!==caption)size.textContent=caption;
    const status=item.querySelector<HTMLElement>(".file-status")!;
    const state=statusLabel(entry,previewZeros&&zeroIntroducedWarnings(entry).length>0,reasons.get(entry.id));
    const statusClass=`file-status file-status--${state.variant}`;
    if(status.className!==statusClass)status.className=statusClass;
    if(status.textContent!==state.label)status.textContent=state.label;
  }
}

/** 複数PDFを操作するため、リストと確認フォームの選択を必ず同期する。 */
function selectFile(id: number): void {
  if (saving) return;
  if (!entries.some(entry => entry.id === id)) return;
  selectedId = id;
  render();
  reviewPanel?.scrollTo({ top: 0 });
}
/** Keep parser evidence unchanged, but require review only for unresolved items. */
function hasEnteredPdfField(entry:Entry,key:FieldKey):boolean {
 const value=entry.form[key]?.trim();
 if(!value||entry.invalidNumberFields?.has(key))return false;
 if(key==='targetMonth')return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
 if(key==='paymentDate')return validPayrollDate(value);
 if(key==='kind')return value==='salary'||value==='bonus';
 if(key==='job')return value==='main'||value==='side';
 return validPayrollNumericValue(key,value);
}
function unresolvedPdfFields(entry:Entry){
 return (entry.parsed?.missingFields??[]).filter(item=>!item.field||!hasEnteredPdfField(entry,item.field));
}
function unresolvedPdfWarnings(entry:Entry):string[]{
 return (entry.parsed?.warnings??[]).filter(w=>w!=='対象月・支給日・支給合計・手取り額の一部が読めませんでした。手動確認してください。'||
  !(['targetMonth','paymentDate','gross','net'] as const).every(key=>hasEnteredPdfField(entry,key)));
}
/** 不足欄や異常の理由を見せる。未検出をゼロとして補完しない。 */
function renderIssues(entry: Entry): void {
  analysisIssuesList.replaceChildren();
  const items: { text: string; severity: "warning" | "error" }[] = [];
  if (entry.status === "error") {
    items.push({ text: `${entry.error ?? "PDFを読み取れませんでした。"} このPDFは保存できません。`, severity: "error" });
  } else if (entry.status === "no-text") {
    items.push({ text: "文字を取得できません。画像形式などの可能性があります。", severity: "warning" });
  } else if (duplicated().has(entry.id)) {
    const original = entries.find(item => item.id === duplicated().get(entry.id));
    items.push({ text: `同じPDFが一覧にあります。「${original?.file.name ?? "先に追加したPDF"}」を優先し、このファイルは保存しません。`, severity: "warning" });
  }
  const duplicateReason=duplicateReasons().get(entry.id);
  if(duplicateReason)items.push({text:duplicateReasonLabel(duplicateReason)+(duplicateReason==='ambiguous'?'。既存明細と今回の明細の勤務先を確認してください。':'。'),severity:'warning'});
  const unresolvedFields=unresolvedPdfFields(entry),unresolvedWarnings=unresolvedPdfWarnings(entry);
  for (const missing of unresolvedFields) {
    const description = missing.reason === "absent"
      ? `想定した「${missing.label}」欄がPDF内に見つかりませんでした。`
      : `「${missing.label}」欄はありますが、値を取得できませんでした。`;
    items.push({ text: description + " 原本をご確認ください。", severity: "warning" });
  }
  for (const warning of unresolvedWarnings) {
    items.push({ text: warning, severity: "warning" });
  }
  if(entry.status==='ready'&&entry.parsed?.profile&&entry.parsed.layout?.status!=='suspect'&&!duplicated().has(entry.id)){
    const summary=unresolvedWarnings.length>0;
    readResult.textContent=summary?'PDFの読み取り結果に確認事項があります。':'';
    readResult.classList.toggle('read-result--warning',summary);readResult.hidden=!summary;
  }
  analysisIssues.hidden = items.length === 0;
  analysisIssuesCount.textContent = `${items.length}件`;
  for (const { text, severity } of items) {
    const li = document.createElement("li");
    li.className = `analysis-issues__item analysis-issues__item--${severity}`;
    li.textContent = text;
    analysisIssuesList.append(li);
  }
  for (const field of Array.from(reviewForm.querySelectorAll<HTMLElement>(".field"))) {
    const control = field.querySelector<HTMLInputElement>("input[name], select[name]");
    if (!control) continue;
    const missing = unresolvedFields.some(item => item.field === control.name);
    field.classList.toggle("field--missing", missing);
    const automatic = entry.autoFields?.has(control.name as FieldKey) ?? false;
    field.classList.toggle("field--auto", automatic && entry.form[control.name as FieldKey] !== "");
    field.classList.toggle("field--manual", !automatic && entry.form[control.name as FieldKey] !== "");
    const source = entry.parsed?.fieldSources?.[control.name as FieldKey];
    if (automatic && source) {
      control.title = `PDF自動抽出: ${source.page}ページ「${source.label}」 x=${source.valueX.toFixed(1)} y=${source.valueY.toFixed(1)}`;
    } else if (automatic) control.title = 'PDFから自動入力しました。原本をご確認ください。';
    else if (entry.form[control.name as FieldKey] !== '') control.title = '手動入力値です。';
    else control.removeAttribute('title');
  }
}

function updateConditionalFields(kind: string): void {
  for (const field of Array.from(reviewForm.querySelectorAll<HTMLElement>("[data-bonus-only]"))) {
    field.hidden = kind !== "bonus";
  }
  for (const field of Array.from(reviewForm.querySelectorAll<HTMLElement>("[data-salary-only]"))) {
    field.hidden = kind === "bonus";
  }
}
function renderReview(): void {
  const entry = selectedEntry();
  reviewEmpty.hidden = Boolean(entry);
  reviewContent.hidden = !entry;
  if (!entry) return;
  $("selected-name").textContent = entry.file.name;
  $("selected-meta").textContent = `${formatBytes(entry.file.size)}${entry.pages ? ` · ${entry.pages}ページ` : ""} · 原本ファイル`;
  readResult.className = "read-result";
  readResult.textContent = "";
  if (duplicated().has(entry.id)) {
    readResult.textContent = "同一内容のPDFは一覧内で最初の1件だけ保存します。このファイルは保存対象外です。";
    readResult.classList.add("read-result--warning");
  } else if (entry.status === "queued" || entry.status === "reading") {
    readResult.textContent = `PDFを読み取っています。${entry.pages ? ` ${entry.currentPage ?? 0}/${entry.pages}ページ` : ""}`;
  } else if (entry.status === "ready") {
    const parsed = entry.parsed;
    if (parsed?.profile) {
      if (parsed.layout?.status === "suspect") {
        readResult.textContent = "PDFの書式変更が疑われるため、自動入力を停止しました。原本を確認し、各欄を手動入力してください。";
        readResult.classList.add("read-result--warning");
      } else if (unresolvedPdfWarnings(entry).length) {
        readResult.classList.add("read-result--warning");
        readResult.textContent = "PDFの読み取り結果に確認事項があります。";
      }
    } else {
      readResult.textContent = `${entry.pages}ページ / ${entry.textCount}件の文字を取得しました。明細の書式を判定できませんでした。原本をご確認ください。`;
      readResult.classList.add("read-result--warning");
    }
  } else if (entry.status === "no-text") {
    readResult.classList.add("read-result--warning");
    readResult.textContent = "PDFを開けましたが文字情報を取得できませんでした。画像PDFなどの可能性があります。OCRは未対応です。";
  } else if (entry.status === "duplicate") {
    readResult.classList.add("read-result--warning");
    readResult.textContent = "この選択内に内容が同じPDFがすでにあります。二重登録を防ぐため、後の登録処理では確認が必要です。";
  } else {
    readResult.classList.add("read-result--error");
    readResult.textContent = `PDFを読み取れませんでした。${entry.error ?? "ファイル形式をご確認ください。"} 一覧から削除して再追加してください。`;
  }
  readResult.hidden = !readResult.textContent;
  for (const key of FIELDS) {
    if (key === "job" || key === "kind") {
      // 同じnameに複数あるradioはRadioNodeListになるので個別にcheckedを同期。
      for (const radio of Array.from(reviewForm.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${key}"]`))) {
        radio.checked = radio.value === entry.form[key];
      }
    } else {
      const element = reviewForm.elements.namedItem(key);
      if (element instanceof HTMLInputElement || element instanceof HTMLSelectElement) {
        element.value = entry.form[key];
        if(element instanceof HTMLInputElement&&element.type==='number'){
          const invalid=entry.invalidNumberFields?.has(key)??false;
          element.setAttribute('aria-invalid',String(invalid));
          element.placeholder=invalid?'入力し直してください':'未入力';
        }
      }
    }
  }
  renderEmployerSelect(employerInput,employerDirectory??[],entry.form.job,entry.employerId);
  employerInput.disabled=saving||employerLoading||!employerDirectory||entry.status==='queued'||entry.status==='reading'||duplicated().has(entry.id)||!['main','side'].includes(entry.form.job);
  updateConditionalFields(entry.form.kind);
  // 解析中に入力しても後からPDFの結果で上書きされないよう、完了まで編集不可。
  const isReading = entry.status === "queued" || entry.status === "reading" || duplicated().has(entry.id);
  for (const control of Array.from(reviewForm.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[name],select[name]"))) control.disabled = isReading;
  renderIssues(entry);
}
function render(): void {
  renderFileList();
  renderReview();
  updateSaveState();
}
function resetRetryFeedback(): void {
  if(saving||uploadSaveRecoveryRequired||uploadSaveRecoveryChecking)return;
  if(!saveFeedback.classList.contains('is-failed'))return;
  saveFeedback.hidden=true;saveFeedback.classList.remove('is-failed');clearInlineError(saveStatus);
}
function removeFile(id: number): void {
  if (saving || uploadSaveRecoveryChecking) return;
  const entry = entries.find(item => item.id === id);
  if (entry) {resetRetryFeedback();abortEntry(entry);}
  if (entry?.previewUrl) URL.revokeObjectURL(entry.previewUrl);
  entries = entries.filter(item => item.id !== id);
  if (selectedId === id) selectedId = entries[0]?.id ?? null;
  activateOrphanDuplicates();
  render();
}
function addFiles(files: File[]): void {
  if (saving || uploadSaveRecoveryChecking) { notice("info","保存処理中はPDFを追加できません。"); return; }
  if (!files.length) return;
  let rejected = 0;
  let added = 0;
  for (const file of files) {
    if (entries.length >= MAX_FILES) { rejected++; continue; }
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") { rejected++; continue; }
    if (file.size === 0 || file.size > MAX_FILE_BYTES) { rejected++; continue; }
    const entry: Entry = { id: nextId++, file, status: "queued", pages: 0, textCount: 0, form: makeForm() };
    entries.push(entry);
    if (selectedId === null) selectedId = entry.id;
    added++;
  }
  if(added)resetRetryFeedback();
  render();
  if (rejected) notice("warning",`${rejected}件を追加できませんでした。PDF形式・25MB以下・最大30件をご確認ください。`);
  if (added) {void drainQueue();refreshDuplicateIfNeeded();}
}
function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join("");
}
/** Read/hash the actual File before PDF.js can transfer its ArrayBuffer.
 * No byte copy for SHA-256 and no reuse of this UI digest as storage proof. */
async function preparePdf(entry:Entry,authorized:()=>boolean):Promise<{bytes:ArrayBuffer;hash?:string}>{
  stillActive(entry);
  if(!authorized())throw new Error('接続状態が変更されました。');
  const bytes=await entry.file.arrayBuffer();
  stillActive(entry);
  if(!authorized())throw new Error('接続状態が変更されました。');
  verifyPdfBytes(new Uint8Array(bytes));
  let hash:string|undefined;
  if(typeof crypto!=="undefined"&&crypto.subtle){
    try{hash=toHex(await crypto.subtle.digest("SHA-256",bytes));}
    catch{/* Retain the existing manual review path when hashing is unavailable. */}
  }
  stillActive(entry);
  if(!authorized())throw new Error('接続状態が変更されました。');
  return {bytes,hash};
}
async function inspect(entry: Entry, prepared:PromiseSettledResult<{bytes:ArrayBuffer;hash?:string}>,authorized:()=>boolean): Promise<void> {
  const checkActive=()=>{stillActive(entry);if(!authorized())throw new Error('接続状態が変更されました。');};
  try {
    checkActive();
    if(prepared.status==='rejected')throw prepared.reason;
    // All hashes in this bounded group have settled, and were published in
    // addition order, before any member may become editable or a duplicate.
    if(duplicated().has(entry.id)){entry.status="duplicate";return;}
    const bytes=prepared.value.bytes;
    const task = getDocument({
      data: new Uint8Array(bytes),
        cMapUrl: new URL("./cmaps/", import.meta.url).href,
      cMapPacked: true,
      standardFontDataUrl: new URL("./standard_fonts/", import.meta.url).href,
      wasmUrl: new URL("./wasm/", import.meta.url).href,
      iccUrl: new URL("./iccs/", import.meta.url).href,
    });
    entry.task = task;
    let count=0;
    const coordinateItems: PdfTextCell[] = [];
    try {
      const pdf = await task.promise;
      checkActive();
      entry.pages = pdf.numPages;
      renderFileList();
      if (!Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1 || pdf.numPages > MAX_PARSE_PAGES) {
        throw new Error(`PDFのページ数が上限（${MAX_PARSE_PAGES}ページ）を超えています。`);
      }
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        checkActive();
        entry.currentPage = pageNumber;
        renderReadProgress();
        if(selectedId===entry.id)readResult.textContent=`PDFを読み取っています。 ${pageNumber}/${pdf.numPages}ページ`;
        const page = await pdf.getPage(pageNumber);
        checkActive();
        const content = await page.getTextContent();
        checkActive();
        for (const item of content.items) {
          if (!( "str" in item) || !item.str.trim()) continue;
          count++;
          if (count > MAX_TEXT_ITEMS) throw new Error('PDFの文字情報が上限を超えています。');
          // 全ページの座標を保持し、後続ページにある明細も解析する。
          {
            coordinateItems.push({
              page: pageNumber,
              text: item.str,
              x: item.transform[4],
              y: item.transform[5],
              width: item.width,
              height: item.height,
            });
          }
        }
      }
    } finally {
      entry.task = undefined;
      await task.destroy();
    }
    checkActive();
    entry.textCount = count;
    if (count) {
      entry.parsed = parsePayroll(coordinateItems);
      entry.autoFields = new Set();
      // 自動検出できた項目だけ反映し、不明な項目は空欄のまま残す。
      for (const [key, value] of Object.entries(entry.parsed.layout?.status === "suspect" ? {} : entry.parsed.fields)) {
        if (value !== undefined && FIELDS.includes(key as FieldKey)) {
          entry.form[key as FieldKey] = key === "workDays" ? ceilWorkDays(value) : value;
          entry.autoFields.add(key as FieldKey);
        }
      }
    }
    entry.status = count ? "ready" : "no-text";
    defaultEmployer(entry);
  } catch (error) {
    if (!entry.cancelled) {
      entry.status = "error";
      entry.error = pdfFailureMessage(error);
    }
  } finally {
    setReviewed(entry, false);
    if (entries.includes(entry)) {
      renderFileList();
      if (selectedId === entry.id) renderReview();
      else {const current=selectedEntry();if(current)renderIssues(current);}
      updateSaveState();
    }
  }
}
async function drainQueue(): Promise<void> {
  if (reading) return;
  reading = true;
  const authorized=captureOperationAuthorization();
  try {
    while (true) {
      const queued=entries.filter(entry=>entry.status==="queued");
      const first=queued[0];
      if(!first)break;
      const second=queued[1];
      const group=second&&first.file.size+second.file.size<=PARALLEL_PARSE_BYTES?[first,second]:[first];
      for(const entry of group)entry.status="reading";
      renderFileList();
      if(group.some(entry=>entry.id===selectedId))renderReview();
      updateSaveState();
      // At most two input buffers, bounded by the group budget (one large
      // file is allowed). No later group can bypass earlier hash ownership.
      const results=await Promise.allSettled(group.map(entry=>preparePdf(entry,authorized)));
      for(const [i,entry] of group.entries()){
        const result=results[i];
        if(result.status==='fulfilled'&&!entry.cancelled&&entries.includes(entry)&&authorized())entry.hash=result.value.hash;
      }
      const parsing=group.map((entry,i)=>inspect(entry,results[i],authorized));
      // Each decoder owns only its own input; the scheduler no longer needs
      // references to the prepared buffers (including skipped duplicates).
      results.length=0;
      await Promise.all(parsing);
    }
  } finally {
    reading = false;
    renderFileList();
    updateSaveState();
  }
}

// クリックで選択。ドロップ後に意図せず選択ダイアログが出ないよう抑止する。
let suppressPickerUntil = 0;
mobileFilePicker.addEventListener("click", () => { if (!fileInput.disabled) fileInput.click(); });
dropZone.addEventListener("click", () => {
  if (fileInput.disabled || dragDepth || Date.now() < suppressPickerUntil) return;
  fileInput.click();
});
dropZone.addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  if (fileInput.disabled || dragDepth || Date.now() < suppressPickerUntil) return;
  fileInput.click();
});
fileInput.addEventListener("change", () => {
  if (fileInput.disabled) { fileInput.value = ""; return; }
  addFiles(Array.from(fileInput.files ?? []));
  fileInput.value = "";
});
let dragDepth = 0;
dropZone.addEventListener("dragenter", event => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  dragDepth++;
  dropZone.classList.add("is-dragging");
});
dropZone.addEventListener("dragover", event => { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"; });
dropZone.addEventListener("dragleave", event => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropZone.classList.remove("is-dragging");
  suppressPickerUntil = Date.now() + 500;
});
dropZone.addEventListener("drop", event => {
  event.preventDefault();
  dragDepth = 0;
  suppressPickerUntil = Date.now() + 600;
  dropZone.classList.remove("is-dragging");
  if (fileInput.disabled) return;
  addFiles(Array.from(event.dataTransfer?.files ?? []));
});
// ドロップエリア以外へPDFを落としても、ブラウザがPDFへ遷移しないようにする。
scope.on(document,"dragover", event => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
scope.on(document,"drop", event => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  const target = event.target;
  if (target instanceof Node && !dropZone.contains(target)) {
    notice("info","PDFは上の点線エリアにドロップしてください。");
  }
});
clearButton.addEventListener("click", () => {
  if(saving||uploadSaveRecoveryChecking)return;
  // ページで選択した未保存データだけを削除。保存済みDBには影響しない。
  for (const entry of entries) {
    abortEntry(entry);
    if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
  }
  resetRetryFeedback();
  entries = [];
  selectedId = null;
  render();
  notice("info","選択中のPDFをすべて外しました。保存済みデータは変更していません。");
});
employerInput.addEventListener('change',()=>{
 const entry=selectedEntry();if(!entry||employerInput.disabled||!employerDirectory)return;
 const next=employerInput.value||undefined;
 if(next&&!employerDirectory.some(x=>x.id===next&&x.role===entry.form.job))return;
 entry.employerChosen=true;
 if(entry.employerId===next)return;
 resetRetryFeedback();entry.employerId=next;setReviewed(entry,false);renderIssues(entry);renderFileList();updateSaveState();
});
$<HTMLAnchorElement>('employer-manage').addEventListener('click',event=>{if(saving||uploadSaveRecoveryChecking){event.preventDefault();return;}employerManageOpened=true;employerRefreshRequested=true;updateSaveState();});
employerLoad.addEventListener('click',()=>{if(!saving&&!employerLoading&&!uploadSaveRecoveryChecking)void refreshEmployerChoices(true,employerManageOpened);});
function refreshEmployerOnReturn():void{
 if(document.hidden||!employerManageOpened||saving||employerLoading||uploadSaveRecoveryChecking)return;
 const epoch=sharedNavigationEpoch();
 if(!employerRefreshRequested&&epoch===employerObservedEpoch)return;
 void refreshEmployerChoices(false,true).then(()=>{if(!employerLoadFailed&&!employerRefreshRequested)employerObservedEpoch=epoch;if(epoch!==sharedNavigationEpoch())refreshEmployerOnReturn();});
}
scope.on(window,'focus',()=>{if(!saving&&!duplicateBaselineCurrent()&&entries.length)render();refreshEmployerOnReturn();refreshDuplicateIfNeeded();});
scope.on(window,'online',()=>{if(employerLoadFailed&&!saving&&!employerLoading&&!uploadSaveRecoveryChecking)void refreshEmployerChoices(false,employerManageOpened);});
scope.on(window,'storage',event=>{if(!saving&&(event.key===NAVIGATION_MUTATION_KEY||event.key===null)){refreshEmployerOnReturn();render();refreshDuplicateIfNeeded();}});
scope.on(document,'visibilitychange',()=>{if(!document.hidden&&!saving){refreshEmployerOnReturn();render();refreshDuplicateIfNeeded();}});
reviewForm.addEventListener("input", event => {
  const target = event.target;
  const entry = selectedEntry();
  if (!entry || !(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
  const key = target.name as FieldKey;
  if (!FIELDS.includes(key)) return;
  const invalid=target instanceof HTMLInputElement&&target.type==='number'&&target.validity.badInput;
  const wasInvalid=entry.invalidNumberFields?.has(key)??false;
  if(invalid)(entry.invalidNumberFields??=new Set()).add(key);
  else entry.invalidNumberFields?.delete(key);
  if(target instanceof HTMLInputElement&&target.type==='number'){
    target.setAttribute('aria-invalid',String(invalid));
    target.placeholder=invalid?'入力し直してください':'未入力';
  }
  if(entry.form[key]===target.value&&invalid===wasInvalid)return;
  resetRetryFeedback();
  entry.form[key] = target.value;
  if(key==="job"){entry.employerChosen=false;entry.employerId=undefined;defaultEmployer(entry);renderEmployerSelect(employerInput,employerDirectory??[],entry.form.job,entry.employerId);}
  entry.autoFields?.delete(key);
  if (key === "kind") updateConditionalFields(target.value);
  // 値が本当に変更された明細だけ確認を解除する。
  setReviewed(entry, false);
  renderIssues(entry);
  renderFileList();
  updateSaveState();
});
// 手入力時は編集中の小数入力を邪魔せず、確定時に切り上げる。
reviewForm.addEventListener("change", event => {
  const input = event.target;
  const entry = selectedEntry();
  if (!(input instanceof HTMLInputElement) || input.name !== "workDays" || !entry) return;
  if(input.validity.badInput)return;
  const rounded = ceilWorkDays(input.value);
  input.value = rounded;
  if (entry.form.workDays !== rounded) {
    resetRetryFeedback();
    entry.form.workDays = rounded;
    entry.autoFields?.delete("workDays");
    setReviewed(entry, false);
  }
  renderIssues(entry);
  renderFileList();
  updateSaveState();
});
reviewForm.addEventListener("submit", event => event.preventDefault());
$("open-pdf").addEventListener("click", () => {
  const entry = selectedEntry();
  if (!entry) return;
  if (!entry.previewUrl) {
    // File.type はアップロード元が指定できるため、PDFプレビュー時はMIMEを固定する。
    // 「.pdf」なのに text/html のFileでも、HTMLとして開かないようにする。
    entry.previewUrl = URL.createObjectURL(new Blob([entry.file], { type: "application/pdf" }));
  }
  const a = document.createElement("a");
  a.href = entry.previewUrl;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.click();
});
reviewConfirm.addEventListener("change", () => {
  const entry=selectedEntry();
  if(!entry||reviewConfirm.disabled||duplicated().has(entry.id))return;
  const approved=reviewConfirm.checked&&hasReviewIssue(entry)&&reviewForm.reportValidity()&&validEmployerId(entry.employerId)&&!formError(entry)&&entry.status!=="error";
  resetRetryFeedback();setReviewed(entry,approved);
  renderFileList();updateSaveState();
});
/** 検算差異もチェック対象。破損PDFは確認に関係なく保存不可。 */
function hasReviewIssue(entry: Entry): boolean {
  return entry.status === "no-text" || (entry.status === "ready" && (!entry.parsed?.profile
    || Boolean(unresolvedPdfWarnings(entry).length || unresolvedPdfFields(entry).length)))
    || validatePayrollForm(entry.form).warnings.length > 0;
}
function formError(entry: Entry): string | null {
  if(entry.employerId&&employerDirectory&&!employerDirectory.some(e=>e.id===entry.employerId&&e.role===entry.form.job))return '勤務区分に対応する勤務先を選び直してください。';
  // An invalid draft remains a blocking error even when another PDF is selected.
  const invalid=Array.from(entry.invalidNumberFields??[]).find(key=>applicablePayrollForm({kind:entry.form.kind,[key]:'invalid'})[key]==='invalid');
  if(invalid)return invalidPayrollValue(invalid);
  return validatePayrollForm(entry.form).errors[0] ?? null;
}
/** A missing-to-zero opt-in is not permission to ignore NEW arithmetic warnings. */
function zeroIntroducedWarnings(entry: Entry): string[] {
  const before=new Set(validatePayrollForm(entry.form).warnings);
  const prepared=prepareOptionalZeros(entry.form,{},true);
  return validatePayrollForm(prepared.form).warnings.filter(warning=>!before.has(warning));
}
/** The HTML starts disabled. Only enable the picker after all listeners and the
 * first render have completed; a static DOM is not an initialized upload page. */
function updateFilePickerState(): void {
  if (!uploadInitialized) return;
  fileInput.disabled = saving || uploadSaveRecoveryChecking;
  mobileFilePicker.disabled = saving || uploadSaveRecoveryChecking;
  dropZone.setAttribute("aria-disabled",saving||uploadSaveRecoveryChecking?"true":"false");
  dropZone.tabIndex = fileInput.disabled ? -1 : 0;
}
function updateSaveState(): void {
  scope.syncNavigation();
  const locked = saving || uploadSaveRecoveryChecking || selectedEntry()?.status === "reading" || selectedEntry()?.status === "queued" || (selectedId !== null && duplicated().has(selectedId));
  for (const control of Array.from(reviewForm.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[name],select[name]"))) control.disabled = locked;
  employerInput.disabled=locked||employerLoading||!employerDirectory||!selectedEntry()||!['main','side'].includes(selectedEntry()?.form.job??'');
  const duplicateReady=duplicateBaselineCurrent();
  employerLoad.hidden=(employerDirectory!==undefined&&!employerLoadFailed&&!employerRefreshRequested&&(!entries.length||duplicateReady))||employerLoading;
  employerLoad.textContent=employerLoadFailed?'再読み込み':employerDirectory?(duplicateReady?'勤務先一覧を更新':'登録済み明細を確認'):'保管庫を開く';
  employerLoad.disabled=saving||uploadSaveRecoveryChecking||employerLoading||!selectedEntry();
  updateFilePickerState();
  clearButton.disabled = saving || uploadSaveRecoveryChecking;
  for (const button of Array.from(fileList.querySelectorAll<HTMLButtonElement>("button"))) button.disabled = saving || uploadSaveRecoveryChecking;
  uploadRecoveryRecheck.disabled = saving || uploadSaveRecoveryChecking || !uploadSaveRecoveryRequired;
  const pending = entries.some(entry => entry.status === "queued" || entry.status === "reading");
  const uploadable = candidates();
  const reasons=duplicateReasons();
  const ambiguous=uploadable.some(entry=>reasons.get(entry.id)==='ambiguous');
  const issueEntries = uploadable.filter(hasReviewIssue);
  const invalidEntry = uploadable.find(entry => formError(entry)||!validEmployerId(entry.employerId));
  const badPdf = uploadable.find(entry => entry.status === "error");
  const unreviewed = issueEntries.filter(entry => !isReviewed(entry));
  const current=selectedEntry();
  const editable=Boolean(current&&!locked&&current.status!=="error");
  const currentCandidate=current&&uploadable.includes(current);
  const formIssue=current&&editable&&currentCandidate?(!validEmployerId(current.employerId)?"勤務先の選択が不正です。":formError(current)):null;
  validationMessage.hidden=!formIssue;
  validationMessage.textContent=formIssue??"";
  validationMessage.classList.toggle("is-error",Boolean(formIssue));
  renderReviewConfirmation(reviewConfirmation,reviewConfirm,{
    required:Boolean(current&&currentCandidate&&(current.status==="ready"||current.status==="no-text")&&!duplicated().has(current.id)&&hasReviewIssue(current)),
    approved:Boolean(current&&isReviewed(current)),disabled:!editable||Boolean(formIssue),
    warnings:current?[...validatePayrollForm(current.form).warnings,...(current.status==="no-text"||!current.parsed?.profile||unresolvedPdfWarnings(current).length||unresolvedPdfFields(current).length?["PDF読み取り時の確認事項も原本と照合してください。"]:[])]:[],rows:current?personalReviewRows(current.form):[],
  });
  // Consent is only valid for the exact current batch and field values. Changing
  // any PDF/form/status after checking resets it, never silently extends consent.
  const fingerprint=zeroCandidatesFingerprint(uploadable);
  if(zeroCheckbox.checked&&(zeroConsentFingerprint!==fingerprint||unreviewed.length>0||Boolean(invalidEntry)||Boolean(badPdf)||pending)){
    zeroCheckbox.checked=false;zeroConsentFingerprint=null;
    renderFileList();
  }
  const hasBlankAmounts=uploadable.some(entry=>emptyOptionalAmounts(entry.form).length>0);
  zeroApproval.hidden=!hasBlankAmounts||saving||uploadSaveRecoveryRequired;
  zeroCheckbox.disabled=saving||pending||Boolean(badPdf)||Boolean(invalidEntry)||unreviewed.length>0;
  const zeroContradictions=zeroCheckbox.checked?uploadable.filter(entry=>zeroIntroducedWarnings(entry).length>0):[];
  // The footer is a summary, not a second validation panel. Keep the specific
  // zero-conversion warning with the selected draft, and never approve it implicitly.
  if(current&&zeroContradictions.includes(current)&&!formIssue){
    validationMessage.hidden=false;
    validationMessage.textContent=`未入力の金額を0円にすると検算が一致しません。${zeroIntroducedWarnings(current).join(' ')} 金額を確認するか、0円にするチェックを外してください。`;
    validationMessage.classList.add('is-error');
  }
  saveButton.disabled = saving || uploadSaveRecoveryRequired || uploadSaveRecoveryChecking || employerLoading || !duplicateReady || uploadable.length === 0 || ambiguous || pending || Boolean(badPdf) || Boolean(invalidEntry) || unreviewed.length > 0 || zeroContradictions.length > 0;
  saveButtonLabel.textContent = duplicateReady&&!pending?`${uploadable.length}件を保存`:"保存";
  saveButton.setAttribute('aria-busy',String(saving));
  const isEmpty=entries.length===0;
  workspace.classList.toggle('is-empty',isEmpty);
  saveBar.classList.toggle('is-empty',isEmpty&&!saving&&!uploadSaveRecoveryRequired);
  saveStatus.hidden=isEmpty||saving||uploadSaveRecoveryRequired;
  saveStatus.toggleAttribute('data-compact',!isEmpty&&!saving&&!uploadSaveRecoveryRequired&&!saveFeedback.classList.contains('is-failed'));
  if(!uploadSaveRecoveryRequired&&!saveFeedback.classList.contains('is-failed'))saveStatus.setAttribute('role','status');
  saveBar.classList.toggle('is-recovering',uploadSaveRecoveryRequired);
  if (saving) {
    saveStatus.textContent = "";
  } else if (!entries.length) {
    saveStatus.textContent = "";
  } else if (uploadSaveRecoveryRequired||saveFeedback.classList.contains('is-failed')) {
    // Preserve the error detail while recovery runs; the recovery panel owns its status.
  } else if (uploadSaveRecoveryChecking) {
    saveStatus.textContent = "前回の保存状態を確認しています…";
  } else if (employerLoading) {
    saveStatus.textContent = "勤務先一覧を確認しています…";
  } else if (pending) {
    saveStatus.textContent = "PDFを読み取り中…";
  } else if (!duplicateReady) {
    saveStatus.textContent = '登録済み明細を確認してから保存してください。';
  } else if (!uploadable.length) {
    saveStatus.textContent = 'すべて登録済みまたは重複しています。保存対象はありません。';
  } else if (ambiguous) {
    saveStatus.textContent = '既存明細と今回の明細の勤務先を確認してください。';
  } else if (badPdf) {
    saveStatus.textContent = "PDFを確認してください。";
  } else if (invalidEntry || zeroContradictions.length) {
    saveStatus.textContent = PERSONAL_INPUT_CHECK;
  } else if (unreviewed.length) {
    saveStatus.textContent = PERSONAL_ORIGINAL_CHECK;
  } else {
    saveStatus.textContent = `${uploadable.length}件を保存できます。`;
  }
}
uploadRecoveryRecheck.addEventListener('click',()=>{void(async()=>{
  if(saving||uploadSaveRecoveryChecking||!uploadSaveRecoveryRequired)return;
  const authorized=captureOperationAuthorization(),attempt=uploadSaveAttempt;
  uploadSaveRecoveryChecking=true;updateSaveState();
  uploadRecoveryStatus.setAttribute('role','status');
  uploadRecoveryStatus.textContent='OneDriveの保存結果を確認中…';
  try{
    const vault=await cloudVault();
    const report=await inspectUploadRecovery(vault,attempt,recordSignature,stage=>{uploadRecoveryStatus.textContent=stage;});
    if(!authorized()||attempt!==uploadSaveAttempt)throw new Error('接続状態が変更されました。');
    // Release a proven, settled own lock after verifying the saved records.
    if(uploadLockState){await vault.reconcileUploadLock(uploadLockState);uploadLockState=undefined;}
    if(!authorized())throw new Error('接続状態が変更されました。');
    requireSafeUploadRecovery(report,true);
    if(!authorized()||attempt!==uploadSaveAttempt)throw new Error('接続状態が変更されました。');
    // Keep the in-memory drafts. The next save repeats its live duplicate and
    // integrity checks; already saved entries are skipped, not overwritten.
    recoverAcrossMonths=true;
    uploadSaveRecoveryRequired=false;uploadSaveAttempt=[];uploadRecovery.hidden=true;saveFeedback.hidden=true;saveFeedback.classList.remove('is-failed');clearInlineError(uploadRecoveryStatus);clearInlineError(saveStatus);
    recordNotification('upload-recovery','success');
    notice('info',uploadRecoveryMessage(report)+(report.attempted>0&&report.saved===report.attempted?' すべての明細は保存済みです。再登録は不要です。':' 入力内容を保持しています。必要な明細だけ再保存できます。'));
  }catch(error){
    showInlineError(uploadRecoveryStatus,`再保存できません：${error instanceof Error?error.message:'通信エラー'}。入力内容は保持しています。`);
    if(authorized())recordNotification('upload-recovery','error',noticeReason(error));
  }finally{uploadSaveRecoveryChecking=false;updateSaveState();}
 })()});
// Let the disabled controls and progress panel paint before authentication or
// validation begins. The timer fallback also handles a backgrounded tab.
function yieldSavePaint():Promise<void>{
 return new Promise(resolve=>{
  const timer=setTimeout(resolve,100);
  requestAnimationFrame(()=>{clearTimeout(timer);setTimeout(resolve,0);});
 });
}
saveButton.addEventListener("click", async () => {
  if (saving || uploadSaveRecoveryRequired || saveButton.disabled) return;
  if(!duplicateBaselineCurrent()||!candidates().length){render();refreshDuplicateIfNeeded();return;}
  if([...duplicateReasons().values()].includes('ambiguous'))return;
  // Capture intent synchronously, before any await or employer refresh.
  const authorized=captureOperationAuthorization();
  const before=zeroCandidatesFingerprint(candidates());
  const operationEpoch=authEpoch();
  const recoveryAtSave=recoveryUpload();
  const approveZero=zeroCheckbox.checked&&zeroConsentFingerprint===before;
  // Only the first-ever directory resolution can safely populate previously
  // unset, unchosen defaults during this save. Existing selections and explicit
  // zero consent must still use the exact original fingerprint.
  const initialChoices=employerDirectory===undefined&&!employerLoadFailed&&!employerRefreshRequested&&!approveZero
   ?candidates().map(entry=>({entry,id:entry.employerId,chosen:entry.employerChosen})):null;
  const initialForm=initialChoices?zeroCandidatesFingerprint(candidates(),true):null;
  const writeState:PayrollWriteState={attempted:false,uncertain:false,completed:false,lock:'none'};
  let attempt:UploadRecoveryAttempt[]=[];
  saving = true;
  saveButton.disabled = true;
  clearInlineError(saveStatus);
  beginSaveFeedback();
  updateSaveState();
  if(window.matchMedia("(max-width:680px) and (min-height:400px)").matches)saveFeedback.scrollIntoView({block:"end"});
  try {
    await yieldSavePaint();
    showSaveProgress({phase:0,title:'OneDriveへの接続を確認中…',count:'',percent:null});
    // A settled directory can be reused for every selected entry, not just
    // one. The exact locked index still validates all choices before writing.
    const selected=candidates();
    const reuseEmployerChoice=!recoverAcrossMonths&&!uploadLockState&&employerDirectory!==undefined&&!employerLoadFailed&&!employerRefreshRequested&&employerObservedEpoch===sharedNavigationEpoch()&&
     (selected.length===1||selected.length>1&&selected.every(entry=>
      (!entry.employerId||employerDirectory!.some(e=>e.id===entry.employerId&&e.role===entry.form.job))&&
      (entry.employerChosen||currentEmployer(employerDirectory!,entry.form.job)===entry.employerId)));
    const unchanged=reuseEmployerChoice||await refreshEmployerChoices();
    const after=candidates();
    const initialDefaultOnly=Boolean(initialChoices&&employerDirectory!==undefined&&!employerLoadFailed&&!employerRefreshRequested&&
     initialForm===zeroCandidatesFingerprint(after,true)&&after.length===initialChoices.length&&after.every((entry,i)=>{
      const prior=initialChoices[i];
      return entry===prior.entry&&entry.employerChosen===prior.chosen&&(entry.employerId===prior.id||
       (!prior.chosen&&prior.id===undefined&&entry.employerId===currentEmployer(employerDirectory!,entry.form.job)));
     }));
    if(!duplicateBaselineCurrent()||!authorized()||(!(unchanged&&before===zeroCandidatesFingerprint(after))&&!initialDefaultOnly))
      throw new Error('勤務先または接続状態を確認してから再試行してください。');
    const previewReasons=duplicateReasons();
    if(uploadLockState){
      showSaveProgress({phase:0,title:'保存ロックを確認中…',count:'',percent:null});
      await (await cloudVault()).reconcileUploadLock(uploadLockState);
      uploadLockState=undefined;
    }
    const uploadable=after;
    if(uploadable.some(entry=>previewReasons.get(entry.id)==='ambiguous'))throw new Error('既存明細の勤務先を確認してください。');
    attempt=uploadable.map(entry=>uploadRecoveryAttempt({form:entry.form,fileHash:entry.hash,employerId:entry.employerId}));
    const errorEntry=uploadable.find(entry=>formError(entry)||!validEmployerId(entry.employerId));
    if(errorEntry||!uploadable.length||uploadable.some(entry=>entry.status==='error'||entry.status==='queued'||entry.status==='reading'))
      throw new Error('勤務先・PDF・入力内容を確認してください。');
    if(uploadable.some(entry=>hasReviewIssue(entry)&&!isReviewed(entry)))
      throw new Error('未確認の明細を選び、原本と照合してください。');
    showSaveProgress({phase:0,title:'保存前のPDFを検証しています…',count:'',percent:null});
    // ヘッダーと容量だけをここで確認。SHA-256はStorageの保存境界で照合する。
    for (const entry of uploadable) {
      if(entry.file.size===0||entry.file.size>MAX_FILE_BYTES)throw new Error("PDFは1件25MB以内で指定してください。");
      verifyPdfBytes(new Uint8Array(await entry.file.slice(0,1024).arrayBuffer()));
      if (!entry.hash) throw new Error("PDFのSHA-256を確認できません。localhost/HTTPSで開いて再読み込みしてください。");
    }
    // OneDriveの複数ファイル書込みは一括トランザクションではない。
    // 1件ずつ保存確認し、途中で失敗すれば件数と不完全保存の可能性を通知する。
    const approvedAt=new Date().toISOString();
    const records: SavedPayrollRecordInput[] = uploadable.map(entry => {
      if(approveZero&&zeroIntroducedWarnings(entry).length)
        throw new Error('未入力の金額を0円にすると検算不一致が生じます。元のPDFと金額を確認してください。');
      const prepared=prepareOptionalZeros(
        {...entry.form,workDays:ceilWorkDays(entry.form.workDays)},
        {missingFields:entry.parsed?.missingFields,fields:entry.parsed?.fields,
         fieldSources:entry.parsed?.fieldSources,automaticFields:entry.autoFields},
        approveZero,approvedAt,
      );
      return {
      fileName: storedPdfName(entry.form.job, entry.form.kind, entry.form.paymentDate, entry.file.name),
      originalFileName: entry.file.name,
      pdf: entry.file,
      fileHash: entry.hash,
      form: prepared.form,
      zeroResolution: prepared.zeroResolution,
      ...(entry.employerId?{employerId:entry.employerId}:{}),
      semantics: createPayrollSemantics(entry.form,entry.parsed),
      pages: entry.pages,
      warningsAcknowledged: hasReviewIssue(entry) && isReviewed(entry),
      ...(hasReviewIssue(entry) ? { reviewedIssues: [
        ...unresolvedPdfWarnings(entry),
        ...unresolvedPdfFields(entry).map(m => `${m.label}: ${m.reason}`),
        ...validatePayrollForm(entry.form).warnings,
      ], reviewedAt: new Date().toISOString() } : {}),
      };
    });
    // Revalidate the selected employer against the exact locked index. The
    // initial UI check is only needed when directory choices are unsettled.
    if(!recoveryAtSave&&!duplicateBaselineCurrent())throw new Error('登録済み明細が更新されました。再読み込みしてください。');
    const result = await saveRecordsSkippingDuplicates(records,showSaveProgress,writeState,authorized,recoverAcrossMonths,directory=>{
      if(!authorized()||uploadable.some(entry=>
        entry.employerId&&!directory.some(e=>e.id===entry.employerId&&e.role===entry.form.job)||
        !entry.employerChosen&&currentEmployer(directory,entry.form.job)!==entry.employerId)){
        employerRefreshRequested=true;
        throw new Error('勤務先一覧が更新されました。確認してから再試行してください。');
      }
    });
    recoverAcrossMonths=false;
    // Entries excluded by the preview never reached storage. Only newly skipped
    // save candidates need an explicit confirmation after saving.
    const skippedDetails=describeUploadDuplicates(result.skipped);
    const skipped=skippedDetails.length;
    if(skipped){
      saveDuplicateTitle.textContent=`保存対象外となったPDF：${skipped}件`;
      saveDuplicateList.replaceChildren(...skippedDetails.map(item=>{
        const row=document.createElement('li');
        const name=document.createElement('strong');name.textContent=item.fileName;
        const reason=document.createElement('span');reason.textContent=item.reason;
        row.append(name,reason);return row;
      }));
      saveDuplicates.hidden=false;
    }
    if (result.saved) {
      updateSaveClock();stopSaveClock(true);
      saveFeedback.classList.add('is-complete');saveFeedback.classList.remove('is-failed');
      saveStage.textContent='OneDriveへの保存完了';
      saveProgress.classList.remove('is-indeterminate');saveProgressFill.style.width='100%';
      saveProgress.setAttribute('aria-valuenow','100');
      saveStatus.textContent = `${result.saved}件をOneDriveへ保存・検証しました。${skipped?`重複${skipped}件は保存していません。`:''}`;
      saveGuidance.textContent=skipped?'重複として除外したファイルを下で確認してください。':'保存完了を確認しました。ホームへ戻ります。';
      saveButtonLabel.textContent = '保存完了';
      saveStatus.hidden=false;
    } else {
      updateSaveClock();stopSaveClock(true);
      saveFeedback.classList.add('is-complete');
      saveStage.textContent='新しく保存する明細はありません';
      saveProgress.classList.remove('is-indeterminate');saveProgressFill.style.width='100%';
      saveProgress.setAttribute('aria-valuenow','100');
      saveStatus.textContent=`重複${skipped}件を除外しました。新しい保存は行っていません。`;
      saveGuidance.textContent=skipped?'重複として除外したファイルを下で確認してください。':'新しい保存対象はありません。ホームへ戻ります。';
      saveButtonLabel.textContent='重複確認済み';
      saveStatus.hidden=false;
    }
    // 保存時に新たに判明した重複だけ確認画面に残す。事前除外済みなら自動帰還。
    leavingAfterSave = true;scope.syncNavigation();
    if(skipped&&result.saved&&authorized())recordNotification('upload-saved','success');
    if(!skipped) {
      if(result.saved&&operationEpoch===authEpoch())rememberNavigationNotice({operation:'upload-saved',count:result.saved},operationEpoch);
      navigatePage('./index.html');
    }
  } catch (error) {
    leavingAfterSave = false;
    // Use actual write-dispatch evidence from Graph, not exception text. A
    // lock-file acquisition alone cannot change a payroll PDF or statement.
    uploadSaveRecoveryRequired=writeState.attempted||writeState.uncertain||writeState.completed;
    if(writeState.lock==='held'||writeState.lock==='unknown')uploadLockState=writeState;
    const detail=error instanceof Error?error.message:String(error);
    updateSaveClock();stopSaveClock(false);
    // A failed operation no longer has progress. Keep the failure marker only
    // for the retry/reset state, not as a second visible panel.
    saveFeedback.hidden=true;saveFeedback.classList.add('is-failed');
    saveProgress.classList.remove('is-indeterminate');saveProgressFill.style.width='0%';
    saveProgress.removeAttribute('aria-valuenow');
    if(uploadSaveRecoveryRequired){
      uploadSaveAttempt=attempt;
      uploadRecovery.hidden=false;
      const result=writeState.completed?'データの保存・照合は完了しましたが、終了処理を確認できません。':writeState.payrollSaved?'給与明細は保存済みです。終了処理を確認してください。':writeState.uncertain?'書き込み結果が不明です。OneDriveの状態を確認してください。':'書き込み開始後に中断しました。OneDriveの状態を確認してください。';
      clearInlineError(saveStatus);
      showInlineError(uploadRecoveryStatus,`${result} ${detail} 選択したPDFと入力内容は保持しています。`);
    }else{
      uploadSaveAttempt=[];uploadRecovery.hidden=true;
      const next=uploadLockState?'明細・PDFの書き込みは開始していません。次回の保存時にロックを再確認します。':'明細・PDFの書き込みは開始していません。そのまま再試行できます。';
      showInlineError(saveStatus,`保存に失敗しました：${detail} ${next} 選択したPDFと入力内容は保持しています。`);
    }
    saving = false;
    updateSaveState();
    if(window.matchMedia("(max-width:680px) and (min-height:400px)").matches)(uploadSaveRecoveryRequired?uploadRecovery:saveStatus).scrollIntoView({block:"end"});
    if(employerRefreshRequested&&authorized()&&!recoveryUpload())void refreshEmployerChoices(false);
    if(authorized())recordNotification('upload-saved',writeState.payrollSaved||writeState.completed?'partial':'error',writeState.uncertain?'unknown':writeState.lock==='held'||writeState.lock==='unknown'?'lock':noticeReason(error));
    appStatus.clear();
  }
});

// The visible mode determines the single copy action. Shared output is always regenerated from raw data.
let diagnosticGeneration=0;
let diagnosticAuthorized:(()=>boolean)|undefined;
let releaseDiagnosticClose:(()=>void)|undefined;
let diagnosticCopyPending=false;
function diagnosticCurrent():boolean {
  return Boolean(diagnosticDialog.open&&diagnosticAuthorized?.());
}
function clearDiagnosticSelection():void {
  const selection=window.getSelection();
  if(selection&&(diagnosticShared.contains(selection.anchorNode)||diagnosticShared.contains(selection.focusNode)))selection.removeAllRanges();
}
function closeDiagnostic():void {
  diagnosticGeneration++;
  diagnosticAuthorized=undefined;
  releaseDiagnosticClose?.();releaseDiagnosticClose=undefined;
  diagnosticRawText="";clearDiagnosticSelection();diagnosticShared.textContent="";diagnosticShared.hidden=true;diagnosticState.textContent="";
  diagnosticModes.disabled=true;diagnosticCopy.disabled=true;diagnosticCopyPending=false;scope.syncNavigation();
  diagnosticModeShared.checked=true;diagnosticModeOriginal.checked=false;
  diagnosticModeNote.textContent="文字をすべて伏せ、位置だけを残します。";
  diagnosticModeNote.removeAttribute("data-private");
  diagnosticCopy.textContent="共有用データをコピー";
  if(diagnosticDialog.open)diagnosticDialog.close();
}
function renderDiagnosticMode():void {
  if(!diagnosticCurrent()){closeDiagnostic();return;}
  if(!diagnosticRawText)return;
  const original=diagnosticModeOriginal.checked;
  clearDiagnosticSelection();
  diagnosticShared.textContent=original?diagnosticRawText:redactCoordinateDiagnostic(diagnosticRawText);diagnosticShared.hidden=false;
  diagnosticModeNote.textContent=original?"氏名・勤務先・金額などを含みます。コピーした内容はアプリを閉じても残る場合があります。共有先に注意してください。":"文字をすべて伏せ、位置だけを残します。読み取り不具合の共有に使用できます。";
  diagnosticModeNote.dataset.private=String(original);
  diagnosticCopy.textContent=original?"個人情報を含む原文をコピー":"共有用データをコピー";
  diagnosticState.textContent="";
}
diagnosticButton.addEventListener("click", async () => {
  const entry=selectedEntry();
  if(!entry||saving||document.querySelector("dialog[open]"))return;
  closeDiagnostic();
  const authorized=captureOperationAuthorization(),generation=diagnosticGeneration;
  diagnosticAuthorized=()=>authorized()&&selectedEntry()===entry;
  if(!diagnosticAuthorized()){closeDiagnostic();return;}
  releaseDiagnosticClose=registerDiagnosticClose(closeDiagnostic);
  diagnosticState.textContent="PDFの文字と位置を読み取っています…";
  try {
    diagnosticDialog.showModal();diagnosticClose.focus();
    const diagnostic=await createCoordinateDiagnostic(entry.file);
    if(generation!==diagnosticGeneration)return;
    if(!diagnosticCurrent()){closeDiagnostic();return;}
    diagnosticRawText=diagnostic.raw;
    renderDiagnosticMode();
    diagnosticModes.disabled=false;diagnosticCopy.disabled=false;
    diagnosticState.textContent=`${diagnostic.pageCount}ページ・${diagnostic.itemCount}件の文字を取得しました。`;
  } catch {
    if(generation!==diagnosticGeneration)return;
    if(!diagnosticCurrent()){closeDiagnostic();return;}
    diagnosticState.textContent="診断できませんでした。閉じてからもう一度お試しください。";
  }
});
for(const mode of [diagnosticModeShared,diagnosticModeOriginal])mode.addEventListener("change",()=>{
  if(mode.checked&&!diagnosticModes.disabled)renderDiagnosticMode();
});
diagnosticCopy.addEventListener("click", async () => {
  if(diagnosticCopyPending||diagnosticCopy.disabled||!diagnosticRawText)return;
  if(!diagnosticCurrent()){closeDiagnostic();return;}
  const generation=diagnosticGeneration,original=diagnosticModeOriginal.checked;
  const text=original?diagnosticRawText:redactCoordinateDiagnostic(diagnosticRawText);
  diagnosticCopyPending=true;scope.syncNavigation();diagnosticCopy.disabled=true;diagnosticModes.disabled=true;
  try {
    await navigator.clipboard.writeText(text);
    if(generation!==diagnosticGeneration)return;
    if(!diagnosticCurrent()){closeDiagnostic();return;}
    diagnosticState.textContent=original?"個人情報を含む原文をコピーしました。":"共有用データをコピーしました。";
  } catch {
    if(generation!==diagnosticGeneration)return;
    if(!diagnosticCurrent()){closeDiagnostic();return;}
    if(!original){
      // Only masked text may be selected automatically after clipboard failure.
      diagnosticShared.textContent=text;diagnosticShared.focus({preventScroll:true});
      const selection=window.getSelection();
      if(selection){const range=document.createRange();range.selectNodeContents(diagnosticShared);selection.removeAllRanges();selection.addRange(range);}
    }
    diagnosticState.textContent=original?"コピーできませんでした。もう一度お試しください。":"自動コピーできませんでした。共有用データを選択しました。";
  } finally {
    if(generation===diagnosticGeneration){diagnosticCopyPending=false;scope.syncNavigation();diagnosticCopy.disabled=false;diagnosticModes.disabled=false;}
  }
});
diagnosticClose.addEventListener("click",closeDiagnostic);
diagnosticDialog.addEventListener("cancel",event=>{event.preventDefault();closeDiagnostic();});
diagnosticDialog.addEventListener("close",()=>{if(!diagnosticDialog.open)closeDiagnostic();});
scope.on(window,"pagehide",closeDiagnostic);
// 一覧にあるPDFは保存前。保存成功時のみ離脱確認を抑止する。
// beforeunloadの文言はブラウザ標準（任意の文面は表示されない）。
// SPA内の移動は共通ガード、ページを閉じる操作はbeforeunloadで保護する。
scope.on(window,"beforeunload", event => {
  if ((!saving && !reading && entries.length === 0) || leavingAfterSave) return;
  event.preventDefault();
  event.returnValue = "";
});
scope.on(window,"pagehide", () => {
  for (const entry of entries) if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
});
render();
uploadInitialized = true;
updateFilePickerState();

// Read the directory automatically only when an existing authorized session can resume.
void refreshEmployerChoices(false);
scope.blockWhile(()=>!leavingAfterSave&&(saving||reading||diagnosticCopyPending));
scope.onExit(()=>stopSaveClock());
}
registerPage('upload',mountScreen);
