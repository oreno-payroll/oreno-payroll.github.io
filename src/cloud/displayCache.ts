/** Display only: a locally authenticated, last-confirmed observation. Never
 * use it to create/unlock a live vault or as an authoritative write inventory. */
import {decryptJson,encryptJson} from './crypto.ts';
import {sharedNavigationEpoch} from './snapshot.ts';
import {isDisplayCacheLeaseCurrent,readDisplayCacheLease,replaceDisplayCacheCiphertext,type DisplayCacheLease} from './rememberedBrowser.ts';
import {validateDoc,type AnnualDocument} from './vault.ts';
import {validateEmployerDirectory,type EmployerEntry} from '../storage/employerDirectory.ts';
import type {VerifiedFileVersion} from './graph.ts';

export interface DisplayCacheSnapshot {
 confirmedAt:number;
 indexVersion:VerifiedFileVersion;
 years:string[];
 directory:EmployerEntry[];
 annual:Array<{year:string;version:VerifiedFileVersion;document:AnnualDocument}>;
}
interface Payload {
 format:'payroll-display-cache-v1';
 scope:string;vault:string;salt:string;generation:string|null;revision:string;
 mutation:string;
 snapshot:DisplayCacheSnapshot;
}
const validYear=(year:unknown):year is string=>typeof year==='string'&&/^(19|20|21)\d{2}$/.test(year);
function version(value:VerifiedFileVersion):VerifiedFileVersion {
 if(!value||typeof value.id!=='string'||!value.id||value.id.length>1024||typeof value.etag!=='string'||!value.etag||value.etag.length>1024||!Number.isSafeInteger(value.size)||value.size!<1)throw new Error('表示キャッシュのファイル情報が不正です。');
 return {id:value.id,etag:value.etag,size:value.size};
}
/** An unobserved year is absent from annual, even if it is in years. */
function validateSnapshot(value:DisplayCacheSnapshot):DisplayCacheSnapshot {
 if(!value||!Number.isSafeInteger(value.confirmedAt)||value.confirmedAt<0||!Array.isArray(value.years)||value.years.length>300||!value.years.every(validYear)||new Set(value.years).size!==value.years.length||!Array.isArray(value.annual)||value.annual.length>value.years.length)throw new Error('表示キャッシュの取得範囲が不正です。');
 const seen=new Set<string>();
 const annual=value.annual.map(item=>{
  if(!item||!value.years.includes(item.year)||seen.has(item.year))throw new Error('表示キャッシュの年度が不正です。');
  seen.add(item.year);
  const doc=validateDoc(item.document,item.year);
  // Project only existing parsed record fields. Original bytes, advisory
  // original lookup evidence, and unknown record properties are not cached.
  const records=doc.records.map(({id,savedAt,revision,fileName,originalFileName,fileHash,form,pages,warningsAcknowledged,semantics,zeroResolution,employerId,reviewedIssues,reviewedAt,pdfSize,pdfType,originalId,originalMonth})=>({id,savedAt,revision,fileName,originalFileName,fileHash,form,pages,warningsAcknowledged,semantics,zeroResolution,employerId,reviewedIssues,reviewedAt,pdfSize,pdfType,originalId,originalMonth}));
  return {year:item.year,version:version(item.version),document:{format:'payroll-annual-v1' as const,records,deleted:[...doc.deleted]}};
 });
 return {confirmedAt:value.confirmedAt,indexVersion:version(value.indexVersion),years:[...value.years],directory:validateEmployerDirectory(value.directory),annual};
}
/** Caller must prove current local identity and permission (including manual
 * lock state) before calling, and supply that same guard across all awaits. */
