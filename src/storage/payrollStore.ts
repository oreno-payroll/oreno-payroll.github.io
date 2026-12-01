/** Payroll v2: 保存の正本はOneDriveの暗号化保管庫だけ。旧IndexedDBはmigration専用。 */
import {payrollPeriodKey,payrollPeriodRelation,PayrollEmployerConfirmationError,validatePayrollForm} from './payrollValidation';
import {isValidPayrollSemantics,type PayrollStatementSemantics} from './payrollSemantics';
import {isValidPayrollZeroResolution,type PayrollZeroResolutionV1} from './payrollZeroResolution';
import {validEmployerId} from './employerIdentity';
import {employerDirectorySignature,employerAssignmentSignature,mergeEmployerDirectories,type EmployerEntry} from './employerDirectory';
import {cloudVault} from '../cloud/auth';
import {beginPerfOperation} from '../cloud/perf';
import type {CloudRecord,DetachedOriginalReport,EditRecoveryPlan,EditRecoveryResult} from '../cloud/vault';
import type {PayrollWriteState} from '../cloud/graph';
import type {PayrollSaveProgress} from '../ui/operationFeedback';
import {inspectUploadRecovery,requireSafeUploadRecovery,uploadRecoveryAttempt,pdfSha256,verifyUploadPdfHash,resolveLegacyOriginalHashes,type UploadRecoveryEvidence} from './uploadRecovery';
import {fiscalYearOfTargetMonth} from '../forecast/payrollCalendar';
import {MAX_RECORDS,MAX_PDF_SIZE,MAX_TOTAL_PDF_BYTES} from './storageLimits';

export interface SavedPayrollRecordInput {
 fileName:string;originalFileName?:string;pdf:Blob;fileHash?:string;
 form:Record<string,string>;pages:number;warningsAcknowledged:boolean;
 /** Optional for legacy statements; no automatic data migration on read. */
 semantics?:PayrollStatementSemantics;
 /** Optional import-time distinction: PDF zero, missing value, explicit zero approval. */
 zeroResolution?:PayrollZeroResolutionV1;
 /** Optional opaque permanent employer ID, independent of form.job main/side. */
 employerId?:string;
 reviewedIssues?:string[];reviewedAt?:string;
}
export interface SavedPayrollRecord extends SavedPayrollRecordInput {
 id:number;savedAt:string;revision?:number;
}
export interface SavedPayrollSummary extends Omit<SavedPayrollRecord,'pdf'> {
 pdfSize:number;pdfType:string;
}
export function toSummary(record:SavedPayrollRecord):SavedPayrollSummary {
 const {pdf,...rest}=record;return {...rest,pdfSize:pdf.size,pdfType:pdf.type};
}
export interface ReplacementConflict {
 id:number;fileName:string;period:string;reasons:('same-pdf'|'same-period')[];
 signature:string;legacyHash?:string;employerId?:string;
}
export function recordSignature(record:SavedPayrollRecord|SavedPayrollSummary):string {
 const pdfSize='pdf' in record?record.pdf.size:record.pdfSize;
 const pdfType='pdf' in record?record.pdf.type:record.pdfType;
 return JSON.stringify([record.id,record.savedAt,record.fileName,record.originalFileName??'',record.fileHash??'',pdfSize,pdfType,record.pages,record.revision??0,record.warningsAcknowledged,record.reviewedAt??'',record.reviewedIssues??[],record.form,record.semantics??null,record.zeroResolution??null,record.employerId??null]);
}
const conflicts=(old:SavedPayrollSummary,incoming:Pick<SavedPayrollSummary,'fileHash'|'form'|'employerId'>):('same-pdf'|'same-period')[]=>{
 const result:('same-pdf'|'same-period')[]=[];
 if(old.fileHash&&incoming.fileHash&&old.fileHash===incoming.fileHash)result.push('same-pdf');
 const relation=payrollPeriodRelation(old,incoming);
 if(relation==='ambiguous'&&!result.includes('same-pdf'))throw new PayrollEmployerConfirmationError();
 if(relation==='same')result.push('same-period');
 return result;
};
function assertValid(input:SavedPayrollRecordInput,legacy=false):void {
 if('personId' in input||'employeeId' in input||'yearEndAssist' in input)throw new Error('第三者の年末調整データは本人用Payrollに保存できません。');
 if(!validEmployerId(input.employerId))throw new Error('勤務先IDが不正です。');
 if(input.semantics!==undefined&&!isValidPayrollSemantics(input.semantics))throw new Error('保存した明細の解析バージョン情報が不正です。');
 if(input.zeroResolution!==undefined&&!isValidPayrollZeroResolution(input.zeroResolution,input.form))
  throw new Error('保存した明細の0円確認情報が不正です。');
 const {errors,warnings}=validatePayrollForm(input.form);
 if(errors.length)throw new Error(errors[0]);
 if(!legacy&&warnings.length&&!input.warningsAcknowledged)throw new Error('金額の検算警告が未確認です。');
 if(!(input.pdf instanceof Blob)||input.pdf.size===0||input.pdf.size>MAX_PDF_SIZE)throw new Error('PDF原本は1件50MB以内が必要です。');
}
/** A metadata-only edit does not fabricate a Blob or weaken field validation. */
function assertValidMetadata(input:SavedPayrollSummary):void {
 if(!validEmployerId(input.employerId))throw new Error('勤務先IDが不正です。');
 if('personId' in input||'employeeId' in input||'yearEndAssist' in input)
  throw new Error('第三者の年末調整データは本人用Payrollに保存できません。');
 const {errors,warnings}=validatePayrollForm(input.form);
 if(errors.length)throw new Error(errors[0]);
 if(warnings.length&&!input.warningsAcknowledged)throw new Error('金額の検算警告が未確認です。');
 if(input.zeroResolution!==undefined&&!isValidPayrollZeroResolution(input.zeroResolution,input.form))
  throw new Error('保存した明細の0円確認情報が不正です。');
 if(!Number.isSafeInteger(input.pdfSize)||input.pdfSize<1||input.pdfSize>MAX_PDF_SIZE||
   typeof input.pdfType!=='string')throw new Error('PDF原本の保存済み情報が不正です。');
}
function checkLimits(current:readonly SavedPayrollSummary[],incoming:readonly SavedPayrollRecordInput[]):void {
 if(current.length+incoming.length>MAX_RECORDS)throw new Error('給与明細は最大2000件です。');
 if(current.reduce((sum,r)=>sum+r.pdfSize,0)+incoming.reduce((sum,r)=>sum+r.pdf.size,0)>MAX_TOTAL_PDF_BYTES)throw new Error('PDF原本の合計容量が480MiBを超えます。');
}
/** Read-only exports verify the *latest* index and every annual ETag.
 * Reuse authenticated annual JSON only when its remote ID/ETag/size still match.
 * Never use this option for save/delete/migration or to skip the final PDF check.
 * Cross-page reuse is limited to the already encrypted, tab-scoped CE snapshot.
 */
