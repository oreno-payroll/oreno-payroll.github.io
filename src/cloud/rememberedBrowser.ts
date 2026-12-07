/** Payroll-only browser key vault. IndexedDB stores a structured-cloned, non-extractable
 * CryptoKey and minimal account/vault identity. An independent store holds only
 * authenticated display ciphertext. NO passphrase, raw key, PDF or tokens.
 * This DB is intentionally unrelated to the retired payroll-local-v1 data store. */
export const BROWSER_KEY_DB = 'payroll-remembered-browser-key-v1';
const STORE = 'keys';
const DISPLAY_STORE = 'display';
interface StoredBrowserKey extends RememberedBrowserKey {cacheRevision?:string}
interface StoredDisplay {scope:string;revision:string;ciphertext:string}
export interface DisplayCacheLease {remembered:RememberedBrowserKey;revision:string;ciphertext:string|null}
const VAULT = 'Payroll:graph-appfolder:payroll/index.enc:v1';
export interface RememberedBrowserKey {
 version:1;
 scope:string;
 vault:string;
 salt:string;
 generation:string|null;
 key:CryptoKey;
}
function validKey(key:unknown):key is CryptoKey {
 if(!key||typeof key!=='object')return false;
 const value=key as CryptoKey;
 return value.type==='secret'&&value.extractable===false&&value.algorithm?.name==='AES-GCM'&&
  (value.algorithm as AesKeyAlgorithm).length===256&&Array.isArray(value.usages)&&
  value.usages.includes('decrypt')&&value.usages.includes('encrypt');
}
function validSalt(value:unknown):value is string {
 if(typeof value!=='string'||!/^[A-Za-z0-9+/]{22}==$/.test(value))return false;
 try{return atob(value).length===16;}catch{return false;}
}
function open():Promise<IDBDatabase> {
 if(typeof indexedDB==='undefined')return Promise.reject(new Error('このブラウザでは鍵の永続保存を利用できません。'));
 return new Promise((resolve,reject)=>{
  let request:IDBOpenDBRequest;let blocked=false;
  try{request=indexedDB.open(BROWSER_KEY_DB,2);}catch(error){reject(error);return;}
  request.onupgradeneeded=()=>{
   if(!request.result.objectStoreNames.contains(STORE))request.result.createObjectStore(STORE,{keyPath:'scope'});
   if(!request.result.objectStoreNames.contains(DISPLAY_STORE))request.result.createObjectStore(DISPLAY_STORE,{keyPath:'scope'});
  };
  request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>db.close();if(blocked){db.close();return;}resolve(db);};
  request.onerror=()=>reject(request.error??new Error('鍵の保存領域を開けません。'));
  request.onblocked=()=>{blocked=true;reject(new Error('別のタブで保存領域が使用されています。'));};
 });
}
async function operate<T>(mode:IDBTransactionMode,action:(store:IDBObjectStore,finish:(value:T)=>void,display?:IDBObjectStore)=>void,withDisplay=false):Promise<T> {
 const db=await open();
 try{return await new Promise<T>((resolve,reject)=>{
  let result:T;let tx:IDBTransaction;
  try{tx=db.transaction(withDisplay?[STORE,DISPLAY_STORE]:STORE,mode);action(tx.objectStore(STORE),value=>{result=value;},withDisplay?tx.objectStore(DISPLAY_STORE):undefined);}
  catch(error){reject(error);return;}
  tx.oncomplete=()=>resolve(result);
  tx.onerror=()=>reject(tx.error??new Error('鍵の保存領域でエラーが発生しました。'));
  tx.onabort=()=>reject(tx.error??new Error('鍵の保存処理が中断されました。'));
 });}finally{db.close();}
}
function validRecord(entry:unknown,scope:string):entry is StoredBrowserKey {
 if(!entry||typeof entry!=='object')return false;
 const record=entry as Partial<StoredBrowserKey>;
 return record.version===1&&record.scope===scope&&record.vault===VAULT&&
  validSalt(record.salt)&&(record.generation===null||(typeof record.generation==='string'&&/^[0-9a-f-]{36}$/i.test(record.generation)))&&validKey(record.key);
}
function publicKey(record:StoredBrowserKey):RememberedBrowserKey {
 const {version,scope,vault,salt,generation,key}=record;return {version,scope,vault,salt,generation,key};
}
export async function readRememberedBrowserKey(scope:string):Promise<RememberedBrowserKey|null> {
 const entry=await operate<unknown>('readonly',(store,finish)=>{
  const request=store.get(scope);
  request.onsuccess=()=>finish(request.result);
 });
 if(entry===undefined||entry===null)return null;
 if(!validRecord(entry,scope)) {
  // Invalid local metadata/key may be removed; a temporary IndexedDB failure is not invalidity.
  await forgetRememberedBrowserKey(scope);
  return null;
 }
 return publicKey(entry);
}
export async function saveRememberedBrowserKey(scope:string,key:CryptoKey,salt:string,generation:string|null):Promise<void> {
 if(!scope||scope.length>250||!validKey(key)||!validSalt(salt)||
  !(generation===null||/^[0-9a-f-]{36}$/i.test(generation)))throw new Error('記憶する暗号鍵の形式が不正です。');
 const record:StoredBrowserKey={version:1,scope,vault:VAULT,key,salt,generation,cacheRevision:crypto.randomUUID()};
 await operate<void>('readwrite',(store,finish,display)=>{store.put(record);display!.delete(scope);finish(undefined);},true);
}
export async function forgetRememberedBrowserKey(scope:string):Promise<void> {
 await operate<void>('readwrite',(store,finish,display)=>{store.delete(scope);display!.delete(scope);finish(undefined);},true);
}
/** Explicit shared-device sign-out revokes all Payroll-origin saved keys,
 * including other Microsoft accounts once cached in this browser. */
