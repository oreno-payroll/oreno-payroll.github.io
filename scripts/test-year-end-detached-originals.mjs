/** Real encryption, synthetic-only Graph transport. Explicit cleanup never changes annual records. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const strip=s=>stripTypeScriptTypes(s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,''),{mode:'strip'});
const root=['payroll','versions','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','year-end-assist'];
const oldRoot=['payroll','year-end-assist'];
const path=(parts,name)=>[...parts,name].join('/');
async function fixture(){
 const files=new Map();let seq=0,authorized=true,activeRoot=root,locked=false,failDelete=false,beforeDeleteHook=null;
 const key=await webcrypto.subtle.importKey('raw',new Uint8Array(32),{name:'AES-GCM'},false,['encrypt','decrypt']);
 const deletes=[];let yearReads=0;
 const graph={
  async withWriteLock(fn){assert.equal(locked,false);locked=true;try{return await fn();}finally{locked=false;}},
  async read(parts,name){if(parts.at(-1)==='years')yearReads++;const file=files.get(path(parts,name));return file?{...file}:null;},
  async metadata(parts,name){const file=files.get(path(parts,name));return file?{id:file.id,etag:file.etag,size:file.size}:null;},
  async listFolder(parts){const prefix=parts.join('/')+'/';return [...files].filter(([p])=>p.startsWith(prefix)&&!p.slice(prefix.length).includes('/')).map(([p,f])=>({id:f.id,etag:f.etag,size:f.size,folder:false,name:p.slice(prefix.length)}));},
  async trashFile(parts,item,beforeDelete){assert.equal(locked,true);beforeDeleteHook?.();await beforeDelete();if(failDelete)throw Error('synthetic transport failure');const p=path(parts,item.name);assert.equal(files.get(p)?.etag,item.etag);files.delete(p);deletes.push(p);},
 };
 const ctx={crypto:webcrypto,Blob,TextEncoder,TextDecoder,Uint8Array,Set,Map,Number,Date,Error,JSON,Promise,btoa,atob,structuredClone,
  cloudVault:async()=>({yearEndAccess:async()=>({path:activeRoot,key,salt:'test',graph})}),captureOperationAuthorization:()=>()=>authorized,isCollision:()=>false};
 const api=runInNewContext([strip(read('src/cloud/crypto.ts')),strip(read('src/yearEnd/model.ts')),strip(read('src/storage/fileNaming.ts')),strip(read('src/yearEnd/repository.ts'))].join('\n')+'\n({YearEndRepository,emptyYear,randomPersonId,randomDocumentId,encryptJson,encryptBytes})',ctx);
 const a=api.randomPersonId(),b=api.randomPersonId(),y1=api.randomDocumentId(),y2=api.randomDocumentId(),y3=api.randomDocumentId();
 const current=api.randomDocumentId(),detached=api.randomDocumentId(),second=api.randomDocumentId();
 const time='2026-11-30T00:00:00Z';const bytes=new TextEncoder().encode('%PDF-1.7\nsynthetic\n');
 const digest=Buffer.from(await webcrypto.subtle.digest('SHA-256',bytes)).toString('hex');
 const person=(id,yearFiles)=>({format:'payroll-year-end-person-v1',id,displayName:'合成テスト',alias:'',createdAt:time,updatedAt:time,yearFiles});
 const doc=(id,personId,year)=>({id,personId,kind:'salary',paymentDate:`${year}-01-25`,targetMonth:`${year}-01`,taxable:1000,gross:1000,transportation:0,nonTaxable:0,healthInsurance:0,pension:0,employmentInsurance:0,incomeTax:0,residentTax:0,fileName:'synthetic.pdf',pdfSize:bytes.length,fileHash:digest,confirmedAt:time,updatedAt:time,source:'pdf-reviewed',revision:1});
 const put=(parts,name,text)=>{const p=path(parts,name);files.set(p,{id:p,etag:`v${++seq}`,size:new TextEncoder().encode(text).length,text});};
 const json=async(parts,name,kind,value)=>put(parts,name,await api.encryptJson(kind,value,key));
 const pdf=async(parts,id)=>put(parts,id+'.enc',await api.encryptBytes('assist-original',bytes,key));
 const personRoot=id=>[...root,'persons',id],originals=id=>[...personRoot(id),'originals'],years=id=>[...personRoot(id),'years'];
 await json(root,'index.enc','assist-index',{format:'payroll-year-end-index-v1',persons:[a,b].map(id=>({id,state:'active',createdAt:time,updatedAt:time}))});
 await json(personRoot(a),'profile.enc','assist-profile',person(a,{'2025':y1,'2026':y2}));
 await json(personRoot(b),'profile.enc','assist-profile',person(b,{'2026':y3}));
 await json(years(a),y1+'.enc','assist-year',{...api.emptyYear(a,2025),documents:[doc(current,a,2025)]});
 await json(years(a),y2+'.enc','assist-year',api.emptyYear(a,2026));
 await json(years(b),y3+'.enc','assist-year',{...api.emptyYear(b,2026),documents:[doc(detached,b,2026)]});
 for(const id of [current,detached,second])await pdf(originals(a),id);
 await pdf(originals(b),detached);await pdf([...oldRoot,'persons',a,'originals'],detached);
 const repo=new api.YearEndRepository();
 const scan=async()=>{const reports=await repo.inspectDetachedOriginals();const report=reports.find(r=>r.personId===a);const item=report.originals.find(v=>v.name===detached+'.enc');return {reports,report,item};};
 return {repo,scan,files,deletes,bytes,put,json,pdf,originals,years,doc,api,a,b,current,detached,second,y1,y2,y3,personRoot,person,root,oldRoot,
  yearReads:()=>yearReads,setAuthorized:v=>authorized=v,setRoot:v=>activeRoot=v,setFailDelete:v=>failDelete=v,setBeforeDelete:fn=>beforeDeleteHook=fn};
}
{
 const f=await fixture(),{report,item,reports}=await f.scan();assert.equal(report.originals.length,2);assert.equal(reports.find(r=>r.personId===f.b).originals.length,0);
 assert.equal(await (await f.repo.retrieveDetachedOriginal(report,item)).text(),new TextDecoder().decode(f.bytes));assert.equal(f.deletes.length,0);
 const baseline=[...f.files.keys()],beforeReads=f.yearReads();await f.repo.trashDetachedOriginal(report,item);
 assert.equal(f.yearReads()-beforeReads,4,'two snapshots of two years each; final reference check retained');
 assert.equal(f.deletes.length,1);assert.equal(f.deletes[0],path(f.originals(f.a),item.name));assert.equal(f.files.size,baseline.length-1);
 assert.ok(f.files.has(path(f.originals(f.b),item.name)));assert.ok(f.files.has(path([...oldRoot,'persons',f.a,'originals'],item.name)));
 await assert.rejects(f.repo.trashDetachedOriginal(report,item),/再検査/);
 assert.equal((await f.scan()).report.originals.length,1);console.log('PASS: all-year references, separate employees, recovery, exact explicit deletion, old generation retained');
}
{
 const f=await fixture(),{report,item}=await f.scan();
 await f.json(f.years(f.a),f.y2+'.enc','assist-year',{...f.api.emptyYear(f.a,2026),documents:[f.doc(f.detached,f.a,2026)]});
 await assert.rejects(f.repo.trashDetachedOriginal(report,item),/再検査/);assert.equal(f.deletes.length,0);
 assert.equal((await f.scan()).item,undefined);console.log('PASS: concurrent reference in another year blocks deletion');
}
{
 const f=await fixture(),{report,item}=await f.scan();const file=f.files.get(path(f.originals(f.a),item.name));
 f.setBeforeDelete(()=>{file.etag='updated';});await assert.rejects(f.repo.trashDetachedOriginal(report,item),/再検査/);assert.equal(f.deletes.length,0);
 console.log('PASS: pre-DELETE version recheck prevents stale mutation');
}
{
 const f=await fixture();await f.json(f.years(f.a),f.api.randomDocumentId()+'.enc','assist-year',f.api.emptyYear(f.a,2026));
 await assert.rejects(f.scan(),/年度索引/);assert.equal(f.deletes.length,0);console.log('PASS: unindexed annual file blocks cleanup');
}
{
 const f=await fixture(),{report,item}=await f.scan();f.setAuthorized(false);
 await assert.rejects(f.repo.retrieveDetachedOriginal(report,item),/再検査/);await assert.rejects(f.repo.trashDetachedOriginal(report,item),/再検査/);
 assert.equal(f.deletes.length,0);console.log('PASS: retired authentication cannot recover or delete');
}
{
 const f=await fixture(),{report,item}=await f.scan();f.setRoot(oldRoot);
 await assert.rejects(f.repo.trashDetachedOriginal(report,item),/再検査/);assert.equal(f.deletes.length,0);console.log('PASS: generation changes invalidate approval');
}
{
 const f=await fixture(),{report,item}=await f.scan();f.setFailDelete(true);
 await assert.rejects(f.repo.trashDetachedOriginal(report,item),/synthetic transport/);assert.equal(f.deletes.length,0);
 f.setFailDelete(false);const fresh=await f.scan();await f.repo.trashDetachedOriginal(fresh.report,fresh.item);assert.equal(f.deletes.length,1);
 console.log('PASS: failed DELETE can be re-inspected without stale retry');
}
{
 const f=await fixture();f.put(f.originals(f.a),f.detached+'.enc','damaged ciphertext');const {report,item}=await f.scan();
 await assert.rejects(f.repo.trashDetachedOriginal(report,item));assert.equal(f.deletes.length,0);console.log('PASS: invalid ciphertext is not deleted');
}
{
 // Exercise the actual Graph method without importing MSAL/esbuild or issuing HTTP.
 const source=read('src/cloud/graph.ts');
 const method=source.slice(source.indexOf('  async trashFile('),source.indexOf('  /** 本人の未参照PDF'));
 const {Graph}=runInNewContext(stripTypeScriptTypes('class Graph {\n'+method+'\n}\n({Graph})',{mode:'strip'}),{Error,Number,encodeURIComponent});
 const f=await fixture(),{report,item}=await f.scan(),valid=f.originals(f.a),graph=new Graph();let deletes=0,guardCalls=0,remaining=true,status=200,failMetadata=false;
 graph.listFolder=async()=>[item];graph.metadata=async()=>{if(failMetadata)throw Error('synthetic refresh failure');return remaining?item:null;};
 graph.request=async(url,init,accept304,guard)=>{assert.equal(url,'/me/drive/items/'+encodeURIComponent(item.id));assert.equal(init.method,'DELETE');assert.equal(init.headers['If-Match'],item.etag);await guard();deletes++;return {status};};
 const guard=async()=>{guardCalls++;};
 await assert.rejects(graph.trashFile(['other',...valid.slice(1)],item,guard),/以外/);
 await assert.rejects(graph.trashFile(valid,item,undefined),/以外/);
 await assert.rejects(graph.trashFile(valid,{...item,etag:'stale'},guard),/再検査/);
 await assert.rejects(graph.trashFile(valid,item,async()=>{throw Error('changed');}),/changed/);
 assert.equal(deletes,0);assert.equal(guardCalls,0);
 await assert.rejects(graph.trashFile(valid,item,guard),/移動結果/);assert.equal(deletes,1);
 remaining=false;await graph.trashFile(valid,item,guard);assert.equal(deletes,2);assert.equal(guardCalls,2);
 status=204;failMetadata=true;await graph.trashFile(valid,item,guard);assert.equal(deletes,3);assert.equal(guardCalls,3);
 console.log('PASS: Graph exact namespace, conditional DELETE, fallback readback and confirmed 204 without redundant GET');
}