const freshReadOnlyOptions = {forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true} as const;
/** PDFを取りに行かず、年度別の暗号化JSONだけを取得する。 */
export interface DashboardLoadOptions {
 forceFresh?:boolean;
 priorityYears?:readonly string[];
 onProgress?:(status:string)=>void;
 onEmployerDirectory?:(directory:EmployerEntry[])=>void;
}
/** Dashboard startup reuses only the freshly verified index, never for saving or editing. */
export async function loadRecordSummaries(options?:DashboardLoadOptions):Promise<SavedPayrollSummary[]> {
 if(!options){const vault=await cloudVault();return vault.refresh(freshReadOnlyOptions);}
 const start=performance.now();
 options.onProgress?.('OneDriveへの接続を確認しています…');
 const vault=await cloudVault();
 const authMs=Math.round(performance.now()-start);
 options.onProgress?.('明細を確認しています…');
 const result=await vault.refresh({dashboardStartup:true,forceFresh:options.forceFresh,reuseVerifiedYears:true,bulkYearMetadata:true,priorityYears:options.priorityYears,onProgress:(loaded,total)=>{
  options.onProgress?.(`OneDriveから年度別データを読み込み中：${loaded}/${total}年度（経過 ${Math.round((performance.now()-start)/1000)}秒）`);
 }});
 options.onEmployerDirectory?.(vault.dashboardEmployerDirectory());
 // Diagnostic timings contain no filenames, salary values, tokens, or Microsoft identity.
 console.info(`[Payroll startup] source=${vault.isShowingSnapshot()?'encrypted-tab-cache':'OneDrive'}, authentication/unlock=${authMs}ms, annual-records=${Math.round(performance.now()-start)-authMs}ms, total=${Math.round(performance.now()-start)}ms`);
 return result;
}
export async function summaryCacheInfo():Promise<{cached:boolean;deadline:number}>{const vault=await cloudVault();return {cached:vault.isShowingSnapshot(),deadline:vault.navigationDeadline()};}
/** Display only. Mutations still require the existing live locked preflight. */
export async function previewRecordSummary(id:number):Promise<{record:SavedPayrollSummary;directory:EmployerEntry[]}|null>{
 if(!Number.isSafeInteger(id)||id<=0)return null;
 const vault=await cloudVault(),preview=vault.previewRecordNavigation(id);
 if(!preview)return null;
 const {originalId:_,originalMonth:__,...record}=preview.record;
 return {record,directory:preview.directory};
}
/** Edit screen: fetch and authenticate statement metadata only, never the original PDF. */
export async function getRecordSummary(id:number,untrustedYearHint?:string,onEmployerDirectory?:(directory:EmployerEntry[])=>void,initialDisplay=false):Promise<SavedPayrollSummary|undefined> {
 if(!Number.isSafeInteger(id)||id<=0)throw new Error('明細IDが不正です。');
 // The URL hint only determines fetch priority. Never use it for the record
 // identity, physical PDF path, year selection, or any write target.
 const hint=untrustedYearHint&&/^(19|20|21)\d{2}$/.test(untrustedYearHint)?untrustedYearHint:undefined;
 const perf=beginPerfOperation('payroll-edit-load');let completed=false;
 try{
 const vault=await perf.measure('edit-access',()=>cloudVault());
 const list=await perf.measure('edit-inventory',()=>vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,
  priorityYears:hint?[hint]:[],recordId:id,requireComplete:true,allowMissingUnrelatedYear:true,onEmployerDirectory,initialEditRead:initialDisplay}));
 completed=true;
 const record=list.find(r=>r.id===id);
 if(!record)return undefined;
 const {originalId:_,originalMonth:__,...summary}=record;
 return summary;
 }finally{perf.finish(completed);}
}
/** Compare the physical original reference as well as user-visible metadata. */
function originalReferenceSignature(record:CloudRecord):string {
 return JSON.stringify([record.originalId,record.originalMonth]);
}
/** Overlap a requested original with live annual verification, never expose it
 * until the selected record and both live boundaries agree. A changed hint is
 * discarded; its failure cannot prevent fetching the newly verified original. */
function prepareOriginalRead(vault:Awaited<ReturnType<typeof cloudVault>>,perf:ReturnType<typeof beginPerfOperation>,expectedSignature?:string){
 let pending:Promise<{pdf:Blob}|{error:unknown}>|undefined,signature:string|undefined,reference:string|undefined;
 const start=(record:CloudRecord)=>{
  if(pending||!record.fileHash||expectedSignature!==undefined&&recordSignature(record)!==expectedSignature)return;
  signature=recordSignature(record);reference=originalReferenceSignature(record);
  pending=perf.measure('pdf-original',()=>vault.original(record)).then(pdf=>({pdf}),error=>({error}));
 };
 return {start,async read(record:CloudRecord):Promise<Blob>{
  const observed=await pending;
  if(observed&&signature===recordSignature(record)&&reference===originalReferenceSignature(record)){
   if('error' in observed)throw observed.error;
   return observed.pdf;
  }
  return perf.measure('pdf-original',()=>vault.original(record));
 },async drain(){await pending;}};
}
 /** On a valid navigation snapshot or complete live display observation, the initial full annual scan adds no
 * authorization for a read-only Blob. Verify the exact original, then verify
 * every indexed year live before release. A changed candidate uses the strict
 * existing path; no candidate version is ever used for a write. */
