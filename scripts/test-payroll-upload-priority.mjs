import {describeUploadDuplicates} from '../src/ui/duplicateResult.ts';
import {noticeReason} from '../src/ui/notificationHistory.ts';
import {clearInlineError,showInlineError} from '../src/ui/feedback.ts';
/** Execute the production upload click handler with deterministic UI and storage doubles. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
const src=readFileSync(new URL('../src/upload.ts',import.meta.url),'utf8');
const begin=src.indexOf('function yieldSavePaint()');
const handler=src.indexOf('saveButton.addEventListener("click", async () => {',begin);
// Use the top-level handler's closing delimiter, not the next feature's comment.
const close=src.indexOf('\n});',handler);
assert.ok(begin>=0&&handler>begin&&close>handler,'save handler boundaries');
const end=close+4;
const recovery=src.slice(src.indexOf("uploadRecoveryRecheck.addEventListener('click'"),begin);
const code=stripTypeScriptTypes(recovery+src.slice(begin,end),{mode:'transform'});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const tick=()=>new Promise(r=>setTimeout(r,10));
async function settleRecovery(c){
 c.uploadRecoveryRecheck.click();
 for(let i=0;i<200&&c.uploadSaveRecoveryChecking;i++)await tick();
 assert.equal(c.uploadSaveRecoveryChecking,false);
}
function fixture(mode,count=1,mobile=false){
 const events=[],ready=deferred(),directoryStarted=deferred();let calls=0,reads=0,redirects=0,stops=0,syncs=0,reconciles=0;
 const node=()=>{const classes=new Set(),attrs=new Map();return {hidden:false,disabled:false,textContent:'',style:{},classList:{add:x=>classes.add(x),remove:x=>classes.delete(x),contains:x=>classes.has(x)},setAttribute:(k,v)=>attrs.set(k,v),removeAttribute:k=>attrs.delete(k),getAttribute:k=>attrs.get(k),addEventListener(_,f){this.click=f;},scrollIntoView(){this.scrolled=true;}};};
 const entries=Array.from({length:count},(_,i)=>({id:String(i),file:new Blob(['%PDF-1.7 synthetic']),hash:'a'.repeat(64),status:'ready',employerId:'fixture',form:{job:'fixture',kind:'salary',paymentDate:'2026-11-25',workDays:1},pages:1}));
 const forms=entries.map(e=>e.form);
 const ctx={scope:{syncNavigation(){}},noticeReason,Error,Date,Uint8Array,Blob,MAX_FILE_BYTES:25*1024*1024,setTimeout,clearTimeout,requestAnimationFrame:f=>setTimeout(()=>{events.push('paint');f();},0),saving:false,uploadSaveRecoveryRequired:false,uploadSaveRecoveryChecking:false,uploadSaveAttempt:[],uploadLockState:undefined,recoverAcrossMonths:false,leavingAfterSave:false,entries,employerDirectory:undefined,employerLoadFailed:false,employerRefreshRequested:false,employerObservedEpoch:"fixture-epoch",sharedNavigationEpoch:()=>"fixture-epoch",
  saveButton:node(),zeroCheckbox:node(),zeroConsentFingerprint:'fingerprint',saveStatus:node(),saveFeedback:node(),saveStage:node(),saveProgress:node(),saveProgressFill:node(),saveGuidance:node(),saveButtonLabel:node(),uploadRecovery:node(),uploadRecoveryStatus:node(),uploadRecoveryRecheck:node(),saveDuplicates:node(),
  candidates:()=>entries,duplicateBaselineCurrent:()=>true,duplicateReasons:()=>new Map(),recoveryUpload:()=>ctx.recoverAcrossMonths||Boolean(ctx.uploadLockState),refreshDuplicateIfNeeded:()=>{},zeroCandidatesFingerprint:()=> 'fingerprint',captureOperationAuthorization:()=>()=>true,authEpoch:()=>1,
  clearInlineError,showInlineError,beginSaveFeedback:()=>events.push('feedback'),updateSaveState:()=>{ctx.saveButton.disabled=ctx.saving||ctx.uploadSaveRecoveryRequired;},showSaveProgress:s=>events.push(s),
  refreshEmployerChoices:async()=>{reads++;events.push('directory');directoryStarted.resolve();await ready.promise;return true;},
  cloudVault:async()=>({reconcileUploadLock:async()=>{reconciles++;events.push('reconcile');if(mode==='finance-unknown')throw Error('unsettled write');}}),uploadRecoveryAttempt:e=>e,recordSignature:()=>'',inspectUploadRecovery:async()=>({saved:1,attempted:1,detached:mode==='finance-detached'?1:0}),requireSafeUploadRecovery:()=>{},uploadRecoveryMessage:()=> 'confirmed',notice:()=>{},
  formError:()=>false,validEmployerId:()=>true,hasReviewIssue:()=>false,isReviewed:()=>true,verifyPdfBytes:()=>{},zeroIntroducedWarnings:()=>[],ceilWorkDays:v=>v,prepareOptionalZeros:form=>({form}),storedPdfName:()=> 'synthetic.pdf',createPayrollSemantics:()=>({}),
  saveRecordsSkippingDuplicates:async(records,progress,state,_authorized,recover)=>{assert.equal(recover,ctx.recoverAcrossMonths);calls++;assert.equal(records.length,count);if(mode==='prewrite')throw Error('preflight failure');if(mode==='partial'||mode==='uncertain'||mode==='completed'||mode==='finance'||mode==='finance-unknown'||mode==='finance-detached'){state.attempted=true;state.uncertain=mode==='uncertain'||mode==='finance-unknown';state.completed=mode==='completed';state.payrollSaved=mode==='finance'||mode==='finance-unknown'||mode==='finance-detached';state.lock='held';throw Error('save failure');}return {saved:count,skipped:[]};},duplicated:()=>new Map(),describeUploadDuplicates:()=>[],updateSaveClock:()=>{},stopSaveClock:()=>{stops++;},appStatus:{clear(){}},recordNotification:()=>{},rememberNavigationNotice:()=>{},navigatePage:()=>{redirects++;},window:{matchMedia:()=>({matches:mobile}),location:{assign:()=>{redirects++;},reload:()=>{throw Error('reload forbidden');}}}};
 runInNewContext(code,ctx);
 return {ctx,events,ready,directoryStarted,forms,stats:()=>({calls,reads,redirects,stops,syncs,reconciles})};
}
for(const mode of ['prewrite','partial','uncertain','completed','success'])for(const count of mode==='success'?[1,3]:[1]){
 const f=fixture(mode,count),c=f.ctx;
 const pending=c.saveButton.click();assert.equal(c.saving,true);assert.equal(c.saveButton.disabled,true);assert.deepEqual(f.events,['feedback']);assert.equal(f.stats().reads,0);
 await c.saveButton.click();await Promise.race([f.directoryStarted.promise,pending]);assert.equal(f.stats().reads,1);assert.ok(f.events.indexOf('paint')<f.events.indexOf('directory'));
 f.ready.resolve();await pending;assert.equal(f.stats().calls,1);assert.equal(f.stats().stops,1);
 if(mode==='success'){assert.equal(f.stats().redirects,1);continue;}
 assert.equal(c.saving,false);assert.equal(c.entries.length,count);assert.equal(c.entries[0].form,f.forms[0]);
 if(mode==='prewrite'){assert.equal(c.saveButton.disabled,false);assert.equal(c.uploadSaveRecoveryRequired,false);assert.match(c.saveStatus.textContent,/再試行/);assert.equal(c.saveFeedback.hidden,true);assert.equal(c.uploadRecovery.hidden,true);}
 else{assert.equal(c.saveButton.disabled,true);assert.equal(c.uploadSaveRecoveryRequired,true);assert.equal(c.saveFeedback.hidden,true);assert.equal(c.saveStatus.hidden,true);assert.equal(c.uploadRecoveryStatus.getAttribute('role'),'alert');assert.match(c.uploadRecoveryStatus.textContent,mode==='partial'?/書き込み開始後/:mode==='uncertain'?/結果が不明/:/保存・照合は完了/);await settleRecovery(c);assert.equal(c.uploadSaveRecoveryRequired,false);assert.equal(c.saveButton.disabled,false);assert.equal(c.recoverAcrossMonths,true);assert.equal(c.entries[0].form,f.forms[0]);}
}
// Run the actual save completion handler with pre-excluded entries and a
// storage result that may discover additional duplicates. Known duplicates
// must never appear in the post-save list or block the usual navigation.
for(const [saved,late] of [[2,[]],[1,[{fileName:'stored.pdf',originalFileName:'new-2.pdf',reason:'saved-pdf'}]],[0,[{fileName:'new-1.pdf',reason:'saved-period'},{fileName:'new-2.pdf',reason:'saved-pdf'}]]]){
 const f=fixture('success',4),c=f.ctx,notices=[],rows=[];
 for(const [i,entry] of c.entries.entries())Object.defineProperty(entry.file,'name',{value:['known.pdf','copy.pdf','new-1.pdf','new-2.pdf'][i]});
 c.duplicateReasons=()=>new Map([['0','saved-pdf']]);c.duplicated=()=>new Map([['1','0']]);
 c.candidates=()=>c.entries.filter(e=>!c.duplicateReasons().has(e.id)&&!c.duplicated().has(e.id));
 c.saveRecordsSkippingDuplicates=async records=>{assert.deepEqual(Array.from(records,r=>r.originalFileName),['new-1.pdf','new-2.pdf']);return {saved,skipped:late};};
 c.describeUploadDuplicates=describeUploadDuplicates;c.saveDuplicates.hidden=true;c.saveDuplicateTitle={textContent:''};
 c.saveDuplicateList={replaceChildren(...children){rows.push(...children);}};
 c.document={createElement:()=>({textContent:'',children:[],append(...children){this.children.push(...children);}})};
 c.rememberNavigationNotice=notice=>notices.push(notice);c.recordNotification=(...args)=>notices.push(args);
 const pending=c.saveButton.click();f.ready.resolve();await pending;
 assert.equal(f.stats().redirects,late.length?0:1);assert.equal(c.saveDuplicates.hidden,!late.length);
 assert.deepEqual(rows.map(r=>r.children[0].textContent),late.map(r=>r.originalFileName||r.fileName));
 if(late.length){assert.equal(c.saveDuplicateTitle.textContent,`保存対象外となったPDF：${late.length}件`);assert.equal(c.saveStage.textContent,saved?'OneDriveへの保存完了':'新しく保存する明細はありません');assert.equal(notices.length,saved?1:0);}
 else{assert.equal(notices.length,1);assert.equal(notices[0].operation,'upload-saved');assert.equal(notices[0].count,saved);}
}
console.log('PASS: known duplicates do not block navigation; only new storage skips require confirmation');
for(const mode of ['finance','finance-detached']){
 const f=fixture(mode),c=f.ctx;const pending=c.saveButton.click();f.ready.resolve();await pending;
 assert.match(c.saveRecoveryStatus?.textContent??c.uploadRecoveryStatus.textContent,/給与明細は保存済み/);
 await settleRecovery(c);
 assert.equal(f.stats().calls,1,'no second payroll save');assert.equal(f.stats().syncs,0);assert.equal(f.stats().reconciles,1);
 assert.ok(f.events.includes('reconcile'));
 assert.equal(c.uploadSaveRecoveryRequired,false);assert.equal(c.entries[0].form,f.forms[0]);
}
{
 const f=fixture('finance-unknown'),c=f.ctx;const pending=c.saveButton.click();f.ready.resolve();await pending;
 await settleRecovery(c);assert.equal(f.stats().syncs,0);assert.equal(f.stats().calls,1);
 assert.equal(c.uploadSaveRecoveryRequired,true);assert.equal(c.recoverAcrossMonths,false);assert.equal(c.entries[0].form,f.forms[0]);
}
// Warm single upload skips only the UI directory read; all uncertain/explicit paths above retain it.
{
 const f=fixture('success'),c=f.ctx;c.employerDirectory=[];
 await c.saveButton.click();assert.equal(f.stats().reads,0);assert.equal(f.stats().calls,1);assert.equal(f.stats().redirects,1);
}
{
 const f=fixture('success'),c=f.ctx;c.employerDirectory=[];c.employerObservedEpoch='old';
 const pending=c.saveButton.click();await Promise.race([f.directoryStarted.promise,pending]);assert.equal(f.stats().reads,1);f.ready.resolve();await pending;
 assert.equal(f.stats().calls,1);
}
// Warm batches reuse only settled choices; stale defaults/roles, local
// invalidation and explicit recovery still fetch before the locked write.
for(const mode of ['warm','epoch','role','default','recovery','explicit-refresh']){
 const f=fixture('success',3),c=f.ctx,id='emp_'+'a'.repeat(32);
 c.employerDirectory=[{id,role:'main',current:true}];c.currentEmployer=(rows,role)=>rows.find(e=>e.role===role&&e.current)?.id;
 for(const entry of c.entries){entry.form.job='main';entry.employerId=id;entry.employerChosen=false;}
 if(mode==='epoch')c.employerObservedEpoch='old';
 if(mode==='role')c.entries[1].form.job='side';
 if(mode==='default')c.entries[1].employerId=undefined;
 if(mode==='recovery')c.recoverAcrossMonths=true;
 if(mode==='explicit-refresh')c.employerRefreshRequested=true;
 const pending=c.saveButton.click();
 if(mode==='warm')await pending;else await Promise.race([f.directoryStarted.promise,pending]);
 assert.equal(f.stats().reads,mode==='warm'?0:1,mode);
 f.ready.resolve();await pending;assert.equal(f.stats().calls,1,mode);
}
// Exercise first default resolution separately from stale/explicit choices.
for(const mode of ['initial','stale','explicit','zero-consent']){
 const f=fixture('success'),c=f.ctx,entry=c.entries[0];
 const employer='emp_'+'a'.repeat(32);entry.employerId=undefined;entry.employerChosen=mode==='explicit';
 c.currentEmployer=()=>employer;c.zeroCandidatesFingerprint=(items,ignoreEmployer=false)=>JSON.stringify(items.map(e=>[e.id,e.form,ignoreEmployer?null:e.employerId??null]));
 if(mode==='stale')c.employerDirectory=[{id:'old'}],c.employerObservedEpoch='old';
 if(mode==='zero-consent'){c.zeroCheckbox.checked=true;c.zeroConsentFingerprint=c.zeroCandidatesFingerprint(c.entries);}
 c.refreshEmployerChoices=async()=>{c.employerDirectory=[{id:employer}];entry.employerId=employer;return false;};
 await c.saveButton.click();assert.equal(f.stats().calls,mode==='initial'?1:0,mode);
}
console.log('PASS: immediate paint and double-click guard, 1/multiple save, pre-write retry, partial/unknown/completed recovery preserves drafts');

// Real save failure followed by the actual PDF-add handler, not a fabricated UI state.
for(const mode of ['prewrite','uncertain']){
 const f=fixture(mode),c=f.ctx;const pending=c.saveButton.click();f.ready.resolve();await pending;
 assert.equal((mode==='prewrite'?c.saveStatus:c.uploadRecoveryStatus).getAttribute('role'),'alert');
 Object.assign(c,{MAX_FILES:30,MAX_FILE_BYTES:25*1024*1024,nextId:10,selectedId:1,makeForm:()=>({}),render:()=>{},drainQueue:()=>{}});
 const reset=src.slice(src.indexOf('function resetRetryFeedback()'),src.indexOf('function removeFile('));
 const add=src.slice(src.indexOf('function addFiles('),src.indexOf('function toHex('));
 runInNewContext(stripTypeScriptTypes(reset+add,{mode:'strip'})+"\naddFiles([{name:'synthetic.pdf',type:'application/pdf',size:50}]);",c);
 assert.equal(c.entries.length,2);
 if(mode==='prewrite'){assert.equal(c.saveStatus.getAttribute('role'),undefined);assert.equal(c.saveStatus.textContent,'');assert.equal(c.saveFeedback.hidden,true);assert.equal(c.saveFeedback.classList.contains('is-failed'),false);}
 else{assert.equal(c.uploadRecoveryStatus.getAttribute('role'),'alert');assert.equal(c.uploadSaveRecoveryRequired,true);assert.equal(c.saveStatus.hidden,true);assert.equal(c.saveFeedback.hidden,true);}
}
console.log('PASS: actual PDF addition clears pre-write failure attributes but retains uncertain-write recovery');

{
 const {pdfSha256,verifyUploadPdfHash,hasVerifiedUploadPdfHash}=await import('../src/storage/uploadRecovery.ts');
 const blob=new Blob(['%PDF-1.7 synthetic']),other=new Blob(['%PDF-1.7 synthetic']);
 const hash=await pdfSha256(blob);
 assert.equal(hasVerifiedUploadPdfHash(blob,hash),false);
 await assert.rejects(verifyUploadPdfHash(blob,'0'.repeat(64)),/SHA-256/);
 assert.equal(hasVerifiedUploadPdfHash(blob,hash),false);
 await verifyUploadPdfHash(blob,hash);
 assert.equal(hasVerifiedUploadPdfHash(blob,hash),true);
 assert.equal(hasVerifiedUploadPdfHash(other,hash),false);
 assert.equal(hasVerifiedUploadPdfHash(blob,'0'.repeat(64)),false);
 assert.equal(hasVerifiedUploadPdfHash(blob,undefined),false);
 console.log('PASS PR04: exact immutable Blob and verified digest only; no reuse across Blob or hash');
}

// Floating mobile save can start from any scroll position: reveal progress and
// then the appropriate recovery/error panel, without changing write semantics.
for(const mode of ['prewrite','uncertain']){
 const f=fixture(mode,1,true),c=f.ctx;const pending=c.saveButton.click();
 assert.equal(c.saveFeedback.scrolled,true);f.ready.resolve();await pending;
 assert.equal((mode==='prewrite'?c.saveStatus:c.uploadRecovery).scrolled,true);
 assert.equal(f.stats().calls,1);assert.equal(c.saving,false);
}
console.log('PASS: mobile save reveals progress and failure/recovery');

// Execute the actual bounded queue and PDF.js lifecycle with controlled decoder
// and digest completions. Separate browser E2E covers the real decoder and DOM.
{
 const {duplicateOwners,pdfFailureMessage}=await import('../src/pdf/uploadWorkflow.ts');
 const section=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)+1));
 const queueCode=stripTypeScriptTypes(section('function abortEntry(','/** 確認済みの対象')+section('function toHex(','// クリックで選択').replaceAll('import.meta.url',JSON.stringify('https://example.invalid/upload.js')),{mode:'strip'});
 const until=async predicate=>{for(let i=0;i<200;i++){if(predicate())return;await tick();}assert.fail('queue did not reach expected state');};
 function queueFixture(specs,{holdHash,holdParse}={}){
  const entries=[],reads=[],digests=[],started=[],destroyed=[],parsed=[],buffers=new Map();
  let active=0,peak=0,epoch=0,fullRenders=0,progressRenders=0;
  const hashGate=deferred(),parseGate=deferred();
  for(const [i,spec] of specs.entries()){
   const marker=spec.marker??i+1;
   entries.push({id:i+1,status:'queued',pages:0,textCount:0,form:{gross:''},file:{name:`synthetic-${i+1}.pdf`,size:spec.size??100,
    async arrayBuffer(){reads.push(i+1);const bytes=Uint8Array.from([37,80,68,70,45,marker,0]).buffer;buffers.set(bytes,i+1);return bytes;}}});
  }
  const c={entries,reading:false,selectedId:1,selectedEntry:()=>c.entries.find(e=>e.id===c.selectedId),renderIssues:()=>{},MAX_PARSE_PAGES:100,MAX_TEXT_ITEMS:100000,PARALLEL_PARSE_BYTES:12*1024*1024,FIELDS:['gross'],
   ArrayBuffer,Uint8Array,URL,Error,readResult:{},captureOperationAuthorization:()=>{const prior=epoch;return ()=>epoch===prior;},
   duplicated:()=>duplicateOwners(c.entries),pdfFailureMessage,makeForm:()=>({gross:''}),verifyPdfBytes:bytes=>assert.equal(bytes[0],37),
   crypto:{subtle:{async digest(algorithm,bytes){const id=buffers.get(bytes);assert.ok(id,'digest must use the original ArrayBuffer without a copy');if(id===holdHash)await hashGate.promise;const result=await crypto.subtle.digest(algorithm,bytes);digests.push(id);return result;}}},
   getDocument({data}){const id=buffers.get(data.buffer);assert.ok(id,'decoder must receive the original hashed buffer');assert.ok(digests.includes(id),'digest completes before decoder transfer');started.push(id);active++;peak=Math.max(peak,active);let dead=false;
    const spec=specs[id-1];return {promise:Promise.resolve({numPages:spec.pages??2,async getPage(page){return {async getTextContent(){if(id===holdParse)await parseGate.promise;if(dead)throw Error('cancelled');return {items:[{str:`${page}`,transform:[0,0,0,0,1,2],width:1,height:1}]};}};}}),async destroy(){if(!dead){dead=true;active--;destroyed.push(id);}}};},
   parsePayroll(cells){parsed.push(Array.from(cells,c=>c.page));return {layout:{status:'matched'},fields:{gross:'100'}};},ceilWorkDays:x=>x,defaultEmployer:()=>{},setReviewed:()=>{},renderFileList:()=>{fullRenders++;},renderReadProgress:()=>{progressRenders++;},renderReview:()=>{},updateSaveState:()=>{}};
  runInNewContext(queueCode,c);
  return {c,entries,reads,digests,started,destroyed,parsed,hashGate,parseGate,stats:()=>({peak,active,fullRenders,progressRenders}),invalidate:()=>{epoch++;}};
 }
 // Twelve PDFs: two decoders overlap, every page is parsed, only one read
 // and hash per input. No entire-batch plaintext buffer is retained.
 {
  const f=queueFixture(Array.from({length:12},()=>({})),{holdParse:1});const task=f.c.drainQueue();
  await until(()=>f.started.length===2);assert.equal(f.stats().peak,2);assert.equal(f.reads.length,2);
  f.parseGate.resolve();await task;
  assert.equal(f.stats().peak,2);assert.equal(f.stats().active,0);assert.equal(f.reads.length,12);assert.equal(f.digests.length,12);assert.equal(f.destroyed.length,12);
  assert.ok(f.entries.every(e=>e.status==='ready'&&e.form.gross==='100'));
  assert.ok(f.parsed.every(p=>p.join(',')==='1,2'));assert.equal(f.stats().progressRenders,24);
 }
 // Hash completion may be reversed, but the first-added copy owns the hash.
 {
  const f=queueFixture([{marker:1},{marker:1}],{holdHash:1});const task=f.c.drainQueue();
  await until(()=>f.digests.length===1);assert.deepEqual(f.digests,[2]);assert.deepEqual(f.started,[]);assert.ok(f.entries.every(e=>e.status==='reading'));
  f.hashGate.resolve();await task;assert.deepEqual(f.started,[1]);assert.equal(f.entries[1].status,'duplicate');
  f.c.abortEntry(f.entries[0]);f.c.entries=f.entries.slice(1);f.c.activateOrphanDuplicates();await until(()=>!f.c.reading);
  assert.equal(f.c.entries[0].status,'ready');assert.deepEqual(f.started,[1,2]);
 }
 // Large files do not overlap with another input; a single large file is
 // still permitted under the existing per-file cap.
 {
  const f=queueFixture([{size:13*1024*1024},{size:1}],{holdParse:1});const task=f.c.drainQueue();
  await until(()=>f.started.length===1);assert.deepEqual(f.reads,[1]);f.parseGate.resolve();await task;assert.equal(f.stats().peak,1);
 }
 // Removing during a digest cannot resurrect the entry; the other copy
 // becomes the owner. Removing during a decoder operation destroys it.
 {
  const f=queueFixture([{marker:1},{marker:1}],{holdHash:1});const task=f.c.drainQueue();await until(()=>f.digests.length===1);
  f.c.abortEntry(f.entries[0]);f.c.entries=f.entries.slice(1);f.hashGate.resolve();await task;assert.deepEqual(f.started,[2]);assert.equal(f.c.entries[0].status,'ready');
 }
 {
  const f=queueFixture([{},{}],{holdParse:1});const task=f.c.drainQueue();await until(()=>f.started.length===2);
  f.c.abortEntry(f.entries[0]);f.c.entries=f.entries.slice(1);f.parseGate.resolve();await task;assert.equal(f.c.entries.length,1);assert.equal(f.c.entries[0].status,'ready');assert.equal(f.stats().active,0);
 }
 // A PDF added while the first group is running enters the next group.
 // Finishing an unrelated decoder must not overwrite an edited form.
 {
  const f=queueFixture([{}, {}, {}],{holdParse:2});const third=f.entries.pop();const task=f.c.drainQueue();
  await until(()=>f.entries[0].status==='ready'&&f.started.length===2);
  f.entries[0].form.gross='200';f.entries.push(third);void f.c.drainQueue();
  assert.deepEqual(f.reads,[1,2]);f.parseGate.resolve();await task;
  assert.equal(f.entries[0].form.gross,'200');assert.equal(third.status,'ready');assert.deepEqual(f.reads,[1,2,3]);
 }
 // Reject over-limit pages and authorization changes, without allowing a
 // stale decoder to publish its form or keep a worker alive.
 {
  const f=queueFixture([{pages:101},{}]);await f.c.drainQueue();assert.equal(f.entries[0].status,'error');assert.match(f.entries[0].error,/ページ数/);assert.equal(f.entries[1].status,'ready');assert.equal(f.stats().active,0);
 }
 {
  const f=queueFixture([{}, {}, {}],{holdParse:1});const task=f.c.drainQueue();await until(()=>f.started.length===2);f.invalidate();f.parseGate.resolve();await task;assert.equal(f.entries[0].status,'error');assert.equal(f.entries[0].form.gross,'');assert.equal(f.entries[2].status,'error');assert.deepEqual(f.reads,[1,2]);assert.equal(f.stats().active,0);
 }
 console.log('PASS P04/P05: bounded parallel decoding, ordered hashes, exact buffer identity, large-file isolation, removal and stale authorization');
}
