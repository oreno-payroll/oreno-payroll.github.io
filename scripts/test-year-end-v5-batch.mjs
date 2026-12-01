/** Test real repository batch logic against an in-memory ETag/Graph stand-in. No personal data. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const strip=src=>stripTypeScriptTypes(src.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,''),{mode:'strip'});
const files=new Map();let seq=0,annualWrites=0,originalWrites=0,originalReads=0,failBeforeYear=false,failRelease=false,checkpoint=0,attempts=0,completeReceipt=false;
const key=(path,name)=>[...path,name].join('/');
const graph={
 async withWriteLock(operation,state){
  if(!state)return operation();
  attempts=checkpoint=0;state.lock='held';
  try{const value=await operation();state.completed=true;if(failRelease)throw Error('synthetic release response lost');state.lock='released';return value;}
  catch(error){state.lock=state.completed?'unknown':attempts===checkpoint?'released':'held';throw error;}
  finally{state.attempted=attempts>0;}
 },
 markUploadCheckpoint(){checkpoint=attempts;},
 async reconcileUploadLock(state){if(state.uncertain||state.lock==='held')throw Error('unknown write');state.lock='released';},
 async read(path,name){const row=files.get(key(path,name));if(name.endsWith('.enc')&&path.includes('originals'))originalReads++;return row?{...row}:null;},
 async write(path,name,text,prior){const k=key(path,name),row=files.get(k);
  if(failBeforeYear&&path.includes('years'))throw Error('synthetic pre-write failure');
  if(prior ? !row||row.etag!==prior.etag : row)throw new Error('ETag collision');
  const next={text,etag:`etag-${++seq}`};files.set(k,next);attempts++;
  if(path.includes('years'))annualWrites++;
  if(path.includes('originals')){originalWrites++;if(completeReceipt&&!prior)return {id:'synthetic-original',etag:next.etag,name,parentId:'synthetic-parent',size:text.length};}
 },
 async listFolder(path){const prefix=path.join('/')+'/';return [...files.keys()].filter(k=>k.startsWith(prefix)&&!k.slice(prefix.length).includes('/')).map(k=>({name:k.slice(prefix.length),folder:false}));}
};
const parent=['payroll','versions','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','year-end-assist'];
let access={path:parent,key:{},salt:'testing',graph};
const sandbox={
 crypto:webcrypto,Blob,TextDecoder,TextEncoder,Uint8Array,Number,Set,Map,Date,Error,JSON,Buffer,Promise,
 cloudVault:async()=>({yearEndAccess:async()=>access}),
 encryptJson:async(_,value)=>JSON.stringify(value),decryptJson:async(_,text)=>JSON.parse(text),
 encryptBytes:async(_,bytes)=>Buffer.from(bytes).toString('base64'),
 decryptBytes:async(_,text)=>new Uint8Array(Buffer.from(text,'base64')),
 isCollision:err=>/collision/.test(err.message),
};
const api=runInNewContext(strip(read('src/yearEnd/model.ts'))+'\n'+strip(read('src/storage/fileNaming.ts'))+'\n'+strip(read('src/yearEnd/repository.ts'))+'\n({YearEndRepository,randomPersonId,randomDocumentId,emptyYear,validateYear})',sandbox);
const id=api.randomPersonId(),docId=api.randomDocumentId(),yearId=api.randomDocumentId();
const now='2026-11-19T00:00:00Z';
const profile={format:'payroll-year-end-person-v1',id,displayName:'検証',alias:'',createdAt:now,updatedAt:now,yearFiles:{'2026':yearId}};
const original={id:docId,personId:id,kind:'salary',paymentDate:'2026-10-25',targetMonth:'2026-10',taxable:200000,
 gross:205000,transportation:5000,nonTaxable:5000,healthInsurance:0,pension:0,employmentInsurance:0,incomeTax:0,residentTax:0,
 fileName:'base.pdf',pdfSize:50,fileHash:'a'.repeat(64),confirmedAt:now,updatedAt:now,source:'pdf-reviewed',revision:1};
const year={...api.emptyYear(id,2026),documents:[original]};
files.set(key(parent,'index.enc'),{text:JSON.stringify({format:'payroll-year-end-index-v1',persons:[{id,state:'active',createdAt:now,updatedAt:now}]}),etag:`etag-${++seq}`});
files.set(key([...parent,'persons',id],'profile.enc'),{text:JSON.stringify(profile),etag:`etag-${++seq}`});
files.set(key([...parent,'persons',id,'years'],yearId+'.enc'),{text:JSON.stringify(year),etag:`etag-${++seq}`});
files.set(key([...parent,'persons',id,'originals'],docId+'.enc'),{text:'existing encrypted original',etag:`etag-${++seq}`});
const repo=new api.YearEndRepository();
const draft=(kind,date,taxable)=>({kind,paymentDate:date,targetMonth:date.slice(0,7),taxable,gross:taxable,
 transportation:0,nonTaxable:0,healthInsurance:0,pension:0,employmentInsurance:0,incomeTax:0,residentTax:0,detectedName:null,warnings:[]});
const makeFile=(name,content)=>Object.assign(new Blob([content],{type:'application/pdf'}),{name});
const one=makeFile('new-salary.pdf','%PDF-1.7 synthetic PDF A');
const two=makeFile('new-bonus.pdf','%PDF-1.7 synthetic PDF B');
const result=await repo.saveDocumentsBatch(id,2026,[{documentId:docId,expectedRevision:1,draft:draft('salary','2026-10-25',225000)}],
 [{file:one,draft:draft('salary','2026-11-25',250000)},{file:two,draft:draft('bonus','2026-12-20',350000)}]);
assert.equal(annualWrites,1,'two PDFs + one edit must update annual JSON just once');
assert.equal(originalWrites,2,'both encrypted original files written');
assert.equal(originalReads,2,'both originals read back and SHA-256 verified');
assert.equal(result.data.documents.length,3);
assert.equal(result.data.documents.find(d=>d.id===docId).revision,2);
assert.equal(result.data.documents.reduce((sum,d)=>sum+d.taxable,0),825000);
assert.deepEqual(JSON.parse(JSON.stringify(result.yearFiles)),{'2026':yearId});
assert.equal((await repo.year(id,2026)).documents.length,3);
await assert.rejects(repo.saveDocumentsBatch(id,2026,[{documentId:docId,expectedRevision:1,draft:draft('salary','2026-10-25',300000)}],[]),/他の画面/);
assert.equal(annualWrites,1,'stale revision does not overwrite data');
const sameMonth=makeFile('dup-salary.pdf','%PDF-1.7 synthetic PDF C');
await assert.rejects(repo.saveDocumentsBatch(id,2026,[],[{file:sameMonth,draft:draft('salary','2026-11-28',200000)}]),/重複/);
assert.equal(originalWrites,2,'duplicate month rejected before uploading PDF');
// V6: salary + bonus estimates are committed with exactly one encrypted annual-file write.
const current=await repo.year(id,2026);
const preview=await repo.preview(id,2026,'latest',['2026-12'],{'2026-12':0});
const before=annualWrites;
const savedForecast=await repo.replaceIncomeForecasts(id,2026,'latest',['2026-12'],{'2026-12':0},current.estimates,current.noPaymentMonths,
 preview.references,current.bonusEstimates,{month:'2026-09',amount:80000});
assert.equal(annualWrites,before+1,'salary and bonus forecast must share one annual write');
const after=await repo.year(id,2026);
assert.equal(JSON.stringify(savedForecast),JSON.stringify(after),'returned forecast matches the verified persisted year');
assert.equal(after.estimates.find(x=>x.month==='2026-12')?.amount,0);
assert.equal(after.estimates.find(x=>x.month==='2026-12')?.method,'manual');
assert.equal(after.estimates.find(x=>x.month==='2026-12')?.references.length,0);
assert.equal(after.bonusEstimates.find(x=>x.month==='2026-09')?.amount,80000);
assert.deepEqual(JSON.parse(JSON.stringify(after.noPaymentMonths)),[]);
await assert.rejects(repo.replaceIncomeForecasts(id,2026,'manual',[],{},current.estimates,current.noPaymentMonths,
 [],current.bonusEstimates),/別の画面で見込みが変更/);
assert.equal(annualWrites,before+1,'stale bonus snapshot must reject overwrite');

console.log('PASS: 2 encrypted PDFs + 1 edit => one ETag annual write; SHA-256 readback, stale revision and duplicates guarded');

// Verified originals survive a failure before the annual write. Retry the
// exact same in-memory File, not an arbitrary orphan from another operation.
const retryFile=makeFile('retry.pdf','%PDF-1.7 synthetic retry original');
const retryAddition={file:retryFile,draft:draft('bonus','2026-08-20',8000)};
const state=()=>({attempted:false,uncertain:false,completed:false,lock:'none'});
const stopped=state(),beforeOriginals=originalWrites,beforeAnnual=annualWrites;
failBeforeYear=true;
await assert.rejects(repo.saveDocumentsBatch(id,2026,[],[retryAddition],false,undefined,[],stopped),/年度データの確定に失敗/);
assert.equal(stopped.lock,'released');assert.equal(originalWrites,beforeOriginals+1);assert.equal(annualWrites,beforeAnnual);
const pending=await repo.recoverDocumentsBatch(id,2026,stopped,[retryFile]);assert.equal(pending.confirmed.size,0);assert.equal(pending.forecastBefore,undefined,"failed annual commit cannot authorize forecast rebase");
const orphanEntry=[...files.entries()].find(([name,row])=>name.includes('/originals/')&&Buffer.from(row.text,'base64').toString()==='%PDF-1.7 synthetic retry original');
assert.ok(orphanEntry);
const [orphanKey,validOriginal]=orphanEntry;
files.set(orphanKey,{...validOriginal,text:Buffer.from('corrupt').toString('base64')});failBeforeYear=false;
await assert.rejects(repo.saveDocumentsBatch(id,2026,[],[retryAddition],false,undefined,[],state()),/暗号化保存中に問題/);
assert.equal(originalWrites,beforeOriginals+1);assert.equal(annualWrites,beforeAnnual);
files.set(orphanKey,validOriginal);
const lost=state();failRelease=true;
await assert.rejects(repo.saveDocumentsBatch(id,2026,[],[retryAddition],false,undefined,[],lost),/release response lost/);
assert.equal(lost.completed,true);assert.equal(originalWrites,beforeOriginals+1,'existing original must be reused, not uploaded again');assert.equal(annualWrites,beforeAnnual+1);
failRelease=false;
const finished=await repo.recoverDocumentsBatch(id,2026,lost,[retryFile]);
assert.ok(finished.confirmed.get(retryFile));assert.ok(finished.forecastBefore,'exact recovered annual context proves the own-save baseline');
const remoteYearKey=key([...parent,'persons',id,'years'],yearId+'.enc'),originalAnnual=files.get(remoteYearKey);
const foreign=JSON.parse(originalAnnual.text);foreign.estimates=[...foreign.estimates.map(e=>({...e,amount:e.amount+1}))];
files.set(remoteYearKey,{text:JSON.stringify(foreign),etag:'foreign-forecast'});
assert.equal((await repo.recoverDocumentsBatch(id,2026,lost,[retryFile])).forecastBefore,undefined,'external forecast change must not be accepted as own save');
files.set(remoteYearKey,originalAnnual);assert.equal(finished.data.documents.filter(r=>r.id===finished.confirmed.get(retryFile)).length,1);
assert.equal(lost.lock,'released');assert.equal(annualWrites,beforeAnnual+1,'recovery never commits the annual file again');
const originalAccess=access;access={...access,key:{}};await assert.rejects(repo.recoverDocumentsBatch(id,2026,lost,[retryFile]),/保管庫と一致/);access=originalAccess;
await assert.rejects(repo.recoverDocumentsBatch(id,2027,lost,[retryFile]),/保管庫と一致/);
files.delete(orphanKey);await assert.rejects(repo.recoverDocumentsBatch(id,2026,lost,[retryFile]),/原本が欠落/);files.set(orphanKey,validOriginal);
lost.uncertain=true;await assert.rejects(repo.recoverDocumentsBatch(id,2026,lost,[retryFile]),/unknown write/);
console.log('PASS: verified original reuse, corrupt orphan refusal, release recovery, exact vault identity and unknown-write guard');

// Three independent 9 MB originals: input expansion and upload groups cannot
// retain all three input byte arrays concurrently. Small batches still parallelize.
{
 let active=0,peak=0;const reads=new Map();
 const large=[0,1,2].map(i=>{
  const file=Object.assign(new Blob([`%PDF-1.7 synthetic ${i}\n`,new Uint8Array(9_000_000)],{type:'application/pdf'}),{name:`large-${i}.pdf`});
  const native=file.arrayBuffer.bind(file);
  file.arrayBuffer=async()=>{active+=file.size;peak=Math.max(peak,active);reads.set(i,(reads.get(i)??0)+1);try{await new Promise(r=>setTimeout(r,3));return await native();}finally{active-=file.size;}};
  return {file,draft:draft('bonus',`2026-0${i+1}-20`,1000+i)};
 });
 const before=originalWrites,annual=annualWrites;
 const saved=await repo.saveDocumentsBatch(id,2026,[],large);
 assert.equal(originalWrites,before+3);assert.equal(annualWrites,annual+1);
 assert.equal(saved.data.documents.filter(r=>r.pdfSize>9_000_000).length,3);
 assert.ok(peak<=25_000_000&&peak>=18_000_000,'bounded groups retain small-batch parallelism');
 assert.deepEqual([...reads.values()],[2,2,2],'read again only for bounded encryption, no all-file buffer cache');
}
console.log('PASS PRA-03: 27 MB synthetic input in bounded groups, one annual commit, two reads per immutable Blob');

// Explicit nonzero override in an automatic method keeps its provenance on reload.
{
 const old=await repo.year(id,2026),months=['2026-09','2026-12'],overrides={'2026-09':250000,'2026-12':123456};
 const proposal=await repo.preview(id,2026,'latest',months,overrides);
 await repo.replaceIncomeForecasts(id,2026,'latest',months,overrides,old.estimates,old.noPaymentMonths,proposal.references,old.bonusEstimates,undefined,true,['2026-12']);
 const restored=await repo.year(id,2026),automatic=restored.estimates.find(e=>e.month==='2026-09'),manual=restored.estimates.find(e=>e.month==='2026-12');
 assert.equal(automatic.method,'latest');assert.ok(automatic.references.length);
 assert.equal(manual.amount,123456);assert.equal(manual.method,'manual');assert.equal(manual.references.length,0);
 console.log('PASS: explicit nonzero override persists as manual alongside automatic estimates');
}

// Editor mode preserves an exact stored past record during a mixed manual/automatic save.
{
 const old=await repo.year(id,2026);const retained=old.estimates.find(e=>e.month==='2026-09');
 const months=['2026-08','2026-09','2026-12'],overrides={'2026-08':123,'2026-09':retained.amount,'2026-12':456};
 const {editorForecastPreview}=await import('../src/yearEnd/model.ts');
 const proposal=editorForecastPreview(old,'latest',months,overrides,['2026-08','2026-09','2026-12'],['2026-09']);
 const restored=await repo.replaceIncomeForecasts(id,2026,'latest',months,overrides,old.estimates,old.noPaymentMonths,proposal.references,old.bonusEstimates,undefined,true,['2026-08','2026-09','2026-12'],['2026-09']);
 assert.deepEqual(JSON.parse(JSON.stringify(restored.estimates.find(e=>e.month==='2026-09'))),JSON.parse(JSON.stringify(retained)));
 assert.equal(restored.estimates.find(e=>e.month==='2026-08').method,'manual');
 console.log('PASS: historical estimate preserved without changing method, references or timestamp');
}

// A complete new-file receipt is already validated by Graph; no original download.
completeReceipt=true;
const receiptFile=makeFile('receipt.pdf','%PDF-1.7 synthetic complete receipt');
const beforeReceiptReads=originalReads;
const receiptResult=await repo.saveDocumentsBatch(id,2026,[],[{file:receiptFile,draft:{...draft('bonus','2026-07-25',18000),incomeTax:-8000}}]);
assert.equal(originalReads,beforeReceiptReads,'new original with complete receipt is not downloaded again');
assert.equal(receiptResult.data.documents.find(r=>r.paymentDate==='2026-07-25').incomeTax,-8000);
assert.equal((await repo.year(id,2026)).documents.find(r=>r.paymentDate==='2026-07-25').incomeTax,-8000);
console.log('PASS: complete creation receipt skips readback; signed deduction survives annual save and reload');
const singleFile=makeFile('legacy.pdf','%PDF-1.7 synthetic legacy add');
let legacyReads=originalReads;
const single=await repo.addDocument(id,2026,singleFile,draft('salary','2026-04-25',10000),true);
assert.equal(originalReads,legacyReads,'legacy single creation uses the same complete receipt');
const replacement=makeFile('legacy-replacement.pdf','%PDF-1.7 synthetic legacy replacement');
legacyReads=originalReads;
await repo.updateDocument(id,2026,single.id,draft('salary','2026-04-25',12000),replacement);
assert.equal(originalReads,legacyReads,'legacy replacement uses the same complete creation receipt');
completeReceipt=false;
legacyReads=originalReads;
await repo.addDocument(id,2026,makeFile('fallback.pdf','%PDF-1.7 synthetic legacy fallback'),draft('salary','2026-05-25',11000),true);
assert.equal(originalReads,legacyReads+1,'legacy incomplete receipt still requires original readback');