async function readNavigationOriginal(vault:Awaited<ReturnType<typeof cloudVault>>,perf:ReturnType<typeof beginPerfOperation>,id:number,expectedSignature?:string):Promise<{record:CloudRecord;pdf:Blob}|null>{
 const candidate=await perf.measure('pdf-before',()=>vault.pdfNavigationCandidate(id));
 if(!candidate||expectedSignature!==undefined&&recordSignature(candidate.record)!==expectedSignature)return null;
 candidate.assertCurrent();
 const observed=await perf.measure('pdf-original',()=>vault.originalForNavigation(candidate.record)).then(value=>({value}),error=>({error}));
 candidate.assertCurrent();
 // Both checks start after the authenticated PDF download. Neither is a
 // substitute for the other; drain both before displaying or retrying.
 const [after,originalProof]=await Promise.allSettled([
  perf.measure('pdf-after',()=>vault.refresh({...freshReadOnlyOptions,recordId:id})),
  'value' in observed?perf.measure('pdf-original',()=>observed.value.verify()):Promise.resolve(),
 ]);
 candidate.assertCurrent();
 if(after.status==='rejected')throw after.reason;
 const latest=after.value.find(r=>r.id===id);
 if(!latest||recordSignature(latest)!==recordSignature(candidate.record)||originalReferenceSignature(latest)!==originalReferenceSignature(candidate.record)){
  if(expectedSignature!==undefined)throw new Error('PDF取得中に明細が更新されました。再読み込みしてください。');
  return null;
 }
 if('error' in observed)throw observed.error;
 if(originalProof.status==='rejected')throw originalProof.reason;
 return {record:latest,pdf:observed.value.pdf};
}
/** Cold single-PDF reads retain both full boundaries; warm reads verify the original first, then the live root and full annual inventory before release. */
export async function getOriginalForVerifiedEdit(id:number,expectedSignature:string):Promise<Blob> {
 if(!Number.isSafeInteger(id)||id<=0||!expectedSignature)throw new Error('原本の取得条件が不正です。');
 const perf=beginPerfOperation('payroll-pdf-verified');let completed=false;
 let original:ReturnType<typeof prepareOriginalRead>|undefined;
 try{
 const vault=await perf.measure('pdf-access',()=>cloudVault());
 const navigation=await readNavigationOriginal(vault,perf,id,expectedSignature);
 if(navigation){completed=true;return navigation.pdf;}
 original=prepareOriginalRead(vault,perf,expectedSignature);
 const current=await perf.measure('pdf-before',()=>vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:id,onOriginalCandidate:original!.start}));
 const record=current.find(r=>r.id===id);
 if(!record||recordSignature(record)!==expectedSignature)
  throw new Error('明細が別の画面で更新されました。再読み込みして原本を開いてください。');
 const reference=originalReferenceSignature(record);
 const pdf=await original.read(record); // size + SHA-256 authenticated
 const after=await perf.measure('pdf-after',()=>vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:id}));
 const latest=after.find(r=>r.id===id);
 if(!latest||recordSignature(latest)!==expectedSignature||originalReferenceSignature(latest)!==reference)
  throw new Error('PDF取得中に明細が更新されました。再読み込みしてください。');
 completed=true;return pdf;
 }finally{await original?.drain();perf.finish(completed);}
}
export async function getRecord(id:number):Promise<SavedPayrollRecord|undefined> {
 if(!Number.isSafeInteger(id)||id<=0)throw new Error('明細IDが不正です。');
 const perf=beginPerfOperation('payroll-pdf-direct');let completed=false;
 let original:ReturnType<typeof prepareOriginalRead>|undefined;
 try{
 const vault=await perf.measure('pdf-access',()=>cloudVault());
 const navigation=await readNavigationOriginal(vault,perf,id);
 if(navigation){const {originalId:_,originalMonth:__,pdfSize:___,pdfType:____,...rest}=navigation.record;completed=true;return {...rest,pdf:navigation.pdf};}
 original=prepareOriginalRead(vault,perf);
 const list=await perf.measure('pdf-before',()=>vault.refresh({...freshReadOnlyOptions,recordId:id,initialPdfRead:true,onOriginalCandidate:original!.start}));
 const rec=list.find(r=>r.id===id);
 if(!rec){completed=true;return undefined;}
 const signature=recordSignature(rec),reference=originalReferenceSignature(rec);
 const {originalId:_,originalMonth:__,pdfSize:___,pdfType:____,...rest}=rec;
 const pdf=await original.read(rec);
 const after=await perf.measure('pdf-after',()=>vault.refresh({...freshReadOnlyOptions,recordId:id}));
 const latest=after.find(r=>r.id===id);
 if(!latest||recordSignature(latest)!==signature||originalReferenceSignature(latest)!==reference)
  throw new Error('PDF取得中に明細が更新されました。再読み込みしてください。');
 completed=true;return {...rest,pdf};
 }finally{await original?.drain();perf.finish(completed);}
}
/** Only for a batch export bracketed by fresh full-inventory checks in the caller.
 * Single-PDF viewing and downloads must use the verified pre/post paths above.
 */
export async function getOriginalForBatchExport(id:number,expectedSignature:string):Promise<Blob> {
 const vault=await cloudVault();
 const rec=vault.records().find(r=>r.id===id);
 if(!rec||recordSignature(rec)!==expectedSignature)
  throw new Error('表示中の明細が更新されました。ホームを最新の状態にして開き直してください。');
 return vault.original(rec);
}
/** バックアップ用。一度取得した年度JSONを使い、PDF原本だけ最大2件並行取得する。
 * すべてのPDFが揃った後にもう一度明細の署名を確認し、途中更新を拒否する。 */
