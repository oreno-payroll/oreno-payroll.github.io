/** Platform-independent synthetic check for core CE behavior. */
import assert from 'node:assert/strict';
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
const files=new Map();let serial=0,cache=null,snapshotWrites=0;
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
const common={validateEmployerDirectory,crypto:webcrypto,structuredClone,TextEncoder,TextDecoder,Uint8Array,Buffer,Blob,Map,Set,WeakMap,Promise,console,performance,
 envelopeSalt:()=>salt,parseEnvelope:()=>({salt}),decryptJson:async(_,t)=>JSON.parse(t),encryptJson:async(_,v)=>JSON.stringify(v),decryptBytes:async()=>pdf,
 isCollision:()=>false,SNAPSHOT_TTL_MS:600_000,mutationEpoch:()=>epoch,clearNavigationSnapshot:()=>{cache=null},rememberNavigationSnapshot:async(_scope,_salt,_key,data)=>{cache=data;snapshotWrites++},
 restoredNavigationSnapshot:async(_scope,_salt,_key)=>cache?{data:cache,expires:Date.now()+600000}:null,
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
assert.equal(cache.versions.length,4,'verified ETags must be placed inside snapshot payload');
// A browser-remembered key must still decrypt the live root. Only the exact
// root version may restore the existing display snapshot, not authorize writes.
{
 const original=structuredClone(cache),root=files.get('payroll/index.enc');
 const open=async()=>{const v=new PayrollVault(graph);v.setNavigationScope('client:synthetic');await v.unlockWithKey(key,salt);return v;};
 let v=await open();reset();assert.equal(await v.resumeFromSnapshot(key,salt,true),true);
 assert.equal((await v.refresh({dashboardStartup:true})).length,4);assert.equal(calls.read.length+calls.meta.length+calls.list.length,0);
 const deadline=v.navigationDeadline(),written=snapshotWrites;
 reset();await v.refresh({dashboardStartup:true,forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});assert.ok(calls.read.includes('payroll/index.enc'));assert.equal(calls.list.length,1);assert.equal(v.isShowingSnapshot(),false);
 assert.equal(snapshotWrites,written,'unchanged full display must not re-encrypt navigation data');assert.equal(v.navigationDeadline(),deadline,'unchanged encrypted snapshot retains its original expiry');
 for(const proof of [undefined,{...original.indexVersion,etag:'old'}, {...original.indexVersion,id:'other'}, {...original.indexVersion,size:1}]){
  cache={...structuredClone(original),indexVersion:proof};v=await open();reset();assert.equal(await v.resumeFromSnapshot(key,salt,true),false);assert.equal(v.isShowingSnapshot(),false);
  await v.refresh({dashboardStartup:true});assert.equal(calls.read.filter(p=>p.includes('statements')).length,4);assert.equal(calls.read.filter(p=>p.includes('index.enc')).length,0,'failed cache match retains live root observation');
 }
 cache=structuredClone(original);files.set('payroll/index.enc',{...root,etag:'changed-root'});v=await open();assert.equal(await v.resumeFromSnapshot(key,salt,true),false);files.set('payroll/index.enc',root);
 cache=structuredClone(original);v=await open();epoch='invalidated';assert.equal(await v.resumeFromSnapshot(key,salt,true),false);epoch='fixture-epoch';
 const locked=new PayrollVault(graph);locked.setNavigationScope('client:synthetic');assert.equal(await locked.resumeFromSnapshot(key,salt,true),false);
 // A changed annual version must replace the encrypted handoff even if the root is unchanged.
 cache=structuredClone(original);v=await open();assert.equal(await v.resumeFromSnapshot(key,salt,true),true);
 const annualPath='payroll/statements/2024.enc',oldAnnual=files.get(annualPath),beforeChanged=snapshotWrites;
 put(annualPath,doc([make(2024,'2024',2)]));reset();
 assert.equal((await v.refresh({dashboardStartup:true,forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true})).find(r=>r.id===2024).revision,2);
 assert.equal(snapshotWrites,beforeChanged+1);assert.equal(calls.read.filter(p=>p.includes('statements')).length,1);
 files.set(annualPath,oldAnnual);cache=original;
 console.log('PASS: remembered-key root verification, unchanged handoff retained, changed year republished, stale/absent proof and mutation rejection, live refresh');
}
const after=new PayrollVault(graph);after.setNavigationScope('client:synthetic');assert.equal(await after.resumeFromSnapshot(key,salt),true);current=after;
reset();
assert.equal(JSON.stringify(await after.readEmployerDirectory(true)),JSON.stringify([employer]));
let displayedDirectory;
assert.equal((await api.loadRecordSummaries({onEmployerDirectory:value=>{displayedDirectory=value;}})).length,4);
assert.equal(JSON.stringify(displayedDirectory),JSON.stringify([employer]));
assert.equal(calls.read.length+calls.meta.length+calls.list.length,0,'warm directory and actual dashboard storage path need no Graph calls');
const preview=await api.previewRecordSummary(2026);
assert.equal(preview.record.id,2026);assert.equal(preview.record.originalId,undefined);
assert.equal(calls.read.length+calls.meta.length+calls.list.length,0,'preview performs no Graph I/O after restored vault');
preview.record.form.targetMonth='1900-01';assert.equal((await api.previewRecordSummary(2026)).record.form.targetMonth,'2026-05');
assert.equal(after.previewUploadBaseline().length,4,'complete navigation snapshot may propose upload candidates only');
assert.equal(await api.previewRecordSummary(999),null);assert.equal(await api.previewRecordSummary(-1),null);
epoch='mutation';assert.equal(await api.previewRecordSummary(2026),null);assert.equal(after.previewUploadBaseline(),null);
reset();await after.readEmployerDirectory(true);assert.equal(calls.read.length,1,'mutation invalidates initial directory cache');epoch='fixture-epoch';
after.snapshotDeadline=Date.now()-1;assert.equal(await api.previewRecordSummary(2026),null);after.snapshotDeadline=Date.now()+600000;
console.log('PASS: display-only preview has zero Graph reads, is a detached copy, expires and respects mutation invalidation');
const beforeEditSnapshot=snapshotWrites;
reset();const record=await api.getRecordSummary(2026,'2026');assert.equal(record.id,2026);
assert.equal(await api.previewRecordSummary(2026),null,'a live read consumes navigation preview eligibility');
assert.equal(snapshotWrites,beforeEditSnapshot,'editing metadata does not serialize a new full navigation snapshot');
assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
assert.equal(calls.list.length,1);assert.equal(calls.read.filter(p=>p.includes('index.enc')).length,1);
const beforeTargetReads=snapshotWrites;
reset();const b=await api.getOriginalForVerifiedEdit(2026,api.recordSignature(record));
assert.equal(b.size,pdf.length);assert.equal(calls.list.length,2);assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
console.log('PASS: fresh index/list before and after PDF; warm edit zero year downloads');
reset();const direct=await api.getRecord(2026);assert.equal(direct.pdf.size,pdf.length);
assert.equal(calls.list.length,2);assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
assert.equal(snapshotWrites,beforeTargetReads,'targeted PDF reads do not serialize the full snapshot');
console.log('PASS: warm direct viewer performs two fresh inventories with zero year body downloads and no full snapshot serialization');
// Move same ID to another year with higher revision.
put('payroll/statements/2025.enc',doc([make(2025,'2025'),make(2026,'2025',2)]));
const beforeChangedSnapshot=snapshotWrites;
reset();const relocated=await api.getRecordSummary(2026,'2026');assert.equal(relocated.form.targetMonth,'2025-05');
assert.equal(snapshotWrites,beforeChangedSnapshot+1,'changed source must replace, not leave a stale home snapshot');
assert.equal(calls.read.filter(p=>p.includes('statements')).length,1);
await assert.rejects(api.getOriginalForVerifiedEdit(2026,api.recordSignature(record)),/更新|再読み込み/);
console.log('PASS: cross-year record movement follows higher revision; stale PDF rejected');
// Untrusted hint not used to select a record, only request priority.
reset();const fallback=await api.getRecordSummary(2026,'2023');assert.equal(api.recordSignature(fallback),api.recordSignature(relocated));
assert.equal(calls.list.length,1);assert.equal(calls.read.filter(p=>p.includes('statements')).length,0);
console.log('PASS: untrusted hint cannot redirect record selection');
// Legacy snapshot with no meta versions must fetch all year bodies.
cache={index,years:years.map(y=>[y,doc(y==='2025'?[make(2025,'2025'),make(2026,'2025',2)]:[make(Number(y),y)])])};
const old=new PayrollVault(graph);old.setNavigationScope('client:synthetic');assert.equal(await old.resumeFromSnapshot(key,salt),true);current=old;
reset();await api.getRecordSummary(2026,'2023');assert.equal(calls.read.filter(p=>p.includes('statements')).length,4);
console.log('PASS: legacy snapshot without ETags falls back to full authenticated read');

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

// Root proof is paired with the encrypted snapshot's actual validated index.
// A restored proof must still perform a live observation before use.
{
 const scope='client:synthetic',source=new PayrollVault(graph);source.key=key;source.salt=salt;source.index=index;source.setNavigationScope(scope);
 await source.refresh({forceFresh:true});
 const saved=structuredClone(cache),root=files.get('payroll/index.enc');
 assert.deepEqual({...saved.indexVersion},{id:root.id,etag:root.etag,size:root.size});
 assert.equal(saved.indexVersion.text,undefined);
 graph.readIfChanged=async(parts,name,_limit,proof)=>{
  const p=[...parts,name].join('/'),row=files.get(p);calls.meta.push(p);
  return !row?null:row.id===proof.id&&row.etag===proof.etag&&row.size===proof.size?undefined:{...row};
 };
 const restore=async(data)=>{cache=structuredClone(data);const v=new PayrollVault(graph);v.setNavigationScope(scope);assert.equal(await v.resumeFromSnapshot(key,salt),true);return v;};
 const v=await restore(saved);reset();await v.readIndex();
 assert.equal(calls.meta.filter(p=>p==='payroll/index.enc').length,1);assert.equal(calls.read.length,0);
 const legacy=structuredClone(saved);delete legacy.indexVersion;const old=await restore(legacy);reset();await old.readIndex();assert.equal(calls.read.filter(p=>p==='payroll/index.enc').length,1);
 const bad=structuredClone(saved);bad.indexVersion.size=0;const invalid=await restore(bad);reset();await invalid.readIndex();assert.equal(calls.read.filter(p=>p==='payroll/index.enc').length,1);
 const changed=await restore(saved);put('payroll/index.enc',{...index,years:['2026']});reset();assert.deepEqual([...((await changed.readIndex()).index.years)],['2026']);
 const retired=await restore(saved);put('payroll/index.enc',{...index,generation:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});await assert.rejects(retired.readIndex(),/保存世代/);
 const missing=await restore(saved);files.delete('payroll/index.enc');await assert.rejects(missing.readIndex(),/索引/);
 put('payroll/index.enc',index);delete graph.readIfChanged;
 console.log('PASS: encrypted navigation index proof requires live ID/ETag/size, legacy and malformed proof fall back, changed/missing generation rejected');
}

// Exercise the real snapshot functions with WebCrypto and an isolated tab store.
{
 const store=new Map();
 const env={crypto:webcrypto,TextEncoder,TextDecoder,Uint8Array,ArrayBuffer,Date,Map,Set,Promise,Error,JSON,btoa,atob,
  sessionStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)},
  clearNavigationNotice(){},resetNotificationHistory(){},dismissOperationDialog(){},dismissRecordDiagnostic(){}};
 const actual=runInNewContext(strip(src('src/cloud/crypto.ts'))+'\n'+strip(src('src/cloud/snapshot.ts'))+'\n({rememberNavigationSnapshot,restoredNavigationSnapshot,invalidateNavigationSnapshot,invalidateAuthSession,mutationEpoch,SNAPSHOT_TTL_MS})',env);
 const k=await webcrypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 const scope='synthetic-scope',s='synthetic-salt';
 assert.equal(actual.SNAPSHOT_TTL_MS,600_000);
 await actual.rememberNavigationSnapshot(scope,s,k,{name:'Synthetic home'});
 await actual.rememberNavigationSnapshot(scope,s,k,[{displayName:'Synthetic employee'}],'people');
 assert.equal(store.size,2);assert.doesNotMatch([...store.values()].join(' '),/Synthetic home|Synthetic employee/);
 assert.equal((await actual.restoredNavigationSnapshot(scope,s,k,'people')).data[0].displayName,'Synthetic employee');
 assert.equal((await actual.restoredNavigationSnapshot(scope,s,k)).data.name,'Synthetic home');
 const pendingRead=actual.restoredNavigationSnapshot(scope,s,k,'people');actual.invalidateNavigationSnapshot();assert.equal(await pendingRead,null);
 assert.equal(store.has('payroll-navigation-snapshot-v1'),false);assert.equal(store.has('payroll-yearend-navigation-snapshot-v1'),false);
 const epoch=actual.mutationEpoch();actual.invalidateNavigationSnapshot();await actual.rememberNavigationSnapshot(scope,s,k,{old:true},'people',epoch);assert.equal(store.has('payroll-yearend-navigation-snapshot-v1'),false);
 await actual.rememberNavigationSnapshot(scope,s,k,[{displayName:'Synthetic employee'}],'people');
 assert.equal(await actual.restoredNavigationSnapshot('different-account',s,k,'people'),null);
 await actual.rememberNavigationSnapshot(scope,s,k,{},'people');const clock=Date.now;Date.now=()=>clock()+600_001;
 try{assert.equal(await actual.restoredNavigationSnapshot(scope,s,k,'people'),null);}finally{Date.now=clock;}
 const pendingWrite=actual.rememberNavigationSnapshot(scope,s,k,{},'people');actual.invalidateAuthSession();await pendingWrite;
 assert.equal(store.has('payroll-yearend-navigation-snapshot-v1'),false);
 console.log('PASS: actual AES-GCM separate tab caches, scope binding, expiry and in-flight read/write invalidation');
}
// A background silent resume and a user-requested unlock can overlap. The
// silent failure must not become a permanent failure of the interactive load.
{
 const source=src('src/cloud/auth.ts'),start=source.indexOf('export async function cloudVault()'),end=source.indexOf('/** Inspect the current Microsoft account',start);
 let rejectProbe,probeCount=0,promptCount=0,allow=true;
 const fakeVault={isUnlocked:()=>true};
 const env={VaultIndexReadError:class extends Error{},vault:undefined,unlocking:undefined,backgroundUnlocking:undefined,tabLocks:{check:()=>allow},validId:()=>true,clientId:()=> 'fixture',captureOperationAuthorization:()=>()=>allow,
  resumeOrPrompt:async(prompt=true)=>{if(!prompt){probeCount++;return await new Promise((_,reject)=>{rejectProbe=reject;});}promptCount++;env.vault=fakeVault;return fakeVault;}};
 const functions=runInNewContext(strip(source.slice(start,end))+'\n({cloudVault,tryResumeCloudVault})',env);
 const background=functions.tryResumeCloudVault(),one=functions.cloudVault(),two=functions.cloudVault();rejectProbe(new Error('silent auth failed'));
 assert.equal(await background,undefined);assert.equal(await one,fakeVault);assert.equal(await two,fakeVault);assert.equal(probeCount,1);assert.equal(promptCount,1);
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
 const cloud=source.slice(source.indexOf('export async function cloudVault()'),source.indexOf('/** Inspect the current Microsoft account'));
 class VaultIndexReadError extends Error{}
 class RememberedKeyMismatchError extends Error{}
 const firstKey={},secondKey={},salt='fixture';
 let failure='network',reads=[],persistentReads=0,gateCount=0,suspended=0,restoreCalls=[];
 const env={VaultIndexReadError,RememberedKeyMismatchError,MicrosoftSignInRequiredError:class extends Error{},
  vault:undefined,unlocking:undefined,backgroundUnlocking:undefined,
  clientId:()=> 'fixture',validId:()=>true,clearTabUnlock:()=>{},captureKeyGeneration:async()=>1,
  getMsal:async()=>({}),account:()=>({}),token:async()=>{},sessionScope:()=> 'fixture',
  tabLocks:{epoch:()=>1,canResume:()=>true,check:()=>true,acceptUnlock:()=>true,canAutoResumePersistent:()=>true,suspendPersistentAutoResume:()=>{suspended++;}},
  restoredKey:async()=>({key:firstKey,salt}),readRememberedBrowserKey:async()=>{persistentReads++;return {key:secondKey,salt,generation:null};},
  payrollGraph:()=>({}),requireCurrentLockEpoch:()=>{},rememberKey:async()=>{},installHomeLock:()=>{},captureOperationAuthorization:()=>()=>true,
  beginUnlock:async()=>{gateCount++;return {manual:true};},
  PayrollVault:class{setNavigationScope(){} async resumeFromSnapshot(key,_salt,live){restoreCalls.push([key,live,this.key]);return false;} async unlockWithKey(key){reads.push(key);if(failure==='network'||failure==='persistent-network'&&key===secondKey)throw new VaultIndexReadError('transport');if((failure==='mismatch'||failure==='persistent-network')&&key===firstKey)throw new RememberedKeyMismatchError();this.key=key;} rememberedKeyGeneration(){return null;} sessionKey(){return {key:this.key,salt};} isUnlocked(){return true;}},
 };
 const api=runInNewContext(strip(resume+'\n'+cloud)+'\n({resumeOrPrompt,cloudVault,tryResumeCloudVault})',env);
 await assert.rejects(api.resumeOrPrompt(false),VaultIndexReadError);
 assert.deepEqual(reads,[firstKey]);assert.equal(persistentReads,0);assert.equal(suspended,0);
 reads=[];assert.equal((await api.resumeOrPrompt()).manual,true);assert.deepEqual(reads,[firstKey]);assert.equal(gateCount,1);
 reads=[];const background=api.tryResumeCloudVault(),one=api.cloudVault(),two=api.cloudVault();
 assert.equal(await background,undefined);assert.equal((await one).manual,true);assert.equal((await two).manual,true);
 assert.deepEqual(reads,[firstKey]);assert.equal(gateCount,2,'overlapping callers open a single gate without repeating Graph read');
 reads=[];failure='mismatch';assert.equal((await api.resumeOrPrompt(false)).key,secondKey);assert.deepEqual(reads,[firstKey,secondKey]);assert.equal(persistentReads,1);assert.deepEqual(restoreCalls.at(-1),[secondKey,true,secondKey],'persistent path restores only after live unlock');
 env.vault=undefined;reads=[];failure='persistent-network';await assert.rejects(api.resumeOrPrompt(false),VaultIndexReadError);assert.deepEqual(reads,[firstKey,secondKey]);assert.equal(suspended,0);
 env.vault=undefined;reads=[];failure='none';assert.equal((await api.resumeOrPrompt(false)).key,firstKey,'temporary failures do not disable future automatic unlock');assert.deepEqual(reads,[firstKey]);
 console.log('PASS: index transport failure skips duplicate key probes, preserves consent and allows explicit recovery; mismatch still tries remembered key');
}

