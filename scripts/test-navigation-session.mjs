/** SPA memory + account controls. No actual OneDrive data. */
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {build} from 'esbuild';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const base=fileURLToPath(new URL('../',import.meta.url));
const built=await build({
 stdin:{contents:[
  "export {PayrollVault} from './src/cloud/vault.ts'",
  "export {PayrollGraph} from './src/cloud/graph.ts'",
  "export {encryptJson} from './src/cloud/crypto.ts'",
  "export {invalidateNavigationSnapshot,invalidateAuthSession,authEpoch,mutationEpoch} from './src/cloud/snapshot.ts'",
 ].join(';'),resolveDir:base,sourcefile:'navigation-entry.ts',loader:'ts'},
 bundle:true,platform:'node',format:'esm',target:'es2022',write:false,logLevel:'silent',
});
const api=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'));
const {PayrollVault,PayrollGraph,encryptJson,invalidateNavigationSnapshot,invalidateAuthSession,authEpoch,mutationEpoch}=api;
class TabStore{
 constructor(){this.map=new Map()}
 getItem(k){return this.map.get(k)??null}
 setItem(k,v){this.map.set(k,String(v))}
 removeItem(k){this.map.delete(k)}
}
const tab=new TabStore();globalThis.sessionStorage=tab;
const scope='00000000-0000-0000-0000-000000000000:account-a';
const pass='test-only-strong-passphrase-for-mock';
const enc=new TextEncoder();
class FakeCloud{
 async withWriteLock(operation){return operation();}
 files=new Map();reads=0;
 path(parts,name){return [...parts,name].join('/')}
 read(parts,name){this.reads++;return Promise.resolve(this.files.get(this.path(parts,name))??null)}
 put(path,text){this.files.set(path,{id:path,etag:'etag-test',text,size:enc.encode(text).length})}
 async write(parts,name,text){this.put(this.path(parts,name),text)}
}
const cloud=new FakeCloud(),first=new PayrollVault(cloud);
first.setNavigationScope(scope);
await first.unlock(pass,true);
const {key,salt}=first.sessionKey();
const one={
 id:101,fileName:'sample-not-private.pdf',originalId:crypto.randomUUID(),originalMonth:'2026-09',
 pdfSize:352,pdfType:'application/pdf',fileHash:'a'.repeat(64),pages:1,revision:1,
 savedAt:'2026-10-01',warningsAcknowledged:true,
 form:{targetMonth:'2026-09',paymentDate:'2026-10-01',job:'main',kind:'salary'},
};
cloud.put('payroll/statements/2026.enc',await encryptJson('year',{format:'payroll-annual-v1',records:[one],deleted:[]},key,salt));
cloud.put('payroll/index.enc',await encryptJson('index',{format:'payroll-index-v2',years:['2026']},key,salt));
await first.unlockWithKey(key,salt);
assert.equal((await first.refresh({dashboardStartup:true})).length,1);
assert.equal(tab.getItem('payroll-navigation-snapshot-v1'),null);
const reads=cloud.reads;
assert.equal((await first.loadDisplayYears(['2026'])).records.length,1);
assert.equal(cloud.reads,reads,'same-vault navigation needs no OneDrive calls');
const returning=new PayrollVault(cloud);returning.setNavigationScope(scope);
assert.equal(returning.previewRecordNavigation(101),null);
await returning.unlockWithKey(key,salt);
assert.equal((await returning.loadDisplayYears(['2026'])).records.length,1);
assert.equal(cloud.reads,reads+2,'reload requires live root and annual file');
const before=cloud.reads;await returning.loadDisplayYears(['2026'],false,true);
assert.equal(cloud.reads,before+2,'explicit refresh reads remote data');
console.log('PASS: same-vault display reuse, cold entry and manual refresh');

