/** Platform-independent synthetic check for core CE behavior. */
import assert from 'node:assert/strict';
import {GraphError,GraphTimeoutError,isTemporaryDisplayConfirmationError} from '../src/cloud/graph.ts';
import {MicrosoftAccountMismatchError,MicrosoftSignInRequiredError,MicrosoftTemporaryError} from '../src/cloud/msalPolicy.ts';
import {validateEmployerDirectory} from '../src/storage/employerDirectory.ts';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const root=process.argv[2]??fileURLToPath(new URL('../',import.meta.url));
const src=p=>readFileSync(`${root}/${p}`,'utf8');
const strip=s=>stripTypeScriptTypes(s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,''),{mode:'transform'});
const salt='synthetic-salt',key={nonExtractable:true},years=['2023','2024','2025','2026'];
const enc=new TextEncoder(),pdf=enc.encode('%PDF-1.7\nSynthetic data\n%%EOF');
const hash=Buffer.from(await webcrypto.subtle.digest('SHA-256',pdf)).toString('hex');
const make=(id,year,revision=1)=>({id,revision,form:{targetMonth:`${year}-05`,paymentDate:`${year}-06-01`,job:'main',kind:'salary'},savedAt:'2026-01-01',fileName:'test.pdf',originalId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',originalMonth:'2026-05',pdfSize:pdf.length,pdfType:'application/pdf',fileHash:hash,pages:1,warningsAcknowledged:true});
const employer={id:'emp_'+'a'.repeat(32),name:'Synthetic employer',role:'main',current:true};
const index={format:'payroll-index-v2',years:[...years],employers:[employer]};
const files=new Map();let serial=0;
const doc=records=>({format:'payroll-annual-v1',records,deleted:[]});
const put=(p,obj)=>{const text=typeof obj==='string'?obj:JSON.stringify(obj);files.set(p,{id:p,etag:`r-${++serial}`,size:enc.encode(text).length,text})};
put('payroll/index.enc',index);
for(const year of years)put(`payroll/statements/${year}.enc`,doc([make(Number(year),year)]));
put('payroll/originals/2026/05/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.enc','pdf-cipher-placeholder');
const calls={read:[],meta:[],list:[]};let epoch='fixture-epoch';
const graph={
 async withWriteLock(operation){return operation();},
 async read(parts,name){const p=[...parts,name].join('/');calls.read.push(p);return files.get(p)??null},
 async metadata(parts,name){const p=[...parts,name].join('/');calls.meta.push(p);const row=files.get(p);return row?{id:row.id,etag:row.etag,size:row.size}:null},
 async listFolder(parts){const prefix=parts.join('/')+'/';calls.list.push(prefix);return [...files.entries()].filter(([p])=>p.startsWith(prefix)&&!p.slice(prefix.length).includes('/')).map(([p,v])=>({id:v.id,name:p.slice(prefix.length),etag:v.etag,size:v.size,folder:false}))},
 async write(){throw Error('no mutation allowed')}
};
let clockOffset=0;
class FixtureDate extends Date{static now(){return Date.now()+clockOffset;}}
const common={GraphError,GraphTimeoutError,isTemporaryDisplayConfirmationError,MicrosoftAccountMismatchError,MicrosoftSignInRequiredError,MicrosoftTemporaryError,Date:FixtureDate,validateEmployerDirectory,crypto:webcrypto,structuredClone,TextEncoder,TextDecoder,Uint8Array,Buffer,Blob,Map,Set,WeakMap,Promise,console,performance,
 envelopeSalt:()=>salt,parseEnvelope:()=>({salt}),decryptJson:async(_,t)=>JSON.parse(t),encryptJson:async(_,v)=>JSON.stringify(v),decryptBytes:async()=>pdf,
 isCollision:()=>false,mutationEpoch:()=>epoch,clearNavigationSnapshot:()=>{},
 fiscalYearOfTargetMonth:v=>Number(v.slice(0,4)),isValidPayrollSemantics:()=>true,validEmployerId:v=>v===undefined||(typeof v==='string'&&/^emp_[0-9a-f]{32}$/.test(v)),payrollPeriodKey:rec=>rec.form.paymentDate,
 beginPerfOperation:()=>({measure:async(_,fun)=>fun(),finish(){}}),
 MAX_RECORDS:2000,MAX_TOTAL_PDF_BYTES:1e9,PayrollPartialSuccessError:class extends Error{},
 toPublicIncomeRecord:()=>{throw Error('not called')},
 setTimeout,
};
const {PayrollVault}=runInNewContext(strip(src('src/cloud/vault.ts'))+'\n({PayrollVault})',common);
let current;
const api=runInNewContext(strip(src('src/storage/payrollStore.ts'))+'\n({previewRecordSummary,getRecordSummary,getOriginalForVerifiedEdit,getRecord,recordSignature,loadRecordSummaries})',{
 ...common,cloudVault:async()=>current,PayrollPartialSuccessError:class extends Error{},validatePayrollForm:()=>({errors:[],warnings:[]}),
 isValidPayrollSemantics:()=>true,MAX_PDF_SIZE:50e6,toPublicIncomeRecord:()=>{},
});
const reset=()=>{calls.read.length=0;calls.meta.length=0;calls.list.length=0};
const first=new PayrollVault(graph);first.key=key;first.salt=salt;first.index=index;first.setNavigationScope('client:synthetic');
await first.refresh({forceFresh:true});assert.equal(calls.read.filter(p=>p.includes('statements')).length,4);
assert.equal(first.shardVersions.size,4,'verified ETags stay in the live vault');
// A remembered key opens the live root; a fresh vault cannot inherit display data.
{
 const v=new PayrollVault(graph);v.setNavigationScope('client:synthetic');await v.unlockWithKey(key,salt);
 assert.equal(v.previewRecordNavigation(2026),null);assert.equal(v.previewUploadBaseline(),null);
 reset();assert.equal(JSON.stringify(await v.readEmployerDirectory(true)),JSON.stringify([employer]));
 assert.equal(JSON.stringify(await v.readEmployerDirectory(true)),JSON.stringify([employer]));assert.equal(calls.read.length+calls.list.length+calls.meta.length,0,'directory-only entry and revisit reuse the unlocked index');
 let readStarts=0;reset();await v.loadDisplayYears(['2026','2025'],false,false,undefined,()=>readStarts++);assert.equal(readStarts,1);assert.deepEqual(calls.read.sort(),['payroll/statements/2025.enc','payroll/statements/2026.enc']);
 assert.equal(v.previewUploadBaseline(),null,'partial display cannot propose a complete baseline');
 const partial=v.captureUploadDisplay();assert.equal(partial.complete,false);assert.equal(partial.records.length,2);assert.equal(partial.current(),true);
 reset();await v.loadDisplayYears(['2026'],false,false,undefined,()=>readStarts++);assert.equal(readStarts,1,'memory-only display must not announce a read');assert.equal(calls.read.length+calls.list.length+calls.meta.length,0);
 const annualPath='payroll/statements/2024.enc',oldAnnual=files.get(annualPath);
 reset();await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});
 assert.deepEqual(calls.read.filter(p=>p.includes('statements')).sort(),['payroll/statements/2023.enc','payroll/statements/2024.enc'],'only undisplayed annual bodies are read after fresh metadata verification');put(annualPath,doc([make(2024,'2024',2)]));reset();
 assert.equal((await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true})).find(r=>r.id===2024).revision,2);
 assert.equal(v.previewRecordNavigation(2024).record.revision,2);assert.equal(calls.read.filter(p=>p.includes('statements')).length,1);
 files.set(annualPath,oldAnnual);
 // A live memory observation (without browser remembering enabled) may reuse
 // decrypted bodies only after fresh version checks, even on an explicit refresh.
 await v.loadDisplayYears([],true,true);reset();
 const unchanged=await v.loadDisplayYears([],true,true);
 assert.equal(unchanged.records.length,4);
 console.log('DISPLAY RECHECK COUNTS '+JSON.stringify({bodyReads:calls.read.filter(p=>p.includes('statements')).length,rootReads:calls.read.filter(p=>p.endsWith('index.enc')).length,lists:calls.list.length,metadata:calls.meta.length}));
 assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
 assert.equal(calls.list.length,1);assert.deepEqual(calls.read,['payroll/index.enc']);
 try{
  put(annualPath,doc([make(2024,'2024',3)]));reset();
  const changed=await v.loadDisplayYears([],true,true);
  assert.equal(changed.records.find(r=>r.id===2024).revision,3);
  assert.deepEqual(calls.read.sort(),['payroll/index.enc',annualPath]);
  files.delete(annualPath);
  await assert.rejects(v.loadDisplayYears([],true,true),/明細ファイルがありません/);
 }finally{files.set(annualPath,oldAnnual);}
 console.log('PASS: fresh vault reads required years, no inherited data; live ETag refresh publishes changed year');
}
const after=first;current=after;
reset();
assert.equal(JSON.stringify(await after.readEmployerDirectory(true)),JSON.stringify([employer]));
let displayedDirectory;const warmProgress=[];
assert.equal((await api.loadRecordSummaries({onEmployerDirectory:value=>{displayedDirectory=value;},onProgress:message=>warmProgress.push(message)})).length,4);
assert.deepEqual(warmProgress,[],'storage API emits no progress for cached data');
assert.equal(JSON.stringify(displayedDirectory),JSON.stringify([employer]));
assert.equal(calls.read.length+calls.meta.length+calls.list.length,0,'warm directory and actual dashboard storage path need no Graph calls');
const preview=await api.previewRecordSummary(2026);
assert.equal(preview.record.id,2026);assert.equal(preview.record.originalId,undefined);
assert.equal(calls.read.length+calls.meta.length+calls.list.length,0,'preview performs no Graph I/O in the same vault');
preview.record.form.targetMonth='1900-01';assert.equal((await api.previewRecordSummary(2026)).record.form.targetMonth,'2026-05');
assert.equal(after.previewUploadBaseline().length,4,'complete display may propose upload candidates only');
 const captured=after.captureUploadDisplay();assert.equal(captured.complete,true);assert.equal(captured.current(),true);assert.equal(captured.records.length,4);reset();await after.loadDisplayYears([],true);assert.equal(calls.read.length+calls.meta.length+calls.list.length,0);assert.equal(captured.current(),false,'replacement display invalidates the captured object');