// Execute the real editor's async verification boundary with a paused read.
// No UI or storage mocks can confer write permission: only a matching live record does.
{
 const edit=src('src/edit.ts');
 const start=edit.indexOf('async function verifyRecord('),end=edit.indexOf("appStatus.loading('保存済み明細を読み込んでいます…');",start);
 assert.ok(start>=0&&end>start);
 const fixture=(fresh,options={})=>{
  let release,fail;const notices=[];
  const before={id:7,revision:1,form:{net:'100'}},draft={net:'200'};
  const ctx={record:options.cold?undefined:before,verification:'checking',draftTouched:options.touched??true,hasUnsavedChanges:()=>options.touched??true,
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
 const source=src('src/edit.ts'),start=source.indexOf("appStatus.loading('保存済み明細を読み込んでいます…');"),tail=source.slice(start).replace('void (async () => {','globalThis.done=(async () => {');
 for(const preview of [true,false]){
  let reads=0,paints=0;const notices=[];
  const ctx={appStatus:{loading(){notices.push('loading');},clear(){notices.push('clear');},show(kind){notices.push(kind);}},originParams:new URLSearchParams('id=7'),verification:'checking',editAuthorized:()=>false,
   beginPerfOperation:()=>({measure:async(_,work)=>work(),finish(){}}),cloudVault:async()=>({}),captureOperationAuthorization:()=>()=>true,capturePdfHandoffAuthorization:()=>()=>true,
   previewRecordSummary:async()=>preview?{record:{id:7},directory:[]}:null,renderRecord(){paints++;},discardUnauthorizedRecord(){throw Error('unexpected lock');},showError(){throw Error('unexpected startup failure');},noticeReason(){},recheckButton:{addEventListener(){}},verifyRecord:async()=>{reads++;}};
  runInNewContext(strip(tail),ctx);await ctx.done;
  assert.equal(paints,preview?1:0);assert.equal(reads,preview?0:1);assert.deepEqual(notices,preview?['loading','clear']:['loading']);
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
 const oldShards=v.shards,oldVersions=v.shardVersions,oldSnapshotWrites=snapshotWrites;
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
  assert.equal(v.shards,oldShards);assert.equal(v.shardVersions,oldVersions);assert.equal(snapshotWrites,oldSnapshotWrites);
 }finally{graph.read=priorRead;files.set('payroll/index.enc',priorIndex);}
 reset();assert.equal((await v.refresh({forceFresh:true})).length,v.records().length);
 assert.equal(calls.read.filter(p=>p.includes('statements')).length,index.years.length);
 console.log('PASS B01: first failure stops queued years, drains all active reads, preserves complete snapshot and permits retry');
}

// Phase 4: the requested PDF overlaps the annual inventory only after a live
// root check. A moved reference is never served from the old speculative read.
{
 const list=years.slice(0,3),root={...index,years:list};
 const target=make(2023,'2023'),replacement={...target,revision:2,originalId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};
 const local=new Map(),trace=[];
 const set=(parts,name,value)=>{const text=typeof value==='string'?value:JSON.stringify(value);local.set([...parts,name].join('/'),{id:name,etag:String(++serial),size:enc.encode(text).length,text});};
 const get=(parts,name)=>local.get([...parts,name].join('/'))??null;
 set(['payroll'],'index.enc',root);
 for(const year of list)set(['payroll','statements'],year+'.enc',doc([make(Number(year),year)]));
 set(['payroll','originals','2026','05'],target.originalId+'.enc','old-cipher');
 set(['payroll','originals','2026','05'],replacement.originalId+'.enc','new-cipher');
 let block=false,release,entered,started,gate,rootFailure=false,afterFailure=false,listing=0;
 const delayed=()=>{gate=new Promise(r=>{release=r;});entered=new Promise(r=>{started=r;});block=true;};
 const g={...graph,async read(parts,name){if(name==='index.enc'&&rootFailure)throw Error('root failed');if(parts.includes('originals'))trace.push(name);return get(parts,name);},
  async readIfChanged(parts,name,_limit,prior){if(name==='index.enc'){trace.push('root');if(rootFailure)throw Error('root failed');}const row=get(parts,name);return !row?null:row.id===prior.id&&row.etag===prior.etag&&row.size===prior.size?undefined:row;},
  async listFolder(parts,_reuse,mode){trace.push(mode);listing++;if(block){block=false;started();await gate;}if(afterFailure&&listing===2)throw Error('post inventory failed');return list.map(y=>{const row=get(parts,y+'.enc');return {...row,name:y+'.enc',folder:false};});},async metadata(parts,name){return get(parts,name);}};
 const v=new PayrollVault(g);await v.unlockWithKey(key,salt);await v.refresh({forceFresh:true});current=v;trace.length=0;listing=0;
 delayed();let completed=false;
 const reading=api.getRecord(2023).then(value=>{completed=true;return value;});await entered;
 assert.ok(trace.includes(target.originalId+'.enc'),'original begins before inventory completes');assert.ok(trace.indexOf('root')<trace.indexOf(target.originalId+'.enc'),'live root before original');assert.equal(completed,false);release();assert.equal((await reading).pdf.size,pdf.length);assert.equal(listing,2);
 trace.length=0;listing=0;delayed();const moved=api.getRecord(2023);await entered;
 set(['payroll','statements'],'2024.enc',doc([make(2024,'2024'),{...replacement,form:{...replacement.form,targetMonth:'2024-05',paymentDate:'2024-06-01'}}]));release();
 assert.equal((await moved).revision,2);assert.deepEqual(trace.filter(s=>s.endsWith('.enc')),[target.originalId+'.enc',replacement.originalId+'.enc']);
 trace.length=0;rootFailure=true;await assert.rejects(api.getRecord(2023),/索引/);assert.equal(trace.some(s=>s.endsWith('.enc')),false);rootFailure=false;
 listing=0;afterFailure=true;await assert.rejects(api.getRecord(2023),/post inventory failed/);afterFailure=false;
 trace.length=0;listing=0;await v.refresh({dashboardStartup:true,forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});assert.deepEqual(trace,['root','display']);
 console.log('PASS Phase 4: verified root precedes concurrent original read, no early exposure, remapped reference refetched, post failure blocked, warm dashboard uses one listing');
}

// Phase 6: an authenticated navigation candidate fetches the original first.
// The final original version probe and full annual inventory both gate release.
{
 const selectedYears=['2023','2024'],root={...index,years:selectedYears};
 const target=make(2023,'2023'),targetPath='payroll/originals/2026/05/'+target.originalId+'.enc';
 const local=new Map(),trace=[];
 const set=(path,value)=>{const text=typeof value==='string'?value:JSON.stringify(value);local.set(path,{id:path,etag:String(++serial),size:enc.encode(text).length,text});};
 const pathOf=(parts,name)=>[...parts,name].join('/');
 set('payroll/index.enc',root);for(const year of selectedYears)set('payroll/statements/'+year+'.enc',doc([make(Number(year),year)]));set(targetPath,'synthetic original');
 let onOriginal,failList=false,failRoot=false,failOriginalProof=false,proofHook;
 const g={...graph,async read(parts,name){const path=pathOf(parts,name);if(parts.includes('originals')){trace.push('original');await onOriginal?.();}return local.get(path)??null;},
  async readOriginalForNavigation(parts,name){const file=await this.read(parts,name);return file?{file,verify:async()=>{trace.push('original-proof');await proofHook?.();if(failOriginalProof)throw Error('fixture original proof failure');}}:null;},
  async readIfChanged(parts,name,_limit,prior){if(name==='index.enc'){trace.push('root');if(failRoot)throw Error('fixture root failure');}const file=local.get(pathOf(parts,name));return !file?null:file.id===prior.id&&file.etag===prior.etag&&file.size===prior.size?undefined:file;},
  async listFolder(parts){trace.push('inventory');if(failList)throw Error('fixture final inventory failure');return selectedYears.map(year=>({...local.get(pathOf(parts,year+'.enc')),name:year+'.enc',folder:false}));},
  async metadata(parts,name){return local.get(pathOf(parts,name))??null;}};
 const seed=new PayrollVault(g);seed.setNavigationScope('synthetic:phase5');await seed.unlockWithKey(key,salt);await seed.refresh({forceFresh:true});
 const saved=structuredClone(cache),savedRoot=local.get('payroll/index.enc'),savedYear=local.get('payroll/statements/2024.enc');
 const restore=async()=>{cache=structuredClone(saved);const v=new PayrollVault(g);v.setNavigationScope('synthetic:phase5');assert.equal(await v.resumeFromSnapshot(key,salt),true);current=v;trace.length=0;return v;};
 await restore();assert.equal((await api.getRecord(2023)).pdf.size,pdf.length);assert.deepEqual(trace,['original','root','original-proof','inventory']);
 await restore();assert.equal((await api.getOriginalForVerifiedEdit(2023,api.recordSignature(target))).size,pdf.length);assert.deepEqual(trace,['original','root','original-proof','inventory']);
 // Fresh home/verified edit reads may use the same final proof without a second opening inventory.
 const live=async(edit=false)=>{const v=await restore();
  if(edit)await api.getRecordSummary(2023,'2023');
  else await api.loadRecordSummaries({forceFresh:true});
  assert.equal(v.isShowingSnapshot(),false);trace.length=0;return v;};
 await live();assert.equal((await api.getOriginalForVerifiedEdit(2023,api.recordSignature(target))).size,pdf.length);
 assert.deepEqual(trace,['original','root','original-proof','inventory']);
 await live(true);assert.equal((await api.getOriginalForVerifiedEdit(2023,api.recordSignature(target))).size,pdf.length);
 assert.deepEqual(trace,['original','root','original-proof','inventory']);
 await live(true);failOriginalProof=true;await assert.rejects(api.getOriginalForVerifiedEdit(2023,api.recordSignature(target)),/original proof failure/);failOriginalProof=false;
 await live(true);onOriginal=async()=>{epoch='changed-live-pdf';};await assert.rejects(api.getOriginalForVerifiedEdit(2023,api.recordSignature(target)),/保管庫が変更/);assert.deepEqual(trace,['original']);epoch='fixture-epoch';onOriginal=undefined;
 const staleLive=await live(true);staleLive.livePdfDisplay.deadline=Date.now()-1;assert.equal((await api.getOriginalForVerifiedEdit(2023,api.recordSignature(target))).size,pdf.length);assert.equal(trace.filter(value=>value==='inventory').length,2);
 await live(true);epoch='live-invalidated';assert.equal(await current.pdfNavigationCandidate(2023),null);epoch='fixture-epoch';
 await live(true);current.setNavigationScope('different-account');assert.equal(await current.pdfNavigationCandidate(2023),null);
 await live(true);current.lock();assert.equal(await current.pdfNavigationCandidate(2023),null);
 await restore();failOriginalProof=true;await assert.rejects(api.getRecord(2023),/original proof failure/);failOriginalProof=false;
 let releaseProof,proofEntered;const proofGate=new Promise(r=>{releaseProof=r;}),entered=new Promise(r=>{proofEntered=r;});
 await restore();proofHook=async()=>{proofEntered();await proofGate;};let exposed=false;const pending=api.getRecord(2023).then(value=>{exposed=true;return value;});await entered;await new Promise(r=>setTimeout(r,10));assert.ok(trace.includes('inventory'),'inventory proceeds while original proof is pending');assert.equal(exposed,false);releaseProof();await pending;proofHook=undefined;
 await restore();failList=true;await assert.rejects(api.getRecord(2023),/final inventory failure/);failList=false;
 await restore();failRoot=true;await assert.rejects(api.getRecord(2023),/索引/);assert.deepEqual(trace,['original','root','original-proof']);failRoot=false;
 await restore();onOriginal=async()=>{epoch='changed-during-pdf';};await assert.rejects(api.getRecord(2023),/保管庫が変更/);assert.deepEqual(trace,['original']);epoch='fixture-epoch';onOriginal=undefined;
 const replacement={...target,revision:2,originalId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',form:{...target.form,targetMonth:'2024-05',paymentDate:'2024-06-01'}};
 set('payroll/originals/2026/05/'+replacement.originalId+'.enc','replacement original');
 await live(true);onOriginal=async()=>{set('payroll/statements/2024.enc',doc([make(2024,'2024'),replacement]));onOriginal=undefined;};
 await assert.rejects(api.getOriginalForVerifiedEdit(2023,api.recordSignature(target)),/更新/);assert.deepEqual(trace,['original','root','original-proof','inventory']);local.set('payroll/statements/2024.enc',savedYear);
 await restore();onOriginal=async()=>{set('payroll/statements/2024.enc',doc([make(2024,'2024'),replacement]));onOriginal=undefined;};
 await assert.rejects(api.getOriginalForVerifiedEdit(2023,api.recordSignature(target)),/更新/);assert.deepEqual(trace,['original','root','original-proof','inventory']);
 local.set('payroll/statements/2024.enc',savedYear);await restore();onOriginal=async()=>{set('payroll/statements/2024.enc',doc([make(2024,'2024'),replacement]));onOriginal=undefined;};
 assert.equal((await api.getRecord(2023)).revision,2);assert.equal(trace.filter(value=>value==='original').length,2,'changed reference is re-fetched via strict path');
 local.set('payroll/statements/2024.enc',savedYear);await restore();set('payroll/index.enc',root);assert.equal((await api.getRecord(2023)).revision,1);assert.equal(trace.filter(value=>value==='inventory').length,1,'changed root is authenticated at final boundary, same record can be displayed');local.set('payroll/index.enc',savedRoot);
 const expired=await restore();expired.snapshotDeadline=Date.now()-1;assert.equal((await api.getRecord(2023)).revision,1);assert.equal(trace.filter(value=>value==='inventory').length,2,'expired snapshot uses strict pre/post boundaries');
 console.log('PASS Phase 6: warm PDF one final root/inventory, concurrent original proof, changed references and invalidation fail closed');
}
