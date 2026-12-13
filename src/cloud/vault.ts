import {createSalt,deriveKey,encryptBytes,decryptBytes,encryptJson,decryptJson,envelopeSalt,parseEnvelope} from './crypto';
import {PayrollGraph,GraphError,GraphWriteRejectedError,isCollision,isTemporaryDisplayConfirmationError,type RemoteFile,type VerifiedFileVersion,type CloudFolderItem,type PayrollWriteState} from './graph';
import type {SavedPayrollRecord,SavedPayrollSummary} from '../storage/payrollStore';
import {hasVerifiedUploadPdfHash} from '../storage/uploadRecovery';
import {fiscalYearOfTargetMonth} from '../forecast/payrollCalendar';
import {payrollPeriodsConflict} from '../storage/payrollValidation';
import {isValidPayrollSemantics} from '../storage/payrollSemantics';
import {isValidPayrollZeroResolution} from '../storage/payrollZeroResolution';
import {validEmployerId} from '../storage/employerIdentity';
import {validateEmployerDirectory,employerDirectorySignature,employerAssignmentSignature,mergeEmployerDirectories,type EmployerEntry} from '../storage/employerDirectory';
import {clearNavigationSnapshot,invalidateNavigationSnapshot,mutationEpoch} from './snapshot';
import {MicrosoftAccountMismatchError,MicrosoftSignInRequiredError,MicrosoftTemporaryError} from './msalPolicy';
import type {DisplayCachePublisher} from './displayCache';
import {MAX_RECORDS,MAX_TOTAL_PDF_BYTES} from '../storage/storageLimits';
import {PayrollPartialSuccessError} from '../storage/operationError';
import type {PayrollSaveProgress,PayrollSavePhase} from '../ui/operationFeedback';

export interface CloudRecord extends SavedPayrollSummary {
  originalId: string;
  originalMonth: string;
}
/** Optional, encrypted lookup evidence; never a source of salary records or a
 * substitute for reading a matching original. Legacy clients may drop it. */
interface OriginalHint extends DetachedOriginal {generation:string;fileHash:string}
/** In-memory proof of the exact edit prepared under the write lock. Never persisted. */
export interface EditRecoveryPlan {previous:CloudRecord;expected:CloudRecord;deletions:CloudRecord[];generation:string|undefined}
export interface EditRecoveryResult {status:'saved'|'retry'|'conflict'|'unknown';record?:SavedPayrollSummary;directory:EmployerEntry[]}
export interface AnnualDocument { format:'payroll-annual-v1'; records:CloudRecord[]; deleted:number[]; originalHints?:OriginalHint[] }
interface Index {format:'payroll-index-v2'; years:string[]; employers?:EmployerEntry[]; originalTrashHistory?:OriginalTrashEvidence[]; generation?:string; rotation?:{id:string;startedAt:number}}
type IndexObservation={index:Index;file:VerifiedFileVersion};
type ApprovedDeletion={id:number;matches:(current:CloudRecord)=>boolean};
export interface OrphanAnnualYear {year:string;etag:string;records:number}
/** Exact old encrypted copy observed before a confirmed current-original trash.
 * The index is encrypted; no filename, payroll amount or PDF plaintext is stored. */
interface OriginalTrashEvidence {generation:string;month:string;uuid:string;id:string;etag:string;size:number}
const MAX_TRASH_EVIDENCE=5000;
function trashEvidenceKey(e:OriginalTrashEvidence):string{return JSON.stringify([e.generation,e.month,e.uuid,e.id,e.etag,e.size]);}
function validateTrashEvidence(value:unknown):OriginalTrashEvidence[]{
 if(!Array.isArray(value)||value.length>MAX_TRASH_EVIDENCE)throw new Error('原本整理履歴の形式または件数が不正です。');
 const seen=new Set<string>();
 for(const e of value){
  if(!e||typeof e!=='object'||typeof e.generation!=='string'||(e.generation!==''&&!/^[0-9a-f-]{36}$/i.test(e.generation))||
    typeof e.month!=='string'||!/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(e.month)||typeof e.uuid!=='string'||!/^[0-9a-f-]{36}$/i.test(e.uuid)||
    typeof e.id!=='string'||!e.id||e.id.length>1024||typeof e.etag!=='string'||!e.etag||e.etag.length>1024||!Number.isSafeInteger(e.size)||e.size<1||
    Object.keys(e).sort().join(',')!=='etag,generation,id,month,size,uuid')throw new Error('原本整理履歴が不正です。');
  const key=trashEvidenceKey(e);if(seen.has(key))throw new Error('原本整理履歴が重複しています。');seen.add(key);
 }
 return value;
}
interface OriginalInventoryEntry {id:string;month:string;uuid:string;path:string[];name:string;etag:string;size:number}
export interface DetachedOriginal {
  id:string;month:string;uuid:string;etag:string;size:number;
}
export interface DetachedUploadMatch {targetMonth:string;fileHash:string;original:DetachedOriginal}
export interface DetachedOriginalReport {
  generation:string;indexEtag:string;
  years:Array<{year:string;etag:string}>;
  originals:DetachedOriginal[];
}
const MAX_ORIGINAL_HINTS=512;
const originalHintIdentity=(generation:string,item:DetachedOriginal):string=>JSON.stringify([generation,item.month,item.uuid,item.id,item.etag,item.size]);
function validOriginalHint(value:unknown):value is OriginalHint {
 if(!value||typeof value!=='object')return false;
 const h=value as OriginalHint;
 return typeof h.generation==='string'&&(h.generation===''||/^[0-9a-f-]{36}$/i.test(h.generation))&&
  typeof h.month==='string'&&/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(h.month)&&typeof h.uuid==='string'&&/^[0-9a-f-]{36}$/i.test(h.uuid)&&
  typeof h.id==='string'&&h.id.length>0&&h.id.length<=1024&&typeof h.etag==='string'&&h.etag.length>0&&h.etag.length<=1024&&
  Number.isSafeInteger(h.size)&&h.size>0&&h.size<=100_000_000&&typeof h.fileHash==='string'&&/^[a-f0-9]{64}$/.test(h.fileHash)&&
  Object.keys(h).sort().join(',')==='etag,fileHash,generation,id,month,size,uuid';
}
// Bad or missing advisory evidence falls back to the existing authenticated
// scan, rather than making otherwise valid payroll records unreadable.
function originalHints(value:unknown):OriginalHint[]{
 return Array.isArray(value)&&value.length<=MAX_ORIGINAL_HINTS&&value.every(validOriginalHint)?value:[];
}
function mergeOriginalHints(...groups:readonly OriginalHint[][]):OriginalHint[]{
 const known=new Map<string,OriginalHint>(),conflicts=new Set<string>();
 for(const group of groups)for(const hint of group){
  const identity=originalHintIdentity(hint.generation,hint),prior=known.get(identity);
  if(prior&&prior.fileHash!==hint.fileHash)conflicts.add(identity);
  known.delete(identity);known.set(identity,hint);
 }
 return [...known].filter(([identity])=>!conflicts.has(identity)).map(([,hint])=>hint).slice(-MAX_ORIGINAL_HINTS);
}
function originalHint(generation:string,month:string,uuid:string,fileHash:string,file:VerifiedFileVersion|void):OriginalHint|undefined{
 if(!file)return undefined;
 const hint={generation,month,uuid,fileHash,id:file.id,etag:file.etag,size:file.size};
 return validOriginalHint(hint)?hint:undefined;
}
const emptyDoc=():AnnualDocument=>({format:'payroll-annual-v1',records:[],deleted:[]});
const emptyIndex=():Index=>({format:'payroll-index-v2',years:[]});
const copy=<T>(v:T):T=>structuredClone(v);
const same=(a:unknown,b:unknown):boolean=>JSON.stringify(a)===JSON.stringify(b);
/** Canonical JSON comparison for authenticated readback. Optional undefined fields
 * are omitted exactly as in the encrypted JSON serialization. Arrays retain order. */
function canonicalJson(value:unknown):string {
 return JSON.stringify(value,(_key,v:unknown)=>{
  if(v&&typeof v==='object'&&!Array.isArray(v))return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0));
  return v;
 });
}
function annualReadbackSignature(doc:AnnualDocument):string {
 return canonicalJson({format:doc.format,records:[...doc.records].sort((a,b)=>a.id-b.id),deleted:[...doc.deleted].sort((a,b)=>a-b),...(doc.originalHints!==undefined?{originalHints:doc.originalHints}:{})});
}
const MAX_INDEX=1_000_000,MAX_YEAR=30_000_000,MAX_ORIGINAL=100_000_000;
const shardYear=(r:{form:Record<string,string>}):string=>{
 const m=/^(19|20|21)\d{2}-\d{2}$/.exec(r.form.targetMonth??'');
 if(!m)throw new Error('対象年月が不正なため年度ファイルを選択できません。');
 const fiscal=fiscalYearOfTargetMonth(r.form.targetMonth);
 if(fiscal===null)throw new Error('給与の年度が不正です。');
 return String(fiscal);
};
const validatePaymentDate=(r:{form:Record<string,string>}):void=>{
 const v=r.form.paymentDate??'';
 if(!/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(v))throw new Error('支給日が不正です。');
 return;
};
const idOkay=(id:number):boolean=>Number.isSafeInteger(id)&&id>0;
export function validateDoc(value:AnnualDocument,expectedYear?:string):AnnualDocument {
 if(!value||value.format!=='payroll-annual-v1'||!Array.isArray(value.records)||!Array.isArray(value.deleted)||value.records.length>10000||value.deleted.length>20000)throw new Error('年別明細の形式が不正です。');
 const ids=new Set<number>();
 for(const rec of value.records) {
  if(!rec||!idOkay(rec.id)||ids.has(rec.id)||!rec.form||typeof rec.form!=='object'||typeof rec.originalId!=='string'||!/^[\da-f-]{36}$/i.test(rec.originalId)||!/^\d{4}-\d{2}$/.test(rec.originalMonth)||!Number.isSafeInteger(rec.pdfSize)||rec.pdfSize<1||typeof rec.fileName!=='string')throw new Error('年別明細のレコードが不正です。');
  if(Array.isArray(rec.form)||Object.values(rec.form).some(v=>typeof v!=='string'))throw new Error('保存済み明細の入力形式が不正です。');
  const actualYear=shardYear(rec);
  if(expectedYear!==undefined&&actualYear!==expectedYear)throw new Error('年別明細の対象年度と保存先が一致しません。');
  const payment=rec.form.paymentDate;
  const date=new Date(`${payment}T00:00:00.000Z`);
  if(!/^(19|20|21)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(payment??'')||!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==payment||
     !['main','side'].includes(rec.form.job)||!['salary','bonus'].includes(rec.form.kind)||
     !/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(rec.originalMonth))throw new Error('保存済み明細の日付または区分が不正です。');
  // Legacy optional fields may be absent or blank; present amounts must be safe numbers.
  for(const name of ['gross','net','taxable','nonTaxable','transportation','reimbursedExpenses','incomeTax','residentTax','healthInsurance','careInsurance','childcareSupport','pension','employmentInsurance','otherDeductions','yearEndAdjustment','bonusBase','performanceBonus','workDays']){
   const raw=rec.form[name];if(raw===undefined||!raw.trim())continue;
   const n=Number(raw);
   if(!Number.isFinite(n)||(name==='workDays'?n<0||!Number.isSafeInteger(Math.ceil(n)):!Number.isSafeInteger(n))||
      (['gross','net','taxable','nonTaxable','transportation','reimbursedExpenses','bonusBase','performanceBonus'].includes(name)&&n<0))throw new Error('保存済み明細の金額または日数が不正です。');
  }
  if(!validEmployerId(rec.employerId))throw new Error('保存済み明細の勤務先IDが不正です。');
   if(rec.semantics!==undefined&&!isValidPayrollSemantics(rec.semantics))throw new Error('保存済み明細の解析意味情報が不正です。');
  if(rec.zeroResolution!==undefined&&!isValidPayrollZeroResolution(rec.zeroResolution,rec.form))
   throw new Error('保存済み明細の0円確認情報が不正です。');
  ids.add(rec.id);
 }
 for(const id of value.deleted)if(!idOkay(id))throw new Error('削除履歴が不正です。');
 return value;
}
function validateIndex(value:Index):Index {
 if((value as {format?:string}|null)?.format==='payroll-index-v1')throw new Error('旧形式の保管庫です。直接参照へ切り替え済みの保管庫を使用してください。');
 if(!value||value.format!=='payroll-index-v2'||!Array.isArray(value.years)||value.years.length>300||!value.years.every(v=>typeof v==='string'&&/^(19|20|21)\d{2}$/.test(v)))throw new Error('Payroll索引の形式が不正です。');
 // The cutover release wrote an empty legacy field. Accept it, but never write it again.
 // Ignore retired advisory information from pre-release clients. No migration write.
 const {incomeYears,displayYearProof: _retiredProof,...normalized}=value as Index&{incomeYears?:unknown;displayYearProof?:unknown};
 if(incomeYears!==undefined&&(!Array.isArray(incomeYears)||incomeYears.length!==0))throw new Error('Payroll索引の形式が不正です。');
 value=normalized;
 if(value.generation!==undefined&&!/^[0-9a-f-]{36}$/i.test(value.generation))throw new Error('保存世代が不正です。');
 if(value.rotation!==undefined&&(!/^[0-9a-f-]{36}$/i.test(value.rotation?.id??'')||!Number.isFinite(value.rotation?.startedAt)))throw new Error('保管庫の変更処理情報が不正です。');
 if(value.employers!==undefined)validateEmployerDirectory(value.employers);
 if(value.originalTrashHistory!==undefined)validateTrashEvidence(value.originalTrashHistory);
 return value;
}

/** 安定IDに基づく3方向マージ。独立した編集は統合し、同じ値の競合は警告して保存を止める。 */
export function mergeAnnual(base:AnnualDocument,local:AnnualDocument,remote:AnnualDocument):AnnualDocument {
 const bm=new Map(base.records.map(r=>[r.id,r]));
 const lm=new Map(local.records.map(r=>[r.id,r]));
 const rm=new Map(remote.records.map(r=>[r.id,r]));
 const bdel=new Set(base.deleted),ldel=new Set(local.deleted),rdel=new Set(remote.deleted);
 const result:CloudRecord[]=[],deleted=new Set<number>([...ldel,...rdel]);
 const missing=Symbol('missing');
 const choose=(id:number,path:string,b:unknown,l:unknown,r:unknown):unknown=>{
  if(same(l,b))return r;
  if(same(r,b)||same(l,r))return l;
  if(l===missing||r===missing)throw new Error(`明細ID ${id} に削除と編集の競合があります。最新データを確認してください。`);
  if(b!==missing&&l&&r&&b&&typeof l==='object'&&typeof r==='object'&&typeof b==='object'&&!Array.isArray(l)&&!Array.isArray(r)&&!Array.isArray(b)) {
   const out:Record<string,unknown>={};const bo=b as Record<string,unknown>,lo=l as Record<string,unknown>,ro=r as Record<string,unknown>;
   for(const key of new Set([...Object.keys(bo),...Object.keys(lo),...Object.keys(ro)])) {
    const own=(obj:Record<string,unknown>)=>Object.hasOwn(obj,key)?obj[key]:missing;
    const v=choose(id,`${path}.${key}`,own(bo),own(lo),own(ro));
    if(v!==missing)out[key]=v;
   }
   return out;
  }
  throw new Error(`明細ID ${id} の「${path}」が別端末でも編集されました。変更内容は上書きせず、再読込してください。`);
 };
 for(const id of new Set([...bm.keys(),...lm.keys(),...rm.keys(),...bdel,...ldel,...rdel])) {
  const b=bdel.has(id)?missing:bm.get(id)??missing;
  const l=ldel.has(id)?missing:lm.get(id)??missing;
  const r=rdel.has(id)?missing:rm.get(id)??missing;
  const selected=choose(id,'record',b,l,r);
  if(selected===missing){deleted.add(id);continue;}
  deleted.delete(id);
  result.push(selected as CloudRecord);
 }
 const hints=mergeOriginalHints(originalHints(remote.originalHints),originalHints(local.originalHints));
 return validateDoc({format:'payroll-annual-v1',records:result,deleted:[...deleted],...(hints.length?{originalHints:hints}:{})});
}

/** 本当に0バイトの索引だけを対話的に退避するための専用エラー。 */
export class EmptyPayrollIndexError extends Error {
 constructor(){super('OneDriveのPayroll索引は0バイトです。初回作成が中断された可能性があります。');}
}

export class InterruptedRotationError extends Error {
 constructor(){super('別のタブで保管庫のパスフレーズ変更が進行中か、中断されています。変更中のタブを確認してください。');}
}

export class RememberedKeyMismatchError extends Error {
 constructor(message='記憶した暗号鍵が現在の保管庫と一致しません。'){super(message);this.name='RememberedKeyMismatchError';}
}