export async function loadRecords(onProgress?:(completed:number,total:number)=>void):Promise<SavedPayrollRecord[]> {
 const vault=await cloudVault();
 const list=await vault.refresh(freshReadOnlyOptions);
 const snapshot=payrollSnapshot(list);
 const result=new Array<SavedPayrollRecord>(list.length);
 let next=0,completed=0;
 const worker=async():Promise<void>=>{
  for(;;){
   const i=next++;
   if(i>=list.length)return;
   const item=list[i];
   const {originalId:_,originalMonth:__,pdfSize:___,pdfType:____,...summary}=item;
   const pdf=await vault.original(item);
   result[i]={...summary,pdf};
   completed++;
   onProgress?.(completed,list.length);
  }
 };
 await Promise.all(Array.from({length:Math.min(2,list.length)},()=>worker()));
 const latest=await vault.refresh(freshReadOnlyOptions);
 if(JSON.stringify(payrollSnapshot(latest))!==JSON.stringify(snapshot))
  throw new Error('バックアップ中に明細が更新されました。最新の明細を読み込み直して再実行してください。');
 return result;
}
export async function inspectReplacementConflicts(records:Array<SavedPayrollRecordInput|SavedPayrollSummary>,excludeId?:number,onEmployerDirectory?:(directory:EmployerEntry[])=>void):Promise<ReplacementConflict[]> {
 if(!records.length)throw new Error('保存対象がありません。');
 for(const record of records){if('pdf' in record)assertValid(record);else assertValidMetadata(record);}
 const vault=await cloudVault();
 const old=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,onEmployerDirectory});
 return old.filter(r=>r.id!==excludeId).flatMap(r=>{
  const reasons=[...new Set(records.flatMap(v=>conflicts(r,v)))];
  return reasons.length?[{id:r.id,fileName:r.fileName,period:payrollPeriodKey(r.form,r.employerId),reasons,signature:recordSignature(r),...(r.employerId?{employerId:r.employerId}:{})}]:[];
 });
}
function newNumericId(used:Set<number>):number {
 for(let n=0;n<100;n++){
  const values=crypto.getRandomValues(new Uint32Array(2));
  const id=(values[0]&0x1fffff)*4294967296+values[1];
  if(id>0&&!used.has(id))return id;
 }
 throw new Error('新しい明細IDを生成できません。');
}
export interface SkippedPayroll {fileName:string;originalFileName?:string;reason:'saved-pdf'|'saved-period'|'batch-pdf'|'batch-period'}
export interface SaveSkipResult {saved:number;skipped:SkippedPayroll[]}
/** 新規明細を年度単位のバッチで確定。PDFは最大2件並列、年度JSONと収入はまとめて更新。 */
export async function saveRecordsSkippingDuplicates(records:SavedPayrollRecordInput[],onProgress?:PayrollSaveProgress,state?:PayrollWriteState,authorized:()=>boolean=()=>true,recoverAcrossMonths=false,checkEmployers?:(directory:EmployerEntry[])=>void):Promise<SaveSkipResult> {
 const report=(title:string)=>onProgress?.({phase:0,title,count:'',percent:null});
 if(!records.length)throw new Error('保存対象がありません。');
 // Validate the immutable local inputs before the remote lock or inventory.
 for(const record of records){
  assertValid(record);
  await verifyUploadPdfHash(record.pdf,record.fileHash);
 }
 report('OneDriveへの接続を確認中…');
 const vault=await cloudVault();
 report('保存済みデータを確認中…');
 const preview=!recoverAcrossMonths?vault.previewUploadBaseline():null;
 // A complete authenticated navigation snapshot may propose new records, but
 // never decide a skip, legacy-hash case, ambiguous employer, or write result.
 const provisional=preview!==null&&preview.every(item=>item.fileHash&&records.every(record=>record.fileHash!==item.fileHash&&payrollPeriodRelation(item,record)==='different'))&&
  records.every((record,i)=>records.slice(0,i).every(prior=>prior.fileHash!==record.fileHash&&payrollPeriodRelation(prior,record)==='different'));
 const existing=provisional?preview!:await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});
 report('重複を確認中…');
 const legacyHashes=await resolveLegacyOriginalHashes(vault,existing);
 const savedHashes=new Set(existing.map(r=>r.fileHash||legacyHashes.get(r.id)).filter(Boolean));
 const batchHashes=new Set<string>();
 const accepted:SavedPayrollRecordInput[]=[],skipped:SkippedPayroll[]=[];
 for(const record of records) {
  let reason:SkippedPayroll['reason']|undefined;
  if(savedHashes.has(record.fileHash))reason='saved-pdf';
  else if(batchHashes.has(record.fileHash!))reason='batch-pdf';
  else {
   const savedRelations=existing.map(r=>payrollPeriodRelation(r,record));
   const batchRelations=accepted.map(r=>payrollPeriodRelation(r,record));
   if(savedRelations.includes('ambiguous')||batchRelations.includes('ambiguous'))throw new PayrollEmployerConfirmationError();
   if(savedRelations.includes('same'))reason='saved-period';
   else if(batchRelations.includes('same'))reason='batch-period';
  }
  if(reason){skipped.push({fileName:record.fileName,originalFileName:record.originalFileName,reason});continue;}
  accepted.push(record);batchHashes.add(record.fileHash!);
 }
 // The ordinary upload preflight runs under the batch lock when writing.
 // Skipped-only requests verify originals.
 const uploadPreflight=async(baseline?:readonly CloudRecord[],initialInventory?:DetachedOriginalReport):Promise<UploadRecoveryEvidence>=>{
  if(baseline!==undefined){
   // Only records relevant to the original selection/skip decision must remain
   // identical at the locked preflight. Unknown legacy hashes are always relevant.
   const relevant=(list:readonly CloudRecord[])=>physicalRestoreSnapshot(list.filter(item=>!item.fileHash||records.some(record=>record.fileHash===item.fileHash||payrollPeriodRelation(item,record)!=='different')));
   if(!authorized()||relevant(existing)!==relevant(baseline))
    throw new Error('保存前の照合後に明細または認証状態が変更されました。再検査してください。');
   checkLimits(baseline,accepted);
   checkEmployers?.(vault.dashboardEmployerDirectory());
  }
  report('PDF原本を確認中…');
  let evidence:UploadRecoveryEvidence|undefined;
  const scope=recoverAcrossMonths?undefined:[...new Set((baseline===undefined?records:accepted).map(r=>r.form.targetMonth))].sort();
  const selected=new Map(accepted.map(r=>[r.fileHash!,r.pdf]));
  await inspectUploadRecovery(vault,records.map(uploadRecoveryAttempt),recordSignature,report,baseline,value=>{evidence=value;},baseline!==undefined,scope,baseline!==undefined,initialInventory,selected);
  if(!evidence)throw new Error('PDF原本の照合結果を確認できません。');
  return evidence;
 };
 // Under the remote lock, recheck the selection/skip decision before adopting
 // the current complete inventory. Subsequent commit/readback checks stay strict.
 if(!provisional)checkLimits(existing,accepted);
 const used=new Set(existing.map(x=>x.id));
 const batch:SavedPayrollRecord[]=accepted.map(item=>{
  const id=newNumericId(used);used.add(id);
  return {...item,id,savedAt:new Date().toISOString(),revision:1};
 });
 if(!batch.length){
  const latest=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});
  if(physicalRestoreSnapshot(latest)!==physicalRestoreSnapshot(existing))
   throw new Error('保存前の照合中に明細が変更されました。最新状態を確認してください。');
  checkEmployers?.(vault.dashboardEmployerDirectory());
  await uploadPreflight();return {saved:0,skipped};
 }
 if(!authorized())throw new Error('認証状態が変更されました。');
 // Only the ordinary, all-accepted path without legacy originals can move
 // the strict inventory ahead of the duplicate/original checks. Other paths
 // preserve their previous ordering and skipped-only avoids a write lock.
 const lockedInventoryScope=!recoverAcrossMonths&&accepted.length===records.length&&!legacyHashes.size
   ?[...new Set(accepted.map(r=>r.form.targetMonth))].sort():undefined;
 await vault.saveBatch(batch,onProgress,existing,authorized,state,uploadPreflight,lockedInventoryScope,checkEmployers);
 return {saved:batch.length,skipped};
}
/** A missing approval is detected before the first business write, under the
 * lock. The editor may then obtain fresh approvals outside the lock. */
