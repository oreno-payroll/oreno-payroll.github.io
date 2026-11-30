/** Finance source-inventory regression: synthetic content and in-memory Graph only.
 * No real account, OAuth, PDF, localStorage, remote network or OneDrive writes. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const strip=source=>stripTypeScriptTypes(source.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,''),{mode:'transform'});
const textEncoder=new TextEncoder();
const yearList=['2023','2024','2025','2026'];
const path=(parts,name)=>[...parts,name].join('/');
const info={format:'payroll-index-v2',years:[...yearList]};
let seq=0;
const files=new Map();
const calls={read:[],meta:[],listed:[],write:[]};
const put=(parts,name,obj)=>{
 const k=path(parts,name),text=JSON.stringify(obj);
 files.set(k,{id:k,etag:`revision-${++seq}`,size:textEncoder.encode(text).length,text});
};
const salary=(id,month)=>({
 id,revision:1,savedAt:'2026-01-01',fileName:'synthetic.pdf',
 originalId:'00000000-0000-4000-8000-000000000001',originalMonth:month,
 pdfSize:128,pdfType:'application/pdf',fileHash:'a'.repeat(64),pages:1,
 form:{targetMonth:month,paymentDate:month+'-27',job:'main',kind:'salary',net:'100',gross:'120',taxable:'110'},
});
const replaceYear=(year,records)=>put(['payroll','statements'],`${year}.enc`,{format:'payroll-annual-v1',records,deleted:[]});
const base2026=[salary(2026,'2026-05')];
const initial=()=>{
 files.clear();seq=0;
 put(['payroll'],'index.enc',{...info});
 for(const year of yearList)replaceYear(year,year==='2026'?base2026:[salary(Number(year),`${year}-05`)]);
};
const reset=()=>{calls.read.length=0;calls.meta.length=0;calls.listed.length=0;calls.write.length=0;};
const graph={
 async withWriteLock(operation){return operation();},
 hookRead:null,hookList:null,hookAfterWrite:null,
 async read(parts,name){
  const k=path(parts,name);calls.read.push(k);
  if(this.hookRead)await this.hookRead(k);
  const file=files.get(k);return file?{...file}:null;
 },
 async metadata(parts,name){
  const k=path(parts,name);calls.meta.push(k);
  const file=files.get(k);return file?{id:file.id,etag:file.etag,size:file.size}:null;
 },
 async listFolder(parts){
  const parent=parts.join('/');calls.listed.push(parent);
  let entries=[...files.entries()].filter(([k])=>k.startsWith(parent+'/')&&!k.slice(parent.length+1).includes('/')).map(([k,v])=>({id:v.id,name:k.slice(parent.length+1),etag:v.etag,folder:false,size:v.size}));
  if(this.hookList)entries=await this.hookList(entries);
  return entries;
 },
 async write(parts,name,text,prior){
  const k=path(parts,name),old=files.get(k);calls.write.push(k);
  if(prior?old?.etag!==prior.etag:Boolean(old))throw new Error('ETag collision');
  const obj=JSON.parse(text);
  put(parts,name,obj);
  if(this.hookAfterWrite)await this.hookAfterWrite(k);
 },
};
const sandbox={
 crypto:webcrypto,Blob,TextEncoder,TextDecoder,Uint8Array,Map,Set,WeakMap,Promise,Number,Date,Error,JSON,Buffer,
 structuredClone,performance,
 envelopeSalt:()=> 'synthetic-salt',parseEnvelope:()=>({salt:'synthetic-salt'}),
 encryptJson:async(_,data)=>JSON.stringify(data),decryptJson:async(_,value)=>JSON.parse(value),
 SNAPSHOT_TTL_MS:600_000,mutationEpoch:()=>'fixture-epoch',clearNavigationSnapshot:()=>{},rememberNavigationSnapshot:async()=>{},restoredNavigationSnapshot:async()=>null,
 isCollision:error=>error?.message==='ETag collision',
 fiscalYearOfTargetMonth:month=>Number(month.slice(0,4)),isValidPayrollSemantics:()=>true,
  payrollPeriodKey:r=>r.form.paymentDate,toPublicIncomeRecord:undefined,validEmployerId:value=>value===undefined||/^emp_[0-9a-f]{32}$/.test(value),
 MAX_RECORDS:10000,MAX_TOTAL_PDF_BYTES:1_000_000_000,
 beginPerfOperation:()=>({measure:async(_name,work)=>work(),finish:()=>{}}),
 PayrollPartialSuccessError:class PayrollPartialSuccessError extends Error{},
};
const api=runInNewContext(strip(read('src/cloud/income.ts'))+'\n'+strip(read('src/cloud/vault.ts'))+'\n({PayrollVault, toPublicIncomeRecord})',sandbox);
const vault=new api.PayrollVault(graph);
const unlock=()=>{
 vault.key={type:'synthetic-nonextractable'};vault.salt='synthetic-salt';vault.index={...info};
};
initial();unlock();
await vault.refresh({forceFresh:true});
assert.equal(calls.read.filter(x=>x.includes('/statements/')).length,4,'first load decrypts all four years');
reset();
put(['payroll','income'],'2026.enc',{retired:true});const retired=files.get('payroll/income/2026.enc');
await vault.confirmAuthoritativeWrite(records=>assert.equal(records.length,4));
assert.equal(calls.listed.length,1);assert.equal(calls.read.filter(x=>x.includes('/statements/')).length,0);
assert.equal(calls.meta.filter(x=>x.includes('/statements/')).length,0);assert.equal(calls.write.length,0);
assert.ok(![...calls.read,...calls.meta,...calls.listed].some(x=>x.includes('/income')));assert.deepEqual(files.get('payroll/income/2026.enc'),retired);
replaceYear('2026',[...base2026,salary(3001,'2026-06')]);reset();
await vault.confirmAuthoritativeWrite(records=>assert.ok(records.some(r=>r.id===3001)));
assert.equal(calls.read.filter(x=>x.includes('/statements/')).length,1);
const before=files.get('payroll/statements/2025.enc');files.delete('payroll/statements/2025.enc');
await assert.rejects(vault.confirmAuthoritativeWrite(()=>assert.fail('incomplete source')));files.set('payroll/statements/2025.enc',before);
let reads=0;graph.hookRead=async k=>{if(k==='payroll/index.enc'&&++reads===2)put(['payroll'],'index.enc',{...info,employers:[]});};
await assert.rejects(vault.confirmAuthoritativeWrite(()=>assert.fail('raced root')));graph.hookRead=null;
assert.equal(calls.write.length,0);console.log('PASS: authoritative inventory, unchanged reuse, changed year read, missing and raced source refusal; retired artifact untouched');

initial();unlock();await vault.refresh({forceFresh:true});reset();
const listing=graph.listFolder;graph.listFolder=undefined;
try{await vault.confirmAuthoritativeWrite(rows=>assert.equal(rows.length,4));assert.equal(calls.listed.length,0);assert.equal(calls.meta.filter(k=>k.includes('/statements/')).length,4);}finally{graph.listFolder=listing;}
reset();await vault.refresh({forceFresh:true,reuseVerifiedYears:true});assert.equal(calls.meta.filter(k=>k.includes('/statements/')).length,4);assert.equal(calls.listed.length,0);
for(const bad of ['duplicate','folder','missing-etag','size']){
 graph.hookList=async entries=>{const a=entries[0];if(bad==='duplicate')return [...entries,a];return [{...a,...(bad==='folder'?{folder:true}:bad==='missing-etag'?{etag:''}:{size:0})},...entries.slice(1)];};
 await assert.rejects(vault.confirmAuthoritativeWrite(()=>assert.fail('malformed inventory')));graph.hookList=null;
}
console.log('PASS: strict bulk inventory, per-year fallback, ordinary read path');