export class VaultIndexReadError extends Error {constructor(message:string,cause:unknown){super(message,{cause});this.name='VaultIndexReadError';}}
export class PayrollVault {
 private key:CryptoKey|null=null;
 private salt='';
 private index=emptyIndex();
 private verifiedIndex:{key:CryptoKey;salt:string;file:VerifiedFileVersion;index:Index}|null=null;
 private shards=new Map<string,AnnualDocument>();
 // Display-only coverage: never install partial documents in the authoritative
 // inventory used by records(), writes, backup, migration and Finance export.
 private displayYears?:{key:CryptoKey;salt:string;epoch:string;scope:string;index:Index;docs:Map<string,AnnualDocument>;versions:Map<string,VerifiedFileVersion>;cacheDerived?:Set<string>};
 private displayRequest=0;
 private captureCache?: (salt:string,generation:string|null)=>Promise<DisplayCachePublisher|undefined>;
 /** Attached only by the authenticated browser session. Tests/other vaults remain live-only. */
 setDisplayCacheCapture(capture:(salt:string,generation:string|null)=>Promise<DisplayCachePublisher|undefined>):void {this.captureCache=capture;}
 private async cachePublisher():Promise<DisplayCachePublisher|undefined>{
  try{return await this.captureCache?.(this.salt,this.index.generation??null);}catch{return undefined;}
 }
 /** A single authenticated folder inventory can confirm several static annual versions.
  * Missing or contradictory entries must not be interpreted as empty years. */
 private async readDisplayVersionInventory(index:Index):Promise<Map<string,VerifiedFileVersion>|undefined>{
  if(typeof this.graph.listFolder!=='function')return;
  const entries=await this.graph.listFolder(this.pathFor(index,'statements'),false,'display');
  if(!entries)return;
  const versions=new Map<string,VerifiedFileVersion>();
  for(const entry of entries){
   if(!/^\d{4}\.enc$/.test(entry.name))continue;
   if(entry.folder||!entry.id||!entry.etag||!Number.isSafeInteger(entry.size)||entry.size<1||versions.has(entry.name))throw new Error('年度メタデータが不正です。');
   versions.set(entry.name,entry);
  }
  return versions;
 }
 private async publishDisplayObservation(publisher:DisplayCachePublisher|undefined,observation:IndexObservation,docs:ReadonlyMap<string,AnnualDocument>,versions:ReadonlyMap<string,VerifiedFileVersion>,current:()=>boolean,confirmedWrite=false,strictDisplay=false,closingInventory?:Map<string,VerifiedFileVersion>):Promise<Array<{year:string;document:AnnualDocument;version:VerifiedFileVersion}>>{
  if(!publisher||!current())return [];
  try{
   const annual=[...docs].map(([year,document])=>({year,document,version:versions.get(year)!}));
   // Missing proof is not a cacheable empty year. Keep the previous observation.
   if(annual.some(item=>!item.version)||observation.index.rotation){if(strictDisplay)throw new Error('年度明細の版情報が不正です。');return [];}
   if(!confirmedWrite){
    // The existing online display path has no closing inventory check. Before
    // persisting, revalidate each observed version and the root; retain older
    // coverage only if its version is still live. Never feed these documents
    // back into the authoritative inventory. Release only after closing proof.
    const matches=(a:VerifiedFileVersion|null,b:VerifiedFileVersion)=>!!a&&a.id===b.id&&a.etag===b.etag&&a.size===b.size&&Number.isSafeInteger(a.size)&&a.size!>0;
    const path=this.pathFor(observation.index,'statements');
    const older=publisher.previous?.annual.filter(item=>observation.index.years.includes(item.year)&&!docs.has(item.year))??[];
    const candidates=[...annual,...older];
    let cursor=0,consistent=true;
    const closingErrors:unknown[]=[];
    const retained:typeof annual=[];
    const closing=closingInventory??(candidates.length>=3?await this.readDisplayVersionInventory(observation.index):undefined);
    await Promise.all(Array.from({length:Math.min(4,candidates.length)},async()=>{
     while(consistent&&!closingErrors.length&&current()&&cursor<candidates.length){
      const pos=cursor++,item=candidates[pos];
      try{
       const version=closing?closing.get(`${item.year}.enc`)??null:await this.graph.metadata(path,`${item.year}.enc`,true);
       if(!matches(version,item.version)){if(pos<annual.length)consistent=false;continue;}
       if(pos>=annual.length)retained.push(item);
      }catch(error){closingErrors.push(error);}
     }
    }));
    // Parallel replies may disagree. Never let a temporary failure mask a
    // confirmed mismatch or an access/identity error from another request.
    const revoked=closingErrors.find(error=>error instanceof MicrosoftAccountMismatchError||error instanceof GraphError&&error.status===403);
    if(revoked)throw revoked;
    const authFailure=closingErrors.find(error=>error instanceof MicrosoftSignInRequiredError||error instanceof MicrosoftTemporaryError||error instanceof GraphError&&error.status===401);
    if(authFailure)throw authFailure;
    if(!consistent||!current())throw new Error('年度明細が読み込み中に変更されました。最新データを確認してください。');
    const hardFailure=closingErrors.findIndex(error=>!isTemporaryDisplayConfirmationError(error));
    if(hardFailure>=0)throw closingErrors[hardFailure];
    if(closingErrors.length)throw closingErrors[0];
    if(!matches(await this.graph.metadata(['payroll'],'index.enc'),observation.file)||!current())throw new Error('索引が読み込み中に変更されました。最新データを確認してください。');
    annual.push(...retained.sort((a,b)=>a.year.localeCompare(b.year)));
   }
   try{await publisher.publish({confirmedAt:Date.now(),indexVersion:observation.file,years:[...observation.index.years],directory:validateEmployerDirectory(observation.index.employers??[]),annual},current);}catch{/* Local storage failure cannot change a successful cloud result. */}
   return annual;
  }catch(error){if(strictDisplay)throw error;return [];/* Confirmed cloud writes are independent of cache failure. */}
 }
 // Read-only year-end directory, owned by this unlocked SPA vault only.
 private peopleDisplay?:{key:CryptoKey;salt:string;scope:string;epoch:string;path:string[];data:unknown};
 // Verified ciphertext identity. Only after a full decrypt+schema validation can the
 // corresponding annual document be reused behind a fresh Graph metadata check.
 private shardVersions=new Map<string,{id:string;etag:string;size?:number}>();
 private shardKey:CryptoKey|null=null;
 private shardSalt='';
 private shardGeneration:string|undefined;
 // One-use evidence of authenticated, byte-identical selected Blob; no retained ciphertext.
 // Only this exact scan result can carry freshly authenticated lookup hints into
 // the same locked save. No bytes, persistent browser cache, or extra write.
 private detachedInspectionHints=new WeakMap<readonly DetachedUploadMatch[],{key:CryptoKey;salt:string;generation:string;indexEtag:string;hints:OriginalHint[];inventory:DetachedOriginalReport;noOriginalReads:boolean}>();
 private lockedDetachedInventories=new WeakSet<DetachedOriginalReport>();
 private detachedProofs=new WeakMap<DetachedUploadMatch,{key:CryptoKey;salt:string;generation:string;indexEtag:string;original:DetachedOriginal;hash:string;selected:Blob;knownVersion:boolean}>();
 // Digest-only legacy evidence, revalidated against live original metadata.
 private legacyDigests=new Map<string,{key:CryptoKey;salt:string;generation:string;file:VerifiedFileVersion;pdfSize:number;digest:string}>();
 private pdfDrafts=new WeakMap<Blob,{id:string;month:string;encrypted:string}>();
 // The verified index from unlock may be consumed once by an initial display read.
 // Mutations and later refreshes always revalidate the remote index.
 private firstDashboardIndexUntil=0;
 private firstReadEpoch='';
 private rotationId:string|null=null;
 private snapshotScope='';
 setNavigationScope(scope:string):void {if(this.snapshotScope&&scope!==this.snapshotScope)this.lock();this.snapshotScope=scope;}
 private storagePath(segment:string,...rest:string[]):string[]{return this.pathFor(this.index,segment,...rest);}
 private pathFor(index:Index,segment:string,...rest:string[]):string[]{return index.generation?['payroll','versions',index.generation,segment,...rest]:['payroll',segment,...rest];}
 private ensureRotationAllowed(index:Index):void{if(index.rotation?.id && index.rotation.id!==this.rotationId)throw new InterruptedRotationError();}
 constructor(readonly graph:PayrollGraph){}
 isUnlocked():boolean{return this.key!==null;}
 lock():void{this.displayYears=undefined;this.peopleDisplay=undefined;this.displayRequest++;this.legacyDigests.clear();this.detachedProofs=new WeakMap();this.detachedInspectionHints=new WeakMap();this.lockedDetachedInventories=new WeakSet();this.verifiedIndex=null;this.key=null;this.salt='';this.index=emptyIndex();this.shards.clear();this.shardVersions.clear();this.shardKey=null;this.shardSalt='';this.shardGeneration=undefined;this.firstDashboardIndexUntil=0;this.rotationId=null;clearNavigationSnapshot();}
 private unlocked():CryptoKey{if(!this.key)throw new Error('OneDriveの給与保管庫を解除してください。');return this.key;}
 async unlock(passphrase:string, createIfMissing=false):Promise<boolean> {
  this.displayYears=undefined;this.peopleDisplay=undefined;this.displayRequest++;
  const initialEpoch=this.snapshotScope?mutationEpoch():'';
  const derive=(salt:string):Promise<CryptoKey>=>deriveKey(passphrase,salt);
  let file:RemoteFile|null;
  try {file=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);}
  catch(error){throw new VaultIndexReadError('暗号索引 index.enc の初回取得に失敗しました（Graph API/配信応答）。OneDriveは変更していません。',error);}
  if (!file) {
   if(!createIfMissing)return false;
   return this.graph.withWriteLock(async()=>{
   if(await this.graph.read(['payroll'],'index.enc',MAX_INDEX))throw new Error('別の端末で保管庫が作成されました。読み直してください。');
   const salt=createSalt(),key=await derive(salt);
   try{await this.graph.write(['payroll'],'index.enc',await encryptJson('index',emptyIndex(),key,salt),null,MAX_INDEX);}
   catch(e){if(!isCollision(e))throw e;throw new Error('別の端末で保管庫が作成されました。読み直してください。');}
   const verify=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
   if(!verify)throw new Error('暗号化索引を読み戻せません。');
   const decoded=validateIndex(await decryptJson<Index>('index',verify.text,key));
   this.shards.clear();this.shardVersions.clear();this.shardKey=null;
   this.legacyDigests.clear();this.key=key;this.salt=salt;this.index=decoded;this.verifiedIndex={key,salt,file:verify,index:copy(decoded)};this.firstReadEpoch=initialEpoch;this.firstDashboardIndexUntil=Date.now()+15_000;return true;
   });
  }
  if (file.size === 0 && file.text.length === 0) throw new EmptyPayrollIndexError();
  let salt: string;
  try { salt=envelopeSalt(file.text); }
  catch (e) {
    const reason=e instanceof Error?e.message:String(e);
    throw new Error(`OneDriveの payroll/index.enc が存在しますが暗号索引として読めません。${reason} 既存ファイルを削除・上書きしていません。`);
  }
  const key=await derive(salt);
  const index=validateIndex(await decryptJson<Index>('index',file.text,key));
  this.ensureRotationAllowed(index);
  this.shards.clear();this.shardVersions.clear();this.shardKey=null;
  this.legacyDigests.clear();this.key=key;this.salt=salt;this.index=index;this.verifiedIndex={key,salt,file,index:copy(index)};this.firstReadEpoch=initialEpoch;this.firstDashboardIndexUntil=Date.now()+15_000;
  // 起動時は索引の検証だけにする。全年度の取得と収入ファイル再保存は画面表示/更新時のみ。
  return true;
 }
 /** ページ移動後、SharedWorkerのメモリにある非抽出CryptoKeyで再開する。
  * 認証済みOneDriveの現在の索引を必ず復号して、アカウント/鍵の取り違えを拒否する。 */
 async unlockWithKey(key:CryptoKey,salt:string):Promise<void> {
  this.displayYears=undefined;this.peopleDisplay=undefined;this.displayRequest++;
  const initialEpoch=this.snapshotScope?mutationEpoch():'';
  let file:RemoteFile|null;
  try {file=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);}
  catch(error){throw new VaultIndexReadError('暗号索引 index.enc の取得に失敗しました（Graph API/配信応答）。OneDriveは変更していません。',error);}
  if(!file)throw new Error('Payrollの暗号索引が見つかりません。OneDriveは変更していません。');
  // A salt change can also be caused by a damaged remote index. It is not proof
  // that the saved browser key is stale; never revoke it from this read path.
  if(envelopeSalt(file.text)!==salt)throw new RememberedKeyMismatchError(
   'OneDrive索引のソルトと記憶鍵が一致しません。保管庫の鍵変更・接続先・索引破損を確認してください。記憶鍵は削除していません。');
  let decoded:Index;
  try{decoded=await decryptJson<Index>('index',file.text,key);}
  catch(error){
   // AES-GCM authentication failure cannot distinguish a wrong key from
   // corrupt ciphertext. Keep the locally remembered key for recovery.
   throw new Error('OneDriveの暗号索引を検証できません。鍵の不一致か索引破損の可能性があります。記憶鍵は削除していません。',{cause:error});
  }
  const index=validateIndex(decoded);
  this.ensureRotationAllowed(index);
  this.shards.clear();this.shardVersions.clear();this.shardKey=null;
  this.legacyDigests.clear();this.key=key;this.salt=salt;this.index=index;this.verifiedIndex={key,salt,file,index:copy(index)};this.firstReadEpoch=initialEpoch;this.firstDashboardIndexUntil=Date.now()+15_000;
 }
 /** パスフレーズの代わりに安全なメモリ連携へ渡す。鍵はextractable:false。 */
 sessionKey():{key:CryptoKey;salt:string} {
  return {key:this.unlocked(),salt:this.salt};
 }
 /** The generation is metadata of the freshly verified remote index. */
 rememberedKeyGeneration():string|null {this.unlocked();return this.index.generation??null;}
 async yearEndAccess(initialDisplay=false):Promise<{path:string[];key:CryptoKey;salt:string;graph:PayrollGraph}> {
  const {index}=(initialDisplay?this.takeInitialReadIndex():null)??await this.readIndex();
  if(index.rotation)throw new Error('暗号鍵の変更中は年末調整の操作を中断してください。');
  return {path:this.pathFor(index,'year-end-assist'),key:this.unlocked(),salt:this.salt,graph:this.graph};
 }
 /** Read-only access hint; callers must validate live root before consuming any result. */
 previewYearEndAccess():{path:string[];key:CryptoKey;salt:string;graph:PayrollGraph}|null {
  return this.currentDisplayYears()?{path:this.pathFor(this.index,'year-end-assist'),key:this.unlocked(),salt:this.salt,graph:this.graph}:null;
 }
 /** A directory already read in this SPA can be displayed without another
  * root/profile read. Detail and mutation callers still verify live data. */
 async previewPeopleNavigation():Promise<unknown>{
  const value=this.peopleDisplay;
  if(!value)return null;
  if(!this.key||this.index.rotation||value.key!==this.key||value.salt!==this.salt||value.scope!==this.snapshotScope||
     value.epoch!==mutationEpoch()||!same(value.path,this.pathFor(this.index,'year-end-assist'))){
   this.peopleDisplay=undefined;return null;
  }
  return copy(value.data);
 }
 /** Display-only record and directory from authenticated SPA memory.
  * No network or write authorization is implied by this result. */
 previewRecordNavigation(id:number):{record:CloudRecord;directory:EmployerEntry[]}|null {
  const display=this.currentDisplayYears();
  if(display){const record=this.recordsFromDocuments(display.docs,id)[0];if(record)return {record,directory:validateEmployerDirectory(display.index.employers??[])};}
  return null;
 }
 /** Read-only reference from authenticated in-memory documents. */
 pdfDisplayRecord(id:number):CloudRecord|undefined {
  if(!this.key||this.index.rotation)return undefined;
  const display=this.currentDisplayYears();
  const displayed=display&&this.recordsFromDocuments(display.docs,id)[0];
  if(displayed)return displayed;
  const available=this.shardKey===this.key&&this.shardSalt===this.salt&&this.shardGeneration===this.index.generation;
  return available?this.records(id)[0]:undefined;
 }
 /** Only complete current display coverage can propose an upload baseline.
  * The locked strict inventory still revalidates all relevant records. */
 previewUploadBaseline():CloudRecord[]|null {
  const display=this.currentDisplayYears();
  return display&&display.index.years.every(year=>display.docs.has(year))?this.recordsFromDocuments(display.docs):null;
 }
 /** A display-only snapshot, including already available years during a wider read.
  * The closure uses the existing generation/identity checks and the exact display object. */
 captureUploadDisplay():{records:CloudRecord[];complete:boolean;current:()=>boolean}|null {
  const display=this.currentDisplayYears();
  return display?{records:this.recordsFromDocuments(display.docs),complete:display.index.years.every(year=>display.docs.has(year)),current:()=>this.currentDisplayYears()===display}:null;
 }
 /** Publish only a complete, authenticated directory for the current vault. */
 async rememberPeopleNavigation(path:string[],data:unknown,epoch:string,key:CryptoKey,salt:string):Promise<void>{
  if(!this.key||this.key!==key||this.salt!==salt||!this.snapshotScope||this.index.rotation||epoch!==mutationEpoch()||!same(path,this.pathFor(this.index,'year-end-assist')))return;
  this.peopleDisplay={key:this.key,salt:this.salt,scope:this.snapshotScope,epoch,path:[...path],data:copy(data)};
 }
 /** Strict inventory: unknown files abort rotation rather than silently losing data. */
 private async listYearEndFiles(index:Index):Promise<Array<{kind:'assist-index'|'assist-profile'|'assist-year'|'assist-original';path:string[];name:string;etag:string;size:number;relative:string[]}>> {
  const base=this.pathFor(index,'year-end-assist');
  const root=await this.graph.listFolder(base);if(!root)return [];
  const id=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const result:Array<{kind:'assist-index'|'assist-profile'|'assist-year'|'assist-original';path:string[];name:string;etag:string;size:number;relative:string[]}>=[];
  const visit=async(parts:string[],relative:string[]):Promise<void>=>{
   if(relative.length>3)throw new Error('年末調整フォルダーの階層が不正です。');
   const children=await this.graph.listFolder(parts);if(!children)throw new Error('年末調整フォルダーが読み取れません。');
   for(const child of children){
    if(child.folder){
     const next=[...relative,child.name];
     const okay=(relative.length===0&&child.name==='persons')||
      (relative.length===1&&relative[0]==='persons'&&id.test(child.name))||
      (relative.length===2&&relative[0]==='persons'&&id.test(relative[1])&&['years','originals'].includes(child.name));
     if(!okay)throw new Error('年末調整保存先に未知のフォルダーがあります。鍵変更を中止します。');
     await visit([...parts,child.name],next);
    }else{
     const key=relative.join('/');let kind:typeof result[number]['kind'];
     if(!key&&child.name==='index.enc')kind='assist-index';
     else if(/^persons\/[0-9a-f-]{36}$/i.test(key)&&child.name==='profile.enc')kind='assist-profile';
     else if(/^persons\/[0-9a-f-]{36}\/years$/i.test(key)&&id.test(child.name.slice(0,-4))&&child.name.endsWith('.enc'))kind='assist-year';
     else if(/^persons\/[0-9a-f-]{36}\/originals$/i.test(key)&&id.test(child.name.slice(0,-4))&&child.name.endsWith('.enc'))kind='assist-original';
     else throw new Error('年末調整保存先に未知の暗号ファイルがあります。鍵変更を中止します。');
     if(child.size<1||!child.etag)throw new Error('年末調整の暗号ファイルが不正です。');
     result.push({kind,path:parts,name:child.name,etag:child.etag,size:child.size,relative});
     if(result.length>5000)throw new Error('年末調整ファイルが上限を超えました。');
    }
   }
  };
  await visit(base,[]);
  if(result.length>0&&!result.some(x=>x.kind==='assist-index'))throw new Error('年末調整索引が未登録です。復旧が必要です。');
  return result.sort((a,b)=>[...a.relative,a.name].join('/').localeCompare([...b.relative,b.name].join('/')));
 }
 /** Single-use observation from a live unlock, not a navigation snapshot.
  * A fresh read or a local mutation invalidates the startup observation.
  * Never requested by mutation or explicit refresh paths. */
 private takeInitialReadIndex():{index:Index;file:VerifiedFileVersion}|null {
  const until=this.firstDashboardIndexUntil;this.firstDashboardIndexUntil=0;
  const prior=this.verifiedIndex;
  if(!prior||Date.now()>=until||prior.key!==this.unlocked()||prior.salt!==this.salt||
     (this.snapshotScope&&this.firstReadEpoch!==mutationEpoch()))return null;
  this.ensureRotationAllowed(prior.index);
  return {index:copy(prior.index),file:{...prior.file}};
 }
 private async readIndex():Promise<{index:Index;file:VerifiedFileVersion}> {
  this.firstDashboardIndexUntil=0;
  const key=this.unlocked(),salt=this.salt,prior=this.verifiedIndex;
  let file:RemoteFile|null|undefined;
  try {
   file=prior&&prior.key===key&&prior.salt===salt&&typeof this.graph.readIfChanged==='function'
    ?await this.graph.readIfChanged(['payroll'],'index.enc',MAX_INDEX,prior.file)
    :await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
  }
  catch(error){throw new VaultIndexReadError('暗号索引 index.enc の再取得に失敗しました（Graph API/配信応答）。OneDriveは変更していません。',error);}
  if(this.unlocked()!==key||this.salt!==salt)throw new Error('保管庫の鍵が変更されました。再読み込みしてください。');
  let index:Index,version:VerifiedFileVersion;
  if(file===undefined&&prior&&prior.key===key&&prior.salt===salt){version=prior.file;index=copy(prior.index);}
  else{
   if(!file)throw new Error('OneDrive保管庫の索引が別のものに変わりました。');
   if(envelopeSalt(file.text)!==salt)throw new RememberedKeyMismatchError('OneDrive保管庫の索引が別のものに変わりました。');
   index=validateIndex(await decryptJson<Index>('index',file.text,key));
   version={id:file.id,etag:file.etag,size:file.size};
  }
  if(this.unlocked()!==key||this.salt!==salt)throw new Error('保管庫の鍵が変更されました。再読み込みしてください。');
  this.ensureRotationAllowed(index);
  if(index.generation!==this.index.generation)throw new RememberedKeyMismatchError('保管庫の保存世代が変更されました。再読み込みしてください。');
  if(index.format!==this.index.format)throw new Error('保管庫の連携形式が変更されました。再読み込みしてください。');
  this.verifiedIndex={key,salt,file:{...version},index:copy(index)};
  return {index,file:{...version}};
 }
 /** Authoritative completion boundary.
  * Full live inventory plus a closing root check; no derived-file access. */
 private async confirmAuthoritativeWrite(check:(records:CloudRecord[])=>void,receiptRoot?:IndexObservation,onConfirmed?:(records:CloudRecord[],epoch:string)=>void):Promise<CloudRecord[]>{
  const key=this.unlocked(),salt=this.salt,scope=this.snapshotScope;
  const epoch=mutationEpoch();
  const publish=this.captureCache?await this.cachePublisher():undefined;
  let observed:{index:Index;file:VerifiedFileVersion}|undefined;
  const records=await this.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,rememberNavigation:false,onVerifiedIndex:value=>{observed=value;}},receiptRoot);
  const docs=this.shards,versions=this.shardVersions;
  const latest=await this.readIndex();
  if(!observed||!same(latest,observed)||this.unlocked()!==key||this.salt!==salt||docs!==this.shards||versions!==this.shardVersions)
   throw new Error('保存後に保管庫が変更されました。最新データを確認してください。');
  check(records);
  await this.graph.markUploadCheckpoint?.();
  if(this.key!==key||this.salt!==salt||scope!==this.snapshotScope)throw new Error('保存後に保管庫が変更されました。最新データを確認してください。');
  // Publish into separate display coverage and, if opted in, its encrypted
  // observation. A pending display load must not replace the confirmed result.
  const current=this.snapshotScope===scope&&this.key===key&&this.salt===salt&&epoch===mutationEpoch()&&docs===this.shards&&versions===this.shardVersions&&same(this.index,latest.index)&&!latest.index.rotation;
  if(current&&scope){
   this.displayRequest++;
   this.displayYears={key,salt,scope,epoch,index:copy(latest.index),docs:copy(docs),versions:copy(versions)};
   clearNavigationSnapshot();
  }
  if(current)onConfirmed?.(records,epoch);
  if(current&&scope&&publish){
   const view=this.displayYears;
   await this.publishDisplayObservation(publish,latest,docs,versions,()=>this.currentDisplayYears()===view&&view!==undefined&&docs===this.shards&&versions===this.shardVersions,true);
  }
  return records;
 }
 /** Directory from the verified authoritative index. Never use for mutations. */
 dashboardEmployerDirectory():EmployerEntry[] {this.unlocked();return validateEmployerDirectory(this.index.employers??[]);}
 /** Initial display may use authenticated SPA memory; edits and explicit refresh remain live. */
 async readEmployerDirectory(initialDisplay=false):Promise<EmployerEntry[]> {
  if(initialDisplay){
   const display=this.currentDisplayYears();
   if(display)return validateEmployerDirectory(display.index.employers??[]);
   return (await this.loadDisplayYears([])).directory;
  }
  const {index}=await this.readIndex();
  return validateEmployerDirectory(index.employers??[]);
 }
 /** Full expected directory + root ETag protect against concurrent changes.
  * Existing identities cannot be removed; a past employer remains addressable. */
 async writeEmployerDirectory(expected:readonly EmployerEntry[],next:readonly EmployerEntry[]):Promise<EmployerEntry[]> {
  return this.graph.withWriteLock(async()=>{
  const signature=employerDirectorySignature(expected),changed=validateEmployerDirectory(next);
  if(expected.some(entry=>!changed.some(v=>v.id===entry.id)))throw new Error('登録済みの勤務先は削除できません。過去の勤務先に変更してください。');
  if(expected.some(entry=>changed.find(v=>v.id===entry.id)?.role!==entry.role))throw new Error('登録済み勤務先の勤務区分は変更できません。');
  const target=employerDirectorySignature(changed);
  for(let retry=0;retry<5;retry++){
   const {index,file}=await this.readIndex();
   if(index.rotation)throw new InterruptedRotationError();
   if(employerDirectorySignature(index.employers??[])!==signature)throw new Error('勤務先一覧が更新されました。最新データを確認してください。');
   if(target===signature)return changed;
   const previous=this.captureCache?await this.cachePublisher():undefined;
   const updated:Index={...index,employers:changed};
   try{await this.graph.write(['payroll'],'index.enc',await encryptJson('index',updated,this.unlocked(),this.salt),file,MAX_INDEX);}
   catch(error){if(isCollision(error))continue;throw error;}
   const verified=await this.readIndex();
   if(employerDirectorySignature(verified.index.employers??[])!==target)throw new Error('勤務先一覧の保存結果が一致しません。最新データを確認してください。');
   // Do not reuse an old startup index or display memory after mutation.
   this.index=verified.index;this.firstDashboardIndexUntil=0;invalidateNavigationSnapshot();
   if(this.captureCache){
    const epoch=mutationEpoch(),key=this.key,scope=this.snapshotScope;
    const current=()=>this.key===key&&this.snapshotScope===scope&&this.index===verified.index&&epoch===mutationEpoch();
    const publisher=await this.cachePublisher();
    if(publisher&&current()){
     // A directory-only write did not observe annual bodies. Keep older
     // coverage only after checking its live versions against the new index.
     await this.publishDisplayObservation({...publisher,previous:publisher.previous??previous?.previous??null},verified,new Map(),new Map(),current);
    }
   }
   return validateEmployerDirectory(verified.index.employers??[]);
  }
  throw new Error('勤務先一覧の同時更新が続いています。再試行してください。');
  });
 }
 /** Backup restores missing IDs only. Existing names and defaults stay intact. */
 async restoreEmployerDirectory(backup:readonly EmployerEntry[]):Promise<void> {
  const live=await this.readEmployerDirectory();
  await this.writeEmployerDirectory(live,mergeEmployerDirectories(live,backup));
 }
 private async registerYear(year:string):Promise<void> {
  for(let retry=0;retry<5;retry++){
   const {index,file}=await this.readIndex();
   if(index.years.includes(year)){this.index=index;return;}
   const changed={...index,years:[...new Set([...index.years,year])].sort()};
   try{await this.graph.write(['payroll'],'index.enc',await encryptJson('index',changed,this.unlocked(),this.salt),file,MAX_INDEX);}
   catch(e){if(isCollision(e))continue;throw e;}
   this.index=changed;return;
  }
  throw new Error('OneDrive索引の同時変更が続いています。再試行してください。');
 }
 /** Register a verified empty year before writing real statements. An index failure can then
  * leave only an empty orphan, never invisible payroll records. */
 private async prepareYearForWrite(year:string):Promise<boolean> {
  const {index}=await this.readIndex();
  // A pre-existing year was just checked against the live index, rotation lock
  // and encryption generation. A newly registered year MUST re-read the index
  // before committing because this path may write both the year and the index.
  if(index.years.includes(year))return true;
  const existing=await this.readYear(year,index);
  if(!existing.file) {
   try {
    await this.graph.write(this.pathFor(index,'statements'),`${year}.enc`,await encryptJson('year',emptyDoc(),this.unlocked(),this.salt),null,MAX_YEAR);
   }catch(error){if(!isCollision(error))throw error;}
  }
  const confirmed=await this.readYear(year,index);
  if(!confirmed.file)throw new Error(`${year}年度の初期ファイルを確認できません。明細はまだ保存していません。`);
  if(confirmed.doc.records.length||confirmed.doc.deleted.length)
   throw new Error(`${year}年度に索引未登録の明細が存在します。上書きせず、設定画面の「孤立年度を検査・復旧」を実行してください。`);
  await this.registerYear(year);
  return false;
 }
 /** Read-only bounded inventory. A scope is used only for ordinary uploads;
  * cleanup and key rotation always scan the complete original tree. */
 private async listOriginalFiles(index:Index,scope?:readonly string[]):Promise<OriginalInventoryEntry[]> {
  const root=this.pathFor(index,'originals');
  const result:OriginalInventoryEntry[]=[];
  // Full recovery/cleanup scans every month; routine saves inspect only target months.
  // Three reads at a time; wait for all in-flight reads on failure before returning.
  const readGroups=async<T,R>(items:readonly T[],read:(item:T)=>Promise<R>):Promise<R[]>=>{
   const values:R[]=[];
   for(let i=0;i<items.length;i+=3){
    const group=await Promise.allSettled(items.slice(i,i+3).map(read));
    for(const value of group){if(value.status==='rejected')throw value.reason;values.push(value.value);}
   }
   return values;
  };
  const allMonths=async()=>{
   const years=await this.graph.listFolder(root,true)??[];
   for(const year of years)if(!year.folder||!/^(19|20|21)\d{2}$/.test(year.name))throw new Error('PDF原本領域に未知の項目があります。暗号鍵の変更・整理を中断しました。');
   const monthGroups=await readGroups(years,async year=>{
    const months=await this.graph.listFolder([...root,year.name],true)??[];
    return months.map(month=>{
     if(!month.folder||!/^(0[1-9]|1[0-2])$/.test(month.name))throw new Error('PDF原本の月フォルダーが想定外です。');
     return {year:year.name,month:month.name};
    });
   });
   return monthGroups.flat();
  };
  const monthPaths=scope===undefined?await allMonths():[...new Set(scope)].sort().map(value=>{
   if(!/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(value))throw new Error('原本の対象年月が不正です。');
   const [year,month]=value.split('-');return {year,month};
  });
  for(let i=0;i<monthPaths.length;i+=3){
   const groups=await readGroups(monthPaths.slice(i,i+3),async ({year,month})=>{
    const path=[...root,year,month];
    const files=await this.graph.listFolder(path,false,scope!==undefined?'strict':false)??[];
    return files.map(file=>{
     if(file.folder||!/^[0-9a-f-]{36}\.enc$/i.test(file.name))throw new Error('PDF原本のファイル名または構造が想定外です。');
     if(!file.etag||!file.id||file.size<1)throw new Error('PDF原本のファイル情報が不正です。');
     return {id:file.id,month:`${year}-${month}`,uuid:file.name.slice(0,-4),path,name:file.name,etag:file.etag,size:file.size};
    });
   });
   for(const group of groups)for(const file of group){
    result.push(file);
    if(result.length>10000)throw new Error('PDF原本の件数が多すぎるため、自動で鍵変更・整理できません。');
   }
  }
  return result.sort((a,b)=>(a.month+'/'+a.uuid).localeCompare(b.month+'/'+b.uuid));
 }
  /**
   * 参照されていない本人PDF原本の読み取り専用監査。削除済みとアップロード中断の原本は
   * 構造上区別できないため、どちらも「未参照」と表記する。
   * 保管庫の年別明細が索引にない場合、安全な判定ができないため中断する。
   */
  async inspectDetachedOriginals(reuseVerifiedYears=false,scope?:readonly string[],expectedRecords?:readonly CloudRecord[],adoptForUpload=false,verifiedOpening?:IndexObservation):Promise<DetachedOriginalReport> {
    const key=this.unlocked(),salt=this.salt;
    if(adoptForUpload&&(!reuseVerifiedYears||!scope))throw new Error('保存前の検査条件が不正です。');
    if(verifiedOpening&&(!adoptForUpload||scope?.length!==1||!this.verifiedIndex||this.verifiedIndex.key!==key||this.verifiedIndex.salt!==salt||!same(verifiedOpening,{index:this.verifiedIndex.index,file:this.verifiedIndex.file})))
      throw new Error('原本一覧の照合前に索引が変更されました。');
    const {index,file:indexFile}=verifiedOpening??await this.readIndex();
    const listYears=()=>this.graph.listFolder(this.pathFor(index,'statements'),false,reuseVerifiedYears?'strict':false);
    // The locked single-month upload needs both independent inventories.
    // Overlap their folder lookups, but drain both before validating or writing.
    // Cleanup, rotation and broader recovery keep the original ordering.
    let scopedInventory:OriginalInventoryEntry[]|undefined;
    let entries:CloudFolderItem[];
    if(adoptForUpload&&scope?.length===1){
      const [annual,originals]=await Promise.allSettled([listYears(),this.listOriginalFiles(index,scope)]);
      if(annual.status==='rejected')throw annual.reason;
      if(originals.status==='rejected')throw originals.reason;
      entries=annual.value??[];scopedInventory=originals.value;
    }else entries=await listYears()??[];
    const expectedYears=new Set(index.years);
    const listed=new Map<string,CloudFolderItem>();
    for(const entry of entries){
      if(entry.folder||!/^(19|20|21)\d{2}\.enc$/.test(entry.name)||!expectedYears.has(entry.name.slice(0,-4)))
        throw new Error('索引に登録されていない年度または不明なファイルがあります。年度データの復旧を先に行ってください。');
      if(reuseVerifiedYears){
        if(listed.has(entry.name)||!entry.id||!entry.etag||!Number.isSafeInteger(entry.size)||entry.size<1||entry.size>MAX_YEAR)throw new Error('年度メタデータが不正です。');
        listed.set(entry.name,entry);
      }
    }
    const yearEtags:Array<{year:string;etag:string}>=[];
    const used=new Set<string>(),recordIds=new Set<number>();
    const observedRecords:CloudRecord[]=[];
    const docs=new Map<string,AnnualDocument>(),versions=new Map<string,VerifiedFileVersion>();
    const display=reuseVerifiedYears?this.currentDisplayYears():undefined;
    for(const year of index.years){
      const entry=listed.get(`${year}.enc`);
      const matches=(prior:VerifiedFileVersion|undefined)=>Boolean(entry&&prior&&entry.id===prior.id&&entry.etag===prior.etag&&entry.size===prior.size);
      // Either authenticated memory source is eligible only against the fresh strict listing.
      const cached=reuseVerifiedYears&&this.shardKey===this.key&&this.shardSalt===this.salt&&this.shardGeneration===index.generation&&matches(this.shardVersions.get(year))?this.shards.get(year):undefined;
      const displayed=display&&!display.cacheDerived?.has(year)&&display.index.generation===index.generation&&matches(display.versions.get(year))?display.docs.get(year):undefined;
      const reusable=cached??displayed;
      const {doc,file}=reusable&&entry?{doc:copy(reusable),file:entry}:await this.readYear(year,index);
      if(!file)throw new Error(`${year}年度の明細がありません。原本整理を中断しました。`);
      if(reuseVerifiedYears&&(!entry||entry.id!==file.id||entry.etag!==file.etag||entry.size!==file.size))throw new Error('年度明細が原本一覧の検査中に変更されました。');
      yearEtags.push({year,etag:file.etag});
      if(adoptForUpload){docs.set(year,doc);versions.set(year,{id:file.id,etag:file.etag,size:file.size});}
      for(const record of doc.records){
        if(shardYear(record)!==year)throw new Error('年別明細の所属年度が不正です。原本整理を中断しました。');
        if(recordIds.has(record.id))throw new Error('複数年度に同じ明細IDが存在します。年度移動の整合性を確認してください。');
        recordIds.add(record.id);
        if(expectedRecords)observedRecords.push(record);
        used.add(`${record.originalMonth}/${record.originalId.toLowerCase()}`);
      }
    }
    // The scoped upload inventory already authenticates every annual document.
    // Compare the physical records to the locked baseline here instead of
    // fetching the same years immediately before this inventory.
    if(expectedRecords&&canonicalJson([...observedRecords].sort((a,b)=>a.id-b.id))!==canonicalJson([...expectedRecords].sort((a,b)=>a.id-b.id)))
      throw new Error('OneDriveの明細が照合中に変更されました。再確認してください。');
    const inventory=scopedInventory??await this.listOriginalFiles(index,scope);
    const available=new Set(inventory.map(x=>`${x.month}/${x.uuid.toLowerCase()}`));
    // Routine uploads authenticate relevant duplicate candidates separately.
    // Missing unrelated originals must not block new payroll data.
    for(const ref of used)if(scope===undefined&&!available.has(ref))
      throw new Error('有効な給与明細が参照する原本が見つかりません。整理を中断しました。');
    const latest=await this.readIndex();
    if(latest.file.etag!==indexFile.etag||latest.file.id!==indexFile.id||latest.file.size!==indexFile.size||this.unlocked()!==key||this.salt!==salt)
      throw new Error('監査中に索引または認証状態が変更されました。再確認してください。');
    // Only the scoped locked upload adopts this complete strict inventory.
    // No partial documents or complete display coverage are published.
    if(adoptForUpload){
      this.index=index;this.shards=docs;this.shardVersions=versions;
      this.shardKey=key;this.shardSalt=salt;this.shardGeneration=index.generation;
    }
    const report:DetachedOriginalReport={
      generation:index.generation??'',indexEtag:indexFile.etag,years:yearEtags,
      originals:inventory.filter(x=>!used.has(`${x.month}/${x.uuid.toLowerCase()}`))
       .map(({id,month,uuid,etag,size})=>({id,month,uuid,etag,size})),
    };
    if(adoptForUpload)this.lockedDetachedInventories.add(report);
    return report;
  }
  /** Inspect detached originals across all months, since the user may correct the
   * target month after an interrupted save. Unrelated intact PDFs do not block. */
  async inspectDetachedUploadMatches(report:DetachedOriginalReport,attempt:readonly {targetMonth:string;fileHash:string}[],selected?:ReadonlyMap<string,Blob>,reuseLockedInventory=false):Promise<DetachedUploadMatch[]> {
    const matches:DetachedUploadMatch[]=[];
    const key=this.unlocked(),salt=this.salt;
    // The ordinary caller may hand back the exact just-verified locked
    // inventory when no candidate/legacy read has intervened. Consume it
    // once; any other caller observes the live root as before.
    const prior=this.verifiedIndex;
    const ordinary=selected?.size===1&&attempt.length===1&&selected.has(attempt[0].fileHash);
    const locked=ordinary&&reuseLockedInventory&&this.lockedDetachedInventories.has(report)&&prior&&prior.key===key&&prior.salt===salt&&prior.file.etag===report.indexEtag&&(prior.index.generation??'')===report.generation;
    this.lockedDetachedInventories.delete(report);
    const {index,file:indexFile}=locked?{index:prior.index,file:prior.file}:await this.readIndex();
    if(indexFile.etag!==report.indexEtag||(index.generation??'')!==report.generation)throw new Error('原本検査中に索引が変更されました。');
    const assertScope=()=>{
      if(this.unlocked()!==key||this.salt!==salt||(this.index.generation??'')!==report.generation)
        throw new Error('原本検査中に認証状態が変更されました。');
    };
    // Only ordinary single-PDF uploads may skip an unrelated detached file,
    // and only when the exact current remote version already has a digest
    // authenticated by the encrypted annual documents. Unknown/changed files
    // and all matching digests still go through full decryption and equality.
    const known=new Map<string,string>(),conflicts=new Set<string>();
    if(ordinary&&locked&&this.shardKey===key&&this.shardSalt===salt&&this.shardGeneration===index.generation&&
       report.years.length===index.years.length&&index.years.every(year=>report.years.some(row=>row.year===year&&row.etag===this.shardVersions.get(year)?.etag))){
      for(const doc of this.shards.values())for(const hint of originalHints(doc.originalHints)){
        if(hint.generation!==report.generation)continue;
        const identity=originalHintIdentity(hint.generation,hint),prior=known.get(identity);
        if(prior!==undefined&&prior!==hint.fileHash)conflicts.add(identity);
        known.set(identity,hint.fileHash);
      }
    }
    const candidates=report.originals.filter(item=>{
      const identity=originalHintIdentity(report.generation,item),hash=known.get(identity);
      return hash===undefined||conflicts.has(identity)||attempt.some(p=>p.fileHash===hash);
    });
    const inspected:OriginalHint[]=[];
    const inspect=async(item:DetachedOriginal)=>{
      const [year,month]=item.month.split('-');
      const file=await this.graph.read(this.pathFor(index,'originals',year,month),`${item.uuid}.enc`,Number.isSafeInteger(item.size)&&item.size>0?Math.min(item.size,MAX_ORIGINAL):MAX_ORIGINAL,true);
      if(!file||file.id!==item.id||file.etag!==item.etag||file.size!==item.size)throw new Error('未参照PDF原本が検査中に変更されました。');
      assertScope();
      let bytes:Uint8Array;
      try{bytes=await decryptBytes('original',file.text,key);}
      catch(error){
        // Only an authenticated current vault, exact detached file version and
        // ordinary scoped new upload may isolate a local GCM authentication failure.
        // Strict recovery/restore, malformed metadata and all transport failures stop.
        assertScope();
        if(selected?.size&&error instanceof Error&&error.cause instanceof DOMException&&error.cause.name==='OperationError')return null;
        throw error;
      }
      const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(bytes)))].map(b=>b.toString(16).padStart(2,'0')).join('');
      assertScope();
      if(ordinary){const hint=originalHint(report.generation,item.month,item.uuid,hash,item);if(hint)inspected.push(hint);}
      if(attempt.some(p=>p.fileHash===hash)){
        const match={targetMonth:item.month,fileHash:hash,original:item};
        const blob=selected?.get(hash);
        if(blob){
          if(bytes.length<5||new TextDecoder().decode(bytes.slice(0,1024)).indexOf('%PDF-')<0)
            throw new Error('PDFとして確認できない原本です。削除せず、元データを調査してください。');
          const chosen=new Uint8Array(await blob.arrayBuffer());
          if(chosen.length!==bytes.length||bytes.some((b,i)=>b!==chosen[i]))throw new Error('既存PDF原本が選択中のPDFと一致しません。');
          assertScope();
        }
        return {match,blob};
      }
      return null;
    };
    // At most two independent originals; retain the single-file memory bound
    // for the combined encrypted sizes. Oversized/unknown pairs run serially.
    for(let offset=0;offset<candidates.length;){
      const first=candidates[offset],second=candidates[offset+1];
      const count=second&&Number.isSafeInteger(first.size)&&first.size>0&&Number.isSafeInteger(second.size)&&second.size>0&&first.size+second.size<=MAX_ORIGINAL?2:1;
      const group=await Promise.allSettled(candidates.slice(offset,offset+count).map(inspect));
      offset+=count;
      // Drain even on failure, before allowing a write or lock release.
      for(const result of group)if(result.status==='rejected')throw result.reason;
      assertScope();
      for(const result of group){
        if(result.status!=='fulfilled'||!result.value)continue;
        const {match,blob}=result.value;
        matches.push(match);
        if(blob){
          const identity=originalHintIdentity(report.generation,match.original);
          this.detachedProofs.set(match,{key,salt,generation:report.generation,indexEtag:report.indexEtag,original:copy(match.original),hash:match.fileHash,selected:blob,knownVersion:known.get(identity)===match.fileHash&&!conflicts.has(identity)});
        }
      }
    }
    assertScope();
    if(ordinary)this.detachedInspectionHints.set(matches,{key,salt,generation:report.generation,indexEtag:report.indexEtag,hints:inspected,inventory:report,noOriginalReads:Boolean(locked&&candidates.length===0)});
    return matches;
  }
  /** A classified non-match performed no original read after the initial
   * locked inventory. It is the same clean boundary as an empty inventory. */
  canReuseUnmatchedDetachedInventory(report:DetachedOriginalReport,matches:readonly DetachedUploadMatch[]):boolean {
    const proof=this.detachedInspectionHints.get(matches);
    return Boolean(!matches.length&&proof?.noOriginalReads&&proof.inventory===report&&proof.key===this.unlocked()&&proof.salt===this.salt&&proof.generation===(this.index.generation??'')&&proof.indexEtag===this.verifiedIndex?.file.etag);
  }
  private async verifiedDetachedOriginal(report:DetachedOriginalReport,item:DetachedOriginal):Promise<{data:Blob;path:string[];target:CloudFolderItem}> {
    const fresh=await this.inspectDetachedOriginals();
    if(!same(fresh,report))throw new Error('原本一覧か年別明細が更新されました。再検査してください。');
    return this.readDetachedOriginal(fresh,item);
  }
  /** Exact initial byte equality avoids re-decryption. Only the ordinary locked
   * single reuse path may replace the individual probe with the immediately
   * following strict, exact inventory comparison. */
  private async verifyDetachedUploadMatch(fresh:DetachedOriginalReport,match:DetachedUploadMatch,record:SavedPayrollRecord,finalInventoryFollows=false):Promise<void> {
    const item=match.original,proof=this.detachedProofs.get(match);
    this.detachedProofs.delete(match);
    if(proof&&proof.selected===record.pdf&&proof.hash===record.fileHash&&proof.hash===match.fileHash&&same(proof.original,item)&&
       proof.key===this.unlocked()&&proof.salt===this.salt&&proof.generation===fresh.generation&&proof.indexEtag===fresh.indexEtag&&typeof this.graph.metadata==='function'){
      if(!fresh.originals.some(x=>same(x,item)))throw new Error('選択したPDF原本が未参照であると確認できません。');
      if(finalInventoryFollows&&proof.knownVersion)return; // Caller must compare the complete fresh strict inventory before writing.
      const [year,month]=item.month.split('-');
      const live=await this.graph.metadata(this.storagePath('originals',year,month),`${item.uuid}.enc`,true);
      if(this.unlocked()!==proof.key||this.salt!==proof.salt||(this.index.generation??'')!==proof.generation||!live||live.id!==item.id||live.etag!==item.etag||live.size!==item.size)
        throw new Error('原本が更新されました。再検査してください。');
      return;
    }
    const {data}=await this.readDetachedOriginal(fresh,item);
    const bytes=new Uint8Array(await data.arrayBuffer()),selected=new Uint8Array(await record.pdf.arrayBuffer());
    if(bytes.length!==selected.length||bytes.some((b,i)=>b!==selected[i]))throw new Error('既存PDF原本が選択中のPDFと一致しません。');
  }
  private async readDetachedOriginal(fresh:DetachedOriginalReport,item:DetachedOriginal):Promise<{data:Blob;path:string[];target:CloudFolderItem}> {
    if(!fresh.originals.some(x=>same(x,item)))throw new Error('選択したPDF原本が未参照であると確認できません。');
    const [year,month]=item.month.split('-');
    const path=this.storagePath('originals',year,month),name=`${item.uuid}.enc`;
    const file=await this.graph.read(path,name,MAX_ORIGINAL,true);
    if(!file||file.id!==item.id||file.etag!==item.etag||file.size!==item.size)
      throw new Error('原本が更新されました。再検査してください。');
    const bytes=await decryptBytes('original',file.text,this.unlocked());
    if(bytes.length<5||new TextDecoder().decode(bytes.slice(0,1024)).indexOf('%PDF-')<0)
      throw new Error('PDFとして確認できない原本です。削除せず、元データを調査してください。');
    return {data:new Blob([new Uint8Array(bytes)],{type:'application/pdf'}),path,
      target:{id:item.id,name,etag:item.etag,size:item.size,folder:false}};
  }
  /** PDF本体だけを回収する。削除前の解析値・手動編集値は復元しない。 */
  async retrieveDetachedOriginal(report:DetachedOriginalReport,item:DetachedOriginal):Promise<Blob> {
    return (await this.verifiedDetachedOriginal(report,item)).data;
  }
  /** Enumerate exact old copies of the approved logical original. Older keys are
   * not available: this attests identity/ETag, not equality of decrypted bytes.
   * Cleanup of those copies still needs a separate explicit user confirmation. */
  private async oldCopiesForTrash(index:Index,item:DetachedOriginal):Promise<OriginalTrashEvidence[]> {
   if(!index.generation)return [];
   const generations=[''];
   const versions=await this.graph.listFolder(['payroll','versions'])??[];
   if(!versions.some(entry=>entry.folder&&entry.name===index.generation))throw new Error('現行の保存世代を確認できません。原本整理を中断します。');
   for(const entry of versions){
    if(!entry.folder||!/^[0-9a-f-]{36}$/i.test(entry.name))throw new Error('旧保存世代に未知の項目があります。原本整理を中断します。');
    if(entry.name!==index.generation)generations.push(entry.name);
   }
   const copies:OriginalTrashEvidence[]=[];
   for(const generation of generations){
    const old:Index={...emptyIndex(),...(generation?{generation}:{})};
    for(const entry of await this.listOriginalFiles(old)){
     if(entry.month===item.month&&entry.uuid.toLowerCase()===item.uuid.toLowerCase())copies.push({generation,month:entry.month,uuid:entry.uuid,id:entry.id,etag:entry.etag,size:entry.size});
    }
   }
   return validateTrashEvidence(copies);
  }
  /** 個別確認後のごみ箱移動。データが変わった場合は必ず再監査する。 */
  async trashDetachedOriginal(report:DetachedOriginalReport,item:DetachedOriginal,checkState?:()=>Promise<unknown>):Promise<void> {
  return this.graph.withWriteLock(async()=>{
    const checked=await this.verifiedDetachedOriginal(report,item);
    const baseline=await this.readIndex();
    if(baseline.file.etag!==report.indexEtag)throw new Error('原本整理の確認後に索引が変更されました。');
    const oldCopies=await this.oldCopiesForTrash(baseline.index,item);
    const history=validateTrashEvidence([...new Map([...(baseline.index.originalTrashHistory??[]),...oldCopies].map(e=>[trashEvidenceKey(e),e])).values()]);
    const changed:Index={...baseline.index,originalTrashHistory:history};
    // Prepare the encrypted receipt before any destructive operation. Publish
    // it ONLY after the conditional DELETE and its absence readback succeed.
    const receipt=oldCopies.length?await encryptJson('index',changed,this.unlocked(),this.salt):null;
    if(receipt&&new TextEncoder().encode(receipt).byteLength>MAX_INDEX)throw new Error('原本整理履歴の容量上限です。原本は移動していません。');
    // Revalidate after the Graph target lookup and token acquisition, not before them.
    // No cross-file transaction exists: refuse any observed drift and never retry DELETE.
    await this.graph.trashPayrollOriginal(checked.path,checked.target,async()=>{
      await checkState?.();
      await this.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});
      const latest=await this.readIndex();
      if(latest.file.etag!==report.indexEtag||(latest.index.generation??'')!==report.generation)
        throw new Error('保管庫が更新されました。原本の整理を中断します。');
      const entries=await this.graph.listFolder(this.pathFor(latest.index,'statements'))??[];
      if(entries.length!==report.years.length||entries.some(e=>e.folder||!report.years.some(y=>`${y.year}.enc`===e.name&&y.etag===e.etag)))
        throw new Error('年度ファイルが変更されました。原本の整理を中断します。');
      for(const year of report.years){
        const meta=await this.graph.metadata(this.pathFor(latest.index,'statements'),`${year.year}.enc`);
        if(!meta||meta.etag!==year.etag)
          throw new Error('別端末で給与明細が変更されました。原本の整理を中断します。');
      }
      if(!same(await this.oldCopiesForTrash(latest.index,item),oldCopies))throw new Error('旧世代の原本が変更されました。原本の整理を中断します。');
      if((await this.readIndex()).file.etag!==report.indexEtag)throw new Error('索引が変更されました。原本の整理を中断します。');
    });
    clearNavigationSnapshot();
    if(receipt){
     // A failed/ambiguous receipt never authorizes old-copy cleanup. Do not
     // retry DELETE or manufacture evidence from an already missing original.
     const latest=await this.readIndex();
     if(latest.file.etag!==report.indexEtag||await this.graph.metadata(checked.path,checked.target.name))throw new Error('原本は移動済みですが、整理履歴を確定できません。旧世代は保持してください。');
     await this.graph.write(['payroll'],'index.enc',receipt,latest.file,MAX_INDEX);
     const verified=await this.readIndex();
     if(!same(verified.index.originalTrashHistory,history))throw new Error('原本整理履歴の読み戻しに失敗しました。旧世代は保持してください。');
     this.index=verified.index;this.firstDashboardIndexUntil=0;
    }
  });
 }
 /** Explicit, read-only discovery; never mutates or exposes data from unknown folders. */
 async inspectOrphanYears():Promise<OrphanAnnualYear[]> {
  this.unlocked();
  const {index}=await this.readIndex();
  const entries=await this.graph.listFolder(this.pathFor(index,'statements'))??[];
  const candidates:OrphanAnnualYear[]=[];
  for(const entry of entries) {
   if(entry.folder||!/^(19|20|21)\d{2}\.enc$/.test(entry.name))throw new Error('年度ファイルに想定外の項目があります。孤立年度の調査を完了できません。');
   const year=entry.name.slice(0,-4);
   if(index.years.includes(year))continue;
   const {doc,file}=await this.readYear(year,index);
   if(!file||file.etag!==entry.etag)throw new Error(`${year}年度の孤立ファイルが検査中に変わりました。`);
   for(const rec of doc.records){
    if(shardYear(rec)!==year)throw new Error(`${year}年度のファイルに対象年度の異なる明細が含まれています。`);
    await this.original(rec); // Authenticate/decrypt actual PDF, including size and SHA when recorded.
   }
   candidates.push({year,etag:file.etag,records:doc.records.length});
  }
  return candidates.sort((a,b)=>a.year.localeCompare(b.year));
 }
 /** Confirmed recovery is index-only; never re-encrypts or overwrites orphan statements. */
 async recoverOrphanYears(expected:readonly OrphanAnnualYear[]):Promise<number> {
  return this.graph.withWriteLock(async()=>{
  if(!expected.length)return 0;
  const actual=await this.inspectOrphanYears();
  if(!same(actual,expected))throw new Error('孤立年度の検査後にクラウドデータが変わりました。検査し直してください。');
  const live=await this.refresh({forceFresh:true});
  const ids=new Map(live.map(r=>[r.id,r]));
  let count=live.length, bytes=live.reduce((sum,r)=>sum+r.pdfSize,0);
  for(const entry of expected){
   const {doc,file}=await this.readYear(entry.year);
   if(!file||file.etag!==entry.etag||doc.records.length!==entry.records)throw new Error('復旧対象の年度ファイルが変わりました。');
   for(const rec of doc.records){
    if(ids.has(rec.id)||[...ids.values()].some(r=>payrollPeriodsConflict(r,rec)||(r.fileHash&&r.fileHash===rec.fileHash)))throw new Error(`${entry.year}年度の孤立明細は既存明細と競合します。自動復旧を中止しました。`);
    ids.set(rec.id,rec);count++;bytes+=rec.pdfSize;
   }
  }
  if(count>MAX_RECORDS||bytes>MAX_TOTAL_PDF_BYTES)throw new Error('孤立年度を戻すと件数またはPDF容量上限を超えます。自動復旧を中止しました。');
  let restored=0;
  for(const entry of expected){
   // A new writer cannot silently overwrite this file: prepareYearForWrite rejects nonempty orphans.
   const {doc,file}=await this.readYear(entry.year);
   if(!file||file.etag!==entry.etag)throw new Error('復旧対象ファイルが更新されました。残りの復旧を中止します。');
   await this.registerYear(entry.year);restored++;
  }
  await this.confirmAuthoritativeWrite(records=>{
   if(records.length!==ids.size||records.some(r=>!ids.has(r.id)||canonicalJson(r)!==canonicalJson(ids.get(r.id))))throw new Error('復旧後の明細が一致しません。');
  },undefined);
  return restored;
  });
 }
 private async readYear(year:string,sourceIndex:Index=this.index,prefetched?:RemoteFile,directChild=false):Promise<{doc:AnnualDocument;file:RemoteFile|null}> {
  const storage=sourceIndex.generation?'変更後の保存世代':'従来の保存領域';
  let file:RemoteFile|null;
  try {file=prefetched??await this.graph.read(this.pathFor(sourceIndex,'statements'),`${year}.enc`,MAX_YEAR,directChild);}
  catch(error) {
    throw new Error(`${year}年度の明細取得に失敗しました（${storage}、Graph API/配信応答）。`,{cause:error});
  }
  if(!file)return {doc:emptyDoc(),file:null};
  try {
    const env=parseEnvelope(file.text,'year');
    if(env.salt!==this.salt)throw new Error('暗号ファイルの鍵情報が索引と一致しません。');
    const doc=validateDoc(await decryptJson<AnnualDocument>('year',file.text,this.unlocked()),year);
    return {doc,file};
  }catch(error) {
    const reason=error instanceof Error?error.message:'不明な復号エラー';
    throw new Error(`${year}年度の暗号明細を読み取れません（${storage}）。${reason}`,{cause:error});
  }
 }
 private currentDisplayYears(){
  const value=this.displayYears;
  return value&&value.key===this.key&&value.salt===this.salt&&value.scope===this.snapshotScope&&
   value.epoch===mutationEpoch()&&value.index.generation===this.index.generation&&!this.index.rotation?value:undefined;
 }
 private recordsFromDocuments(docs:ReadonlyMap<string,AnnualDocument>,recordId?:number):CloudRecord[]{
  const byId=new Map<number,CloudRecord>();
  for(const doc of docs.values())for(const record of doc.records){
   if(recordId!==undefined&&record.id!==recordId)continue;
   const prior=byId.get(record.id);
   if(!prior||(record.revision??0)>(prior.revision??0))byId.set(record.id,record);
  }
  return [...byId.values()].map(copy);
 }
 hasDisplayYears():boolean{return this.currentDisplayYears()!==undefined;}
 /** Read-only coverage. Missing indexed files are errors, not empty years.
  * Calendar/forecast callers can request full coverage without changing the write inventory.
  * No background prefetch or remote write. Only verified observations may be persisted. */
 async loadDisplayYears(requested:readonly string[],allYears=false,forceFresh=false,onProgress?:(loaded:number,total:number,year:string)=>void,onReadStart?:()=>void,allowUnconfirmed=false):Promise<{records:CloudRecord[];years:string[];loadedYears:string[];directory:EmployerEntry[];unconfirmed?:()=>boolean}>{
  const key=this.unlocked(),salt=this.salt,epoch=mutationEpoch(),scope=this.snapshotScope,request=++this.displayRequest;
  const memory=this.currentDisplayYears();
  const prior=forceFresh?undefined:memory;
  const assertCurrent=()=>{
   if(request!==this.displayRequest||this.key!==key||this.salt!==salt||this.snapshotScope!==scope||epoch!==mutationEpoch())
    throw new Error('明細の読み込み中に保管庫が変更されました。最新データを確認してください。');
  };
  const requiresRead=!prior||(allYears?prior.index.years:requested.filter(year=>prior.index.years.includes(year))).some(year=>!prior.docs.has(year));
  const publish=this.captureCache&&requiresRead?await this.cachePublisher():undefined;
  assertCurrent();
  const initial=prior?undefined:!forceFresh?this.takeInitialReadIndex():null;
  if(!prior&&!initial)onReadStart?.();
  const observation=prior?undefined:(initial??await this.readIndex());
  const index=prior?.index??observation!.index;
  assertCurrent();this.ensureRotationAllowed(index);
  if(index.generation!==this.index.generation)throw new RememberedKeyMismatchError('保管庫の保存世代が変更されました。再読み込みしてください。');
  const docs=new Map(prior?.docs),versions=new Map(prior?.versions),cacheDerived=new Set(prior?.cacheDerived);
  const cachedYears=new Map(publish?.previous?.annual.map(item=>[item.year,item]));
  // An explicit refresh still reads the live root and checks selected annual
  // versions. Reuse the existing authenticated display only as a candidate;
  // do not discard it and download unchanged ciphertext again.
  if(forceFresh&&memory&&memory.index.generation===index.generation){
   for(const [year,version] of memory.versions){
    const document=memory.docs.get(year);
    if(document&&version.id&&version.etag&&Number.isSafeInteger(version.size)&&version.size!>0)
     cachedYears.set(year,{year,document,version});
   }
  }
  const reuseDisplay=(year:string,cached:{document:AnnualDocument;version:VerifiedFileVersion})=>{
   docs.set(year,copy(cached.document));versions.set(year,{...cached.version});
   // Never turn a persisted projection into a verified mutation inventory.
   if(memory?.docs.get(year)!==cached.document||memory.cacheDerived?.has(year))cacheDerived.add(year);
  };
  const selected=allYears?index.years:requested.filter(year=>index.years.includes(year));
  const wanted=[...new Set(selected)].filter(year=>!docs.has(year));
  if(wanted.length&&(prior||initial))onReadStart?.();
  // When several cached years need checking, start with one folder inventory.
  // If nothing changes, the same observation is also the closing annual proof:
  // no file bodies are read after it, and the index is still checked last.
  const inventory=wanted.filter(year=>cachedYears.has(year)).length>=3?await this.readDisplayVersionInventory(index):undefined;
  assertCurrent();
  let downloaded=false,cursor=0,loaded=0,failed=false,firstError:unknown;
  const worker=async()=>{
   try{
    while(!failed&&cursor<wanted.length){
     const year=wanted[cursor++];
     const cached=cachedYears.get(year);
     // A fresh Graph ID/ETag/size match can reuse the authenticated local
     // projection for display ONLY. Changed files use the same response.
     let checked:RemoteFile|null|undefined;
     if(cached&&inventory){
      const proof=inventory.get(`${year}.enc`);
      if(!proof)throw new Error(`${year}年の明細ファイルがありません。`);
      if(proof.id===cached.version.id&&proof.etag===cached.version.etag&&proof.size===cached.version.size){
       reuseDisplay(year,cached);
       loaded++;if(!failed)onProgress?.(loaded,wanted.length,year);continue;
      }
     }else if(cached&&typeof this.graph.readIfChanged==='function'){
      checked=await this.graph.readIfChanged(this.pathFor(index,'statements'),`${year}.enc`,MAX_YEAR,cached.version,true);
      assertCurrent();
      if(checked===undefined){
       reuseDisplay(year,cached);
       loaded++;if(!failed)onProgress?.(loaded,wanted.length,year);continue;
      }
      if(checked===null)throw new Error(`${year}年の明細ファイルがありません。`);
     }
     downloaded=true;
     const {doc,file}=await this.readYear(year,index,checked??undefined,true);
     assertCurrent();
     if(!file)throw new Error(`${year}年の明細ファイルがありません。`);
     docs.set(year,doc);
     if(file.id&&file.etag&&Number.isSafeInteger(file.size)&&file.size!>0)versions.set(year,{id:file.id,etag:file.etag,size:file.size});
     loaded++;if(!failed)onProgress?.(loaded,wanted.length,year);
    }
   }catch(error){if(!failed){failed=true;firstError=error;}}
  };
  await Promise.all(Array.from({length:Math.min(4,wanted.length)},()=>worker()));
  assertCurrent();
  if(failed)throw firstError;
  if(publish&&(observation||wanted.length)){
   const root=observation??(this.verifiedIndex&&same(this.verifiedIndex.index,index)?{index,file:this.verifiedIndex.file}:undefined);
   const current=()=>request===this.displayRequest&&this.key===key&&this.salt===salt&&this.snapshotScope===scope&&epoch===mutationEpoch();
   if(root){
    let verified:Awaited<ReturnType<PayrollVault['publishDisplayObservation']>>;
    try{verified=await this.publishDisplayObservation(publish,root,docs,versions,current,false,true,downloaded?undefined:inventory);}
    catch(error){
     assertCurrent();
     if(!allowUnconfirmed||!isTemporaryDisplayConfirmationError(error))throw error;
     // Only the dashboard may show the already authenticated, fully retrieved
     // rows as unconfirmed. Never publish, reuse for mutations or install them
     // as live display coverage. Keep the old persistent cache untouched.
     this.displayYears=undefined;
     return {records:this.recordsFromDocuments(docs),years:[...index.years],loadedYears:[...docs.keys()],directory:validateEmployerDirectory(index.employers??[]),unconfirmed:current};
    }
    // Reuse other still-current cached years as local coverage, not as a
    // write inventory. A changed unrequested year remains unfetched.
    for(const item of verified)if(!docs.has(item.year)){
     docs.set(item.year,copy(item.document));versions.set(item.year,{...item.version});cacheDerived.add(item.year);
    }
   }
   assertCurrent();
  }
  this.displayYears={key,salt,scope,epoch,index,docs,versions,cacheDerived};
  return {records:this.recordsFromDocuments(docs),years:[...index.years],loadedYears:[...docs.keys()],directory:validateEmployerDirectory(index.employers??[])};
 }
 /**
  * Read-only dashboard startup can reuse the just-verified index once (max 15 seconds).
  * Normal refresh and every write path always read the remote index/ETags afresh.
  * The preferred years are fetched first. A bounded worker pool avoids waiting for a
  * whole batch of four to finish before starting the next year. No partial data is committed.
  */
 async refresh(options?:{
  dashboardStartup?:boolean;
  forceFresh?:boolean;
  /** Reuse a previously decrypted year ONLY after fresh remote ETag validation. */
  reuseVerifiedYears?:boolean;
  /** One fresh paginated Graph inventory validates all indexed annual ETags. */
  bulkYearMetadata?:boolean;
  /** Only the first read of a directly opened PDF may consume a live unlock observation. */
  initialPdfRead?:boolean;
  /** Cold edit display only; the live unlock observation is single-use. */
  initialEditRead?:boolean;
  priorityYears?:readonly string[];
  /** Do not publish display coverage at intermediate operation boundaries. */
  rememberNavigation?:boolean;
  /** A direct lookup returns only the requested record. */
  recordId?:number;
  /** Writes and recovery require a complete inventory. */
  requireComplete?:boolean;
  /** Display-only edit lookup may omit a positively absent verified nonmatching year. */
  allowMissingUnrelatedYear?:boolean;
  onProgress?:(loaded:number,total:number,year:string)=>void;
  /** Only requested by fresh edit/preflight readers; delivered from this exact index. */
  onEmployerDirectory?:(directory:EmployerEntry[])=>void;
  /** Internal observation for the exact completed refresh, not a later cache read. */
  onVerifiedIndex?:(observation:{index:Index;file:VerifiedFileVersion})=>void;
 },receiptRoot?:IndexObservation):Promise<CloudRecord[]> {
  const readEpoch=this.snapshotScope?mutationEpoch():'';
  const displayRequest=this.displayRequest,scope=this.snapshotScope;
  // A final single-year receipt carries the exact pre-write root into the
  // closing inventory. It is never a display/cache-derived observation.
  if(receiptRoot&&(!this.verifiedIndex||this.verifiedIndex.key!==this.unlocked()||this.verifiedIndex.salt!==this.salt||!same(receiptRoot,{index:this.verifiedIndex.index,file:this.verifiedIndex.file})))
   throw new Error('保存前の索引確認結果が変更されました。');
  const verifiedIndex=receiptRoot??((options?.dashboardStartup===true && !options.onEmployerDirectory && !options.forceFresh || options?.initialPdfRead===true&&options.recordId!==undefined&&!options.onEmployerDirectory || options?.initialEditRead===true&&options.recordId!==undefined&&options.requireComplete===true)?this.takeInitialReadIndex():null)??await this.readIndex();
  const index=verifiedIndex.index;
  const readKey=this.unlocked(),readSalt=this.salt;
  let omittedUnrelatedYear=false;
  const allowOmission=!options?.requireComplete||options.allowMissingUnrelatedYear===true;
  const priorities=new Map((options?.priorityYears??[]).map((year,i)=>[year,i]));
  const years=[...index.years].sort((a,b)=>{
   const ap=priorities.get(a),bp=priorities.get(b);
   if(ap!==undefined||bp!==undefined)return (ap??Infinity)-(bp??Infinity);
   return Number(b)-Number(a);
  });
  const docs=new Map<string,AnnualDocument>();
  const versions=new Map<string,{id:string;etag:string;size?:number}>();
  const canCheckVersions=options?.reuseVerifiedYears===true&&typeof this.graph.metadata==='function';
  const reuseShards=canCheckVersions&&this.shardKey===this.key&&this.shardSalt===this.salt&&this.shardGeneration===index.generation;
  // Display coverage is only a candidate for fresh version validation, never a complete write inventory.
  const display=canCheckVersions&&options?.recordId===undefined?this.currentDisplayYears():undefined;
  const priorDocs=reuseShards?new Map(this.shards):new Map<string,AnnualDocument>();
  const priorVersions=reuseShards?new Map(this.shardVersions):new Map<string,VerifiedFileVersion>();
  if(display&&display.index.generation===index.generation)for(const [year,version] of display.versions){
   if(!display.cacheDerived?.has(year)&&!priorVersions.has(year)&&display.docs.has(year)&&version.id&&version.etag&&Number.isSafeInteger(version.size)&&version.size!>0){priorDocs.set(year,display.docs.get(year)!);priorVersions.set(year,version);}
  }
  const mayReuse=Boolean(reuseShards||priorVersions.size);
  // Explicit metadata lookups and write/export checks retain EVERY indexed
  // year at each required consistency boundary. A fresh paginated Graph folder inventory
  // replaces N individual metadata GETs; changed years are decrypted again.
  // A missing, duplicate, malformed, or oversized indexed item fails closed.
  // Read-only and batch-save snapshots require fresh live metadata at each boundary.
  // Batch writes independently re-read the live index/year and use conditional ETags.
  // For a small display inventory, parallel direct version probes avoid the
  // serial folder-ID and children-list chain. Every indexed year is still checked.
  const smallDirectDisplay=(options?.recordId!==undefined||options?.dashboardStartup===true)&&years.length<=3&&typeof this.graph.readIfChanged==='function';
  const warmDisplay=typeof this.graph.readIfChanged==='function'&&(options?.recordId!==undefined||options?.dashboardStartup===true&&options.forceFresh===true)&&options.bulkYearMetadata===true&&mayReuse&&years.length>=2&&
    years.every(year=>priorDocs.has(year)&&Number.isSafeInteger(priorVersions.get(year)?.size)&&priorVersions.get(year)!.size!>0);
  const bulk=options?.bulkYearMetadata===true&&mayReuse&&years.length>=3&&!smallDirectDisplay&&typeof this.graph.listFolder==='function';
  let inventory:Map<string,{id:string;etag:string;size:number}>|undefined;
  if((bulk||warmDisplay)&&typeof this.graph.listFolder==='function'){
   const statementPath=this.pathFor(index,'statements');
   let entries=await this.graph.listFolder(statementPath,false,warmDisplay?'display':options?.recordId!==undefined||options?.dashboardStartup===true?true:'strict');
   // The direct read-only path needs no extra folder-ID lookup. If the service
   // rejects it or paginates, a larger inventory retains the normal bulk path.
   if(!entries&&warmDisplay&&bulk)entries=await this.graph.listFolder(statementPath,false,true);
   if(!entries&&bulk)throw new Error('年度フォルダーが存在しません。最新状態の確認を中断しました。');
   if(entries){
    const indexed=new Set(years.map(year=>`${year}.enc`));
    inventory=new Map();
    for(const item of entries){
     if(!indexed.has(item.name))continue;
     if(item.folder||!item.id||!item.etag||!Number.isSafeInteger(item.size)||item.size<1||item.size>MAX_YEAR||inventory.has(item.name))
      throw new Error('年度メタデータが不正または重複しています。最新状態の確認を中断しました。');
     inventory.set(item.name,{id:item.id,etag:item.etag,size:item.size});
    }
    if(inventory.size!==years.length&&(options?.recordId===undefined||!allowOmission))throw new Error('年度ファイルの一覧が変更されました。最新状態の確認を中断しました。');
   }
  }
  // A changed/missing year on the warm display route still uses its live path.
  const directRead=(!inventory||warmDisplay)&&(options?.recordId!==undefined||options?.dashboardStartup===true);
  let next=0,loaded=0,failed=false;
  let firstError:unknown;
  const worker=async():Promise<void>=>{
   try{
    while(!failed){
     const at=next++;
     if(at>=years.length)return;
     const year=years[at];
     const prior=priorVersions.get(year);
     let prefetched:RemoteFile|undefined;
     // For edit display, a missing listing entry is not evidence of absence.
     // Preserve the strict inventory boundary unless the exact path is absent
     // and a verified prior document excludes the requested ID.
     if(options?.allowMissingUnrelatedYear&&inventory&&!inventory.has(`${year}.enc`)){
       if(options.recordId===undefined||!prior||!priorDocs.has(year)||priorDocs.get(year)!.records.some(r=>r.id===options.recordId))
         throw new Error('年度ファイルの一覧が変更されました。最新状態の確認を中断しました。');
       if(await this.graph.metadata(this.pathFor(index,'statements'),`${year}.enc`,true))
         throw new Error('年度ファイルの一覧と個別の照合結果が一致しません。');
       omittedUnrelatedYear=true;loaded++;continue;
     }
     if(prior && priorDocs.has(year)) {
       // The current ETag is checked in this boundary either by a fresh folder
       // listing or by the original individual metadata GET (not by cache age).
       let current:{id:string;etag:string;size?:number}|null;
       if(directRead&&!inventory&&typeof this.graph.readIfChanged==='function'){
         // For single-record display/PDF, combine the fresh ETag probe with a
         // changed-file download. Graph still verifies the path/version afterward.
         const fetched=await this.graph.readIfChanged(this.pathFor(index,'statements'),`${year}.enc`,MAX_YEAR,prior,true);
         if(fetched===undefined)current=prior;
         else{current=fetched;prefetched=fetched??undefined;}
       }else current=inventory?.get(`${year}.enc`)??await this.graph.metadata(this.pathFor(index,'statements'),`${year}.enc`,directRead);
       if(!current){
         // Only a positively absent, previously authenticated year with no copy
         // of this ID can be omitted. Changed/corrupt/unknown years may contain
         // a newer moved record and must still be authenticated or fail closed.
         if(options?.recordId!==undefined&&allowOmission&&!priorDocs.get(year)!.records.some(r=>r.id===options.recordId)){
           omittedUnrelatedYear=true;loaded++;continue;
         }
         throw new Error(`${year}年の明細ファイルがありません。`);
       }
       if(current.size!==undefined&&(current.size<1||current.size>MAX_YEAR))throw new Error('OneDriveファイルの容量が上限を超えています。');
       if(!prefetched&&current.id===prior.id&&current.etag===prior.etag&&current.size===prior.size){
         docs.set(year,options?.recordId===undefined?copy(priorDocs.get(year)!):priorDocs.get(year)!);versions.set(year,current);
         loaded++;
         if(!failed)options?.onProgress?.(loaded,years.length,year);
         continue;
       }
     }
     // ETag/identity changed, or no verified prior document: fetch, decrypt, validate.
     const {doc,file}=await this.readYear(year,index,prefetched,directRead);
     if(!file)throw new Error(`${year}年の明細ファイルがありません。`);
     // A file changed DURING a paginated listing/read. Never install a mixed
     // snapshot or accept partially observed contents.
     const listed=inventory?.get(`${year}.enc`);
     if(listed&&(file.id!==listed.id||file.etag!==listed.etag||file.size!==listed.size))
      throw new Error(`${year}年度の暗号明細が一覧照合中に更新されました。同期を中断しました。`);
     docs.set(year,doc);versions.set(year,{id:file.id,etag:file.etag,size:file.size});
     loaded++;
     if(!failed)options?.onProgress?.(loaded,years.length,year);
    }
   }catch(error){
    // Stop dispatching new years immediately, but drain every in-flight read.
    if(!failed){failed=true;firstError=error;}
   }
  };
  await Promise.all(Array.from({length:Math.min(4,years.length)},()=>worker()));
  if(failed)throw firstError;
  if(options?.dashboardStartup&&this.snapshotScope&&readEpoch!==mutationEpoch())throw new Error('明細の読み込み中にデータが更新されました。最新データを確認してください。');
  if(options?.recordId!==undefined){
   // A read-only PDF lookup must not publish an incomplete dashboard/write snapshot.
   // If an unrelated year was omitted, recheck the authenticated root boundary.
   if(omittedUnrelatedYear&&(await this.readIndex()).file.etag!==verifiedIndex?.file.etag)
    throw new Error('PDFの照合中に索引が変更されました。再確認してください。');
   if(this.unlocked()!==readKey||this.salt!==readSalt||(this.snapshotScope&&readEpoch!==mutationEpoch()))
    throw new Error('PDFの照合中に保管庫が変更されました。再確認してください。');
   const matching=[...docs.values()].flatMap(doc=>doc.records.filter(r=>r.id===options.recordId));
   matching.sort((a,b)=>(b.revision??0)-(a.revision??0));
   if(matching.length>1&&(matching[0].revision??0)===(matching[1].revision??0)&&!same(matching[0],matching[1]))
    throw new Error('同じ明細IDの最新版を確認できません。再読み込みしてください。');
   if(omittedUnrelatedYear){
    options.onEmployerDirectory?.(validateEmployerDirectory(index.employers??[]));
    return matching.length?[copy(matching[0])]:[];
   }
  }
  // Full authoritative inventory remains separate from read-only SPA coverage.
  // Publish only a complete, still-current result, never intermediate writes.
  if(this.unlocked()!==readKey||this.salt!==readSalt||scope!==this.snapshotScope)
   throw new Error('明細の読み込み中に保管庫が変更されました。最新データを確認してください。');
  this.index=index;this.shards=docs;this.shardVersions=versions;
  this.shardKey=readKey;this.shardSalt=readSalt;this.shardGeneration=index.generation;
  const editSnapshot=options?.onEmployerDirectory?{records:this.records(options.recordId),key:readKey,salt:readSalt}:undefined;
  if(scope&&displayRequest===this.displayRequest&&readEpoch===mutationEpoch()&&options?.rememberNavigation!==false&&!index.rotation){
   this.displayRequest++;
   this.displayYears={key:readKey,salt:readSalt,scope,epoch:readEpoch,index:copy(index),docs:copy(docs),versions:copy(versions)};
  }
  if(editSnapshot){
   if(this.unlocked()!==editSnapshot.key||this.salt!==editSnapshot.salt||(this.snapshotScope&&readEpoch!==mutationEpoch()))
    throw new Error('明細の読み込み中に保管庫が変更されました。最新データを確認してください。');
   options?.onEmployerDirectory?.(validateEmployerDirectory(index.employers??[]));
   return editSnapshot.records;
  }
  options?.onVerifiedIndex?.(verifiedIndex);
  return this.records(options?.recordId);
 }
 records(recordId?:number):CloudRecord[] {
  // 年度移動が途中で止まった場合、同じIDはリビジョンが大きい方を採用。
  // move時の墓標は別年度の明細を削除しない。
  return this.recordsFromDocuments(this.shards,recordId);
 }
 private async commit(year:string,changed:AnnualDocument,checkRemote?:(remote:AnnualDocument)=>void,checkIndex?:(index:Index)=>void,knownExistingYear=false,reuseVerifiedTarget=false,confirmReceipt=false):Promise<IndexObservation|undefined> {
  const existingYearChecked=knownExistingYear&&this.index.years.includes(year)||await this.prepareYearForWrite(year);
  const base=copy(this.shards.get(year)??emptyDoc());
  for(let retry=0;retry<5;retry++) {
   // The existing-year preparation read is this attempt's fresh index guard.
   // On creation or every ETag conflict retry, repeat the remote lock/generation check.
   if(!existingYearChecked||retry>0)await this.readIndex();
   let remote:AnnualDocument,file:VerifiedFileVersion|null;
   const prior=this.shardVersions.get(year),cached=this.shards.get(year);
   const verifiedTarget=knownExistingYear&&retry===0&&prior&&cached&&this.shardKey===this.key&&this.shardSalt===this.salt&&this.shardGeneration===this.index.generation;
   if(reuseVerifiedTarget&&verifiedTarget&&prior.id&&prior.etag&&Number.isSafeInteger(prior.size)&&prior.size!>0&&typeof this.graph.readIfChanged==='function'){
    // The immediately preceding locked full refresh proved this exact body and
    // version. The existing conditional upload session rejects a changed ETag.
    // On collision the next attempt MUST read the live target again.
    remote=copy(cached);file=prior;
   }else if(verifiedTarget&&typeof this.graph.readIfChanged==='function'){
    const fresh=await this.graph.readIfChanged(this.storagePath('statements'),`${year}.enc`,MAX_YEAR,prior,true);
    if(fresh===undefined){remote=copy(cached);file=prior;}
    else if(fresh===null){remote=emptyDoc();file=null;}
    else {const read=await this.readYear(year,this.index,fresh);remote=read.doc;file=read.file;}
   }else{const read=await this.readYear(year);remote=read.doc;file=read.file;}
   if(knownExistingYear&&!file)throw new Error('保存対象の年度ファイルが見つかりません。再読み込みしてください。');
   checkRemote?.(remote);
   const merged=validateDoc(mergeAnnual(base,changed,remote),year);
   // Refresh the root lock after the annual GET and encryption. A different
   // device may have started rotation while we were awaiting either operation.
   const writeKey=this.unlocked(),writeSalt=this.salt,writeGeneration=this.index.generation;
   const encrypted=await encryptJson('year',merged,writeKey,writeSalt);
   const latestIndex=await this.readIndex();
   if(this.unlocked()!==writeKey||this.salt!==writeSalt||this.index.generation!==writeGeneration)throw new Error('保存前に保管庫が変更されました。再読み込みしてください。');
   if(knownExistingYear&&!latestIndex.index.years.includes(year))throw new Error('保存対象の年度が索引から変更されました。再読み込みしてください。');
   checkIndex?.(latestIndex.index);
   try {
    const receipt=await this.graph.write(this.storagePath('statements'),`${year}.enc`,encrypted,file,MAX_YEAR);
    // Only the ordinary single-year path, already guarded by a locked full
    // refresh and followed by source verification, can adopt a final PUT receipt.
    // Creation, retries, complex writes and incomplete receipts retain readback.
    const receiptVerified=Boolean(confirmReceipt&&reuseVerifiedTarget&&verifiedTarget&&file&&receipt&&
     receipt.id===file.id&&receipt.name===`${year}.enc`&&typeof receipt.etag==='string'&&receipt.etag.trim()&&receipt.etag!==file.etag&&
     receipt.size===new TextEncoder().encode(encrypted).byteLength);
    const readSavedYear=():Promise<Awaited<ReturnType<PayrollVault['readYear']>>>=>receiptVerified&&receipt
     ?Promise.resolve({doc:merged,file:{...receipt,text:encrypted}})
     :this.readYear(year,this.index,undefined,true);
    const verify=await readSavedYear();
    if(!verify.file)throw new Error('保存後に年別明細が見つかりません。');
    if(annualReadbackSignature(verify.doc)!==annualReadbackSignature(merged))
     throw new Error('年別明細の保存結果が一致しません。金額・勤務先ID・削除履歴などの変更結果を確認できないため、再読み込みしてください。');
    // If rotation started during the PUT/readback, never report success or
    // cache a snapshot that may belong to the superseded generation.
    // The final receipt path will bracket the complete inventory with this
    // pre-write root and a fresh closing read. All other paths retain the
    // immediate post-write index check.
    if(!receiptVerified)await this.readIndex();
    if(receiptVerified&&(this.unlocked()!==writeKey||this.salt!==writeSalt||this.index.generation!==writeGeneration||!latestIndex.index.years.includes(year)))
     throw new Error('保存後に保管庫または索引の年度が変更されました。最新データを確認してください。');
    this.shards.set(year,verify.doc);
    // The exact final upload receipt or authenticated read-back proved this shard.
    if(this.shardKey===this.key&&this.shardSalt===this.salt&&this.shardGeneration===this.index.generation)
      this.shardVersions.set(year,{id:verify.file.id,etag:verify.file.etag,size:verify.file.size});
    return receiptVerified?latestIndex:undefined;
   }catch(e){if(isCollision(e))continue;throw e;}
  }
  throw new Error(`${year}年の同時更新が続いています。再試行してください。`);
 }
 private async storeOriginal(record:SavedPayrollRecord,uuid:string,month:string,progress?:(stage:string,percent?:number)=>void,allowReceipt=false):Promise<VerifiedFileVersion|void> {
  const key=this.unlocked();
  progress?.('原本PDFを暗号化しています…');
  const bytes=new Uint8Array(await record.pdf.arrayBuffer());
  if(!allowReceipt||!hasVerifiedUploadPdfHash(record.pdf,record.fileHash)){
   const digest=await crypto.subtle.digest('SHA-256',bytes);
   if([...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('')!==record.fileHash)
    throw new Error('保存するPDF原本のSHA-256が一致しません。');
  }
  const encrypted=await encryptBytes('original',bytes,key);
  const [year,mm]=month.split('-');
  progress?.('暗号化PDFをOneDriveへ送信しています…');
  try{const receipt=await this.graph.write(this.storagePath('originals',year,mm),`${uuid}.enc`,encrypted,null,MAX_ORIGINAL,(sent,total)=>{
   if(sent>0){const percent=Math.round(sent/total*100);progress?.(`暗号化PDFの送信 ${percent}%`,percent);}
  });
   if(allowReceipt&&receipt){progress?.('PDF原本の保存応答を確認しました');return {id:receipt.id,etag:receipt.etag,size:receipt.size};}
  }
  catch(e){
   if(!isCollision(e))throw e;
   const existing=await this.graph.read(this.storagePath('originals',year,mm),`${uuid}.enc`,MAX_ORIGINAL);
   if(!existing)throw new Error('既存原本を照合できません。');
   const restored=await decryptBytes('original',existing.text,key);
   if(restored.length!==bytes.length||restored.some((b,i)=>b!==bytes[i]))throw new Error('同じ原本IDに異なるPDFが保存されています。');
   return {id:existing.id,etag:existing.etag,size:existing.size}; // Existing authenticated bytes were already compared.
  }
  progress?.('暗号化PDFを読み戻して照合しています…');
  const check=await this.graph.read(this.storagePath('originals',year,mm),`${uuid}.enc`,MAX_ORIGINAL);
  if(!check)throw new Error('暗号化原本を読み戻せません。');
  const decoded=await decryptBytes('original',check.text,key);
  if(decoded.length!==bytes.length||decoded.some((b,i)=>b!==bytes[i]))throw new Error('原本PDFの読み戻し照合に失敗しました。');
  return {id:check.id,etag:check.etag,size:check.size};
 }
 /**
  * 複数の新規明細を1回のバッチとして保存する。暗号化PDFは最大2件並列、
  * 解析JSONは対象年度ごとに確定する。
  * 通常登録の原本は確定応答を利用し、復元・不完全な応答では読み戻す。年度ETag・3方向マージは維持。
  * 一部失敗時にOneDrive全体の原子性は保証できないので成功扱いにしない。
  */
 private assertRecordLimits(records:readonly CloudRecord[]):void {
  if(records.length>MAX_RECORDS)throw new Error('給与明細の保存上限2000件を超えます。');
  if(records.reduce((sum,r)=>sum+r.pdfSize,0)>MAX_TOTAL_PDF_BYTES)throw new Error('PDF原本の合計が480MiBを超えます。');
 }
 async saveBatch(records:SavedPayrollRecord[],progress?:PayrollSaveProgress,expectedExisting?:readonly CloudRecord[],authorized:()=>boolean=()=>true,state?:PayrollWriteState,uploadPreflight?:(baseline?:readonly CloudRecord[],initialInventory?:DetachedOriginalReport)=>Promise<{inventory:DetachedOriginalReport;matches:readonly DetachedUploadMatch[];scope?:readonly string[]}>,lockedInventoryScope?:readonly string[],checkEmployers?:(directory:EmployerEntry[])=>void):Promise<void> {
  const emit=(phase:PayrollSavePhase,title:string,count='',percent:number|null=null)=>progress?.({phase,title,count,percent});
  emit(0,'保存ロックを取得中');
  await this.graph.withWriteLock(async()=>{
  emit(0,'保存済みデータを再確認中');
  this.unlocked();
  if(!records.length)return;
  const ids=new Set<number>(),hashes=new Set<string>(),accepted:SavedPayrollRecord[]=[];
  for(const record of records) {
   if(!idOkay(record.id)||ids.has(record.id)||this.records().some(r=>r.id===record.id))
    throw new Error('保存対象の明細IDが重複しています。');
   if(!record.fileHash||!/^[a-f0-9]{64}$/.test(record.fileHash))throw new Error('PDFのSHA-256が必要です。');
   if(hashes.has(record.fileHash)||accepted.some(r=>payrollPeriodsConflict(r,record)))throw new Error('バッチ内に重複する明細または勤務先ID未確認の明細があります。');
   ids.add(record.id);hashes.add(record.fileHash);accepted.push(record);
   shardYear(record);validatePaymentDate(record);
  }
  const added:CloudRecord[]=[];
  const snapshot=(items:readonly CloudRecord[])=>canonicalJson([...items].sort((a,b)=>a.id-b.id));
  let baseline=expectedExisting;
  const checkBaseline=(current:readonly CloudRecord[])=>{
   if(!authorized()||(baseline&&snapshot(current)!==snapshot([...baseline,...added])))
    throw new Error('保存前の照合後に明細または認証状態が変更されました。再検査してください。');
  };
  const initialInventory=expectedExisting&&uploadPreflight&&lockedInventoryScope
    ?await this.inspectDetachedOriginals(true,lockedInventoryScope,undefined,true):undefined;
  const preflightBaseline=initialInventory?this.records():expectedExisting?await this.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,rememberNavigation:false}):undefined;
  if(preflightBaseline&&!uploadPreflight)checkBaseline(preflightBaseline);
  // Ordinary upload preflight runs under the same lock as the writes, so a
  // second client cannot leave another detached copy between the two stages.
  const reusable=new Map<string,DetachedUploadMatch>();
  const evidence=await uploadPreflight?.(preflightBaseline,initialInventory);
  // The ordinary caller revalidates the duplicate/skip decision against the
  // locked inventory, including legacy hashes. Only then adopt unrelated changes.
  if(preflightBaseline&&uploadPreflight){
   baseline=preflightBaseline;
   checkBaseline(preflightBaseline);
   if(records.some(candidate=>preflightBaseline.some(r=>r.id===candidate.id||r.fileHash===candidate.fileHash||payrollPeriodsConflict(r,candidate))))
    throw new Error('保存前の照合後に明細が変更されました。再検査してください。');
  }
  let reusedDetachedBoundary=false;
  if(evidence?.matches.length){
   const matches=evidence.matches.filter(match=>hashes.has(match.fileHash)).sort((a,b)=>a.original.month.localeCompare(b.original.month)||a.original.uuid.localeCompare(b.original.uuid)||a.original.id.localeCompare(b.original.id));
   // Stable month/UUID/item order; only one candidate is reused after the
   // existing authenticated version/content checks. Leave all others untouched.
   for(const match of matches){
    if(!reusable.has(match.fileHash))reusable.set(match.fileHash,match);
   }
   // One fully matched scoped upload performs no original write. Move the
   // final strict inventory AFTER the authenticated original read (and
   // individual probe for unknown or changed versions) and adopt
   // its complete annual observation as the post-original boundary.
   const reuseBoundary=Boolean(state&&initialInventory&&evidence.scope?.length===1&&records.length===1&&reusable.size===1);
   const verifyMatches=async(inventory:DetachedOriginalReport,finalInventoryFollows=false)=>{
    for(const record of records){
     const match=reusable.get(record.fileHash!);if(!match)continue;
     await this.verifyDetachedUploadMatch(inventory,match,record,finalInventoryFollows);
    }
   };
   if(reuseBoundary)await verifyMatches(evidence.inventory,true);
   const priorRoot=this.verifiedIndex;
   const opening=reuseBoundary&&priorRoot&&priorRoot.key===this.unlocked()&&priorRoot.salt===this.salt&&priorRoot.file.etag===evidence.inventory.indexEtag&&(priorRoot.index.generation??'')===evidence.inventory.generation
    ?{index:priorRoot.index,file:priorRoot.file}:undefined;
   const inventory=await this.inspectDetachedOriginals(true,evidence.scope,undefined,reuseBoundary,opening);
   if(!same(inventory,evidence.inventory))throw new Error('原本一覧か年別明細が更新されました。再検査してください。');
   if(!reuseBoundary)await verifyMatches(inventory);
   reusedDetachedBoundary=reuseBoundary;
  }
  // An exact final inventory was checked above (or by the preflight for
  // non-matching originals). Keep only hints bound to that observation.
  const hintKey=this.unlocked(),hintSalt=this.salt,hintGeneration=this.index.generation??'';
  const retainHints=Boolean(state&&initialInventory&&records.length===1&&evidence?.scope?.length===1);
  const scanHints=evidence?this.detachedInspectionHints.get(evidence.matches):undefined;
  if(evidence)this.detachedInspectionHints.delete(evidence.matches);
  const savedHints:OriginalHint[]=retainHints&&scanHints&&evidence&&scanHints.key===hintKey&&scanHints.salt===hintSalt&&scanHints.generation===hintGeneration&&scanHints.indexEtag===evidence.inventory.indexEtag
   ?scanHints.hints.filter(hint=>evidence.inventory.originals.some(item=>originalHintIdentity(hintGeneration,item)===originalHintIdentity(hintGeneration,hint))):[];
  const completed:CloudRecord[]=new Array(records.length);
  let next=0,originalsDone=0,firstFailure:unknown=null,onlyRejectedWrites=true;
  // 独立したPDFのみ少数並列。失敗したら新規投入を止め、処理中は終わるまで待つ。
  const uploadWorker=async():Promise<void>=>{
   while(firstFailure===null) {
    const i=next++;
    if(i>=records.length)return;
    const record=records[i],reuse=reusable.get(record.fileHash!)?.original,originalId=reuse?.uuid??crypto.randomUUID(),month=reuse?.month??record.form.targetMonth;
    try {
     if(!authorized())throw new Error('認証状態が変更されました。');
     emit(1,'PDF原本を暗号化中',`${i+1} / ${records.length}件 · `);
     if(!reuse){
      const version=await this.storeOriginal(record,originalId,month,(stage,percent)=>emit(1,percent===undefined?stage:'OneDriveへ保存中',`${i+1} / ${records.length}件 · `,percent??null),Boolean(uploadPreflight));
      if(retainHints&&this.unlocked()===hintKey&&this.salt===hintSalt&&(this.index.generation??'')===hintGeneration){
       const hint=originalHint(hintGeneration,month,originalId,record.fileHash!,version);if(hint)savedHints.push(hint);
      }
     }
     const {pdf,...summary}=record;
     completed[i]={...summary,pdfSize:pdf.size,pdfType:pdf.type,originalId,originalMonth:month};
     originalsDone++;
     emit(1,'PDF原本の保存・照合',`${originalsDone} / ${records.length}件 · `);
    }catch(error){
     if(!(error instanceof GraphWriteRejectedError))onlyRejectedWrites=false;
     if(firstFailure===null)firstFailure=error;
    }
   }
  };
  await Promise.all(Array.from({length:Math.min(2,records.length)},()=>uploadWorker()));
  if(firstFailure!==null) {
   // All workers have settled. No annual write has begun; verified originals
   // remain detached. A rejected mutation is not a failed readback or lost reply.
   // The Graph checkpoint itself refuses to advance while any write is uncertain.
   if(state&&originalsDone>0&&onlyRejectedWrites&&authorized())await this.graph.markUploadCheckpoint();
   if(state&&originalsDone===0&&firstFailure instanceof Error)throw firstFailure;
   const msg=firstFailure instanceof Error?firstFailure.message:String(firstFailure);
   throw new Error(`PDF原本 ${originalsDone}/${records.length}件の保存・照合後に失敗しました。解析明細は未確定ですが、暗号化原本が一部OneDriveに残っている可能性があります。原因: ${msg}`,{cause:firstFailure});
  }

  if(state)await this.graph.markUploadCheckpoint();
  // 原本の全件検証後、最新の索引と全年度ETagを確認して重複・容量を検証。
  // 変更のない年度だけ復号済み本文を再利用。直後の初回年度保存と照合を共有する。
  // 保存本体は commit() のライブ索引、最新年度本文、条件付きETag書込で保護する。
  const verifiedBatchRefresh=()=>this.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,rememberNavigation:false});
  // 別端末が間に保存した同一給与の存在をここで検出する。
  emit(2,'最新の明細と競合を確認中');
  let current:CloudRecord[];
  try { current=reusedDetachedBoundary?this.records():await verifiedBatchRefresh(); }
  catch(error) {
   const msg=error instanceof Error?error.message:String(error);
   throw new Error(`原本${records.length}件の保存・照合は完了しましたが、年度データの再取得に失敗しました。解析明細は未確定で、暗号化原本だけが残っている可能性があります。原因: ${msg}`,{cause:error});
  }
  checkBaseline(current);
  const collides=(candidate:CloudRecord,remote:readonly CloudRecord[]):boolean=>remote.some(r=>
   r.id!==candidate.id&&(r.fileHash===candidate.fileHash||payrollPeriodsConflict(r,candidate)));
  for(const rec of completed)if(current.some(r=>r.id===rec.id)||collides(rec,current))
   throw new Error('別端末で同じ明細またはIDが保存されました。原本は保持し、解析明細の確定を中止しました。');
  this.assertRecordLimits([...current,...completed]);

  const grouped=new Map<string,CloudRecord[]>();
  for(const rec of completed) {
   const year=shardYear(rec);
   const list=grouped.get(year)??[];list.push(rec);grouped.set(year,list);
  }
  let committed=0;
  let receiptRoot:IndexObservation|undefined;
  const shareFinalBoundary=Boolean(state&&uploadPreflight&&expectedExisting);
  // Extend the existing single final update proof only to ordinary all-new
  // batches within one existing fiscal year. The locked inventory must be the
  // exact evidence used by preflight; no detached reuse, skips or legacy hash
  // recovery. All originals are settled and all selected Blobs authenticated.
  const ordinaryMultiRecordCommit=Boolean(records.length>1&&shareFinalBoundary&&initialInventory&&
   evidence?.inventory===initialInventory&&!evidence.matches.length&&!initialInventory.originals.length&&
   grouped.size===1&&[...grouped.keys()].every(year=>this.index.years.includes(year))&&
   baseline?.every(r=>Boolean(r.fileHash))&&records.every(r=>hasVerifiedUploadPdfHash(r.pdf,r.fileHash)));
  const reuseTarget=Boolean(state&&initialInventory&&records.length===1&&(!evidence?.matches.length||reusedDetachedBoundary))||ordinaryMultiRecordCommit;
  const confirmReceipt=shareFinalBoundary&&grouped.size===1&&(records.length===1||ordinaryMultiRecordCommit);

  const confirmPayroll=(after:CloudRecord[])=>{
   checkBaseline(after);
   try{this.assertRecordLimits(after);}catch(error){throw new Error('保存直後に別端末との同時更新で上限超過を検出しました。明細は保存済みの可能性があります。追加操作せず確認してください。',{cause:error});}
   if(state)state.payrollSaved=true;
  };
  try {
   for(const [year,items] of grouped) {
    emit(2,'年度データを保存・検証中',`${committed} / ${records.length}件 · `);
    // The original/post-commit boundary is also the next pre-commit boundary.
     // No cloud operation occurs between these boundaries; commit still reads
     // the live target year and index, and post-commit checks all years.
     const latest=current;
     checkBaseline(latest);
     if(items.some(rec=>latest.some(r=>r.id===rec.id||collides(rec,latest))))
      throw new Error('別端末が明細を追加しました。重複があるため保存を中止しました。');
     this.assertRecordLimits([...latest,...items]);
     const doc=copy(this.shards.get(year)??emptyDoc());
     doc.records.push(...items);
     if(savedHints.length&&this.unlocked()===hintKey&&this.salt===hintSalt&&(this.index.generation??'')===hintGeneration)
      doc.originalHints=mergeOriginalHints(originalHints(doc.originalHints).filter(h=>h.generation===hintGeneration),savedHints);
     receiptRoot=await this.commit(year,doc,remote=>{
      if(!authorized()||(baseline&&snapshot(remote.records)!==snapshot([...baseline,...added].filter(r=>shardYear(r)===year))))
       throw new Error('保存前の照合後に年度明細が変更されました。再検査してください。');
      for(const rec of items)if(remote.records.some(r=>r.id===rec.id)||collides(rec,remote.records))
       throw new Error(`${year}年度に別端末が同じ給与を保存しました。重複登録を防ぐため中止しました。`);
      this.assertRecordLimits([...this.records().filter(r=>!remote.records.some(x=>x.id===r.id)),...remote.records,...items]);
     },records.length>1&&initialInventory&&checkEmployers?index=>checkEmployers(validateEmployerDirectory(index.employers??[])):undefined,
       this.index.years.includes(year),reuseTarget,confirmReceipt);
    committed+=items.length;added.push(...items);
    if(state&&!receiptRoot)await this.graph.markUploadCheckpoint();
    // The final ordinary-upload boundary is confirmed below.
    if(!shareFinalBoundary||committed!==records.length){
     const after=await verifiedBatchRefresh();
     checkBaseline(after);current=after;
     try{this.assertRecordLimits(after);}catch(error){throw new Error('保存直後に別端末との同時更新で上限超過を検出しました。明細は保存済みの可能性があります。追加操作せず確認してください。',{cause:error});}
    }
    emit(2,'年度データを保存・検証中',`${committed} / ${records.length}件 · `);
   }
   emit(4,'保存結果を確認中');
   await this.confirmAuthoritativeWrite(after=>{
    for(const item of completed){
     const physical=[...this.shards.values()].flatMap(d=>d.records.filter(r=>r.id===item.id));
     if(physical.length!==1||canonicalJson(physical[0])!==canonicalJson(item))throw new Error('保存後の明細が一致しません。');
    }
    confirmPayroll(after);
   },receiptRoot);
  }catch(error){
   throw new Error('給与明細の保存結果を確定できません。再登録せず最新データを確認してください。'+(error instanceof Error?` ${error.message}`:''),{cause:error});
  }
  },state);
  emit(4,`${records.length}件のOneDrive保存が完了しました`);
 }
 async reconcileUploadLock(state:PayrollWriteState):Promise<void>{this.unlocked();await this.graph.reconcileUploadLock(state);}
 /** 旧暗号ファイルは上書きせず、新世代を全件検証してからルート索引だけを切り替える。
  * OneDriveの世代をまたいだ一括トランザクションは存在しないので、競合を禁止し
  * 切替前のエラーでは旧索引へ戻す。切替後の不明応答は必ず読戻して判定する。 */
 async changePassphrase(currentPassphrase:string,newPassphrase:string,onProgress?:(step:string)=>void):Promise<{key:CryptoKey;salt:string;generation:string}> {
  return this.graph.withWriteLock(async()=>{
  this.unlocked();
  if(this.rotationId)throw new Error('パスフレーズ変更はすでに実行中です。');
  if([...newPassphrase].length<12)throw new Error('新しいパスフレーズは12文字以上にしてください。');
  if(currentPassphrase===newPassphrase)throw new Error('新しいパスフレーズは現在と異なるものにしてください。');
  const oldKey=this.unlocked(),oldSalt=this.salt;
  const root=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
  if(!root||envelopeSalt(root.text)!==oldSalt)throw new Error('クラウドの暗号索引が変更されました。');
  const entered=await deriveKey(currentPassphrase,oldSalt);
  const originalIndex=validateIndex(await decryptJson<Index>('index',root.text,entered));
  this.ensureRotationAllowed(originalIndex);
  const orphans=await this.inspectOrphanYears();
  if(orphans.length)throw new Error(`索引未登録の年度ファイル（${orphans.map(v=>v.year).join('、')}年度）が存在します（空の年度ファイルを含みます）。パスフレーズを変更する前に、設定画面の「年度データの復旧」で確認・復旧してください。`);
  const originalInventory=await this.listOriginalFiles(originalIndex);
  const yearEndInventory=await this.listYearEndFiles(originalIndex);
  const gen=crypto.randomUUID(),newSalt=createSalt(),newKey=await deriveKey(newPassphrase,newSalt);
  const lockedIndex:Index={...originalIndex,rotation:{id:gen,startedAt:Date.now()}};
  const lockedText=await encryptJson('index',lockedIndex,oldKey,oldSalt);
  let locked=false,completed=false;
  try {
   onProgress?.('変更中の編集を停止しています…');
   await this.graph.write(['payroll'],'index.enc',lockedText,root,MAX_INDEX);
   this.peopleDisplay=undefined;this.rotationId=gen;locked=true;this.index=lockedIndex;
   const lockedRemote=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
   if(!lockedRemote||!same(validateIndex(await decryptJson<Index>('index',lockedRemote.text,oldKey)),lockedIndex))throw new Error('変更ロックの確認に失敗しました。');
   const lockedOrphans=await this.inspectOrphanYears();
   if(lockedOrphans.length)throw new Error('変更ロック中に索引未登録の年度を検出しました。旧索引を復旧して中断します。');
   if(!same(await this.listOriginalFiles(originalIndex),originalInventory))throw new Error('PDF原本の一覧が変更されました。旧鍵を保持して中断します。');
   // 復旧用の元索引。旧原本も保持するので、失敗後も旧パスフレーズで復旧可能。
   await this.graph.write(['payroll','versions',gen,'recovery'],'previous-index.enc',root.text,null,MAX_INDEX,undefined,false);
   const sources:Array<{path:string[];name:string;etag:string;size?:number}>=[];
   const activeOriginals=new Map<string,CloudRecord[]>();
   let total=originalIndex.years.length;
   // 元の年度・給与情報を、ロックした状態でスナップショットとして取得。
   const annual:Array<{year:string;doc:AnnualDocument}>=[];
   for(const year of originalIndex.years) {
    const path=this.pathFor(originalIndex,'statements');
    const old=await this.graph.read(path,`${year}.enc`,MAX_YEAR);
    if(!old)throw new Error(`${year}年度の元データが見つかりません。`);
    const doc=validateDoc(await decryptJson<AnnualDocument>('year',old.text,oldKey),year);
    annual.push({year,doc});sources.push({path,name:`${year}.enc`,etag:old.etag,size:old.size});
    for(const rec of doc.records){const name=`${rec.originalMonth}/${rec.originalId}`;activeOriginals.set(name,[...(activeOriginals.get(name)??[]),rec]);}
   }
   const retainedIds=new Set(originalInventory.map(file=>`${file.month}/${file.uuid}`));
   for(const key of activeOriginals.keys())if(!retainedIds.has(key))throw new Error('現行明細が参照するPDF原本が一覧にありません。鍵変更を中断します。');
   total+=originalInventory.length;
   total+=yearEndInventory.length;
   let done=0;
   const staged=async(kind:'year'|'original'|'assist-index'|'assist-profile'|'assist-year'|'assist-original',path:string[],name:string,clear:Uint8Array,limit:number):Promise<void>=>{
    const text=await encryptBytes(kind,clear,newKey,(kind==='original'||kind==='assist-original')?undefined:newSalt);
    await this.graph.write(path,name,text,null,limit);
    const verified=await this.graph.read(path,name,limit);
    if(!verified)throw new Error('新しい暗号ファイルの読み戻しに失敗しました。');
    const output=await decryptBytes(kind,verified.text,newKey);
    if(output.length!==clear.length||output.some((byte,i)=>byte!==clear[i]))throw new Error('新しい暗号ファイルの照合に失敗しました。');
    done++;onProgress?.(`新しい鍵で暗号化・照合中：${done}/${total}ファイル`);
   };
   for(const {year,doc} of annual){
    // Original versions belong to the old generation; do not carry their hints.
    delete doc.originalHints;
    const clear=new TextEncoder().encode(JSON.stringify(doc));
    await staged('year',['payroll','versions',gen,'statements'],`${year}.enc`,clear,MAX_YEAR);
   }
   // Deleted and upload-interrupted PDFs have no active record, but still belong to the
   // encrypted archive. Re-encrypt ALL original files, not just referenced ones.
   for(const entry of originalInventory){
    const {month,uuid,path,name}=entry;
    const old=await this.graph.read(path,name,MAX_ORIGINAL);
    if(!old||old.etag!==entry.etag||old.size!==entry.size)throw new Error('PDF原本が鍵変更中に変更されました。');
    const clear=await decryptBytes('original',old.text,oldKey);
    if(clear.length<1)throw new Error('PDF原本を復号できません。');
    const metadata=activeOriginals.get(`${month}/${uuid}`)??[];
    for(const rec of metadata){
     if(clear.length!==rec.pdfSize)throw new Error('PDF原本のサイズが明細データと一致しません。');
     if(!rec.fileHash||!/^[a-f0-9]{64}$/.test(rec.fileHash))throw new Error('PDF原本のSHA-256が欠落または不正です。鍵変更を中止しました。');
     {
      const digest=await crypto.subtle.digest('SHA-256',new Uint8Array(clear));
      const hash=[...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('');
      if(hash!==rec.fileHash)throw new Error('PDF原本のハッシュが一致しません。');
     }
    }
    sources.push({path,name,etag:old.etag,size:old.size});
    const [yyyy,mm]=month.split('-');
    await staged('original',['payroll','versions',gen,'originals',yyyy,mm],name,clear,MAX_ORIGINAL);
   }
   // Third-party documents are never inserted into the personal annual records.
   for(const asset of yearEndInventory){
    const limit=asset.kind==='assist-original'?MAX_ORIGINAL:asset.kind==='assist-year'?MAX_YEAR:asset.kind==='assist-index'?4_000_000:MAX_INDEX;
    const prior=await this.graph.read(asset.path,asset.name,limit);
    if(!prior||prior.etag!==asset.etag||prior.size!==asset.size)throw new Error('年末調整データが鍵変更中に更新されました。');
    const clear=await decryptBytes(asset.kind,prior.text,oldKey);
    sources.push({path:asset.path,name:asset.name,etag:prior.etag,size:prior.size});
    await staged(asset.kind,['payroll','versions',gen,'year-end-assist',...asset.relative],asset.name,clear,limit);
   }
   if(!same(await this.listYearEndFiles(originalIndex),yearEndInventory))throw new Error('鍵変更中に第三者の給与データが変更されました。旧索引を保持して中断します。');
   // A new original created between listing and cutover must not be silently abandoned.
   if(!same(await this.listOriginalFiles(originalIndex),originalInventory))throw new Error('鍵変更中にPDF原本が増減しました。旧索引を保持して中断します。');
   if((await this.inspectOrphanYears()).length)throw new Error('鍵変更中に索引未登録の年度が追加されました。旧索引を保持して中断します。');
   onProgress?.('他端末からの同時更新を確認しています…');
   for(const src of sources){
    const now=await this.graph.metadata(src.path,src.name);
    if(!now||now.etag!==src.etag||now.size!==src.size)throw new Error('変更中に別端末の給与データが更新されました。旧データを維持して中止します。');
   }
   const nextIndex:Index={format:originalIndex.format,years:[...originalIndex.years],generation:gen,...(originalIndex.employers!==undefined?{employers:copy(originalIndex.employers)}:{}),...(originalIndex.originalTrashHistory!==undefined?{originalTrashHistory:copy(originalIndex.originalTrashHistory)}:{})};
   const currentRoot=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
   if(!currentRoot||!same(validateIndex(await decryptJson<Index>('index',currentRoot.text,oldKey)),lockedIndex))throw new Error('保管庫の変更ロックが別端末から変更されました。');
   onProgress?.('暗号索引を新しい鍵に切り替えています…');
   const newIndexText=await encryptJson('index',nextIndex,newKey,newSalt);
   await this.graph.write(['payroll'],'index.enc',newIndexText,currentRoot,MAX_INDEX);
   const verified=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
   if(!verified||!same(validateIndex(await decryptJson<Index>('index',verified.text,newKey)),nextIndex))throw new Error('新しい索引の読み戻し確認に失敗しました。');
   this.legacyDigests.clear();this.verifiedIndex=null;this.key=newKey;this.salt=newSalt;this.index=nextIndex;this.firstDashboardIndexUntil=0;completed=true;
   onProgress?.('パスフレーズ変更を完了しました。');
   return {key:newKey,salt:newSalt,generation:gen};
  } catch(error) {
   // 保存確定直後にネットワークが切れた場合、切替成功を確認してから結果を返す。
   if(locked && !completed){
    let recoveryError='';
    try {
     const current=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
     if(current) {
      if(envelopeSalt(current.text)===newSalt){
       const index=validateIndex(await decryptJson<Index>('index',current.text,newKey));
       if(index.generation===gen&&!index.rotation){
        this.legacyDigests.clear();this.verifiedIndex=null;this.key=newKey;this.salt=newSalt;this.index=index;this.firstDashboardIndexUntil=0;completed=true;
        onProgress?.('通信が中断しましたが、新しい暗号索引の保存を確認できました。');
        return {key:newKey,salt:newSalt,generation:gen};
       }
      }
      if(envelopeSalt(current.text)===oldSalt){
       const index=validateIndex(await decryptJson<Index>('index',current.text,oldKey));
       if(index.rotation?.id===gen){
        await this.graph.write(['payroll'],'index.enc',await encryptJson('index',originalIndex,oldKey,oldSalt),current,MAX_INDEX);
        this.index=originalIndex;
       }
      }
     }
    }catch(recovery){recoveryError=recovery instanceof Error?recovery.message:'通信エラー';}
    if(recoveryError)throw new Error('パスフレーズ変更が中断され、旧索引への復元も確認できません。再読み込みせず、保管庫の状態を確認してください。原因: '+recoveryError,{cause:error});
   }
   throw error;
  }finally{this.rotationId=null;}
  });
 }
 /** 旧鍵による未完了の変更ロックを明示的に取り消す。10分以上経過後のみ許可する。 */
 async recoverInterruptedChange(passphrase:string):Promise<boolean> {
  return this.graph.withWriteLock(async()=>{
  const file=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
  if(!file)return false;
  const salt=envelopeSalt(file.text),key=await deriveKey(passphrase,salt);
  const index=validateIndex(await decryptJson<Index>('index',file.text,key));
  if(!index.rotation)return false;
  if(Date.now()-index.rotation.startedAt<30*60*1000)throw new Error('ほかのタブで変更が進行中の可能性があります。30分後に再確認してください。');
  const prior={...index};delete prior.rotation;
  await this.graph.write(['payroll'],'index.enc',await encryptJson('index',prior,key,salt),file,MAX_INDEX);
  const verify=await this.graph.read(['payroll'],'index.enc',MAX_INDEX);
  if(!verify||!same(validateIndex(await decryptJson<Index>('index',verify.text,key)),prior))throw new Error('復旧後の索引を確認できません。');
  return true;
  });
 }
 /** 旧暗号ファイルの整理候補。現行索引・保存世代を対象から除外する。 */
 async inspectOldEncryptedData():Promise<{generation:string;indexEtag:string;targets:Array<{parent:string[];item:CloudFolderItem}>;files:number;bytes:number}> {
  this.unlocked();
  const {index,file}=await this.readIndex();
  if(index.rotation)throw new Error('パスフレーズ変更中は整理できません。');
  if(!index.generation)throw new Error('保存世代の変更履歴がありません。旧暗号領域の削除は不要です。');
  const gen=index.generation;
  if((await this.inspectOrphanYears()).length)throw new Error('索引未登録の年度が残っています。先に復旧してから旧暗号データを整理してください。');
  // Check live references even for old copies with a receipt. An unexplained
  // missing current original must never be mistaken for approved deletion.
  const activeReport=await this.inspectDetachedOriginals();
  if(activeReport.indexEtag!==file.etag)throw new Error('原本検査中に索引が変更されました。');
  const evidence=new Set((index.originalTrashHistory??[]).map(trashEvidenceKey));
  // Every old original needs a current authenticated copy or exact evidence
  // of confirmed trash. Unknown/changed old files remain protected.
  const currentOriginalInventory=await this.listOriginalFiles(index);
  const retainedOriginals=new Set(currentOriginalInventory.map(file=>`${file.month}/${file.uuid}`));
  // Deleted and unreferenced PDFs have no current statement record. Authenticate
  // their ciphertext as well, rather than treating a matching filename as proof.
  for(const entry of currentOriginalInventory){
   const encrypted=await this.graph.read(entry.path,entry.name,MAX_ORIGINAL);
   if(!encrypted||encrypted.etag!==entry.etag||encrypted.size!==entry.size)
    throw new Error(`現行PDF原本 ${entry.month}/${entry.uuid} が検査中に変更されました。整理を中断します。`);
   const clear=await decryptBytes('original',encrypted.text,this.unlocked());
   if(clear.byteLength<1)throw new Error('現行のPDF原本が空です。旧暗号領域の整理を中断します。');
  }

  const verifyOldStatements=async(oldIndex:Index):Promise<void>=>{
   for(const file of await this.graph.listFolder(this.pathFor(oldIndex,'statements'))??[]){
    if(file.folder||!/^(19|20|21)\d{2}\.enc$/.test(file.name))throw new Error('旧年度ファイルに未知の項目があります。整理を中断します。');
    if(!index.years.includes(file.name.slice(0,-4)))throw new Error(`${file.name} は現行索引に登録されていません。旧世代に未移行の年度明細がある可能性があるため、フォルダーを削除できません。`);
   }
  };
  const verifyOldOriginals=async(oldIndex:Index):Promise<void>=>{
   for(const file of await this.listOriginalFiles(oldIndex)){
    if(!retainedOriginals.has(`${file.month}/${file.uuid}`)&&!evidence.has(trashEvidenceKey({generation:oldIndex.generation??'',month:file.month,uuid:file.uuid,id:file.id,etag:file.etag,size:file.size})))throw new Error(`旧保存世代のPDF原本 ${file.month}/${file.uuid} が現行世代にありません。削除済み明細の原本を失う可能性があるため、旧暗号領域の整理を中断します。`);
   }
  };
  const targets:Array<{parent:string[];item:CloudFolderItem}>=[];
  const old=(await this.graph.listFolder(['payroll']))??[];
  // 退役済みの固定パス payroll/income/ は自動削除しない。
  for(const name of ['statements','originals','year-end-assist']) {
   const matching=old.filter(x=>x.name===name);
   if(matching.length>1||matching.some(x=>!x.folder))throw new Error('旧保存領域に想定外の項目があります。');
   if(matching[0])targets.push({parent:['payroll'],item:matching[0]});
  }
  const versions=await this.graph.listFolder(['payroll','versions']);
  if(!versions)throw new Error('保存世代フォルダーが見つかりません。');
  if(!versions.some(x=>x.name===gen&&x.folder))throw new Error('現行の保存世代が確認できません。');
  for(const item of versions){
   if(!item.folder||!/^[0-9a-f-]{36}$/i.test(item.name))throw new Error('保存世代に未知の項目があります。自動削除しません。');
   if(item.name!==gen)targets.push({parent:['payroll','versions'],item});
  }
  const current=await this.graph.listFolder(['payroll','versions',gen]);
  const recover=current?.filter(x=>x.name==='recovery')??[];
  if(recover.length>1||recover.some(x=>!x.folder))throw new Error('復旧用フォルダーの形式が不正です。');
  if(recover[0])targets.push({parent:['payroll','versions',gen],item:recover[0]});
  let files=0,bytes=0;
  const scan=async(parts:string[],context:'root'|'generation'|'statements'|'income'|'originals'|'year'|'month'|'recovery'|'assist-root'|'assist-persons'|'assist-person'|'assist-years'|'assist-originals',depth:number):Promise<void>=>{
   if(depth>6)throw new Error('旧暗号データの階層が想定より深いです。');
   const children=await this.graph.listFolder(parts);
   if(!children)throw new Error('整理対象が読み取れません。');
   for(const item of children){
    const n=item.name;
    const next=(kind:typeof context)=>scan([...parts,n],kind,depth+1);
    if(item.folder){
     if(context==='root'||context==='generation'){
      if(n==='statements'||n==='income'||n==='originals'||n==='recovery'||n==='year-end-assist')await next(n==='year-end-assist'?'assist-root':n);
      else throw new Error('旧暗号領域に未知のフォルダーがあります。削除しません。');
     }else if(context==='originals'&&/^(19|20|21)\d{2}$/.test(n))await next('year');
     else if(context==='year'&&/^(0[1-9]|1[0-2])$/.test(n))await next('month');
     else if(context==='assist-root'&&n==='persons')await next('assist-persons');
     else if(context==='assist-persons'&&/^[0-9a-f-]{36}$/i.test(n))await next('assist-person');
     else if(context==='assist-person'&&n==='years')await next('assist-years');
     else if(context==='assist-person'&&n==='originals')await next('assist-originals');
     else throw new Error('旧暗号領域のフォルダー構造が想定外です。');
    } else {
     const okay=(context==='statements'||context==='income')?/^(19|20|21)\d{2}\.enc$/.test(n):
       context==='month'?/^[0-9a-f-]{36}\.enc$/i.test(n):
       context==='recovery'?n==='previous-index.enc':
       context==='assist-root'?n==='index.enc':
       context==='assist-person'?n==='profile.enc':
       (context==='assist-years'||context==='assist-originals')?/^[0-9a-f-]{36}\.enc$/i.test(n):false;
     if(!okay)throw new Error('旧暗号領域に想定外のファイルがあります。削除しません。');
     files++;bytes+=item.size;
     if(files>5000)throw new Error('整理対象のファイルが多すぎます。');
    }
   }
  };
  // Validate every old generation before offering a cleanup action.
  // Even an old version of Payroll that rotated keys before this safeguard
  // may have left deleted originals behind.
  if(targets.some(t=>t.parent.length===1&&t.item.name==='statements'))await verifyOldStatements(emptyIndex());
  if(targets.some(t=>t.parent.length===1&&t.item.name==='originals'))await verifyOldOriginals(emptyIndex());
  for(const target of targets){
   if(target.parent.length===2 && target.parent[0]==='payroll' && target.parent[1]==='versions'){
    const oldIndex:Index={...emptyIndex(),generation:target.item.name};
    await verifyOldStatements(oldIndex);
    await verifyOldOriginals(oldIndex);
   }
   const context=target.item.name==='year-end-assist'?'assist-root':target.item.name==='recovery'?'recovery':target.item.name==='originals'?'originals':
     target.item.name==='statements'?'statements':target.item.name==='income'?'income':'generation';
   await scan([...target.parent,target.item.name],context,0);
  }
  return {generation:gen,indexEtag:file.etag,targets,files,bytes};
 }
 /** 現行世代の明細・原本をすべて検証してから、旧世代のみごみ箱へ送る。 */
 async cleanupOldEncryptedData(expected:{generation:string;indexEtag:string;targets:Array<{parent:string[];item:CloudFolderItem}>},progress?:(message:string)=>void):Promise<number>{
  return this.graph.withWriteLock(async()=>{
  this.unlocked();
  const initial=await this.readIndex();
  if(initial.index.generation!==expected.generation||initial.file.etag!==expected.indexEtag||initial.index.rotation)
    throw new Error('確認後に暗号索引が変わりました。最初から確認し直してください。');
  progress?.('現行の年度別明細を読み戻しています…');
  const records=await this.refresh({forceFresh:true});
  const originals=new Set<string>();let verified=0;
  for(const rec of records){
   const id=rec.originalMonth+'/'+rec.originalId;
   if(originals.has(id))continue;
   originals.add(id);
   await this.original(rec);verified++;
   progress?.(`現行PDFを検証中：${verified}/${records.length}`);
  }
  // Verify the active encrypted third-party archive before trashing any older generation.
  for(const asset of await this.listYearEndFiles(initial.index)){
   const limit=asset.kind==='assist-original'?MAX_ORIGINAL:asset.kind==='assist-year'?MAX_YEAR:asset.kind==='assist-index'?4_000_000:MAX_INDEX;
   const file=await this.graph.read(asset.path,asset.name,limit);
   if(!file||file.etag!==asset.etag)throw new Error('現行の年末調整データを検証できません。旧世代の整理を中止します。');
   await decryptBytes(asset.kind,file.text,this.unlocked());
  }
  const current=await this.inspectOldEncryptedData();
  const signature=(plan:typeof current)=>JSON.stringify(plan.targets.map(t=>[t.parent.join('/'),t.item.name,t.item.id,t.item.etag]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
  if(current.generation!==expected.generation||current.indexEtag!==expected.indexEtag||signature(current)!==signature(expected as typeof current))
    throw new Error('整理対象が確認後に変更されました。再確認してください。');
  let done=0;
  for(const target of current.targets){
   // 削除直前に再チェック。別端末で索引が切り替わった場合は中断。
   const latest=await this.readIndex();
   if(latest.index.generation!==current.generation||latest.file.etag!==current.indexEtag)
    throw new Error('別端末が保管庫を更新しました。残りの整理を中断します。');
   const fresh=await this.inspectOldEncryptedData();
   const remaining=current.targets.slice(done);
   if(fresh.indexEtag!==current.indexEtag||signature(fresh)!==signature({...current,targets:remaining}))
    throw new Error('旧暗号領域が変わりました。残りの整理を中断します。');
   await this.graph.trashFolder(target.parent,target.item);
   done++;progress?.(`旧暗号フォルダーをOneDriveのごみ箱へ移動：${done}/${current.targets.length}`);
  }
  clearNavigationSnapshot();
  return done;
  });
 }
 private async readOriginalBytes(record:CloudRecord):Promise<{bytes:Uint8Array;file:RemoteFile}> {
  const [year,mm]=record.originalMonth.split('-');
  const file=await this.graph.read(this.storagePath('originals',year,mm),`${record.originalId}.enc`,MAX_ORIGINAL,true);
  if(!file)throw new Error('暗号化PDF原本が見つかりません。');
  return {bytes:await this.decodeOriginalBytes(record,file),file};
 }
 private async decodeOriginalBytes(record:CloudRecord,file:RemoteFile):Promise<Uint8Array>{
  const bytes=await decryptBytes('original',file.text,this.unlocked());
  if(bytes.byteLength!==record.pdfSize)throw new Error('PDF原本のファイルサイズが記録と一致しません。');
  return bytes;
 }
 private async verifiedOriginalBlob(record:CloudRecord,bytes:Uint8Array):Promise<Blob>{
  if(!record.fileHash||!/^[a-f0-9]{64}$/.test(record.fileHash))throw new Error('PDF原本のSHA-256が欠落または不正です。原本の検証を省略しません。');
  const digest=await crypto.subtle.digest('SHA-256',new Uint8Array(bytes));
  const hash=[...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('');
  if(hash!==record.fileHash)throw new Error('PDF原本のSHA-256が明細の記録と一致しません。');
  return new Blob([new Uint8Array(bytes)],{type:record.pdfType});
 }
 private async readVerifiedOriginal(record:CloudRecord):Promise<{data:Blob;file:RemoteFile}> {
  if(!record.fileHash||!/^[a-f0-9]{64}$/.test(record.fileHash))throw new Error('PDF原本のSHA-256が欠落または不正です。原本の検証を省略しません。');
  const {bytes,file}=await this.readOriginalBytes(record);
  return {data:await this.verifiedOriginalBlob(record,bytes),file};
 }
 /** Read-only original: retain authenticated bytes and the current vault
  * identity, without re-reading annual documents or requiring fresh payroll data. */
 async readDisplayOriginal(record:CloudRecord):Promise<Blob>{
  const key=this.unlocked(),salt=this.salt,scope=this.snapshotScope,generation=this.index.generation,epoch=mutationEpoch();
  const assertCurrent=()=>{if(this.key!==key||this.salt!==salt||this.snapshotScope!==scope||this.index.generation!==generation||this.index.rotation||mutationEpoch()!==epoch)
   throw new Error('PDFの取得中に保管庫が変更されました。再確認してください。');};
  assertCurrent();
  const pdf=await this.original(record);
  assertCurrent();
  return pdf;
 }
 /** Duplicate detection only, not a verified original or a cloud migration. */
 async legacyOriginalDigest(record:CloudRecord):Promise<string> {
  if(record.fileHash)throw new Error('既存ハッシュを省略できません。');
  const key=this.unlocked(),salt=this.salt,generation=this.index.generation??'';
  const [year,month]=record.originalMonth.split('-'),path=this.storagePath('originals',year,month),name=`${record.originalId}.enc`;
  const cacheKey=JSON.stringify([...path,name]);
  const assertScope=()=>{if(this.unlocked()!==key||this.salt!==salt||(this.index.generation??'')!==generation)throw new Error('旧PDF原本の確認中に認証状態が変更されました。');};
  const cached=this.legacyDigests.get(cacheKey);
  if(cached&&cached.key===key&&cached.salt===salt&&cached.generation===generation&&cached.pdfSize===record.pdfSize&&typeof this.graph.metadata==='function'){
   const live=await this.graph.metadata(path,name,true);assertScope();
   if(live&&live.id===cached.file.id&&live.etag===cached.file.etag&&live.size===cached.file.size)return cached.digest;
  }
  this.legacyDigests.delete(cacheKey);
  const {bytes,file}=await this.readOriginalBytes(record);assertScope();
  if(!(new TextDecoder().decode(bytes.subarray(0,1024))).includes('%PDF-'))throw new Error('旧PDF原本の形式が不正です。');
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(bytes)))].map(b=>b.toString(16).padStart(2,'0')).join('');
  assertScope();
  if(file.id&&file.etag&&Number.isSafeInteger(file.size)&&file.size!>0){
   if(this.legacyDigests.size>=256)this.legacyDigests.delete(this.legacyDigests.keys().next().value!);
   this.legacyDigests.set(cacheKey,{key,salt,generation,file:{id:file.id,etag:file.etag,size:file.size},pdfSize:record.pdfSize,digest});
  }
  return digest;
 }
 async original(record:CloudRecord):Promise<Blob> {return (await this.readVerifiedOriginal(record)).data;}
 async save(record:SavedPayrollRecord|SavedPayrollSummary,progress?:(stage:string)=>void,expectedMatch?:(current:CloudRecord)=>boolean,checkConflicts?:(records:readonly CloudRecord[],year:string)=>void,expectedDirectory?:string,editPreflight?:(current:readonly CloudRecord[])=>void,approvedDeletions:readonly ApprovedDeletion[]=[],state:PayrollWriteState={attempted:false,uncertain:false,completed:false,lock:'none'},onPrepared?:(plan:EditRecoveryPlan)=>void):Promise<void> {
  return this.graph.withWriteLock(async()=>{
  this.unlocked();
  const year=shardYear(record);
  const current=await this.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,rememberNavigation:false});
  if(!record.fileHash||!/^[a-f0-9]{64}$/.test(record.fileHash))throw new Error('PDF原本のSHA-256が必要です。');
  const originalPrior=current.find(r=>r.id===record.id);
  const metadataOnly=!('pdf' in record);
  if(metadataOnly&&(!originalPrior||!expectedMatch||!expectedMatch(originalPrior)))
   throw new Error('別端末で明細が変更・削除されました。最新の明細を開き直してください。');
  const assignmentChanged=originalPrior&&(record.employerId!==originalPrior.employerId||record.form.job!==originalPrior.form.job);
  const checkDirectory=(index:Index)=>{
   if(expectedDirectory!==undefined&&(!editPreflight||assignmentChanged)&&employerDirectorySignature(index.employers??[])!==expectedDirectory)throw new Error('勤務先一覧が更新されました。再度確認してください。');
   if(editPreflight&&assignmentChanged&&record.employerId!==undefined&&!(index.employers??[]).some(e=>e.id===record.employerId&&e.role===record.form.job))throw new Error('勤務区分に対応する勤務先を選択してください。');
  };
  checkDirectory(this.index);
  if(editPreflight){
   if(!metadataOnly||!originalPrior)throw new Error('編集元の明細を確認できません。');
   editPreflight(current);
  }
  let verifiedDeletions=approvedDeletions;
  let deletionRecords:CloudRecord[]=[];
  if(approvedDeletions.length){
   if(!editPreflight||approvedDeletions.some(t=>t.id===record.id))throw new Error('重複除外の承認が不正です。');
   const grouped=this.planApprovedDeletion(approvedDeletions);
   // Bind physical references too, not only the UI-visible approval signature.
   deletionRecords=[...grouped.values()].flat();
   verifiedDeletions=deletionRecords.map(item=>({id:item.id,matches:live=>canonicalJson(live)===canonicalJson(item)}));
  }
  const month=originalPrior?.originalMonth??record.form.targetMonth;
  const id=originalPrior?.originalId??crypto.randomUUID();
  let next:CloudRecord;
  if('pdf' in record){
   if(!originalPrior){
    await this.storeOriginal(record,id,month,progress);
    progress?.('PDF原本の読み戻し照合が完了しました');
   }
   const {pdf,...summary}=record;
   next={...summary,pdfSize:pdf.size,pdfType:pdf.type,originalId:id,originalMonth:month};
  }else{
   // Never substitute an empty Blob. The original remains encrypted at its old ID.
   const previous=originalPrior!;
   if(record.fileHash!==previous.fileHash||record.pdfSize!==previous.pdfSize||
      record.pdfType!==previous.pdfType||record.pages!==previous.pages||
      record.originalFileName!==previous.originalFileName||record.savedAt!==previous.savedAt)
    throw new Error('PDF原本の保存情報が変化しました。最新の明細を開き直してください。');
   next={...previous,fileName:record.fileName,form:copy(record.form),
    warningsAcknowledged:record.warningsAcknowledged,reviewedIssues:record.reviewedIssues,
    reviewedAt:record.reviewedAt,revision:editPreflight?(previous.revision??0)+1:record.revision};
   if(record.employerId===undefined)delete next.employerId;else next.employerId=record.employerId;
   if(record.zeroResolution===undefined)delete next.zeroResolution;else next.zeroResolution=copy(record.zeroResolution);
   validateDoc({format:'payroll-annual-v1',records:[next],deleted:[]});
   // A fiscal-year move requires a live source record before publishing the target.
   const sourceYear=shardYear(previous);
   if(sourceYear!==year){
    const {doc:source}=await this.readYear(sourceYear);
    const sourceRecord=source.records.find(r=>r.id===record.id);
    if(!sourceRecord||!expectedMatch!(sourceRecord))
     throw new Error('年度移動中に明細が変更されました。保存を中断しました。');
   }
  }
  if(metadataOnly&&editPreflight&&originalPrior&&onPrepared)onPrepared({previous:copy(originalPrior),expected:copy(next),deletions:copy(deletionRecords),generation:this.index.generation});
  const doc=copy(this.shards.get(year)??emptyDoc());
  const at=doc.records.findIndex(r=>r.id===record.id);
  if(at>=0)doc.records[at]=next;else doc.records.push(next);
  doc.deleted=doc.deleted.filter(n=>n!==record.id);
  const ordinaryEdit=Boolean(metadataOnly&&editPreflight&&originalPrior&&shardYear(originalPrior)===year&&!approvedDeletions.length);
  const directReceipt=ordinaryEdit&&[...this.shards.values()].filter(d=>d.records.some(r=>r.id===record.id)).length===1;
  progress?.('解析済み給与データを保存・検証しています…');
  const receiptRoot=await this.commit(year,doc,expectedMatch?remote=>{
   checkConflicts?.(remote.records,year);
   const current=remote.records.find(r=>r.id===record.id);
   if(originalPrior&&shardYear(originalPrior)===year){
    if(!current||!expectedMatch(current))throw new Error('保存直前に明細が更新されました。再読み込みしてください。');
   }else if(current)throw new Error('年度移動先に同じ明細IDが存在します。保存を中断しました。');
  }:undefined,checkDirectory,Boolean(editPreflight&&originalPrior&&shardYear(originalPrior)===year),Boolean(metadataOnly&&editPreflight&&originalPrior&&shardYear(originalPrior)===year),directReceipt);
  // 対象年変更時は移動元を削除履歴へ。原本は回復のため削除しない。
  for(const [other,base] of [...this.shards])if(other!==year&&base.records.some(r=>r.id===record.id)) {
   const changed=copy(base);changed.records=changed.records.filter(r=>r.id!==record.id);changed.deleted.push(record.id);
   try{await this.commit(other,changed,expectedMatch?remote=>{
    checkConflicts?.(remote.records,other);
    const source=remote.records.find(r=>r.id===record.id);
    if(!source||!expectedMatch(source))throw new Error('移動元年度の明細が更新されました。除外を中断しました。');
   }:undefined,checkDirectory,this.shardVersions.has(other)&&this.index.years.includes(other));}
   catch(error){
    let status='移動先年度への保存が完了しましたが、移動元年度の除外は完了していない可能性があります。';
    try{
     await this.refresh({forceFresh:true});
     const sourceStillHasRecord=[...this.shards].filter(([y,d])=>y!==year&&d.records.some(r=>r.id===record.id)).map(([y])=>y);
     status=sourceStillHasRecord.length
      ? `移動先の${year}年度には保存済みですが、移動元の${sourceStillHasRecord.join('、')}年度に明細が残っています。`
      : '移動先年度への保存は完了しました。移動元の除外処理結果を再検証しました。';
    }catch{ /* Keep a cautious partial-success message if revalidation also fails. */ }
    throw new PayrollPartialSuccessError('year-move',`明細ID ${record.id} の年度移動が一部完了しました。${status} 明細を再読込して整合性を確認してください。原因: ${error instanceof Error?error.message:String(error)}`,{cause:error});
   }
  }
  let finalGuard:(()=>void)|undefined;
  if(approvedDeletions.length){
   // The edit itself is authenticated. A rejected cleanup preflight can
   // release at this checkpoint without claiming the whole edit completed.
   await this.graph.markUploadCheckpoint?.();
   progress?.('重複した明細の除外を確認しています…');
   try{
    const assertEdited=()=>{
     const live=[...this.shards.values()].flatMap(d=>d.records.filter(r=>r.id===record.id));
     if(live.length!==1||canonicalJson(live[0])!==canonicalJson(next))throw new Error('編集した明細が更新されました。再確認してください。');
    };
    const deletion=await this.removeApprovedUnderLock(verifiedDeletions,()=>editPreflight!(this.records()),assertEdited);
    finalGuard=()=>{
     deletion.checkSource();assertEdited();checkConflicts?.(this.records(),year);
    };
    finalGuard();
   }catch(error){throw new PayrollPartialSuccessError('duplicate-cleanup','編集した明細は保存済みですが、重複明細の除外は未確認です。最新明細を確認してください。',{cause:error});}
  }
  await this.confirmAuthoritativeWrite(records=>{
   const physical=[...this.shards.values()].flatMap(d=>d.records.filter(r=>r.id===record.id));
   if(physical.length!==1||canonicalJson(physical[0])!==canonicalJson(next))throw new Error('編集後の明細が一致しません。最新データを確認してください。');
   finalGuard?.();if(editPreflight)checkConflicts?.(records,year);checkDirectory(this.index);
  },receiptRoot);
  state.payrollSaved=true;
  progress?.('クラウド保存と検証が完了しました');
  },state);
 }
 /** Reuse Graph's exact retained-owner/checkpoint proof. No forced release,
  * no business write and no success from a summary that hides an unfinished move. */
 async recoverEdit(state:PayrollWriteState,plan:EditRecoveryPlan):Promise<EditRecoveryResult>{
  const key=this.unlocked(),salt=this.salt;
  await this.reconcileUploadLock(state);
  if(state.uncertain||state.lock==='held'||state.lock==='unknown')throw new Error('保存状態がまだ不明です。再保存せず確認してください。');
  let directory:EmployerEntry[]|undefined;
  const current=await this.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:plan.previous.id,requireComplete:true,rememberNavigation:false,onEmployerDirectory:entries=>{directory=entries;}});
  if(!directory||this.unlocked()!==key||this.salt!==salt||this.index.generation!==plan.generation)throw new Error('保管庫の状態が変更されました。');
  const physical=(id:number)=>[...this.shards.values()].flatMap(doc=>doc.records.filter(r=>r.id===id));
  const matches=physical(plan.previous.id);
  if(matches.length!==1||current.length!==1||canonicalJson(matches[0])!==canonicalJson(current[0]))return {status:'unknown',directory};
  const live=matches[0],{originalId:_,originalMonth:__,...record}=live;
  const sameRecord=(a:CloudRecord,b:CloudRecord)=>canonicalJson(a)===canonicalJson(b);
  const deleted=plan.deletions.every(r=>physical(r.id).length===0);
  const untouched=plan.deletions.every(r=>{const rows=physical(r.id);return rows.length===1&&sameRecord(rows[0],r);});
  if(sameRecord(live,plan.expected))return {status:deleted?'saved':'unknown',record,directory};
  if(sameRecord(live,plan.previous)&&untouched)return {status:'retry',record,directory};
  // Never apply an old draft to a different physical PDF or silently finish
  // an incomplete duplicate cleanup. Subsequent edits still have live preflight.
  if(!untouched||live.originalId!==plan.previous.originalId||live.originalMonth!==plan.previous.originalMonth||live.fileHash!==plan.previous.fileHash||live.savedAt!==plan.previous.savedAt)return {status:'unknown',directory};
  return {status:'conflict',record,directory};
 }
 async remove(id:number,expectedMatch?:(current:CloudRecord)=>boolean,checkConflicts?:(records:readonly CloudRecord[],year:string)=>void):Promise<void> {
  const state:PayrollWriteState={attempted:false,uncertain:false,completed:false,lock:'none'};
  return this.graph.withWriteLock(async()=>{
  await this.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,rememberNavigation:false});
  const prior=this.records().find(r=>r.id===id);
  if(expectedMatch&&(!prior||!expectedMatch(prior)))throw new Error('削除対象が変更されました。再確認してください。');
  const years=[...this.shards].filter(([,d])=>d.records.some(r=>r.id===id)).map(([year])=>year);
  for(const year of years){const d=copy(this.shards.get(year)!);d.records=d.records.filter(r=>r.id!==id);if(!d.deleted.includes(id))d.deleted.push(id);await this.commit(year,d,expectedMatch?remote=>{checkConflicts?.(remote.records,year);const current=remote.records.find(r=>r.id===id);if(!current||!expectedMatch(current))throw new Error('削除対象が変更されました。再確認してください。');}:undefined,undefined,this.shardVersions.has(year)&&this.index.years.includes(year));}
  await this.confirmAuthoritativeWrite(()=>{
   if([...this.shards.values()].some(d=>d.records.some(r=>r.id===id)))throw new Error('削除後に対象明細が残っています。');
  },undefined);
  state.payrollSaved=true;
  // PDF原本は事故時の復元と監査のためOneDriveに保持。
  },state);
 }
 /** Backup replacement preflight only: verify originals before replacing the restored inventory. */
 async captureDeletionOriginals(records:readonly CloudRecord[]):Promise<Map<string,DetachedOriginal>> {
  // Capture the exact encrypted original before deleting any metadata. Never
  // auto-trash unrelated orphans (including interrupted uploads).
  const originals=new Map<string,DetachedOriginal>();
  for(const item of records){
   const {data,file}=await this.readVerifiedOriginal(item);
   if(!file.id||!file.etag||!file.size||!(await data.slice(0,1024).text()).includes('%PDF-'))
    throw new Error('削除対象のPDF原本を確認できません。明細は削除していません。');
   const ref=`${item.originalMonth}/${item.originalId.toLowerCase()}`;
   const identity={id:file.id,month:item.originalMonth,uuid:item.originalId,etag:file.etag,size:file.size};
   const prior=originals.get(ref);
   if(prior&&!same(prior,identity))throw new Error('PDF原本が検証中に変更されました。');
   originals.set(ref,identity);
  }
  return originals;
 }
 /** Check physical records, not just the deduplicated display snapshot. */
 assertEmployerAssignmentConsistency(ids:readonly number[],employerId:string,override?:{year:string;doc:AnnualDocument}):void {
  const selected=new Set(ids),physical=[...this.shards].flatMap(([year,doc])=>(override?.year===year?override.doc:doc).records);
  const targets=physical.filter(r=>selected.has(r.id));
  if(targets.length!==ids.length||new Set(targets.map(r=>r.id)).size!==ids.length)throw new Error('対象明細が変更されたか年度移動が未完了です。再確認してください。');
  const final=physical.map(r=>selected.has(r.id)?{...r,employerId}:r);
  for(const item of final.filter(r=>selected.has(r.id)))if(final.some(r=>r.id!==item.id&&payrollPeriodsConflict(r,item)))throw new Error('同じ期間の明細が重複するか勤務先を確定できません。対象を確認してください。');
 }
 /** Assign only previously unassigned statements. No PDF upload, deletion, or other field edits. */
 async assignEmployerBatch(expected:readonly CloudRecord[],ids:readonly number[],employerId:string,directorySignature:string,authorized:()=>boolean):Promise<CloudRecord[]> {
  const state:PayrollWriteState={attempted:false,uncertain:false,completed:false,lock:'none'};
  return this.graph.withWriteLock(async()=>{
  const options={forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,rememberNavigation:false} as const;
  const selected=new Set(ids);
  if(!ids.length||selected.size!==ids.length||ids.some(id=>!idOkay(id)))throw new Error('勤務先設定の対象が不正です。');
  const snapshot=(rows:readonly CloudRecord[])=>canonicalJson(rows.filter(r=>selected.has(r.id)).sort((a,b)=>a.id-b.id));
  let baseline=expected.filter(r=>selected.has(r.id)).map(copy);
  const approved=employerAssignmentSignature(JSON.parse(directorySignature),employerId);
  const checkIndex=(index:Index)=>{
   if(!authorized()||!approved||employerAssignmentSignature(index.employers??[],employerId)!==approved)throw new Error('勤務先一覧または認証状態が変更されました。再確認してください。');
  };
  const checkSnapshot=(live:readonly CloudRecord[],directory:readonly EmployerEntry[])=>{
   if(!authorized()||!approved||employerAssignmentSignature(directory,employerId)!==approved)throw new Error('勤務先一覧または認証状態が変更されました。再確認してください。');
   if(snapshot(live)!==snapshot(baseline))throw new Error('対象明細が変更されました。再確認してください。');
   this.assertEmployerAssignmentConsistency(ids,employerId);
  };
  const checkState=async(rememberNavigation=false)=>{
   let directory:EmployerEntry[]=[];
   const live=await this.refresh({...options,rememberNavigation,onEmployerDirectory:value=>{directory=value;}});
   checkSnapshot(live,directory);
   return {live,directory};
  };
  // Orphan discovery is read-only. Validate the approved baseline once after it,
  // immediately before the annual mutations.
  if((await this.inspectOrphanYears()).length)throw new Error('未登録の年度データがあります。設定で復旧してから再検査してください。');
  // The authoritative statements are the only income source.
  const {directory}=await checkState();
  const entry=directory.find(e=>e.id===employerId);
  if(!entry||employerAssignmentSignature(directory,employerId)!==approved||!authorized())throw new Error('勤務先一覧が変更されました。');
  const targets=baseline.filter(r=>selected.has(r.id));
  if(targets.length!==ids.length||targets.some(r=>r.employerId!==undefined||r.form.job!==entry.role||!Number.isSafeInteger((r.revision??0)+1)))
   throw new Error('勤務先未設定で勤務区分が一致する明細だけを選択してください。');
  const changed=targets.map(r=>({...copy(r),employerId,revision:(r.revision??0)+1}));
  const years=new Set(changed.map(shardYear));
  let remainingYears=years.size,attempted=false;
  try{
   for(const year of years){
    const doc=copy(this.shards.get(year)!);
    const before=snapshot(doc.records);
    const next=changed.filter(r=>shardYear(r)===year);
    doc.records=doc.records.map(r=>next.find(x=>x.id===r.id)??r);
    validateDoc(doc);
    attempted=true;
    await this.commit(year,doc,remote=>{if(!authorized()||snapshot(remote.records)!==before)throw new Error('年度書き込み直前に対象明細が変更されました。');this.assertEmployerAssignmentConsistency(ids,employerId,{year,doc:remote});},checkIndex);
    await this.graph.markUploadCheckpoint();
    baseline=baseline.map(r=>next.find(x=>x.id===r.id)??r);
    // A fresh observation is needed before another annual mutation. The
    // last annual write is checked by the final authoritative observation.
    if(--remainingYears>0)await checkState();
   }
   const live=await this.confirmAuthoritativeWrite(records=>checkSnapshot(records,validateEmployerDirectory(this.index.employers??[])));state.payrollSaved=true;return live;
  }catch(error){
   if(!attempted)throw error;
   throw new PayrollPartialSuccessError('employer-assignment','勤務先設定は一部確定した可能性があります。最新明細を読み直し、未設定の明細だけを選択してください。',{cause:error});
  }
  },state);
 }
 /** Confirmed personal deletion batch. Preserve originals without fetching them.
  * Each annual write is ETag-protected; separate years are not an atomic transaction. */
 private planApprovedDeletion(targets:readonly ApprovedDeletion[]){
  if(!targets.length||targets.some(t=>!idOkay(t.id))||new Set(targets.map(t=>t.id)).size!==targets.length)
   throw new Error('削除対象が不正です。');
  const grouped=new Map<string,CloudRecord[]>();
  for(const target of targets){
   const located=[...this.shards].flatMap(([year,doc])=>doc.records.filter(r=>r.id===target.id).map(record=>({year,record})));
   if(located.length!==1||!target.matches(located[0].record)||shardYear(located[0].record)!==located[0].year)
    throw new Error('削除対象が変更・削除されたか、年度移動が未完了です。最新データを確認してください。');
   const {year,record}=located[0],list=grouped.get(year)??[];
   list.push(copy(record));grouped.set(year,list);
  }
  return grouped;
 }
 private async removeApprovedUnderLock(targets:readonly ApprovedDeletion[],beforeDelete?:()=>void,guard?:()=>void,deferFinal=false){
  const options={forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,rememberNavigation:false} as const;
  await this.refresh(options);beforeDelete?.();
  const grouped=this.planApprovedDeletion(targets);
  const ids=new Set(targets.map(t=>t.id));
  const completedYears=new Set<string>();
  const singleTarget=deferFinal&&targets.length===1;
  let receiptRoot:IndexObservation|undefined;
  try{
   for(const [year,items] of grouped){
    // The initial refresh already proved all targets; only subsequent years
    // cross a write boundary and require another fresh observation.
    if(completedYears.size)await this.refresh(options);
    guard?.();
    // Check every remaining target, including cross-year moves, before another write.
    for(const [pendingYear,expected] of grouped){
     if(!completedYears.has(pendingYear)){
      for(const item of expected){
       const live=[...this.shards].flatMap(([y,doc])=>doc.records.filter(r=>r.id===item.id).map(record=>({y,record})));
       if(live.length!==1||live[0].y!==pendingYear||canonicalJson(live[0].record)!==canonicalJson(item))
        throw new Error('削除対象が変更されました。最新データを確認してください。');
      }
     }
    }
    const doc=copy(this.shards.get(year)!);
    const removing=new Set(items.map(item=>item.id));
    doc.records=doc.records.filter(item=>!removing.has(item.id));
    for(const id of removing)if(!doc.deleted.includes(id))doc.deleted.push(id);
    receiptRoot=await this.commit(year,doc,remote=>{
     for(const item of items){
      const live=remote.records.find(r=>r.id===item.id);
      if(!live||canonicalJson(live)!==canonicalJson(item))throw new Error('削除直前に明細が変更されました。');
     }
    },undefined,this.shardVersions.has(year)&&this.index.years.includes(year),singleTarget&&completedYears.size===0,singleTarget&&grouped.size===1);
    completedYears.add(year);
   }
   if(!deferFinal)await this.refresh(options);
   if([...this.shards.values()].some(doc=>doc.records.some(r=>ids.has(r.id))))throw new Error('削除後に対象明細が残っています。');
  }catch(error){
   throw new Error('明細削除の結果を確定できません。年度ごとに一部確定した可能性があります。最新データを確認してください。',{cause:error});
  }
  const checkSource=()=>{
   if([...this.shards.values()].some(doc=>doc.records.some(r=>ids.has(r.id))))throw new Error('削除対象の明細が再登録されました。最新データを確認してください。');
  };
  return {checkSource,receiptRoot};
 }
 async removeBatch(targets:readonly ApprovedDeletion[]) {
  const state:PayrollWriteState={attempted:false,uncertain:false,completed:false,lock:'none'};
  const confirmed=await this.graph.withWriteLock(async()=>{
  // confirmAuthoritativeWrite already performs the final full live read and
  // closing root check. Do not repeat that inventory immediately beforehand.
  const {checkSource,receiptRoot}=await this.removeApprovedUnderLock(targets,undefined,undefined,true);
  const key=this.unlocked(),salt=this.salt,scope=this.snapshotScope;
  let view:{records:CloudRecord[];directory:EmployerEntry[];years:string[];epoch:string;isCurrent:()=>boolean}|undefined;
  await this.confirmAuthoritativeWrite(()=>{checkSource();},receiptRoot,(records,epoch)=>{
   const directory=this.dashboardEmployerDirectory();
   const index=this.index,docs=this.shards,versions=this.shardVersions;
   // Bind the view after the final authoritative checkpoint,
   // before asynchronous lock release can change the scope.
   const isCurrent=()=>this.key===key&&this.salt===salt&&this.snapshotScope===scope&&
    this.index===index&&this.shards===docs&&this.shardVersions===versions&&
    epoch===mutationEpoch();
   view={records,directory,years:[...index.years],epoch,isCurrent};
  });
  state.payrollSaved=true;
  // Preserve encrypted originals. Explicit Settings cleanup is a separate,
  // freshly verified operation with its own remote write lock.
  return view;
  },state);
  return confirmed?.isCurrent()?confirmed:null;
 }

}