assert.equal(await api.previewRecordSummary(999),null);assert.equal(await api.previewRecordSummary(-1),null);
clockOffset=3600_000;try{assert.equal(after.previewUploadBaseline().length,4);assert.equal((await api.previewRecordSummary(2026)).record.id,2026);}finally{clockOffset=0;}
const currentDisplay=after.captureUploadDisplay();epoch='mutation';assert.equal(currentDisplay.current(),false);assert.equal(await api.previewRecordSummary(2026),null);assert.equal(after.previewUploadBaseline(),null);
reset();await after.readEmployerDirectory(true);assert.equal(calls.read.length,1,'mutation invalidates initial directory cache');assert.equal(after.previewUploadBaseline(),null,'directory-only coverage is not complete');await after.loadDisplayYears([],true);
// Restore the fixture epoch and repopulate display coverage for subsequent scenarios.
epoch='fixture-epoch';await after.refresh({forceFresh:true});
console.log('PASS: display-only preview has zero Graph reads, is a detached copy, survives elapsed time and respects mutation invalidation');
reset();const record=await api.getRecordSummary(2026,'2026');assert.equal(record.id,2026);
assert.equal((await api.previewRecordSummary(2026)).record.id,2026,'live read updates SPA preview');
assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
assert.equal(calls.list.length,1);assert.equal(calls.read.filter(p=>p.includes('index.enc')).length,1);
reset();const b=await api.getOriginalForVerifiedEdit(2026,api.recordSignature(record));
assert.equal(b.size,pdf.length);assert.equal(calls.list.length,0);assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
console.log('PASS: warm edit original uses no annual inventory');
reset();const direct=await api.getRecord(2026);assert.equal(direct.pdf.size,pdf.length);
assert.equal(calls.list.length,0);assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
console.log('PASS: warm direct viewer uses one original and no annual data or snapshot serialization');
// Move same ID to another year with higher revision.
put('payroll/statements/2025.enc',doc([make(2025,'2025'),make(2026,'2025',2)]));
reset();const relocated=await api.getRecordSummary(2026,'2026');assert.equal(relocated.form.targetMonth,'2025-05');
assert.equal((await api.previewRecordSummary(2026)).record.revision,2,'changed source must replace SPA preview');
assert.equal(calls.read.filter(p=>p.includes('statements')).length,1);
await assert.rejects(api.getOriginalForVerifiedEdit(2026,api.recordSignature(record)),/更新|再読み込み/);
console.log('PASS: cross-year record movement follows higher revision; stale PDF rejected');
// Untrusted hint not used to select a record, only request priority.
reset();const fallback=await api.getRecordSummary(2026,'2023');assert.equal(api.recordSignature(fallback),api.recordSignature(relocated));
assert.equal(calls.list.length,1);assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
console.log('PASS: untrusted hint cannot redirect record selection');
// A new instance never inherits verified ETags or decoded records.
const old=new PayrollVault(graph);old.setNavigationScope('client:synthetic');await old.unlockWithKey(key,salt);current=old;
reset();await api.getRecordSummary(2026,'2023');assert.equal(calls.read.filter(p=>p.includes('statements')).length,4);
console.log('PASS: cold instance must authenticate all years for explicit edit lookup');

// A small inventory uses individual version probes. A changed year is
// decrypted from the already verified response rather than issuing a second GET.
{
 const smallIndex={...index,years:['2026']};
 put('payroll/index.enc',smallIndex);
 put('payroll/statements/2026.enc',doc([make(2026,'2026')]));
 const small=new PayrollVault(graph);small.key=key;small.salt=salt;small.index=smallIndex;small.setNavigationScope('client:synthetic');
 await small.refresh({forceFresh:true});current=small;
 let combined=0;
 graph.readIfChanged=async(parts,name,_limit,proof)=>{
  const p=[...parts,name].join('/'),row=files.get(p);calls.meta.push(p);
  if(!row)return null;
  if(row.id===proof.id&&row.etag===proof.etag&&row.size===proof.size)return undefined;
  if(parts.includes('statements'))combined++;
  return {...row};
 };
 put('payroll/statements/2026.enc',doc([make(2026,'2026',2)]));
 reset();const changed=await api.getRecordSummary(2026,'2026');
 assert.equal(changed.revision,2);assert.equal(combined,1);
 assert.equal(calls.read.filter(p=>p.includes('statements')).length,0,'no second read after the changed-version response');
 await assert.rejects(api.getOriginalForVerifiedEdit(2026,api.recordSignature(make(2026,'2026'))),/更新|再読み込み/);
 delete graph.readIfChanged;
 put('payroll/index.enc',index);
 console.log('PASS: small-inventory edit consumes the verified changed-year response and rejects stale PDF references');
}

// The live root proof is reused only inside the same vault and always checked remotely.
{
 const scope='client:synthetic';
 const open=async()=>{const v=new PayrollVault(graph);v.setNavigationScope(scope);await v.unlockWithKey(key,salt);return v;};
 const source=await open(),root=files.get('payroll/index.enc');
 graph.readIfChanged=async(parts,name,_limit,proof)=>{
  const p=[...parts,name].join('/'),row=files.get(p);calls.meta.push(p);
  return !row?null:row.id===proof.id&&row.etag===proof.etag&&row.size===proof.size?undefined:{...row};
 };
 reset();await source.readIndex();assert.equal(calls.meta.filter(p=>p==='payroll/index.enc').length,1);assert.equal(calls.read.length,0);
 const changed=await open();put('payroll/index.enc',{...index,years:['2026']});assert.deepEqual([...((await changed.readIndex()).index.years)],['2026']);
 files.set('payroll/index.enc',root);const retired=await open();put('payroll/index.enc',{...index,generation:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});await assert.rejects(retired.readIndex(),/保存世代/);
 files.set('payroll/index.enc',root);const missing=await open();files.delete('payroll/index.enc');await assert.rejects(missing.readIndex(),/索引/);
 files.set('payroll/index.enc',root);delete graph.readIfChanged;
 console.log('PASS: live root proof requires remote ID/ETag/size; changed/missing generation rejected');
}