export class PayrollEditConflictError extends Error {
 constructor(){super('重複する明細が変更されました。再度確認してください。');this.name='PayrollEditConflictError';}
}
export function needsEditConflictReview(prior:SavedPayrollSummary,next:SavedPayrollSummary):boolean {
 return prior.fileHash!==next.fileHash||payrollPeriodKey(prior.form,prior.employerId)!==payrollPeriodKey(next.form,next.employerId);
}
/** Edit an existing cloud record without requiring or uploading its original PDF. */
export async function updateRecordMetadata(record:SavedPayrollSummary,approvals:ReplacementConflict[]=[],expectedSignature?:string,onProgress?:(stage:string)=>void,expectedDirectory?:string,state?:PayrollWriteState,onPrepared?:(plan:EditRecoveryPlan)=>void):Promise<void> {
 assertValidMetadata(record);
 const vault=await cloudVault();
 const allowed=new Map(approvals.map(a=>[a.id,a]));
 // One fresh full inventory under the write lock is the authoritative preflight.
 // Do not acquire another unlocked snapshot just to repeat these checks.
 await vault.save(record,onProgress,
  remote=>expectedSignature!==undefined&&recordSignature(remote)===expectedSignature,remote=>{
   const liveConflicts=remote.filter(r=>r.id!==record.id&&conflicts(r,record).length);
   if(liveConflicts.some(r=>allowed.get(r.id)?.signature!==recordSignature(r)))
    throw new Error('保存直前に重複する明細が変更されました。再度確認してください。');
  },expectedDirectory,current=>{
   const conflicting=current.filter(r=>r.id!==record.id&&conflicts(r,record).length);
   if(conflicting.length!==allowed.size||conflicting.some(r=>allowed.get(r.id)?.signature!==recordSignature(r)))
    throw new PayrollEditConflictError();
  },approvals.map(approval=>({id:approval.id,matches:remote=>recordSignature(remote)===approval.signature})),state,onPrepared);
}
export async function recoverRecordMetadata(state:PayrollWriteState,plan:EditRecoveryPlan):Promise<EditRecoveryResult>{
 return (await cloudVault()).recoverEdit(state,plan);
}
/** All selected revisions are checked before the first annual mutation. */
export async function deleteRecords(targets:readonly {id:number;signature:string}[]) {
 if(!targets.length||targets.some(t=>!Number.isSafeInteger(t.id)||t.id<=0||!t.signature)||new Set(targets.map(t=>t.id)).size!==targets.length)
  throw new Error('削除対象が不正です。');
 const perf=beginPerfOperation('payroll-delete');let success=false;
 try{
  const vault=await cloudVault();
  const confirmed=await vault.removeBatch(targets.map(t=>({id:t.id,matches:remote=>recordSignature(remote)===t.signature})));
  success=true;return confirmed;
 }finally{perf.finish(success);}
}
export function payrollSnapshot(records:readonly SavedPayrollSummary[]):string[] {return records.map(recordSignature).sort();}
/** The plan is read-only and binds exact records, physical references and directory. */
export interface EmployerAssignmentPlan {signature:string;count:number;employerId:string}
export interface EmployerAssignmentTarget {id:number;signature:string}
async function planEmployerAssignment(vault:Awaited<ReturnType<typeof cloudVault>>,targets:readonly EmployerAssignmentTarget[],employerId:string,directorySignature:string,authorized:()=>boolean){
 if(!authorized()||!targets.length||targets.length>MAX_RECORDS||new Set(targets.map(t=>t.id)).size!==targets.length)throw new Error('勤務先設定の対象または認証状態が不正です。');
 let directory:EmployerEntry[]=[];
 const onEmployerDirectory=(value:EmployerEntry[])=>{directory=value;};
 const options={forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,onEmployerDirectory,rememberNavigation:false} as const;
 const approved=employerAssignmentSignature(JSON.parse(directorySignature),employerId);
 const selected=new Map(targets.map(t=>[t.id,t.signature]));
 const validate=(live:readonly CloudRecord[])=>{
  const entry=directory.find(e=>e.id===employerId);
  if(!approved||!entry||employerAssignmentSignature(directory,employerId)!==approved||!authorized())throw new Error('勤務先一覧が変更されました。');
  const items=live.filter(r=>selected.has(r.id));
  if(items.length!==targets.length||items.some(r=>r.employerId!==undefined||r.form.job!==entry.role||recordSignature(r)!==selected.get(r.id)))throw new Error('対象明細が変更されました。最新データを確認してください。');
  vault.assertEmployerAssignmentConsistency([...selected.keys()],employerId);
  return physicalRestoreSnapshot(items);
 };
 const live=await vault.refresh(options),physical=validate(live);
 const signature=JSON.stringify([physical,approved,employerId,[...selected.keys()].sort((a,b)=>a-b)]);
 return {preview:{signature,count:targets.length,employerId},live};
}
export async function inspectEmployerAssignment(targets:readonly EmployerAssignmentTarget[],employerId:string,directorySignature:string,authorized:()=>boolean):Promise<EmployerAssignmentPlan>{
 return (await planEmployerAssignment(await cloudVault(),targets,employerId,directorySignature,authorized)).preview;
}
export async function assignEmployers(targets:readonly EmployerAssignmentTarget[],employerId:string,directorySignature:string,expectedSignature:string,authorized:()=>boolean):Promise<SavedPayrollSummary[]>{
 const vault=await cloudVault(),plan=await planEmployerAssignment(vault,targets,employerId,directorySignature,authorized);
 if(plan.preview.signature!==expectedSignature||!authorized())throw new Error('承認した勤務先設定の対象が変更されました。');
 return vault.assignEmployerBatch(plan.live,targets.map(t=>t.id),employerId,directorySignature,authorized);
}
/** Read-only additive restore plan. Nothing is overwritten, even on ID collision. */
export interface AdditiveRestorePreview {
 signature:string; add:number; samePdf:number; sameId:number; samePeriod:number; ambiguous:number; backupConflict:number; employersAdded:number;
}
const physicalRestoreSnapshot=(records:readonly CloudRecord[])=>JSON.stringify(records.map(r=>JSON.stringify([recordSignature(r),r.originalId,r.originalMonth])).sort());
async function planAdditiveRestore(vault:Awaited<ReturnType<typeof cloudVault>>,records:readonly SavedPayrollRecord[],employers?:readonly EmployerEntry[]) {
 const live=await vault.refresh({forceFresh:true});const before=physicalRestoreSnapshot(live);
 const directory=await vault.readEmployerDirectory(),merged=employers===undefined?directory:mergeEmployerDirectories(directory,employers);
 const directorySignature=employerDirectorySignature(directory);
 const nextDirectorySignature=employerDirectorySignature(merged);
 const used=new Set<number>(),normalized:SavedPayrollRecord[]=[];
 if(records.length>MAX_RECORDS||records.reduce((sum,r)=>sum+r.pdf.size,0)>MAX_TOTAL_PDF_BYTES)throw new Error('復元データが容量上限を超えています。');
 for(const record of records){
  assertValid(record,true);
  if(!Number.isSafeInteger(record.id)||record.id<=0||used.has(record.id))throw new Error('復元元のIDが不正です。');
  used.add(record.id);const hash=await pdfSha256(record.pdf);
  if(record.fileHash&&record.fileHash!==hash)throw new Error('バックアップ内のPDFハッシュが一致しません。');
  normalized.push({...record,fileHash:hash,form:{...record.form}});
 }
 const liveHashes=new Set<string>();
 // A legacy record without a hash must be compared by actual bytes, not assumed distinct.
 // Authenticate matching PDFs too, so a damaged existing original is not reported as recovered.
 const backupHashes=new Set(normalized.map(r=>r.fileHash));
 for(const item of live){
  const hash=!item.fileHash?await vault.legacyOriginalDigest(item):backupHashes.has(item.fileHash)?await pdfSha256(await vault.original(item)):item.fileHash;
  if(!/^[a-f0-9]{64}$/.test(hash)||(item.fileHash&&item.fileHash!==hash))throw new Error('既存PDFのハッシュが一致しません。');
  liveHashes.add(hash);
 }
 const preview:AdditiveRestorePreview={signature:'',add:0,samePdf:0,sameId:0,samePeriod:0,ambiguous:0,backupConflict:0,employersAdded:merged.length-directory.length};
 const accepted:SavedPayrollRecord[]=[],candidates:SavedPayrollRecord[]=[];
 for(const record of normalized){
  if(liveHashes.has(record.fileHash!)){preview.samePdf++;continue;}
  if(live.some(r=>r.id===record.id)){preview.sameId++;continue;}
  const relations=live.map(r=>payrollPeriodRelation(r,record));
  if(relations.includes('ambiguous')){preview.ambiguous++;continue;}
  if(relations.includes('same')){preview.samePeriod++;continue;}
  candidates.push(record);
 }
 // Never select an arbitrary winner from a conflicting group inside a backup.
 for(const record of candidates){
  if(normalized.some(other=>other!==record&&(other.fileHash===record.fileHash||payrollPeriodRelation(other,record)!=='different'))){preview.backupConflict++;continue;}
  accepted.push(record);
 }
 preview.add=accepted.length;checkLimits(live,accepted);
 if(normalized.length){
  const recovery=await inspectUploadRecovery(vault,normalized.map(uploadRecoveryAttempt),recordSignature);
  requireSafeUploadRecovery(recovery);
 }
 if(physicalRestoreSnapshot(await vault.refresh({forceFresh:true}))!==before||employerDirectorySignature(await vault.readEmployerDirectory())!==directorySignature)
  throw new Error('復元内容の照合中にOneDriveが変更されました。再検査してください。');
 preview.signature=JSON.stringify([before,directorySignature,nextDirectorySignature,normalized.map(recordSignature),accepted.map(r=>r.id),[...liveHashes].sort(),preview]);
 return {preview,accepted,live,directory,merged};
}
export async function inspectAdditiveRestore(records:readonly SavedPayrollRecord[],employers?:readonly EmployerEntry[]):Promise<AdditiveRestorePreview>{
 return (await planAdditiveRestore(await cloudVault(),records,employers)).preview;
}
/** Rebuild the approved plan before any write. Allocate fresh local IDs so deleted IDs
 * and old revision histories are never resurrected or reused; PDF hash is the resume key. */