export async function openDisplayCache(scope:string,isCurrent:()=>boolean):Promise<{lease:DisplayCacheLease;snapshot:DisplayCacheSnapshot|null}|null> {
 try{
  if(!isCurrent())return null;
  const lease=await readDisplayCacheLease(scope);
  if(!lease||!isCurrent())return null;
  if(!lease.ciphertext)return {lease,snapshot:null};
  const mutation=sharedNavigationEpoch();
  let snapshot:DisplayCacheSnapshot;
  try{
   const payload=await decryptJson<Payload>('display-cache',lease.ciphertext,lease.remembered.key);
   const {scope,vault,salt,generation}=lease.remembered;
   if(payload.format!=='payroll-display-cache-v1'||payload.scope!==scope||payload.vault!==vault||payload.salt!==salt||payload.generation!==generation||payload.revision!==lease.revision||payload.mutation!==mutation)throw new Error('表示キャッシュの識別情報が一致しません。');
   snapshot=validateSnapshot(payload.snapshot);
  }catch{
   // Corruption invalidates only this cache revision, never the remembered key.
   await replaceDisplayCacheCiphertext(lease,crypto.randomUUID(),null,isCurrent);
   if(!isCurrent())return null;
   const next=await readDisplayCacheLease(scope);
   return next&&!next.ciphertext&&isCurrent()?{lease:next,snapshot:null}:null;
  }
  if(!isCurrent()||!await isDisplayCacheLeaseCurrent(lease)||!isCurrent()||mutation!==sharedNavigationEpoch())return null;
  return {lease,snapshot};
 }catch{return null;}
}
/** Publish a complete observation atomically. Capture the lease BEFORE the
 * remote observation; never reacquire it to retry a stale snapshot. */
export async function publishDisplayCache(lease:DisplayCacheLease,snapshot:DisplayCacheSnapshot,isCurrent:()=>boolean):Promise<boolean> {
 try{
  if(!isCurrent())return false;
  const {scope,vault,salt,generation,key}=lease.remembered;
  const revision=crypto.randomUUID(),mutation=sharedNavigationEpoch();
  const current=()=>isCurrent()&&mutation===sharedNavigationEpoch();
  const payload:Payload={format:'payroll-display-cache-v1',scope,vault,salt,generation,revision,mutation,snapshot:validateSnapshot(snapshot)};
  const ciphertext=await encryptJson('display-cache',payload,key);
  if(!isCurrent())return false;
  return await replaceDisplayCacheCiphertext(lease,revision,ciphertext,current);
 }catch{return false;}
}
/** Invalidate a previously captured revision without deleting the browser key. */
export async function invalidateDisplayCache(lease:DisplayCacheLease,isCurrent:()=>boolean):Promise<boolean> {
 try{return await replaceDisplayCacheCiphertext(lease,crypto.randomUUID(),null,isCurrent);}catch{return false;}
}

/** Capture before a live read, never after it. No durable permission is granted here. */
export interface DisplayCachePublisher {
 previous:DisplayCacheSnapshot|null;
 publish:(snapshot:DisplayCacheSnapshot,current:()=>boolean)=>Promise<void>;
}
export async function captureDisplayCachePublisher(scope:string,salt:string,generation:string|null,isCurrent:()=>boolean):Promise<DisplayCachePublisher|undefined> {
 try{
  const mutation=sharedNavigationEpoch();
  const authorized=()=>isCurrent()&&mutation===sharedNavigationEpoch();
  if(!authorized())return;
  const opened=await openDisplayCache(scope,authorized);
  if(!opened||!authorized()||opened.lease.remembered.salt!==salt||opened.lease.remembered.generation!==generation)return;
  return {previous:opened.snapshot,publish:async(snapshot,current)=>{await publishDisplayCache(opened.lease,snapshot,()=>authorized()&&current());}};
 }catch{return undefined;}
}

/** The registered index distinguishes a verified empty year from an unfetched shard. */
export function hasDisplayCoverage(years:readonly string[],loaded:readonly string[],year:number,allYears:boolean):boolean {
 return allYears?years.every(value=>loaded.includes(value)):!years.includes(String(year))||loaded.includes(String(year));
}
export function cachedDisplayRecords(snapshot:DisplayCacheSnapshot):import('../storage/payrollStore.ts').SavedPayrollSummary[] {
 const records=new Map<number,import('../storage/payrollStore.ts').SavedPayrollSummary>();
 for(const item of snapshot.annual)for(const {originalId:_,originalMonth:__,...record} of item.document.records){
  const previous=records.get(record.id);
  if(!previous||(record.revision??0)>(previous.revision??0))records.set(record.id,record);
 }
 return [...records.values()];
}
