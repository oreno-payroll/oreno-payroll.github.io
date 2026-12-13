/** Payroll Phase 2: delayed synthetic OneDrive, verified read-only caches and fail-closed mutations. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
import {performance} from 'node:perf_hooks';

const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const strip=s=>stripTypeScriptTypes(s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,''),{mode:'strip'});
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const join=(path,name)=>[...path,name].join('/');
const encoder=new TextEncoder();
const store=new Map();
const calls={body:[],meta:[],writes:[],access:0,perf:[]};
let seq=0,hookRead=null,hookWrite=null,hookMetadata=null;
const put=(path,name,value)=>{
 const key=join(path,name),text=JSON.stringify(value);
 store.set(key,{id:key,etag:`revision-${++seq}`,size:encoder.encode(text).byteLength,text});
};
const graph={
 async withWriteLock(operation){return operation();},
 async read(path,name){
  const key=join(path,name);calls.body.push(key);
  if(hookRead)await hookRead(key);
  if(name==='profile.enc'||path.includes('years'))await wait(24);
  else await wait(2);
  const row=store.get(key);return row?{...row}:null;
 },
 async metadata(path,name){
  const key=join(path,name);calls.meta.push(key);await wait(2);
  if(hookMetadata)await hookMetadata(key);
  const row=store.get(key);
  return row?{id:row.id,etag:row.etag,size:row.size}:null;
 },
 async write(path,name,text,prior){
  const key=join(path,name);calls.writes.push(key);
  if(hookWrite)await hookWrite(key);
  const previous=store.get(key);
  if(prior ? !previous||previous.etag!==prior.etag : previous)throw new Error('ETag collision');
  store.set(key,{id:key,etag:`revision-${++seq}`,size:encoder.encode(text).byteLength,text});
 },
 async listFolder(){return []},
};
const parent=['payroll','versions','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','year-end-assist'];
let currentAccess={path:parent,key:{},salt:'synthetic-salt',graph};
let navigationEpoch='fixture-epoch',navigationCache=null,navigationAuthorized=true;
const navigationVault={yearEndAccess:async()=>{calls.access++;return currentAccess;},
 previewPeopleNavigation:async()=>navigationCache?.path===currentAccess.path.join('/')?structuredClone(navigationCache.data):null,
 rememberPeopleNavigation:async(path,data,epoch)=>{if(epoch===navigationEpoch)navigationCache={path:path.join('/'),data:structuredClone(data)};}};
const sandbox={
 crypto:webcrypto,Blob,TextDecoder,TextEncoder,Uint8Array,Number,Set,Map,Date,Error,JSON,Buffer,Promise,structuredClone,
 cloudVault:async()=>navigationVault,mutationEpoch:()=>navigationEpoch,captureOperationAuthorization:()=>()=>navigationAuthorized,
 encryptJson:async(_,obj)=>JSON.stringify(obj),decryptJson:async(_,text)=>JSON.parse(text),
 encryptBytes:async(_,bytes)=>Buffer.from(bytes).toString('base64'),
 decryptBytes:async(_,text)=>new Uint8Array(Buffer.from(text,'base64')),
 isCollision:error=>/collision/.test(error.message),
 beginPerfOperation:operation=>({
  measure:async(_phase,work)=>work(),
  finish:success=>calls.perf.push({operation,success}),
 }),
};
const source=strip(read('src/yearEnd/model.ts'))+'\n'+strip(read('src/storage/fileNaming.ts'))+'\n'+strip(read('src/yearEnd/repository.ts'))+'\n({YearEndRepository,randomPersonId,randomDocumentId,emptyYear})';
const api=runInNewContext(source,sandbox);
const id=api.randomPersonId(),other=api.randomPersonId(),third=api.randomPersonId(),yearId=api.randomDocumentId();
const at='2026-11-23T00:00:00Z';
const members=[id,other,third];
const idx=()=>({format:'payroll-year-end-index-v1',persons:members.map(personId=>({id:personId,state:'active',createdAt:at,updatedAt:at}))});
put(parent,'index.enc',idx());
for(const personId of members){
 const profile={format:'payroll-year-end-person-v1',id:personId,displayName:'合成人物',alias:'',createdAt:at,updatedAt:at,yearFiles:personId===id?{'2026':yearId}:{}};
 put([...parent,'persons',personId],'profile.enc',profile);
}
const annualPath=[...parent,'persons',id,'years'];
put(annualPath,yearId+'.enc',api.emptyYear(id,2026));
const repo=new api.YearEndRepository();
const reset=()=>{calls.body.length=0;calls.meta.length=0;calls.writes.length=0;calls.access=0;calls.perf.length=0;};
const count=(arr,term)=>arr.filter(item=>item.includes(term)).length;

// The first read must download and validate all profiles; the next read must
// still check each ETag but skip ciphertext transfers when the identity matches.
reset();const t0=performance.now();const first=await repo.people();const initialMs=performance.now()-t0;
assert.equal(first.length,3);
assert.equal(count(calls.body,'/profile.enc'),3,'first read downloads each profile');
reset();const t1=performance.now();const second=await repo.people();const reusedMs=performance.now()-t1;
assert.equal(second.length,3);
assert.equal(count(calls.body,'/profile.enc'),0,'unchanged profiles are not redownloaded');
assert.equal(count(calls.meta,'/profile.enc'),3,'every profile still needs a fresh ETag and identity GET');
assert.equal(count(calls.body,'/index.enc'),1,'employee index remains freshly downloaded for every directory load');
assert.ok(reusedMs<initialMs,`mocked 24ms downloads must improve: ${initialMs.toFixed(1)}ms → ${reusedMs.toFixed(1)}ms`);
console.log(`[Synthetic Graph] directory (3 people): profile ciphertext 3 → 0, metadata 0 → 3, elapsed ${initialMs.toFixed(1)}ms → ${reusedMs.toFixed(1)}ms`);
// Navigation cache is separate from the ordinary fresh repository API. A new
// screen can display the validated directory from the same unlocked SPA vault.
const warmRepo=new api.YearEndRepository();reset();await warmRepo.people(true);
assert.equal(count(calls.body,'/profile.enc'),3);
reset();const fromNavigation=await new api.YearEndRepository().people(true);
assert.equal(fromNavigation.length,3);assert.equal(calls.access,0);
assert.equal(calls.body.length,0);assert.equal(calls.meta.length,0);
fromNavigation[0].displayName='UNSAVED SYNTHETIC EDIT';
assert.notEqual((await new api.YearEndRepository().people(true))[0].displayName,fromNavigation[0].displayName);
reset();await new api.YearEndRepository().people(true,true);assert.equal(count(calls.body,'/index.enc'),1);
assert.equal(count(calls.body,'/profile.enc'),3,'forced refresh bypasses list cache');
const beforeMutation=calls.writes.length;
await assert.rejects(warmRepo.renamePerson(id,'New synthetic name','','wrong prior name'),/従業員名が更新/);
await assert.rejects(warmRepo.deletePerson(id,{state:'active',displayName:'wrong prior name',alias:''}),/従業員名が更新/);
assert.equal(calls.writes.length,beforeMutation,'stale cached name cannot authorize a rename or deletion');
navigationCache.data=[{state:'active',id:'not-a-valid-id'}];reset();await new api.YearEndRepository().people(true);
assert.equal(count(calls.body,'/profile.enc'),3,'invalid cache falls back to authenticated live data');
navigationAuthorized=false;await assert.rejects(new api.YearEndRepository().people(true),/接続状態/);navigationAuthorized=true;
console.log('PASS: employee navigation cache avoids profile/index transfers; force refresh and stale-name checks use live Graph');


reset();const previous=await repo.year(id,2026);
assert.equal(count(calls.body,'/years/'),1);
reset();const repeated=await repo.year(id,2026);
assert.equal(count(calls.body,'/years/'),0,'unchanged annual file reuses verified decrypted JSON only for read-only display');
assert.equal(count(calls.meta,'/years/'),1);
repeated.memo='UNSAVED LOCAL EDIT MUST NOT CONTAMINATE CACHE';
assert.notEqual((await repo.year(id,2026)).memo,repeated.memo,'cached object is returned as a fresh clone');

// Concurrent remote edits invalidate ETag and force authenticated read + validate.
put(annualPath,yearId+'.enc',{...previous,memo:'更新済み'});
reset();const changed=await repo.year(id,2026);
assert.equal(changed.memo,'更新済み');
assert.equal(count(calls.body,'/years/'),1,'new ETag must fetch full encrypted annual data');

// The mutation path must *not* use read-only cached context. It still freshly
// verifies active status and year-file mapping, ETag writes and read-back.
reset();const savedMemo=await repo.saveYearMemo(id,2026,'保存済みの年度メモ','更新済み');
assert.equal(savedMemo.memo,'保存済みの年度メモ');
assert.equal(savedMemo.memo,JSON.parse(store.get(join(annualPath,yearId+'.enc')).text).memo,'returned data matches persisted annual data');
assert.equal(count(calls.body,'/index.enc'),1,'one fresh active index plus a final ETag check');
assert.equal(count(calls.meta,'/index.enc'),1,'active state is rechecked at final write');
assert.equal(count(calls.body,'/profile.enc'),1,'verified unchanged profile needs one ciphertext GET');
assert.equal(count(calls.meta,'/profile.enc'),1,'final profile identity and ETag are validated');
assert.equal(calls.access,3,'initial access, locked access and immediate pre-write generation/key checks remain');
assert.equal(count(calls.body,'/years/'),2,'live year JSON and post-write readback still occur');
assert.equal(count(calls.writes,'/years/'),1,'one ETag-protected annual write');
assert.equal((await repo.year(id,2026)).memo,'保存済みの年度メモ');

// If another tab changes the employee state between context and saveYear,
// the final fresh profile() checks the index and blocks the write.
hookMetadata=async key=>{
 if(key!==join(parent,'index.enc'))return;
 const changedIndex=idx();changedIndex.persons[0].state='deleting';
 put(parent,'index.enc',changedIndex);hookMetadata=null;
};
reset();await assert.rejects(repo.saveYearMemo(id,2026,'変更してはいけない','保存済みの年度メモ'),/未登録または削除処理中/);
assert.equal(count(calls.writes,'/years/'),0,'deleting employee must not be written');
hookMetadata=null;put(parent,'index.enc',idx());

// A concurrent update to the year ETag must abort instead of overwriting it.
let injected=false;
hookWrite=async key=>{
 if(key===join(annualPath,yearId+'.enc')&&!injected){
  injected=true;
  const row=store.get(key);put(annualPath,yearId+'.enc',{...JSON.parse(row.text),memo:'別端末のメモ'});
 }
};
reset();await assert.rejects(repo.saveYearMemo(id,2026,'競合しているメモ','保存済みの年度メモ'),/ETag collision/);
assert.equal((await repo.year(id,2026)).memo,'別端末のメモ');
hookWrite=null;

// Cache scope must include CryptoKey identity. A new key must not see the
// earlier key's decrypted snapshot, even if remote metadata is unchanged.
await repo.year(id,2026);
currentAccess={...currentAccess,key:{}};
reset();assert.equal((await repo.year(id,2026)).memo,'別端末のメモ');
assert.equal(count(calls.body,'/profile.enc'),1,'key change invalidates profile snapshot');
assert.equal(count(calls.body,'/years/'),1,'key change invalidates annual snapshot');

// 404 is fail closed even after a previously verified successful read.
const key=join(annualPath,yearId+'.enc'),backup=store.get(key);store.delete(key);
await assert.rejects(repo.year(id,2026),/年度ファイルが見つかりません/);
store.set(key,backup);

// No persistent plaintext cache, no arbitrary sensitive diagnostics.
const src=read('src/yearEnd/repository.ts');
assert.doesNotMatch(src,/indexedDB|localStorage|sessionStorage|console\.log|console\.info/);
assert.ok(calls.perf.some(x=>x.operation==='yearend-year'));
console.log('PASS: ETag-validated read-only profile/year snapshots; mutations reload live metadata; stale-tab, 404, key-change and ETag collision fail closed');

// Production Graph uses a combined version comparison / changed-file read.
// Existing tests above still cover the original mock interface.
{
 const originalRead=graph.read.bind(graph),originalMetadata=graph.metadata.bind(graph);
 let combined=0;
 graph.readIfChanged=async(path,name,_max,proof,directChild)=>{
  combined++;
  if(name==='profile.enc')assert.equal(directChild,true,'profile read uses existing direct-child route');
  const current=await originalMetadata(path,name);
  if(!current)return null;
  if(current.id===proof.id&&current.etag===proof.etag&&current.size===proof.size)return undefined;
  return originalRead(path,name);
 };
 const freshRepo=new api.YearEndRepository();
 await freshRepo.people();
 await freshRepo.people();
 assert.ok(combined>0,'existing display cache uses combined version check');
 reset();const renamed=await freshRepo.renamePerson(id,'合成名称更新','','合成人物');
 assert.equal(renamed.displayName,'合成名称更新');
 assert.equal(count(calls.body,'/index.enc'),2,'rename reuses the freshly verified index and verifies the label write');
 assert.equal(count(calls.meta,'/index.enc'),1);
 assert.equal(calls.access,4,'root generation still checked before lock, after lock and before both writes');
 assert.equal(count(calls.writes,'/profile.enc'),1);assert.equal(count(calls.writes,'/index.enc'),1);
 assert.equal(JSON.parse(store.get(join(parent,'index.enc')).text).persons[0].label.displayName,'合成名称更新');
 reset();await freshRepo.renamePerson(id,'合成名称更新','','合成名称更新');
 assert.equal(count(calls.body,'/index.enc'),1,'unchanged name and label need only the initial body and fresh version check');
 assert.equal(count(calls.meta,'/index.enc'),1);assert.equal(calls.writes.length,0);
 // The fresh index returned by the probe must also retain unrelated changes.
 hookMetadata=async key=>{if(key===join(parent,'index.enc')){const changed=JSON.parse(store.get(key).text);changed.persons[1].updatedAt='2026-12-01T00:00:00Z';put(parent,'index.enc',changed);hookMetadata=null;}};
 reset();await freshRepo.renamePerson(id,'合成再更新','','合成名称更新');
 assert.equal(count(calls.body,'/index.enc'),4,'initial and changed index plus two conditional-write readbacks');
 assert.equal(calls.writes.length,3);
 assert.equal(JSON.parse(store.get(join(parent,'index.enc')).text).persons[1].updatedAt,'2026-12-01T00:00:00Z');

 // A state change during the final version probe must block the write.
 hookMetadata=async key=>{if(key===join(parent,'index.enc')){const changed=idx();changed.persons[0].state='deleting';put(parent,'index.enc',changed);hookMetadata=null;}};
 reset();await assert.rejects(freshRepo.renamePerson(id,'拒否対象','','合成再更新'),/未登録または削除処理中/);
 assert.equal(count(calls.body,'/index.enc'),2,'changed index must be read and validated');assert.equal(calls.writes.length,0);
 put(parent,'index.enc',idx());
 hookMetadata=async key=>{if(key===join(parent,'index.enc')){store.delete(key);hookMetadata=null;}};
 reset();await assert.rejects(freshRepo.renamePerson(id,'拒否対象','','合成再更新'),/従業員索引が見つかりません/);assert.equal(calls.writes.length,0);
 put(parent,'index.enc',idx());
 delete graph.readIfChanged;
 console.log('PASS: rename maintains the encrypted display label; changed/deleted index blocks mutation');
}

// Phase 6: authenticated navigation display is immediately selectable;
// details and explicit refresh independently reject failed root validation.
{
 const oldAccess=navigationVault.yearEndAccess;
 navigationCache={path:parent.join('/'),data:first.map(p=>({...p}))};
 navigationVault.previewPeopleNavigation=async()=>structuredClone(navigationCache.data);
 let rootCalls=0;
 navigationVault.yearEndAccess=async()=>{rootCalls++;throw Error('synthetic live root failure');};
 const cachedRepo=new api.YearEndRepository();assert.equal((await cachedRepo.people(true,false)).length,3);assert.equal(rootCalls,0);
 await assert.rejects(cachedRepo.year(id,2026),/live root failure/);await assert.rejects(cachedRepo.people(true,true),/live root failure/);assert.equal(rootCalls,2);
 navigationVault.yearEndAccess=oldAccess;navigationVault.previewPeopleNavigation=async()=>navigationCache?.path===currentAccess.path.join('/')?structuredClone(navigationCache.data):null;
 navigationAuthorized=false;
 navigationVault.previewPeopleNavigation=async()=>structuredClone(navigationCache.data);
 await assert.rejects(new api.YearEndRepository().people(true,false),/接続状態/);
 navigationAuthorized=true;navigationVault.previewPeopleNavigation=async()=>navigationCache?.path===currentAccess.path.join('/')?structuredClone(navigationCache.data):null;
 console.log('PASS Phase 6: cached directory is immediately selectable; detail and explicit refresh still require live root; unauthorized cache refused');
}
// Parallel profile/index reads and live verified index reuse. The index may
// change or disappear: no year may be returned for inactive employees.
{
 const originalRead=graph.read.bind(graph),originalMeta=graph.metadata.bind(graph);
 graph.readIfChanged=async(path,name,_max,proof,directChild)=>{
  if(path.includes('years'))assert.equal(directChild,true);
  const current=await originalMeta(path,name);
  if(!current)return null;
  return current.id===proof.id&&current.etag===proof.etag&&current.size===proof.size?undefined:originalRead(path,name);
 };
 const freshRepo=new api.YearEndRepository();
 let profileStarted=false,indexObservedParallel=false;
 hookRead=async key=>{if(key.endsWith('/profile.enc'))profileStarted=true;if(key===join(parent,'index.enc')){await wait(10);indexObservedParallel=profileStarted;}};
 await freshRepo.year(id,2026);hookRead=null;assert.equal(indexObservedParallel,true,'profile read must start before index fetch finishes');
 reset();await freshRepo.year(id,2026);
 assert.equal(count(calls.body,'/index.enc'),0);assert.equal(count(calls.meta,'/index.enc'),1);
 assert.equal(count(calls.body,'/profile.enc'),0);assert.equal(count(calls.meta,'/profile.enc'),1);
 const deleting=idx();deleting.persons[0].state='deleting';put(parent,'index.enc',deleting);
 reset();await assert.rejects(freshRepo.year(id,2026),/未登録または削除処理中/);assert.equal(count(calls.body,'/years/'),0);
 assert.equal(calls.writes.length,0);put(parent,'index.enc',idx());delete graph.readIfChanged;
 console.log('PASS: live index/profile overlap, unchanged index version reuse, changed employee state blocks annual display');
}

// A validated profile from the list supplies a hint only. Live active state
// and the current profile must agree before the annual data may be returned.
{
 const freshRepo=new api.YearEndRepository();await freshRepo.people();
 let releaseProfile,yearStarted=false,profileFinished=false;
 const gate=new Promise(resolve=>{releaseProfile=resolve;});
 hookMetadata=async key=>{if(key===join([...parent,'persons',id],'profile.enc')){await gate;profileFinished=true;}};
 hookRead=async key=>{if(key===join(annualPath,yearId+'.enc')){yearStarted=!profileFinished;releaseProfile();}};
 const fallback=setTimeout(releaseProfile,250);
 try{await freshRepo.yearWithOtherYearNames(id,2026);assert.equal(yearStarted,true,'warm list overlaps annual read with live profile probe');}
 finally{clearTimeout(fallback);hookRead=null;hookMetadata=null;}
 const nextId=api.randomDocumentId(),personPath=[...parent,'persons',id];
 const savedProfile=JSON.parse(store.get(join(personPath,'profile.enc')).text);
 put(personPath,'profile.enc',{...savedProfile,yearFiles:{...savedProfile.yearFiles,'2026':nextId}});
 put(annualPath,nextId+'.enc',{...api.emptyYear(id,2026),memo:'新しい参照先'});
 reset();assert.equal((await freshRepo.yearWithOtherYearNames(id,2026)).data.memo,'新しい参照先');
 assert.ok(calls.body.includes(join(annualPath,nextId+'.enc')),'changed mapping must load current year');
 const deleting=idx();deleting.persons[0].state='deleting';put(parent,'index.enc',deleting);reset();
 await assert.rejects(freshRepo.yearWithOtherYearNames(id,2026),/未登録または削除処理中/);
 assert.equal(count(calls.body,'/years/')+count(calls.meta,'/years/'),0,'inactive person cannot initiate a speculative annual read');
 assert.equal(calls.writes.length,0);put(parent,'index.enc',idx());put(personPath,'profile.enc',savedProfile);
 console.log('PASS: annual hint overlaps the live profile check, but remapping and inactive state remain authoritative');
}

// Phase 4: an authenticated navigation path can overlap only the requested
// employee index on a cache miss. Never read profiles before root confirmation.
{
 const oldAccess=navigationVault.yearEndAccess,oldCache=navigationCache;
 navigationCache=null;navigationAuthorized=true;
 navigationVault.previewYearEndAccess=()=>currentAccess;
 let enter,release,failRoot=false;
 const rootGate=()=>{const seen=new Promise(r=>{enter=r;});const gate=new Promise(r=>{release=r;});navigationVault.yearEndAccess=async()=>{await gate;if(failRoot)throw Error('root rejected');return currentAccess;};return seen;};
 const previous=hookRead;hookRead=async path=>{if(path===join(parent,'index.enc'))enter();};
 reset();let seen=rootGate();const pending=new api.YearEndRepository().people(true);await seen;
 assert.equal(count(calls.body,'/profile.enc'),0);release();assert.equal((await pending).length,3);assert.equal(count(calls.body,'/index.enc'),1);
 navigationCache=null;reset();failRoot=true;seen=rootGate();const rejected=new api.YearEndRepository().people(true);await seen;release();await assert.rejects(rejected,/root rejected/);assert.equal(count(calls.body,'/profile.enc'),0);assert.equal(navigationCache,null);
 hookRead=previous;navigationVault.yearEndAccess=oldAccess;delete navigationVault.previewYearEndAccess;navigationCache=oldCache;
 console.log('PASS Phase 4: employee index overlaps root, profile reads gated, failed root never publishes list');
}

// Phase 5: the initial employee selection screen may consume authenticated
// display data without producing a write or detail version proof. The chosen
// employee is still loaded live; remapping/deletion must override the hint.
{
 const beforeCache=navigationCache,fast=[];navigationCache=null;
 const profilePath=[...parent,'persons',id],profileKey=join(profilePath,'profile.enc'),savedProfile=store.get(profileKey),savedIndex=store.get(join(parent,'index.enc'));
 graph.readPeopleDisplaySnapshot=async(path,name)=>{const key=join(path,name);fast.push(key);return store.get(key)?.text??null;};
 const selectedRepo=new api.YearEndRepository();reset();const list=await selectedRepo.people(true);
 assert.equal(list.length,3);assert.equal(fast.length,4);assert.equal(calls.body.length,0);assert.equal(calls.meta.length,0);
 assert.equal(selectedRepo.readOnlyProfiles.size,0);assert.equal(selectedRepo.readOnlyIndex,null,'display data cannot seed a verified profile or index cache');
 const hint=list.find(p=>p.id===id);put(profilePath,'profile.enc',{...JSON.parse(savedProfile.text),displayName:'最新の合成氏名'});
 reset();const fresh=await selectedRepo.yearWithOtherYearNames(id,2026,hint);assert.equal(fresh.profile.displayName,'最新の合成氏名');assert.ok(calls.body.includes(profileKey));assert.ok(calls.body.includes(join(parent,'index.enc')));
 const deleting=idx();deleting.persons[0].state='deleted';put(parent,'index.enc',deleting);reset();await assert.rejects(selectedRepo.yearWithOtherYearNames(id,2026,hint),/未登録または削除処理中/);assert.equal(count(calls.body,'/years/')+count(calls.meta,'/years/'),0);
 store.set(join(parent,'index.enc'),savedIndex);store.set(profileKey,savedProfile);
 fast.length=0;reset();await selectedRepo.people(true,true);assert.equal(fast.length,0,'explicit latest-data refresh uses strict versioned reads');assert.ok(calls.body.includes(join(parent,'index.enc')));
 navigationCache=null;store.set(profileKey,{...savedProfile,text:'invalid ciphertext'});await assert.rejects(new api.YearEndRepository().people(true),/JSON|Unexpected/);assert.equal(navigationCache,null);
 store.set(profileKey,savedProfile);delete graph.readPeopleDisplaySnapshot;navigationCache=beforeCache;
 console.log('PASS Phase 5: display-only initial list, strict detail, stale employee refusal, explicit refresh, malformed ciphertext failure');
}

// Exercise the display-only reader with actual authenticated encryption, not
// merely the JSON transport used in the synthetic concurrency fixtures.
{
 const {createSalt,deriveKey,encryptJson,decryptJson}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(read('src/cloud/crypto.ts'),{mode:'strip'})).toString('base64'));
 const salt=createSalt(),key=await deriveKey('synthetic-phase5-only',salt),priorAccess=currentAccess,priorCache=navigationCache,priorDecrypt=sandbox.decryptJson;
 const encrypted=new Map();
 for(const [path,row] of store){if(path===join(parent,'index.enc')||path.endsWith('/profile.enc'))encrypted.set(path,await encryptJson(path.endsWith('/profile.enc')?'assist-profile':'assist-index',JSON.parse(row.text),key,salt));}
 currentAccess={...currentAccess,key,salt};navigationCache=null;sandbox.decryptJson=decryptJson;
 graph.readPeopleDisplaySnapshot=async(parts,name)=>encrypted.get(join(parts,name))??null;
 try{
  assert.equal((await new api.YearEndRepository().people(true)).length,3);
  navigationCache=null;const path=join([...parent,'persons',id],'profile.enc');
  // Replacing the authenticated body with another person's valid ciphertext must not be accepted as this profile.
  encrypted.set(path,encrypted.get(join([...parent,'persons',other],'profile.enc')));
  await assert.rejects(new api.YearEndRepository().people(true));assert.equal(navigationCache,null);
  console.log('PASS Phase 5: real AES-GCM display values, mismatched encrypted profile rejected');
 }finally{delete graph.readPeopleDisplaySnapshot;currentAccess=priorAccess;navigationCache=priorCache;sandbox.decryptJson=priorDecrypt;}
}

// Phase 6: migrate legacy names explicitly; named index rows never require a
// profile to render. Authoritative reads and writes still validate profiles.
{
 const oldCache=navigationCache,oldIndex=store.get(join(parent,'index.enc'));
 const profilePath=[...parent,'persons',id],profileKey=join(profilePath,'profile.enc'),oldProfile=store.get(profileKey);
 const fast=[];graph.readPeopleDisplaySnapshot=async(parts,name)=>{const path=join(parts,name);fast.push(path);return store.get(path)?.text??null;};
 const r=new api.YearEndRepository(),freshIndex=()=>JSON.parse(store.get(join(parent,'index.enc')).text);
 try{
  put(parent,'index.enc',idx());navigationCache=null;reset();
  const legacy=await r.people(true);assert.ok(legacy.every(row=>row.indexLabelMissing===true));assert.equal(calls.writes.length,0,'list is read-only');
  reset();await r.upgradePeopleIndex();assert.deepEqual(calls.writes,[join(parent,'index.enc')]);assert.equal(freshIndex().persons.every(row=>row.label?.displayName),true);
  reset();await r.upgradePeopleIndex();assert.equal(calls.writes.length,0,'idempotent migration');
  navigationCache=null;fast.length=0;reset();const named=await new api.YearEndRepository().people(true);
  assert.equal(named.length,3);assert.ok(named.every(row=>row.indexLabelMissing===false));assert.deepEqual(fast,[join(parent,'index.enc')]);assert.equal(calls.writes.length,0);assert.equal(Object.keys(named[0].yearFiles).length,0);
  // Display hints never override live profile names or allow a deleted person.
  const original=JSON.parse(oldProfile.text);put(profilePath,'profile.enc',{...original,displayName:'別端末で変更された合成氏名'});
  const strict=await r.people(true,true);assert.equal(strict.find(row=>row.id===id).indexLabelMissing,true);
  await assert.rejects(r.renamePerson(id,'合成変更','','wrong'),/従業員名が更新/);
  reset();await r.upgradePeopleIndex();assert.equal(freshIndex().persons[0].label.displayName,'別端末で変更された合成氏名');
  // Name changes invalidate the old label before the profile write. A failure
  // after the profile commits cannot leave a misleading old label behind.
  let indexWrites=0;hookWrite=async path=>{if(path===join(parent,'index.enc')&&++indexWrites===2)throw Error('synthetic final index failure');};
  await assert.rejects(r.renamePerson(id,'新しい合成氏名','','別端末で変更された合成氏名'),/synthetic final index failure/);hookWrite=null;
  assert.equal(freshIndex().persons[0].label,undefined);assert.equal(JSON.parse(store.get(profileKey).text).displayName,'新しい合成氏名');
  navigationCache=null;const fallback=await new api.YearEndRepository().people(true);assert.equal(fallback.find(row=>row.id===id).displayName,'新しい合成氏名');assert.equal(fallback.find(row=>row.id===id).indexLabelMissing,true);
  await r.upgradePeopleIndex();assert.equal(freshIndex().persons[0].label.displayName,'新しい合成氏名');
  // An ordinary rename refreshes both; new registrations start with a label.
  reset();await r.renamePerson(id,'最終合成氏名','','新しい合成氏名');assert.deepEqual(calls.writes,[join(parent,'index.enc'),profileKey,join(parent,'index.enc')]);assert.equal(freshIndex().persons[0].label.displayName,'最終合成氏名');
  assert.equal(count(calls.body,'/index.enc'),4,'fallback uses one fresh index check and two conditional-write readbacks');
  const created=await r.createPerson('合成新規登録','合成補助');const createdKey=join([...parent,'persons',created.id],'profile.enc');assert.equal(freshIndex().persons.find(row=>row.id===created.id).label.alias,'合成補助');
  // The existing fake folder is empty; delete still must remove the label from both tombstone stages.
  await r.deletePerson(created.id,{state:'active',displayName:created.displayName,alias:created.alias});const deleted=freshIndex().persons.find(row=>row.id===created.id);assert.equal(deleted.state,'deleted');assert.equal(deleted.label,undefined);store.delete(createdKey);
  console.log('PASS Phase 6: migration is read-only until explicit action; named list has zero profile GETs; rename recovery, creation, deleted labels, old-client mismatch repair');
 }finally{hookWrite=null;delete graph.readPeopleDisplaySnapshot;store.set(join(parent,'index.enc'),oldIndex);store.set(profileKey,oldProfile);navigationCache=oldCache;}
}