// Actual epoch functions remove legacy ciphertext at initialization and on mutation.
{
 const store=new Map([['payroll-navigation-snapshot-v1','legacy ciphertext'],['payroll-yearend-navigation-snapshot-v1','legacy people']]);
 const env={crypto:webcrypto,sessionStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)},
  clearNavigationNotice(){},resetNotificationHistory(){},dismissOperationDialog(){},dismissRecordDiagnostic(){}};
 const actual=runInNewContext(strip(src('src/cloud/snapshot.ts'))+'\n({invalidateNavigationSnapshot,invalidateAuthSession,mutationEpoch})',env);
 const scope='synthetic-scope';
 assert.equal(store.size,0);
 const prior=actual.mutationEpoch();actual.invalidateNavigationSnapshot();assert.notEqual(actual.mutationEpoch(),prior);
 store.set('payroll-navigation-snapshot-v1','old ciphertext');actual.invalidateAuthSession();assert.equal(store.has('payroll-navigation-snapshot-v1'),false);
 console.log('PASS: legacy cache removal and mutation/identity epochs');
 // Exercise the actual vault's memory-only directory against shared mutation epochs.
 const personPath=['payroll','year-end-assist'],people=[{displayName:'Synthetic employee'}];
 const v=new PayrollVault(graph);v.setNavigationScope(scope);await v.unlockWithKey(key,salt);reset();
 await v.rememberPeopleNavigation(personPath,people,epoch,key,salt);
 const preview=await v.previewPeopleNavigation();assert.equal(preview[0].displayName,people[0].displayName);preview[0].displayName='unsaved';
 assert.equal((await v.previewPeopleNavigation())[0].displayName,people[0].displayName);assert.equal(calls.read.length+calls.meta.length+calls.list.length,0);
 const other=new PayrollVault(graph);other.setNavigationScope(scope);assert.equal(await other.previewPeopleNavigation(),null);
 const priorEpoch=epoch;epoch='changed-directory-epoch';assert.equal(await v.previewPeopleNavigation(),null);await v.rememberPeopleNavigation(personPath,people,priorEpoch,key,salt);assert.equal(await v.previewPeopleNavigation(),null);
 await v.rememberPeopleNavigation(personPath,people,epoch,{},salt);assert.equal(await v.previewPeopleNavigation(),null);
 await v.rememberPeopleNavigation([...personPath,'wrong'],people,epoch,key,salt);assert.equal(await v.previewPeopleNavigation(),null);
 await v.rememberPeopleNavigation(personPath,people,epoch,key,salt);clockOffset=3600_000;try{assert.equal((await v.previewPeopleNavigation())[0].displayName,people[0].displayName);}finally{clockOffset=0;}
 await v.rememberPeopleNavigation(personPath,people,epoch,key,salt);v.lock();assert.equal(await v.previewPeopleNavigation(),null);
 epoch=priorEpoch;
 console.log('PASS: same-vault directory reuse without Graph; copies, epoch, new instance and lock isolation');
}
// A background silent resume and a user-requested unlock can overlap. The
// silent failure must not become a permanent failure of the interactive load.
{
 const source=src('src/cloud/auth.ts'),start=source.indexOf('export async function cloudVault('),end=source.indexOf('/** Inspect the current Microsoft account',start);
 let rejectProbe,probeCount=0,promptCount=0,allow=true,connectStarts=0;
 const fakeVault={isUnlocked:()=>true};
 const env={VaultIndexReadError:class extends Error{},MicrosoftSignInRequiredError:class extends Error{},MicrosoftTemporaryError:class extends Error{},msal:undefined,vault:undefined,unlocking:undefined,backgroundUnlocking:undefined,tabLocks:{check:()=>allow},validId:()=>true,clientId:()=> 'fixture',captureOperationAuthorization:()=>()=>allow,
  resumeOrPrompt:async(prompt=true)=>{if(!prompt){probeCount++;return await new Promise((_,reject)=>{rejectProbe=reject;});}promptCount++;env.vault=fakeVault;return fakeVault;}};
 const functions=runInNewContext(strip(source.slice(start,end))+'\n({cloudVault,tryResumeCloudVault})',env);
 const background=functions.tryResumeCloudVault(),one=functions.cloudVault(()=>connectStarts++),two=functions.cloudVault();assert.equal(connectStarts,1,'report connecting before awaiting the silent probe');rejectProbe(new Error('silent auth failed'));
 assert.equal(await background,undefined);assert.equal(await one,fakeVault);assert.equal(await two,fakeVault);assert.equal(probeCount,1);assert.equal(promptCount,1);
 assert.equal(await functions.cloudVault(()=>connectStarts++),fakeVault);assert.equal(connectStarts,1,'warm vault does not report connecting');
 env.vault=undefined;const next=functions.tryResumeCloudVault(),blocked=functions.cloudVault();allow=false;rejectProbe(new Error('account changed'));
 await next;await assert.rejects(blocked,/ロック/);assert.equal(promptCount,1);
 console.log('PASS: interactive unlock falls back once after silent failure; lock change blocks stale caller');
}

// A transport failure is independent of the candidate key. Do not repeat
// the same index GET with a second key, or when an overlapping interactive
// caller joins the silent probe. Key mismatch still permits the other key.
{
 const source=src('src/cloud/auth.ts');
 const resume=source.slice(source.indexOf('async function resumeOrPrompt('),source.indexOf('/** An asynchronous confirmation'));
 const cloud=source.slice(source.indexOf('export async function cloudVault('),source.indexOf('/** Inspect the current Microsoft account'));
 class VaultIndexReadError extends Error{}
 class RememberedKeyMismatchError extends Error{}
 const firstKey={},secondKey={},salt='fixture';
 let failure='network',reads=[],persistentReads=0,gateCount=0,suspended=0;
 const env={VaultIndexReadError,RememberedKeyMismatchError,MicrosoftSignInRequiredError:class extends Error{},MicrosoftTemporaryError:class extends Error{},measureAuth:(_phase,work)=>work(),
  vault:undefined,unlocking:undefined,backgroundUnlocking:undefined,
  clientId:()=> 'fixture',validId:()=>true,clearTabUnlock:()=>{},captureKeyGeneration:async()=>1,
  getMsal:async()=>({}),account:()=>({}),token:async()=>{},sessionScope:()=> 'fixture',
  tabLocks:{epoch:()=>1,canResume:()=>true,check:()=>true,acceptUnlock:()=>true,canAutoResumePersistent:()=>true,suspendPersistentAutoResume:()=>{suspended++;}},
  restoredKey:async()=>({key:firstKey,salt}),readRememberedBrowserKey:async()=>{persistentReads++;return {key:secondKey,salt,generation:null};},
  payrollGraph:()=>({}),requireCurrentLockEpoch:()=>{},rememberKey:async()=>{},installHomeLock:()=>{},captureOperationAuthorization:()=>()=>true,
  recoverMicrosoftRead:async()=>{},isCachedDisplayReauth:()=>false,isCachedDisplayRevoked:()=>false,
  beginUnlock:async()=>{gateCount++;return {manual:true};},
  PayrollVault:class{setNavigationScope(){} async unlockWithKey(key){reads.push(key);if(failure==='network'||failure==='persistent-network'&&key===secondKey)throw new VaultIndexReadError('transport');if((failure==='mismatch'||failure==='persistent-network')&&key===firstKey)throw new RememberedKeyMismatchError();this.key=key;} rememberedKeyGeneration(){return null;} sessionKey(){return {key:this.key,salt};} isUnlocked(){return true;}},
 };
 const api=runInNewContext(strip(resume+'\n'+cloud)+'\n({resumeOrPrompt,cloudVault,tryResumeCloudVault})',env);
 await assert.rejects(api.resumeOrPrompt(false),VaultIndexReadError);
 assert.deepEqual(reads,[firstKey]);assert.equal(persistentReads,0);assert.equal(suspended,0);
 reads=[];assert.equal((await api.resumeOrPrompt()).manual,true);assert.deepEqual(reads,[firstKey]);assert.equal(gateCount,1);
 reads=[];const background=api.tryResumeCloudVault(),one=api.cloudVault(),two=api.cloudVault();
 assert.equal(await background,undefined);assert.equal((await one).manual,true);assert.equal((await two).manual,true);
 assert.deepEqual(reads,[firstKey]);assert.equal(gateCount,2,'overlapping callers open a single gate without repeating Graph read');
 reads=[];failure='mismatch';assert.equal((await api.resumeOrPrompt(false)).key,secondKey);assert.deepEqual(reads,[firstKey,secondKey]);assert.equal(persistentReads,1);
 env.vault=undefined;reads=[];failure='persistent-network';await assert.rejects(api.resumeOrPrompt(false),VaultIndexReadError);assert.deepEqual(reads,[firstKey,secondKey]);assert.equal(suspended,0);
 env.vault=undefined;reads=[];failure='none';assert.equal((await api.resumeOrPrompt(false)).key,firstKey,'temporary failures do not disable future automatic unlock');assert.deepEqual(reads,[firstKey]);
 console.log('PASS: index transport failure skips duplicate key probes, preserves consent and allows explicit recovery; mismatch still tries remembered key');
}