export async function restoreAdditiveRecords(records:readonly SavedPayrollRecord[],expectedSignature:string,employers?:readonly EmployerEntry[],authorized:()=>boolean=()=>true,onProgress?:(stage:string)=>void):Promise<AdditiveRestorePreview>{
 const vault=await cloudVault();if(!authorized())throw new Error('認証状態が変更されました。再確認してください。');
 const plan=await planAdditiveRestore(vault,records,employers);
 if(!authorized()||plan.preview.signature!==expectedSignature)throw new Error('追加復元の対象が変更されました。再検査してください。');
 if(plan.preview.employersAdded){
  await vault.writeEmployerDirectory(plan.directory,plan.merged);
 }
 if(!authorized()||physicalRestoreSnapshot(await vault.refresh({forceFresh:true}))!==physicalRestoreSnapshot(plan.live)||employerDirectorySignature(await vault.readEmployerDirectory())!==employerDirectorySignature(plan.merged))
  throw new Error('追加復元の直前にOneDriveが変更されました。再検査してください。');
 const used=new Set([...plan.live.map(r=>r.id),...records.map(r=>r.id)]);
 const batch=plan.accepted.map(record=>{const id=newNumericId(used);used.add(id);return {...record,id};});
 if(batch.length){
  await vault.saveBatch(batch,event=>onProgress?.(event.count+event.title),plan.live,authorized);
  const latest=await vault.refresh({forceFresh:true});
  const ids=new Set(batch.map(r=>r.id));
  if(physicalRestoreSnapshot(latest.filter(r=>!ids.has(r.id)))!==physicalRestoreSnapshot(plan.live)||batch.some(r=>!latest.some(v=>v.id===r.id&&recordSignature(v)===recordSignature(r))))
   throw new Error('追加復元後の明細照合が一致しません。再検査してください。');
  for(const r of latest.filter(r=>ids.has(r.id)))await vault.original(r);
 }
 return plan.preview;
}

/** The approved baseline includes physical references, not only displayed metadata. */
export interface ReplacementRestoreBaseline {physical:string;directory:string;count:number;bytes:number}
export async function inspectReplacementRestoreBaseline():Promise<ReplacementRestoreBaseline>{
 const vault=await cloudVault();
 const records=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true}),physical=physicalRestoreSnapshot(records);
 const directory=employerDirectorySignature(await vault.readEmployerDirectory());
 if(physicalRestoreSnapshot(await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true}))!==physical||employerDirectorySignature(await vault.readEmployerDirectory())!==directory)
  throw new Error('全件置換の確認中に明細または勤務先が変更されました。再確認してください。');
 return {physical,directory,count:records.length,bytes:records.reduce((sum,r)=>sum+r.pdfSize,0)};
}
/** 全件置換は事前承認した明細と勤務先を境界ごとに照合する。
 * 置換対象外の原本は全明細照合後も保全する。複数年度にまたがる処理は原子的ではない。 */