// The SPA directory lives only in the unlocked instance. Reload/new instance
// cannot inherit it, and mutation epochs invalidate it without a storage event.
const personPath=['payroll','year-end-assist'];
await first.rememberPeopleNavigation(personPath,[{displayName:'Synthetic employee'}],mutationEpoch(),key,salt);
assert.equal(tab.getItem('payroll-yearend-navigation-snapshot-v1'),null);
const beforePeople=cloud.reads;
const people=await first.previewPeopleNavigation();assert.equal(people[0].displayName,'Synthetic employee');
people[0].displayName='unsaved';assert.equal((await first.previewPeopleNavigation())[0].displayName,'Synthetic employee');
assert.equal(cloud.reads,beforePeople);assert.equal(await returning.previewPeopleNavigation(),null);
const peopleEpoch=mutationEpoch();invalidateNavigationSnapshot();assert.equal(await first.previewPeopleNavigation(),null);
await first.rememberPeopleNavigation(personPath,people,peopleEpoch,key,salt);assert.equal(await first.previewPeopleNavigation(),null);
await first.refresh();
first.setNavigationScope('client:another-account');assert.equal(first.isUnlocked(),false);
assert.equal(first.previewRecordNavigation(101),null);
first.setNavigationScope(scope);await first.unlockWithKey(key,salt);await first.refresh();
const epochBefore=mutationEpoch();invalidateNavigationSnapshot();
assert.notEqual(mutationEpoch(),epochBefore);assert.equal(first.previewRecordNavigation(101),null);
assert.equal(tab.getItem('payroll-navigation-snapshot-v1'),null);
console.log('PASS: identity change and mutation invalidate SPA memory');
const previousAuth=authEpoch();invalidateAuthSession();
assert.notEqual(authEpoch(),previousAuth,'account switch changes the BFCache identity token');

await first.refresh();
// Simulated real Graph PUT must call the mutation hook even though read caching uses one tab.
const remote=async(url,init={})=>{
 const method=init.method??'GET';const path=new URL(url).pathname;
 if(method==='GET'&&path.endsWith('/me/drive/special/approot'))return Response.json({id:'root-id'});
 if(method==='GET'&&path.includes('root-id:/payroll'))return Response.json({id:'payroll-folder-id',folder:{}});
 if(method==='PUT'&&path.includes('payroll-folder-id:/test.enc:/content'))
  return Response.json({id:'item-created',size:init.body.byteLength});
 throw Error('Unexpected fake request');
};
const graph=new PayrollGraph('test-only-access-token',remote,invalidateNavigationSnapshot, undefined, undefined, false);
await graph.write(['payroll'],'test.enc','encrypted-bytes',null,200);
assert.equal(first.previewRecordNavigation(101),null,'actual Graph writes invalidate display');
console.log('PASS: Graph write prevents using old display data after save');

await first.refresh();
const originalNow=Date.now;let now=originalNow();Date.now=()=>now;
try {
 assert.ok(first.previewUploadBaseline());now+=3600_000;
 assert.ok(first.previewUploadBaseline(),'time alone does not discard the display proposal');
 const before=cloud.reads;await first.loadDisplayYears(['2026']);assert.equal(cloud.reads,before);
}finally{Date.now=originalNow;}
console.log('PASS: display and upload proposal survive elapsed time');

const html=readFileSync(new URL('../public/backup/index.html',import.meta.url),'utf8');
const auth=readFileSync(new URL('../src/cloud/auth.ts',import.meta.url),'utf8');
const backup=readFileSync(new URL('../src/backup.ts',import.meta.url),'utf8');
const home=readFileSync(new URL('../src/main.ts',import.meta.url),'utf8');
for(const id of ['backup-cloud-status','backup-cloud-login','backup-cloud-client-id','backup-cloud-save','backup-cloud-redirect-uri']) {
 assert.equal((html.match(new RegExp(`id="${id}"`,'g'))??[]).length,1,'missing or duplicate id: '+id);
 assert.ok(backup.includes(id),'event handler missing: '+id);
}
assert.match(auth,/const redirectUri=\(\)=>new URL\('\.\/auth\/redirect\.html',import\.meta\.url\)\.href/,'MSAL v5 uses a dedicated redirect bridge');
assert.match(backup,/cloudConnectionState\(\)/,'Microsoft account status without forced unlock');
assert.match(auth,/sessionScope\(clientId\(\),user\)/,'account-scoped keys');
assert.match(home,/if\(event\.persisted\)\{\s*if\(cacheAccess&&!cacheAccess\.current\(\)\)clearCachedDashboard\(\);\s*if\(dashboardHasView\)render\(\);\s*recheckOnReturn\(\)/,'foreground recheck is shared with BFCache');
assert.match(home,/Date\.now\(\)-lastDashboardAttempt>=30_000/,'foreground event burst is coalesced');
assert.match(home,/refreshDashboard\(true\)/,'explicit refresh bypasses cache');
assert.match(auth,/if\(event\.persisted && authEpoch\(\)!==pageAuthEpoch\)window\.location\.reload\(\)/,'bfcache identity change forces a new authentication context');
console.log('PASS: backup account settings and BFCache navigation contract');