// Execute the real editor's async verification boundary with a paused read.
// No UI or storage mocks can confer write permission: only a matching live record does.
{
 const edit=src('src/edit.ts');
 const start=edit.indexOf('async function verifyRecord('),end=edit.indexOf("async function initializeEditor()",start);
 assert.ok(start>=0&&end>start);
 const fixture=(fresh,options={})=>{
  let release,fail;const notices=[];
  const before={id:7,revision:1,form:{net:'100'}},draft={net:'200'};
  const ctx={scope:{active:true},record:options.cold?undefined:before,verification:'checking',draftTouched:options.touched??true,hasUnsavedChanges:()=>options.touched??true,
   editAuthorized:()=>!ctx.revoked,authorizationFailure:e=>e.message==='auth',recordSignature:r=>JSON.stringify(r),
   employerInput:{value:'',prepend(){},selectedIndex:0},employerDirectory:[],employerRoleSelectionRequired:false,reviewApproval:null,
   refreshEmployerSelect(){},document:{createElement:()=>({})},editor:{hidden:false},appStatus:{clear(){notices.push('clear');},loading(){notices.push('loading');},warning(){notices.push('warning');},show(kind){notices.push(kind);}},noticeReason:()=>undefined,
   updateUI(){},renderRecord(r){ctx.record=r;draft.net=r.form.net;},discardUnauthorizedRecord(){ctx.record=undefined;ctx.editor.hidden=true;},showError(){ctx.error=true;},
   getRecordSummary:async(_id,_hint,cb)=>{await new Promise((resolve,reject)=>{release=resolve;fail=reject;});cb([]);return fresh;}};
  runInNewContext(strip(edit.slice(start,end))+'\nglobalThis.verify=verifyRecord;',ctx);
  return {ctx,draft,notices,run:(initial=false)=>ctx.verify(7,undefined,initial),release:()=>release(),fail:e=>fail(e)};
 };
 const same={id:7,revision:1,form:{net:'100'}},changed={...same,revision:2,form:{net:'300'}};
 for(const [fresh,options,expected] of [[same,{},'ready'],[changed,{},'conflict'],[undefined,{},'conflict'],[changed,{touched:false},'ready'],[same,{cold:true},'ready']]){
  const f=fixture(fresh,options),pending=f.run();assert.equal(f.ctx.verification,'checking');f.release();await pending;assert.equal(f.ctx.verification,expected);
  assert.equal(f.draft.net,options.cold?'100':options.touched===false?'300':'200');
 }
 const cold=fixture(same,{cold:true});const coldPending=cold.run(true);cold.release();await coldPending;assert.deepEqual(cold.notices,['loading','clear']);
 const manual=fixture(same);const manualPending=manual.run();manual.release();await manualPending;assert.deepEqual(manual.notices,['loading','success']);
 const f=fixture(same),pending=f.run();f.fail(new Error('temporary'));await pending;assert.equal(f.ctx.verification,'failed');assert.equal(f.draft.net,'200');
 const retry=f.run();f.release();await retry;assert.equal(f.ctx.verification,'ready');assert.equal(f.draft.net,'200');
 const g=fixture(same),revoked=g.run();g.ctx.revoked=true;g.release();await revoked;assert.equal(g.ctx.record,undefined);assert.equal(g.ctx.editor.hidden,true);
 const h=fixture(same),auth=h.run();h.fail(new Error('auth'));await auth;assert.equal(h.ctx.editor.hidden,true);
 const departed=fixture(changed,{cold:true}),late=departed.run(true);departed.ctx.scope.active=false;departed.release();await late;assert.equal(departed.ctx.record,undefined);assert.deepEqual(departed.notices,['loading'],'late read must not render or replace notifications');
 assert.match(edit,/if\(!canUseRecord\(\)\)return;/);
 assert.match(edit,/if\(ready\)\{originalLink.href/);
 assert.match(edit,/saveButton.disabled=true;deleteButton.disabled=true;diagnosticButton.disabled=true/);
 console.log('PASS: editor preserves draft during fresh verification/retry, rejects changed/deleted records, handles cold start and authorization loss');
}

// Cold three-year lookup remains parallel; warm PDF boundaries prefer a
// complete live path-based listing, with direct probes as fallback.
{
 const list=years.slice(0,3),smallIndex={...index,years:list};
 const smallFiles=new Map([['payroll/index.enc',{id:'small-index',etag:'root-version',size:100,text:JSON.stringify(smallIndex)}]]);
 for(const y of list){const text=JSON.stringify(doc([make(Number(y),y)]));smallFiles.set(`payroll/statements/${y}.enc`,{id:y,etag:'stable',size:enc.encode(text).length,text});}
 let probes=0,active=0,maxActive=0,lists=0,indexReads=0,fallback=false,hideYear=null,metadataProbes=0;
 const smallGraph={...graph,
  async read(parts,name){const k=[...parts,name].join('/');if(name==='index.enc')indexReads++;return smallFiles.get(k)??null;},
  async readIfChanged(parts,name,_max,prior,direct){const k=[...parts,name].join('/');if(name!=='index.enc'){assert.equal(direct,true);probes++;active++;maxActive=Math.max(maxActive,active);await new Promise(r=>setTimeout(r,5));active--;}else indexReads++;const f=smallFiles.get(k);return !f?null:f.id===prior.id&&f.etag===prior.etag&&f.size===prior.size?undefined:f;},
  async listFolder(_parts,_reuse,mode){lists++;if(mode==='display'&&fallback)return null;return list.flatMap(y=>{const f=smallFiles.get(`payroll/statements/${y}.enc`);return f&&y!==hideYear?[{id:f.id,etag:f.etag,size:f.size,name:y+'.enc',folder:false}]:[];});},
  async metadata(parts,name){metadataProbes++;const f=smallFiles.get([...parts,name].join('/'));return f??null;}
 };
 const v=new PayrollVault(smallGraph);await v.unlockWithKey(key,salt);
 indexReads=0;
 await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023,initialPdfRead:true});
 assert.equal(indexReads,0,'initial direct PDF consumes a live unlock observation once');
 const coldEditor=new PayrollVault(smallGraph);await coldEditor.unlockWithKey(key,salt);indexReads=0;let directory;
 await coldEditor.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023,requireComplete:true,initialEditRead:true,onEmployerDirectory:value=>{directory=value;}});
 assert.equal(indexReads,0,'cold edit consumes only the live unlock observation');assert.equal(JSON.stringify(directory),JSON.stringify([employer]));
 await coldEditor.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023,requireComplete:true,initialEditRead:true,onEmployerDirectory:()=>{}});
 assert.equal(indexReads,1,'subsequent edit always probes root again');indexReads=0;lists=0;probes=0;maxActive=0;

 await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023});
 assert.equal(indexReads,1);assert.equal(probes,0);assert.equal(lists,1,'warm PDF uses one complete listing');
 fallback=true;await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023});
 assert.equal(probes,3);assert.equal(maxActive,3);assert.equal(lists,2,'incomplete/unavailable listing falls back to all live probes');fallback=false;
 await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});assert.equal(lists,3,'write-style full inventory unchanged');
 const saved=smallFiles.get('payroll/statements/2024.enc');const changed=JSON.stringify(doc([make(2024,'2024'),make(2023,'2024',2)]));
 smallFiles.set('payroll/statements/2024.enc',{...saved,etag:'changed',text:changed,size:enc.encode(changed).length});
 const latest=await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023});
 assert.equal(latest[0].revision,2,'warm inventory must detect a move to another year');
 const editOptions={forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023,requireComplete:true,allowMissingUnrelatedYear:true};
 hideYear='2025';metadataProbes=0;
 await assert.rejects(v.refresh(editOptions),/年度ファイルの一覧/,'contradictory listing must not fall through to a cached document');
 assert.equal(metadataProbes,1,'exact path is checked once');
 const hidden=smallFiles.get('payroll/statements/2025.enc');
 const hiddenChanged=JSON.stringify(doc([make(2025,'2025'),make(2023,'2025',3)]));
 smallFiles.set('payroll/statements/2025.enc',{...hidden,etag:'hidden-change',text:hiddenChanged,size:enc.encode(hiddenChanged).length});
 await assert.rejects(v.refresh(editOptions),/年度ファイルの一覧/,'a changed hidden year cannot bypass the inventory contract');
 hideYear=null;
 smallFiles.delete('payroll/statements/2025.enc');
 assert.equal((await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023}))[0].revision,2,'unrelated missing year remains readable');
 await assert.rejects(v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023,requireComplete:true}),/年度ファイル/);
 let omittedDirectory;
 assert.equal((await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023,requireComplete:true,allowMissingUnrelatedYear:true,onEmployerDirectory:d=>{omittedDirectory=d;}}))[0].revision,2);
 assert.equal(JSON.stringify(omittedDirectory),JSON.stringify([employer]));
 await assert.rejects(v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023,requireComplete:true}),/年度ファイル/,'partial display never installs a complete write snapshot');
 smallFiles.delete('payroll/statements/2024.enc');
 await assert.rejects(v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023}),/明細ファイル/);
 console.log('PASS: cold/warm display selection, complete live inventory, fallback probes, moved-record and missing-year protection');
}