export async function replaceAllRecords(records:SavedPayrollRecord[],baseline:ReplacementRestoreBaseline,employers?:readonly EmployerEntry[],authorized:()=>boolean=()=>true):Promise<void> {
 const vault=await cloudVault();
 const old=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true}),directory=await vault.readEmployerDirectory();
 if(!authorized()||physicalRestoreSnapshot(old)!==baseline.physical||employerDirectorySignature(directory)!==baseline.directory)
  throw new Error('復元開始前に明細・勤務先または認証状態が変更されました。再検査してください。');
 const ids=new Set<number>(),byId=new Map(old.map(r=>[r.id,r]));
 let expected=old.slice(),expectedDirectory=baseline.directory;
 const checkState=async()=>{
  const current=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});
  if(!authorized()||physicalRestoreSnapshot(current)!==physicalRestoreSnapshot(expected)||employerDirectorySignature(await vault.readEmployerDirectory())!==expectedDirectory||!authorized())
   throw new Error('復元中に明細・勤務先または認証状態が変更されました。再検査してください。');
  return current;
 };
 const checkYear=(remote:readonly CloudRecord[],year:string)=>{
  if(!authorized()||physicalRestoreSnapshot(remote)!==physicalRestoreSnapshot(expected.filter(r=>String(fiscalYearOfTargetMonth(r.form.targetMonth))===year)))
   throw new Error('復元の年度書き込み直前に明細が変更されました。再検査してください。');
 };
 for(const record of records){assertValid(record,true);if(!Number.isSafeInteger(record.id)||record.id<=0||ids.has(record.id))throw new Error('復元元のIDが不正です。');ids.add(record.id);}
 if(records.length>MAX_RECORDS||records.reduce((sum,r)=>sum+r.pdf.size,0)>MAX_TOTAL_PDF_BYTES)throw new Error('復元データが容量上限を超えています。');
 // Verify all incoming hashes, including new IDs, before the first write.
 const hashes:Array<{targetMonth:string;fileHash:string}>=[];
 const normalized:SavedPayrollRecord[]=[];
 for(const record of records){
  const backupHash=await pdfSha256(record.pdf),prior=byId.get(record.id);
  hashes.push({targetMonth:record.form.targetMonth,fileHash:backupHash});
  if(prior&&await pdfSha256(await vault.original(prior))!==backupHash)throw new Error('同じ明細IDのPDF原本がバックアップと異なります。既存データは更新していません。');
  if(record.fileHash&&record.fileHash!==backupHash)throw new Error('バックアップ内PDFハッシュが不正です。');
  normalized.push({...record,fileHash:backupHash});
 }
 records=normalized;
 // An interrupted earlier restore may have detached originals. Never blindly
 // upload the same PDF again, even if its month was corrected.
 {
  const report=await vault.inspectDetachedOriginals();
  if(hashes.length&&(await vault.inspectDetachedUploadMatches(report,hashes)).length)throw new Error('復元対象と同じ未参照原本があります。設定で原本を確認・整理してから再検査してください。');
  if(JSON.stringify(await vault.inspectDetachedOriginals())!==JSON.stringify(report))throw new Error('復元対象の原本検査中に一覧が変更されました。再検査してください。');
 }
 const excluded=old.filter(r=>!ids.has(r.id));
 await vault.captureDeletionOriginals(excluded);
 await checkState();
 if(employers!==undefined){
  const merged=mergeEmployerDirectories(directory,employers);
  if(employerDirectorySignature(merged)!==expectedDirectory)await vault.writeEmployerDirectory(directory,merged);
  expectedDirectory=employerDirectorySignature(merged);
  await checkState();
 }
 for(const record of records){
  const prior=expected.find(r=>r.id===record.id);
  if(prior&&recordSignature(prior)===recordSignature(record))continue;
  await checkState();
  const matches=(remote:CloudRecord)=>!!prior&&physicalRestoreSnapshot([remote])===physicalRestoreSnapshot([prior]);
  await vault.save(record,undefined,matches,checkYear);
  const current=await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true}),actual=current.find(r=>r.id===record.id);
  if(!actual||recordSignature(actual)!==recordSignature(record)||prior&&(actual.originalId!==prior.originalId||actual.originalMonth!==prior.originalMonth))
   throw new Error('復元した明細・原本の照合に失敗しました。');
  if(await pdfSha256(await vault.original(actual))!==await pdfSha256(record.pdf))throw new Error('復元したPDF原本が一致しません。');
  expected=[...expected.filter(r=>r.id!==record.id),actual];
  await checkState();
 }
 for(const record of old){
  if(ids.has(record.id))continue;
  await checkState();
  await vault.remove(record.id,remote=>physicalRestoreSnapshot([remote])===physicalRestoreSnapshot([record]),checkYear);
  expected=expected.filter(r=>r.id!==record.id);
  await checkState();
 }
 const latest=await checkState();
 if(JSON.stringify(payrollSnapshot(latest))!==JSON.stringify(payrollSnapshot(records.map(toSummary))))throw new Error('復元後の照合に失敗しました。旧IndexedDBやバックアップは削除していません。');
 await checkState();
 // Keep excluded encrypted originals; explicit Settings cleanup is separate.
}
/** 移行用：一度も旧DBへ書かない。読取前に全件を原本ごと検証する。 */
export async function migrateFromLegacyIndexedDb(progress:(message:string)=>void):Promise<{found:number;migrated:number}> {
 if(!('indexedDB' in window))return {found:0,migrated:0};
 if('databases' in indexedDB){const list=await indexedDB.databases();if(!list.some(x=>x.name==='payroll-local-v1'))return {found:0,migrated:0};}
 const db=await new Promise<IDBDatabase>((resolve,reject)=>{
  const req=indexedDB.open('payroll-local-v1');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 let legacy:SavedPayrollRecord[];
 try{
  if(!db.objectStoreNames.contains('payroll-records'))return {found:0,migrated:0};
  legacy=await new Promise((resolve,reject)=>{
   const request=db.transaction('payroll-records','readonly').objectStore('payroll-records').getAll();
   request.onsuccess=()=>resolve(request.result as SavedPayrollRecord[]);request.onerror=()=>reject(request.error);
  });
 }finally{db.close();}
 const vault=await cloudVault();let migrated=0;
 for(const source of legacy){
  assertValid(source,true);
  const hash=await pdfSha256(source.pdf);
  if(source.fileHash&&source.fileHash!==hash)throw new Error('旧DBのPDFハッシュが一致しません。');
  const record={...source,fileHash:hash};
  const current=await vault.refresh();
  const sameId=current.find(x=>x.id===record.id);
  if(sameId){
   if(sameId.fileHash!==record.fileHash||recordSignature(sameId)!==recordSignature(record))throw new Error(`旧明細ID ${record.id} とクラウドの内容が異なります。手動調査が必要です。`);
   continue;
  }
  if(current.some(x=>(x.fileHash&&x.fileHash===record.fileHash)||payrollPeriodRelation(x,record)!=='different'))throw new Error(`旧明細ID ${record.id} はクラウドに同じ期間の明細があります。自動統合を中断しました。`);
  progress(`旧IndexedDBから暗号化移行中 ${migrated+1}/${legacy.length}件`);
  await vault.save(record);
  const after=await vault.refresh();const saved=after.find(x=>x.id===record.id);
  if(!saved||recordSignature(saved)!==recordSignature(record))throw new Error(`明細ID ${record.id} の移行後データが一致しません。`);
  const pdf=await vault.original(saved);
  const a=new Uint8Array(await record.pdf.arrayBuffer()),b=new Uint8Array(await pdf.arrayBuffer());
  if(a.length!==b.length||a.some((v,i)=>v!==b[i]))throw new Error(`明細ID ${record.id} の原本照合に失敗しました。`);
  migrated++;
 }
 progress(`旧IndexedDB ${legacy.length}件を照合。新規移行 ${migrated}件。旧データは残しています。`);
 return {found:legacy.length,migrated};
}

/** Read-only pre-deletion check: every old PDF and metadata must already exist in
 * OneDrive's encrypted vault. Never migrate or delete during this check. */
export async function verifyLegacyIndexedDbCloudBeforeDelete(expectedCount:number,progress?:(text:string)=>void):Promise<number>{
 if(!Number.isSafeInteger(expectedCount)||expectedCount<0)throw new Error('旧DBの確認件数が不正です。');
 const info=await inspectLegacyIndexedDb();
 if(!info.exists||info.count!==expectedCount)throw new Error('旧DBの件数が変更されました。削除を中断します。');
 const db=await new Promise<IDBDatabase>((resolve,reject)=>{
  const req=indexedDB.open('payroll-local-v1');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 let local:SavedPayrollRecord[];
 try{
  if(!db.objectStoreNames.contains('payroll-records'))throw new Error('旧DBの形式が想定と異なります。');
  local=await new Promise((resolve,reject)=>{
   const req=db.transaction('payroll-records','readonly').objectStore('payroll-records').getAll();
   req.onsuccess=()=>resolve(req.result as SavedPayrollRecord[]);req.onerror=()=>reject(req.error);
  });
 }finally{db.close();}
 if(local.length!==expectedCount)throw new Error('旧DBの件数が検査中に変わりました。削除を中断します。');
 progress?.('OneDriveの明細とPDF原本を照合しています…');
 const vault=await cloudVault(),remote=await vault.refresh({forceFresh:true}),snapshot=payrollSnapshot(remote);
 for(let i=0;i<local.length;i++){
  const record=local[i];assertValid(record,true);
  const saved=remote.find(r=>r.id===record.id);
  if(!saved||recordSignature(saved)!==recordSignature(record))
   throw new Error('旧DBにOneDriveと一致しない明細があります。削除を中断し、先に移行してください。');
  const original=await vault.original(saved);
  const [localHash,remoteHash]=await Promise.all([pdfSha256(record.pdf),pdfSha256(original)]);
  if(localHash!==remoteHash||(record.fileHash&&record.fileHash!==localHash))
   throw new Error('旧DBのPDF原本がOneDriveと一致しません。削除を中断します。');
  progress?.(`PDF原本を照合中 ${i+1}/${local.length}件`);
 }
 if(JSON.stringify(payrollSnapshot(await vault.refresh({forceFresh:true})))!==JSON.stringify(snapshot))
  throw new Error('照合中にOneDriveのデータが更新されました。削除を中断します。');
 return local.length;
}
/** 削除前に既知の旧DBだけを照合する。現行のMSAL/セッション領域は調べず、触れない。 */
export async function inspectLegacyIndexedDb():Promise<{exists:boolean;count:number}> {
 if(!('indexedDB' in window)||typeof indexedDB.databases!=='function')throw new Error('このブラウザでは旧DBの安全な列挙に対応していません。');
 const list=await indexedDB.databases();
 if(!list.some(item=>item.name==='payroll-local-v1'))return {exists:false,count:0};
 const db=await new Promise<IDBDatabase>((resolve,reject)=>{
  const req=indexedDB.open('payroll-local-v1');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 try{
  if(!db.objectStoreNames.contains('payroll-records'))throw new Error('旧DBの保存形式が想定と異なります。削除しません。');
  const count=await new Promise<number>((resolve,reject)=>{
   const req=db.transaction('payroll-records','readonly').objectStore('payroll-records').count();
   req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
  });
  return {exists:true,count};
 }finally{db.close();}
}
/** 現行OneDriveとは独立して、既知の旧IndexedDBだけを削除する。明細の移行・照合は行わない。 */
export async function deleteLegacyIndexedDb(expectedCount:number,progress?:(text:string)=>void):Promise<number>{
 if(!Number.isSafeInteger(expectedCount)||expectedCount<0)throw new Error('旧DBの削除対象件数が不正です。');
 const info=await inspectLegacyIndexedDb();
 if(!info.exists)return 0;
 if(info.count!==expectedCount)throw new Error('確認後に旧DBの件数が変わりました。削除を中断します。');
 progress?.('この端末の旧IndexedDBだけを削除しています…');
 await new Promise<void>((resolve,reject)=>{
  // Microsoft/MSAL・OneDrive・その他のIndexedDBには一切触れない。
  const req=indexedDB.deleteDatabase('payroll-local-v1');
  req.onsuccess=()=>resolve();
  req.onerror=()=>reject(req.error??new Error('旧DBの削除に失敗しました。'));
  req.onblocked=()=>progress?.('ほかのタブが旧DBを使用中です。旧画面を閉じると削除が進みます。');
 });
 return expectedCount;
}