export async function forgetAllRememberedBrowserKeys():Promise<void> {
 await operate<void>('readwrite',(store,finish,display)=>{store.clear();display!.clear();finish(undefined);},true);
}

const validRevision=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f-]{36}$/i.test(value);
/** Capture the key registration and cache revision in one transaction. Old v1
 * registrations are upgraded lazily without replacing the non-extractable key. */
export async function readDisplayCacheLease(scope:string):Promise<DisplayCacheLease|null> {
 return operate<DisplayCacheLease|null>('readwrite',(keys,finish,display)=>{
  const request=keys.get(scope);
  request.onsuccess=()=>{
   const entry:unknown=request.result;
   if(!validRecord(entry,scope)){finish(null);return;}
   let revision=entry.cacheRevision;
   if(!validRevision(revision)){
    revision=crypto.randomUUID();keys.put({...entry,cacheRevision:revision});display!.delete(scope);
    finish({remembered:publicKey(entry),revision,ciphertext:null});return;
   }
   const captured=revision;
   const cached=display!.get(scope);
   cached.onsuccess=()=>{
    const value=cached.result as StoredDisplay|undefined;
    finish({remembered:publicKey(entry),revision:captured,ciphertext:value?.scope===scope&&value.revision===captured&&typeof value.ciphertext==='string'?value.ciphertext:null});
   };
  };
 },true);
}
/** Compare-and-swap prevents an old operation from resurrecting an erased or
 * replaced key's cache, or overwriting another completed cache transaction.
 * Encryption is completed before opening this transaction (IDB auto-commit). */
export async function replaceDisplayCacheCiphertext(lease:DisplayCacheLease,nextRevision:string,ciphertext:string|null,isCurrent:()=>boolean):Promise<boolean> {
 const {scope,salt,generation,vault}=lease.remembered;
 if(!validRevision(nextRevision)||nextRevision===lease.revision)return false;
 return operate<boolean>('readwrite',(keys,finish,display)=>{
  const request=keys.get(scope);
  request.onsuccess=()=>{
   const entry:unknown=request.result;
   if(!validRecord(entry,scope)||entry.salt!==salt||entry.generation!==generation||entry.vault!==vault||entry.cacheRevision!==lease.revision||!isCurrent()){
    finish(false);return;
   }
   keys.put({...entry,cacheRevision:nextRevision});
   if(ciphertext===null)display!.delete(scope);
   else display!.put({scope,revision:nextRevision,ciphertext} satisfies StoredDisplay);
   finish(true);
  };
 },true);
}

/** A decrypt that completed after revocation must not publish the old data. */
export async function isDisplayCacheLeaseCurrent(lease:DisplayCacheLease):Promise<boolean> {
 const {scope,salt,generation,vault}=lease.remembered;
 return operate<boolean>('readonly',(keys,finish)=>{
  const request=keys.get(scope);
  request.onsuccess=()=>{
   const entry:unknown=request.result;
   finish(validRecord(entry,scope)&&entry.salt===salt&&entry.generation===generation&&entry.vault===vault&&entry.cacheRevision===lease.revision);
  };
 });
}

/** Account/client switch revokes only the retired scope's display data, not its key. */
export async function clearDisplayCacheForScope(scope:string):Promise<void> {
 await operate<void>('readwrite',(keys,finish,display)=>{
  const request=keys.get(scope);
  request.onsuccess=()=>{
   const entry:unknown=request.result;
   if(validRecord(entry,scope))keys.put({...entry,cacheRevision:crypto.randomUUID()});
   display!.delete(scope);finish(undefined);
  };
 },true);
}