// The real startup block should never trigger getRecordSummary on a warm preview.
{
 const source=src('src/edit.ts'),start=source.indexOf("async function initializeEditor()",source.indexOf("async function verifyRecord(")),tail=source.slice(start,source.indexOf('scope.blockWhile(',start)).replace('\nvoid initializeEditor();','\nglobalThis.done=initializeEditor();');
 for(const preview of [true,false]){
  let reads=0,paints=0,releaseAccess;const notices=[];
  const ctx={window:{},scope:{active:true,on(){}},appStatus:{loading(){notices.push('loading');},clear(){notices.push('clear');},show(kind){notices.push(kind);}},originParams:new URLSearchParams('id=7'),verification:'checking',editAuthorized:()=>false,
   beginPerfOperation:()=>({measure:async(_,work)=>work(),finish(){}}),cloudVault:async(onConnectStart)=>{if(!preview){onConnectStart?.();await new Promise(resolve=>{releaseAccess=resolve;});}return {};},captureOperationAuthorization:()=>()=>true,capturePdfHandoffAuthorization:()=>()=>true,
   previewRecordSummary:async()=>preview?{record:{id:7},directory:[]}:null,renderRecord(){paints++;},discardUnauthorizedRecord(){throw Error('unexpected lock');},showError(){throw Error('unexpected startup failure');},noticeReason(){},recheckButton:{addEventListener(){}},verifyRecord:async()=>{reads++;}};
  runInNewContext(strip(tail),ctx);
  if(!preview){assert.deepEqual(notices,['loading'],'cold access shows progress before the vault is ready');assert.equal(reads,0);releaseAccess();}
  await ctx.done;
  assert.equal(paints,preview?1:0);assert.equal(reads,preview?0:1);assert.deepEqual(notices,preview?['clear']:['loading'],'warm preview remains silent; cold access hands progress to verification');
 }
 assert.match(source,/updateRecordMetadata\(updated, conflicts, recordSignature\(record\),stage=>/);
 assert.match(source,/employerDirectorySignature\(employerDirectory\),writeState,plan=>\{attempt\.plan=plan;\}\);/);
 assert.match(source,/deleteRecords\(\[\{id:target.id,signature\}\]\)/);
 assert.match(source,/getOriginalForVerifiedEdit\(target.id,recordSignature\(target\)\)/);
 console.log('PASS: warm editor does not start inventory, cold editor verifies; actions retain signed live preflights');
}

// A four-year warm PDF keeps both all-year verification boundaries but can
// address children by path without another folder-ID request.
{
 const modes=[];const realList=graph.listFolder.bind(graph);
 let fallback=false;
 const g={...graph,async listFolder(parts,reuse,mode){modes.push(mode);if(fallback&&mode==='display')return null;return realList(parts,reuse,mode);},
  async readIfChanged(parts,name,_limit,prior){const f=files.get([...parts,name].join('/'));return !f?null:f.id===prior.id&&f.etag===prior.etag&&f.size===prior.size?undefined:f;}};
 const v=new PayrollVault(g);v.key=key;v.salt=salt;v.index=index;
 await v.refresh({forceFresh:true});modes.length=0;
 const read=()=>v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true,recordId:2023});
 await read();assert.deepEqual(modes,['display']);
 modes.length=0;fallback=true;await read();assert.deepEqual(modes,['display',true]);
 modes.length=0;await v.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});assert.deepEqual(modes,['strict'],'write-style inventory stays strict');
 console.log('PASS: larger warm PDF inventories use one direct children listing, with ordinary bulk fallback');
}

// R14: initial authenticated byte equality is bound to the immutable selected
// Blob and consumed once; retain the final live metadata probe, not ciphertext.
{
 const path='payroll/originals/2026/05/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.enc';
 const fixture=files.get(path);assert.ok(fixture);
 const v=new PayrollVault(graph);v.key=key;v.salt=salt;v.index=index;
 const root=files.get('payroll/index.enc');
 const item={id:fixture.id,etag:fixture.etag,size:fixture.size,month:'2026-05',uuid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'};
 const report={generation:'',indexEtag:root.etag,years:[],originals:[item]};
 const selected=new Blob([pdf]),record={pdf:selected,fileHash:hash},attempt=[{targetMonth:item.month,fileHash:hash}];
 reset();let [match]=await v.inspectDetachedUploadMatches(report,attempt,new Map([[hash,selected]]));
 assert.ok(match);assert.equal(calls.read.filter(p=>p===path).length,1);
 reset();await v.verifyDetachedUploadMatch(report,match,record);
 assert.equal(calls.read.filter(p=>p===path).length,0);assert.equal(calls.meta.filter(p=>p===path).length,1);
 reset();await v.verifyDetachedUploadMatch(report,match,record);assert.equal(calls.read.filter(p=>p===path).length,1,'proof is single use');
 [match]=await v.inspectDetachedUploadMatches(report,attempt,new Map([[hash,selected]]));
 files.set(path,{...fixture,etag:'changed-detached'});
 await assert.rejects(v.verifyDetachedUploadMatch(report,match,record),/原本が更新/);files.set(path,fixture);
 [match]=await v.inspectDetachedUploadMatches(report,attempt,new Map([[hash,selected]]));
 reset();await v.verifyDetachedUploadMatch(report,match,{...record,pdf:new Blob([pdf])});
 assert.equal(calls.read.filter(p=>p===path).length,1,'different selected Blob needs full recheck');
 await assert.rejects(v.inspectDetachedUploadMatches(report,attempt,new Map([[hash,new Blob(['not the selected PDF'])]])),/一致しません/);
 [match]=await v.inspectDetachedUploadMatches(report,attempt);
 reset();await v.verifyDetachedUploadMatch(report,match,record);assert.equal(calls.read.filter(p=>p===path).length,1,'explicit recovery does not retain proof');
 console.log('PASS R14: initial byte equality, one-use Blob identity proof, final live metadata and strict fallback');
}

// R13: two independent originals overlap, return stable order, and drain
// the second in-flight read even if the first one fails immediately.
{
 const v=new PayrollVault(graph);v.key=key;v.salt=salt;v.index=index;
 const root=files.get('payroll/index.enc'),uuid1='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',uuid2='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 const paths=[uuid1,uuid2].map(uuid=>`payroll/originals/2026/05/${uuid}.enc`);
 const first=files.get(paths[0]);files.set(paths[1],{...first,id:paths[1],etag:'r13-second'});
 const originals=paths.map((path,i)=>{const row=files.get(path);return {id:row.id,etag:row.etag,size:row.size,month:'2026-05',uuid:[uuid1,uuid2][i]};});
 const report={generation:'',indexEtag:root.etag,years:[],originals};
 const priorRead=graph.read;
 let active=0,peak=0,finished=0;
 graph.read=async(parts,name)=>{
  const path=[...parts,name].join('/');if(!paths.includes(path))return priorRead(parts,name);
  active++;peak=Math.max(active,peak);await new Promise(r=>setTimeout(r,path===paths[0]?10:1));active--;finished++;return files.get(path);
 };
 try{
  const matches=await v.inspectDetachedUploadMatches(report,[{targetMonth:'2026-05',fileHash:hash}]);
  assert.equal(peak,2);assert.equal(finished,2);assert.equal(matches.length,2);
  assert.equal(matches[0].original.uuid,uuid1);assert.equal(matches[1].original.uuid,uuid2);
  let release,entered;const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
  graph.read=async(parts,name)=>{const path=[...parts,name].join('/');if(path===paths[0])throw Error('synthetic candidate failure');if(path===paths[1]){entered();await gate;return files.get(path);}return priorRead(parts,name);};
  let settled=false;const pending=v.inspectDetachedUploadMatches(report,[{targetMonth:'2026-05',fileHash:hash}]).finally(()=>settled=true);
  await started;await new Promise(r=>setTimeout(r,0));assert.equal(settled,false,'wait for other in-flight candidate before throwing');
  release();await assert.rejects(pending,/synthetic candidate failure/);
 }finally{graph.read=priorRead;files.delete(paths[1]);}
 console.log('PASS R13: two candidate inspections overlap, stable result order, all in-flight reads drained on failure');
}

// B01: a failed year stops dispatch; all active reads settle before retry.
{
 const moreYears=['2021','2022','2023','2024','2025','2026'];
 const v=new PayrollVault(graph);v.key=key;v.salt=salt;v.index=index;
 await v.refresh({forceFresh:true});
 const oldShards=v.shards,oldVersions=v.shardVersions,oldDisplay=v.displayYears;
 const priorRead=graph.read,priorIndex=files.get('payroll/index.enc');
 const started=[],finished=[],progress=[];
 const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
 const gates=new Map(moreYears.map(year=>[year,deferred()]));
 const ready=deferred();const firstFailure=Error('synthetic first year failure');
 put('payroll/index.enc',{...index,years:moreYears});
 graph.read=async(parts,name)=>{
  if(!parts.includes('statements'))return priorRead(parts,name);
  const year=name.slice(0,4);started.push(year);if(started.length===4)ready.resolve();
  try{return await gates.get(year).promise;}finally{finished.push(year);}
 };
 try{
  let settled=false;
  const result=v.refresh({forceFresh:true,onProgress:(_n,_total,year)=>progress.push(year)}).then(()=>{settled=true;return null;},error=>{settled=true;return error;});
  await ready.promise;
  assert.deepEqual(started,['2026','2025','2024','2023']);
  gates.get('2026').reject(firstFailure);
  await new Promise(r=>setTimeout(r,0));assert.equal(settled,false,'must drain active reads before rejection');
  gates.get('2025').reject(Error('synthetic later year failure'));
  gates.get('2024').resolve(files.get('payroll/statements/2024.enc'));
  await new Promise(r=>setTimeout(r,0));
  assert.equal(settled,false,'last in-flight worker still pending');
  assert.equal(started.length,4,'no new year after first failure');
  gates.get('2023').resolve(files.get('payroll/statements/2023.enc'));
  const error=await result;assert.equal(error?.cause,firstFailure,'preserve the first read error');
  assert.equal(finished.length,4);assert.equal(started.length,4);assert.deepEqual(progress,[]);
  assert.equal(v.shards,oldShards);assert.equal(v.shardVersions,oldVersions);assert.equal(v.displayYears,oldDisplay);
 }finally{graph.read=priorRead;files.set('payroll/index.enc',priorIndex);}
 reset();assert.equal((await v.refresh({forceFresh:true})).length,v.records().length);
 assert.equal(calls.read.filter(p=>p.includes('statements')).length,index.years.length);
 console.log('PASS B01: first failure stops queued years, drains all active reads, preserves complete snapshot and permits retry');
}

// Read-only PDF: real vault/store code uses the display reference, not
// remote annual freshness. Cold direct lookup still authenticates metadata.
{
 const selectedYears=['2023','2024'],root={...index,years:selectedYears};
 const target=make(2023,'2023'),targetPath='payroll/originals/2026/05/'+target.originalId+'.enc';
 const local=new Map(),trace=[];
 const set=(path,value)=>{const text=typeof value==='string'?value:JSON.stringify(value);local.set(path,{id:path,etag:String(++serial),size:enc.encode(text).length,text});};
 const pathOf=(parts,name)=>[...parts,name].join('/');
 set('payroll/index.enc',root);for(const year of selectedYears)set('payroll/statements/'+year+'.enc',doc([make(Number(year),year)]));set(targetPath,'synthetic original');
 let onOriginal,failOriginal=false;
 const g={...graph,async read(parts,name){const path=pathOf(parts,name);trace.push(parts.includes('originals')?'original':name==='index.enc'?'root':'annual');if(parts.includes('originals')){await onOriginal?.();if(failOriginal)throw Error('fixture original failure');}return local.get(path)??null;},
  async readIfChanged(parts,name,_limit,prior){trace.push(name==='index.enc'?'root':'annual');const file=local.get(pathOf(parts,name));return !file?null:file.id===prior.id&&file.etag===prior.etag&&file.size===prior.size?undefined:file;},
  async listFolder(parts){trace.push('inventory');return selectedYears.map(year=>({...local.get(pathOf(parts,year+'.enc')),name:year+'.enc',folder:false}));},
  async metadata(parts,name){return local.get(pathOf(parts,name))??null;}};
 const seed=new PayrollVault(g);seed.setNavigationScope('synthetic:phase5');await seed.unlockWithKey(key,salt);await seed.refresh({forceFresh:true});
 const restore=async()=>{const v=new PayrollVault(g);v.setNavigationScope('synthetic:phase5');await v.unlockWithKey(key,salt);await v.loadDisplayYears(selectedYears);current=v;trace.length=0;return v;};
 await restore();assert.equal((await api.getRecord(2023)).pdf.size,pdf.length);assert.deepEqual(trace,['original']);
 await restore();assert.equal((await api.getOriginalForVerifiedEdit(2023,api.recordSignature(target))).size,pdf.length);assert.deepEqual(trace,['original']);
 const live=async(edit=false)=>{const v=await restore();if(edit)await api.getRecordSummary(2023,'2023');else await api.loadRecordSummaries({forceFresh:true});trace.length=0;return v;};
 await live();assert.equal((await api.getOriginalForVerifiedEdit(2023,api.recordSignature(target))).size,pdf.length);assert.deepEqual(trace,['original']);
 await live(true);assert.equal((await api.getOriginalForVerifiedEdit(2023,api.recordSignature(target))).size,pdf.length);assert.deepEqual(trace,['original']);
 failOriginal=true;await assert.rejects(api.getRecord(2023),/original failure/);failOriginal=false;
 await live(true);onOriginal=async()=>{epoch='changed-live-pdf';};await assert.rejects(api.getOriginalForVerifiedEdit(2023,api.recordSignature(target)),/保管庫が変更/);assert.deepEqual(trace,['original']);epoch='fixture-epoch';onOriginal=undefined;
 const locked=await live(true);onOriginal=async()=>{locked.lock();};await assert.rejects(api.getRecord(2023),/保管庫|解除/);onOriginal=undefined;
 await restore();onOriginal=async()=>{current.setNavigationScope('different-account');};await assert.rejects(api.getRecord(2023),/保管庫|解除/);onOriginal=undefined;
 await restore();const replacement={...target,revision:2};onOriginal=async()=>{set('payroll/statements/2023.enc',doc([replacement]));};
 assert.equal((await api.getRecord(2023)).revision,1);assert.deepEqual(trace,['original']);onOriginal=undefined;
 const cold=new PayrollVault(g);await cold.unlockWithKey(key,salt);current=cold;trace.length=0;
 assert.equal((await api.getRecord(2023)).revision,2);assert.equal(trace.filter(x=>x==='annual').length,2);assert.equal(trace.filter(x=>x==='original').length,1);assert.equal(trace.filter(x=>x==='inventory').length,0);
 assert.equal(trace.at(-1),'original');
 console.log('PASS: original-only cached viewing, one cold lookup, read-only remote changes, missing original, lock and identity invalidation');
}

// Round 2: display-only coverage is isolated from the full write inventory.
{
 const oldRoot=files.get('payroll/index.enc');put('payroll/index.enc',index);
 const v=new PayrollVault(graph);v.setNavigationScope('synthetic:lazy-years');
 await v.unlockWithKey(key,salt);current=v;reset();
 const allIds=years.map(Number).sort((a,b)=>a-b);
 let registered,directory;
 const load=(requested,allYears=false,forceFresh=false)=>api.loadRecordSummaries({priorityYears:requested,allYears,forceFresh,onRegisteredYears:rows=>{registered=rows;},onEmployerDirectory:rows=>{directory=rows;}});
 const ids=rows=>Array.from(rows,r=>r.id).sort((a,b)=>a-b);
 assert.deepEqual(ids(await load(['2026','2025'])),[2025,2026]);
 assert.deepEqual(Array.from(registered),years);assert.equal(JSON.stringify(directory),JSON.stringify([employer]));
 assert.deepEqual(calls.read.sort(),['payroll/statements/2025.enc','payroll/statements/2026.enc']);
 assert.equal(calls.list.length,0);assert.equal(calls.meta.length,0);assert.equal(v.records().length,0,'partial view is not the write inventory');
 reset();assert.deepEqual(ids(await load(['2024'])),[2024,2025,2026]);assert.deepEqual(calls.read,['payroll/statements/2024.enc']);
 reset();clockOffset=3600_000;try{await load(['2026']);assert.equal(calls.read.length+calls.meta.length+calls.list.length,0);}finally{clockOffset=0;}
 reset();assert.equal((await api.getOriginalForVerifiedEdit(2024,api.recordSignature(make(2024,'2024')))).size,pdf.length);
 assert.deepEqual(calls.read,['payroll/originals/2026/05/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.enc']);
 const absentPath='payroll/statements/2023.enc',absent=files.get(absentPath);files.delete(absentPath);
 reset();try{await assert.rejects(load(['2023']),/2023年の明細ファイルがありません/);}finally{files.set(absentPath,absent);}
 assert.equal(v.pdfDisplayRecord(2023),undefined);assert.deepEqual(ids(await load(['2024'])),[2024,2025,2026]);
 reset();assert.deepEqual(ids(await load(['2023'],true)),allIds);assert.deepEqual(calls.read,['payroll/statements/2023.enc']);
 assert.equal(v.records().length,0);reset();assert.deepEqual(ids(await api.loadRecordSummaries()),allIds,'backup/export complete path still reads all indexed years');
 assert.equal(v.records().length,4);assert.equal(calls.read.filter(p=>p.includes('statements')).length,0,'fresh full inventory validates displayed versions without downloading them again');
 reset();await load(['2026'],false,true);assert.deepEqual(calls.read.sort(),['payroll/index.enc','payroll/statements/2026.enc']);
 reset();epoch='round2-mutated';assert.equal(v.hasDisplayYears(),false);await load(['2025']);assert.deepEqual(calls.read.sort(),['payroll/index.enc','payroll/statements/2025.enc']);
 epoch='fixture-epoch';v.lock();assert.equal(v.hasDisplayYears(),false);assert.equal(v.pdfDisplayRecord(2025),undefined);
 await assert.rejects(load(['2025']),/解除/);files.set('payroll/index.enc',oldRoot);
 console.log('PASS Round 2: initial two years, index choices, incremental and zero-read revisit, original-only, missing-year retry, complete inventory separation, fresh/epoch/lock invalidation');
}

// Round 4B-1: the final authoritative result supplies the next SPA display,
// without a serialized cross-page handoff or another annual read.
{
 const v=new PayrollVault(graph);v.setNavigationScope('synthetic:confirmed-display');
 await v.unlockWithKey(key,salt);current=v;reset();
 const confirmed=await v.confirmAuthoritativeWrite(rows=>assert.equal(rows.length,years.length));
 assert.equal(v.hasDisplayYears(),true);
 reset();const displayed=await v.loadDisplayYears(['2026']);
 assert.equal(JSON.stringify(displayed.records),JSON.stringify(confirmed));
 assert.equal(calls.read.length+calls.meta.length+calls.list.length,0);
 displayed.records[0].form.targetMonth='1900-01';
 assert.notEqual((await v.loadDisplayYears(['2026'])).records[0].form.targetMonth,'1900-01');
 assert.notEqual(v.records()[0].form.targetMonth,'1900-01');
 const other=new PayrollVault(graph);other.setNavigationScope('synthetic:confirmed-display');
 assert.equal(other.hasDisplayYears(),false);
 const savedEpoch=epoch;epoch='confirmed-display-invalidated';
 assert.equal(v.hasDisplayYears(),false);
 // An invalidation at the final checkpoint must not publish a stale view.
 graph.markUploadCheckpoint=async()=>{epoch='confirmed-display-checkpoint-race';};
 try{
  await v.confirmAuthoritativeWrite(rows=>assert.equal(rows.length,years.length));
  assert.equal(v.hasDisplayYears(),false);
 }finally{delete graph.markUploadCheckpoint;epoch=savedEpoch;v.lock();}
 assert.equal(v.hasDisplayYears(),false);
 console.log('PASS Round 4B-1: authoritative completion publishes only SPA memory; zero-read return, copy isolation, new vault, epoch, checkpoint and lock safety');
}

// Encrypted-cache publication boundary: the persistence implementation is
// exercised separately by the browser fixture using real IndexedDB + WebCrypto.
{
 const v=new PayrollVault(graph);v.setNavigationScope('synthetic:durable-display');
 await v.unlockWithKey(key,salt);
 let previous=null,captures=0,publishes=0,failPublication=false;
 v.setDisplayCacheCapture(async()=>{
  captures++;
  return {previous,publish:async(snapshot,current)=>{
   if(failPublication)throw Error('synthetic storage unavailable');
   assert.equal(current(),true);previous=structuredClone(snapshot);publishes++;
  }};
 });
 await v.loadDisplayYears(['2026']);
 assert.equal(publishes,1);assert.deepEqual([...previous.years],years);
 assert.deepEqual(previous.annual.map(row=>row.year),['2026']);
 assert.equal(v.records().length,0,'display publication cannot create a write inventory');
 await v.loadDisplayYears(['2026']);assert.equal(captures,1,'memory-only view does not access IndexedDB');
 await v.loadDisplayYears(['2025'],false,true);
 assert.deepEqual(previous.annual.map(row=>row.year).sort(),['2025','2026'],'cold/force-fresh narrower view retains version-checked prior years');
 const prior=previous,old=files.get('payroll/statements/2026.enc');
 const oldMetadata=graph.metadata;
 try{
  graph.metadata=async(parts,name)=>name==='2025.enc'?null:oldMetadata(parts,name);
  await assert.rejects(v.loadDisplayYears(['2025'],false,true),/読み込み中に変更/);
  assert.equal(previous,prior,'contradictory annual proof cannot replace the cache or display');
  await assert.rejects(v.loadDisplayYears(['2025'],false,true,undefined,undefined,true),/読み込み中に変更/);
  graph.metadata=async(parts,name)=>{if(name==='index.enc')throw new GraphError(503,'synthetic');return oldMetadata(parts,name);};
  await assert.rejects(v.loadDisplayYears(['2025'],false,true),error=>error.status===503,'strict non-dashboard consumers must reject');
  const degraded=await v.loadDisplayYears(['2025'],false,true,undefined,undefined,true);
  assert.deepEqual(Array.from(degraded.records,r=>r.id),prior.annual.find(item=>item.year==='2025').document.records.map(r=>r.id));assert.equal(degraded.unconfirmed(),true);
  assert.equal(v.hasDisplayYears(),false);assert.equal(v.captureUploadDisplay(),null);
  assert.equal(previous,prior,'unconfirmed display must not publish');
  graph.metadata=async(parts,name)=>{if(name==='2025.enc')return null;if(name==='2026.enc')throw new GraphError(503,'synthetic');return oldMetadata(parts,name);};
  await assert.rejects(v.loadDisplayYears(['2025'],false,true,undefined,undefined,true),/読み込み中に変更/,'mismatch cannot be masked by transient failure');
  graph.metadata=async(parts,name)=>{if(name==='index.enc')throw new GraphError(403,'synthetic');return oldMetadata(parts,name);};
  await assert.rejects(v.loadDisplayYears(['2025'],false,true,undefined,undefined,true),error=>error.status===403);
  graph.metadata=oldMetadata;
  files.delete('payroll/statements/2026.enc');
  await assert.rejects(v.loadDisplayYears(['2026'],false,true),/明細ファイルがありません/);
  assert.equal(previous,prior,'failed retrieval retains the last complete observation');
 }finally{files.set('payroll/statements/2026.enc',old);graph.metadata=oldMetadata;}
 failPublication=true;
 assert.ok((await v.loadDisplayYears(['2026'],false,true)).records.length,'storage error cannot break online display');
 assert.equal(previous,prior);
 failPublication=false;
 await v.confirmAuthoritativeWrite(rows=>assert.equal(rows.length,years.length));
 assert.equal(previous.annual.length,years.length,'only the confirmed write publishes full inventory');
 // A cold remembered view of four unchanged years needs one annual inventory
 // plus the closing root proof, never four individual metadata/body reads.
 reset();const sameDisplay=await v.loadDisplayYears(['2026'],true,true);
 assert.equal(sameDisplay.records.length,years.length);assert.equal(calls.list.length,1);
 assert.deepEqual(calls.read,['payroll/index.enc']);assert.deepEqual(calls.meta,['payroll/index.enc']);
 const yearPath='payroll/statements/2023.enc',priorFile=files.get(yearPath);
 try{
  put(yearPath,doc([]));reset();const changed=await v.loadDisplayYears(['2026'],true,true);
  assert.equal(changed.records.length,years.length-1);assert.equal(calls.list.length,2,'a downloaded change requires a fresh closing annual proof');
  assert.deepEqual(calls.read.sort(),['payroll/index.enc',yearPath]);assert.deepEqual(calls.meta,['payroll/index.enc']);
 }finally{files.set(yearPath,priorFile);}
 await v.loadDisplayYears(['2026'],true,true);
 const final=previous,oldEpoch=epoch;
 graph.markUploadCheckpoint=async()=>{epoch='durable-cache-invalidated';};
 try{await v.confirmAuthoritativeWrite(()=>{});assert.equal(previous,final,'invalidated checkpoint must not replace durable cache');}
 finally{delete graph.markUploadCheckpoint;epoch=oldEpoch;v.lock();}
 console.log('PASS: durable-cache publication follows completed live reads and confirmed writes, retains checked coverage, isolates errors and rejects stale observations');
}

// Display is an observed snapshot, not a write inventory. Old advisory
// fields are ignored. A partial view can contain the source of an interrupted
// move until the destination is read; authoritative mutation checks still see
// the latest revision and all physical records without an auxiliary write.
{
 const original=new Map(files),source='payroll/statements/2026.enc',destination='payroll/statements/2023.enc';
 const open=async()=>{const v=new PayrollVault(graph);v.setNavigationScope('synthetic:partial-display');await v.unlockWithKey(key,salt);reset();return v;};
 try{
  const legacy={...index,displayYearProof:[{year:'2023',id:'stale',etag:'stale',size:1}]};
  put('payroll/index.enc',legacy);
  put(source,doc([make(42,'2026',1)]));put(destination,doc([make(42,'2023',2)]));
  const v=await open();let rows=await v.loadDisplayYears(['2026','2025']);
  assert.equal(rows.records.find(r=>r.id===42).revision,1,'display is limited to observed shards');
  assert.equal(calls.read.filter(p=>p.includes('/statements/')).length,2);assert.equal(calls.list.length,0);assert.equal(v.records().length,0);
  reset();rows=await v.loadDisplayYears(['2023']);assert.equal(rows.records.find(r=>r.id===42).revision,2,'newly observed newer revision wins');
  assert.deepEqual(calls.read,[destination]);assert.equal(calls.list.length,0);
  put(destination,doc([make(42,'2023',3)]));reset();rows=await v.loadDisplayYears(['2023']);assert.equal(rows.records.find(r=>r.id===42).revision,2);assert.equal(calls.read.length,0);
  // A full mutation boundary must see the newer remote record and cannot
  // silently use the displayed inventory. Even a failing index writer is
  // irrelevant when no index change is needed.
  const write=graph.write;graph.write=async()=>{throw Error('unexpected auxiliary write');};
  try{
   await v.confirmAuthoritativeWrite(records=>assert.equal(records.find(r=>r.id===42).revision,3));
   assert.equal(v.records().find(r=>r.id===42).revision,3);assert.equal(v.pdfDisplayRecord(42).revision,3);
   assert.deepEqual(JSON.parse(files.get('payroll/index.enc').text),legacy,'old advisory data is ignored without a migration write');
  }finally{graph.write=write;}
 }finally{files.clear();for(const [path,file] of original)files.set(path,file);}
 console.log('PASS: partial display, interrupted move, remote update, legacy compatibility and strict mutation boundary without auxiliary writes');
}
