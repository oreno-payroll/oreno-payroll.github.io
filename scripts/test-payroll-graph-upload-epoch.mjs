/** Real PayrollGraph source in a delayed, in-memory fake Graph HTTP server.
 * No network, OAuth credentials, browser storage or actual OneDrive writes. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {performance} from 'node:perf_hooks';
const src=readFileSync(new URL('../src/cloud/graph.ts',import.meta.url),'utf8');
const strip=s=>stripTypeScriptTypes(s.replace(/^import[^\n]*\n/gm,'').replace(/\bexport\s+/g,''),{mode:'transform'});
const {PayrollGraph}=runInNewContext(strip(src)+'\n({PayrollGraph})',{
 URL,Response,Request,Headers,AbortController,TextEncoder,TextDecoder,Uint8Array,performance,
 observeGraphTransfer:()=>{},observeGraphRetry:()=>{},setTimeout,clearTimeout,
 MicrosoftSignInRequiredError:class extends Error{},MicrosoftTemporaryError:class extends Error{},
});
const encoder=new TextEncoder();
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const original='ciphertext-before';const updated='ciphertext-after';
const make=()=>{
 const state={text:original,etag:'version-old',writes:0,metadata:0,downloads:0,mutation:0,fail:false,
  pauseDownload:null,pausePut:null,putStarted:null,downloadStarted:null};
 const http=async(url,init={})=>{
  const method=(init.method??'GET').toUpperCase();
  if(new URL(url).origin === 'https://graph.microsoft.com'&&method==='GET'){
   state.metadata++;
   const current={id:'file-id',eTag:state.etag,size:encoder.encode(state.text).length,
    '@microsoft.graph.downloadUrl':'https://storage.example.test/download'};
   const conditional=init.headers?.['If-None-Match'];
   if(conditional===state.etag)return new Response(null,{status:304});
   return Response.json(current);
  }
  if(new URL(url).origin === 'https://graph.microsoft.com'&&method==='POST')
   return Response.json({uploadUrl:'https://storage.example.test/upload'});
  if(url==='https://storage.example.test/upload'&&method==='PUT'){
   state.putStarted?.resolve();
   if(state.pausePut)await state.pausePut.promise;
   state.writes++;
   if(state.fail)return new Response('simulated failure',{status:500});
   state.text=new TextDecoder().decode(init.body);state.etag='version-new';
   return Response.json({id:'file-id',size:encoder.encode(state.text).length},{status:200});
  }
  if(url==='https://storage.example.test/download'&&method==='GET'){
   state.downloads++;
   const observed=state.text;
   state.downloadStarted?.resolve();
   if(state.pauseDownload)await state.pauseDownload.promise;
   return new Response(observed,{headers:{'Content-Type':'application/octet-stream'}});
  }
  throw Error('unexpected mock HTTP call: '+method+' '+url);
 };
 const graph=new PayrollGraph('mock-token',http,()=>state.mutation++, undefined, undefined, false);
 graph.folder=async()=> 'folder-1';
 const parts=['payroll','statements'],name='2026.enc',limit=10_000;
 const read=()=>graph.read(parts,name,limit);
 const write=()=>graph.write(parts,name,updated,{id:'file-id',etag:original},limit);
 return {state,graph,http,read,write};
};
{
 // Exact origin matching prevents a misleading Graph-looking host from being
 // accepted by the in-memory mock Graph endpoint (GET and POST paths).
 const {state,http}=make();
 await assert.rejects(
  http('https://graph.microsoft.com.attacker.example/v1.0/me/drive',{method:'GET'}),
  /unexpected mock HTTP call/,
 );
 // A misleading URL with a Graph-looking username is still on the attacker's host.
 // Construct it through URL so the test source contains no email-shaped literal.
 const misleadingUserinfoUrl=new URL('https://attacker.example/v1.0/me/drive');
 misleadingUserinfoUrl.username='graph.microsoft.com';
 assert.equal(misleadingUserinfoUrl.hostname,'attacker.example');
 await assert.rejects(
  http(misleadingUserinfoUrl.href,{method:'POST'}),
  /unexpected mock HTTP call/,
 );
 assert.equal(state.metadata,0,'spoofed Graph origins must never serve fake metadata');
 console.log('PASS: mock Graph HTTP rejects misleading hostnames for GET and POST');
}
{
 const {state,read,write}=make();
 assert.equal((await read()).text,original);
 state.pauseDownload=deferred();state.pausePut=deferred();state.putStarted=deferred();state.downloadStarted=deferred();
 const pendingWrite=write();await state.putStarted.promise;
 const pendingRead1=read(),pendingRead2=read();
 await state.downloadStarted.promise;
 state.pausePut.resolve();await pendingWrite;
 state.pauseDownload.resolve();
 await assert.rejects(pendingRead1,/保存操作が始まりました|保存操作が完了しました/);
 await assert.rejects(pendingRead2,/保存操作が始まりました|保存操作が完了しました/);
 assert.equal((await read()).text,updated,'post-upload must read fresh ciphertext');
 assert.equal(state.mutation,2,'session start and upload completion invalidate navigation and read caches');
 console.log('PASS: final signed PUT invalidates in-flight reads and cached pre-upload ciphertext');
}
{
 const {state,read,write}=make();
 await read();
 state.fail=true;state.pauseDownload=deferred();state.pausePut=deferred();state.putStarted=deferred();state.downloadStarted=deferred();
 const saving=write();await state.putStarted.promise;
 const reading=read();await state.downloadStarted.promise;
 state.pausePut.resolve();await assert.rejects(saving,/HTTP 500/);
 state.pauseDownload.resolve();await assert.rejects(reading,/保存操作が始まりました|保存操作が完了しました/);
 assert.equal((await read()).text,original,'ambiguous upload failure must never reuse the pending pre-failure body');
 assert.equal(state.mutation,2,'failed upload invalidates both at start and at end');
 console.log('PASS: failed upload-session PUT invalidates overlapping GETs and cached ciphertext');
}
{
 const {state,read,graph}=make();
 state.downloadStarted=deferred();state.pauseDownload=deferred();
 const reading=read();await state.downloadStarted.promise;
 // Directly simulate a different short write finishing in the current tab.
 const direct=graph.write(['payroll','statements'],'new.enc','new-encrypted-file',null,1_000);
 // Fake server only needs to support short PUT for this check.
 await assert.rejects(direct,/unexpected mock HTTP call/);
 state.pauseDownload.resolve();await assert.rejects(reading,/保存操作が始まりました|保存操作が完了しました/);
 console.log('PASS: even a failed short-write path invalidates a pending read');
}
console.log('PASS: delayed HTTP graph upload epoch regression');

// The active owner may verify independent originals in parallel, but a write
// to the same path, a non-original mutation or an actual ETag race must fail.
for(const mutation of ['independent','same','annual','remote-change','owner-change']){
 const start=deferred(),resume=deferred();let etag='original-e',text='synthetic ciphertext';
 const path=['payroll','originals','2026','11'],a='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.enc',b='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.enc';
 const graph=new PayrollGraph('mock-token',async(raw,init={})=>{
  const url=new URL(raw),method=init.method??'GET';
  if(url.hostname==='storage.example.test'){
   const observed=text;start.resolve();await resume.promise;return new Response(observed);
  }
  if(method==='GET')return Response.json({id:'first-id',eTag:etag,size:encoder.encode(text).length,'@microsoft.graph.downloadUrl':'https://storage.example.test/first'});
  if(method==='PUT'){
   if(url.pathname.includes(a))return new Response(null,{status:409});
   const name=url.pathname.includes(b)?b:'2026.enc';
   return Response.json({id:'second-id',name,eTag:'second-e',size:init.body.length,parentReference:{id:'parent'}},{status:201});
  }
  throw Error('unexpected synthetic operation');
 },()=>{},undefined,undefined,false);
 graph.folder=async()=> 'parent';graph.writeOwner={id:'lock',etag:'owner-etag',text:'owner'};
 graph.verifyWriteOwner=async()=>{};
 const reading=graph.read(path,a,1000);await start.promise;
 if(mutation==='remote-change')etag='changed-e';
 else if(mutation==='owner-change')graph.writeOwner=null;
 else if(mutation==='same')await assert.rejects(graph.write(path,a,'replacement',null,1000),/409/);
 else await graph.write(mutation==='annual'?['payroll','statements']:path,mutation==='annual'?'2026.enc':b,'second ciphertext',null,1000);
 resume.resolve();
 if(mutation==='independent')assert.equal((await reading).text,text);
 else await assert.rejects(reading,/変更されました|保存操作/);
 assert.equal(graph.originalReadGuards.size,0,'read guards are removed even after failure');
}
console.log('PASS PRA-01: independent owned originals overlap; same target, global write, remote ETag and owner changes fail closed');

// Phase 5: display-only people reads obtain ciphertext without adopting an
// ETag proof. Strict reads, writes and every non-directory path are unchanged.
{
 const {state,graph}=make(),index=['payroll','year-end-assist'],profile=[...index,'persons','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'];
 assert.equal(await graph.readPeopleDisplaySnapshot(index,'index.enc',1000),original);
 assert.equal(await graph.readPeopleDisplaySnapshot(profile,'profile.enc',1000),original);
 assert.deepEqual([state.metadata,state.downloads],[2,2]);assert.equal(graph.encryptedReadCache.size,0);
 await graph.read(profile,'profile.enc',1000,true);assert.deepEqual([state.metadata,state.downloads],[4,3]);assert.equal(graph.encryptedReadCache.size,1);
 for(const [parts,name] of [[['payroll'],'index.enc'],[['payroll','statements'],'2026.enc'],[profile,'other.enc'],[[...profile,'years'],'profile.enc'],[['other','year-end-assist'],'index.enc']])await assert.rejects(graph.readPeopleDisplaySnapshot(parts,name,1000),/直接参照先/);
 assert.deepEqual([state.metadata,state.downloads],[4,3],'invalid paths must not call Graph');
 graph.writeOwner={id:'lock',etag:'owner',text:'synthetic'};await assert.rejects(graph.readPeopleDisplaySnapshot(index,'index.enc',1000),/保存中/);graph.writeOwner=null;
 state.pauseDownload=deferred();state.downloadStarted=deferred();const pending=graph.readPeopleDisplaySnapshot(index,'index.enc',1000);await state.downloadStarted.promise;graph.readCacheEpoch++;state.pauseDownload.resolve();await assert.rejects(pending,/保存操作/);
 console.log('PASS Phase 5: employee display scope, one metadata GET, no version cache, strict detail and write epoch retained');
}

// Phase 6: the warm PDF read has a delayed, mandatory version proof. No
// ciphertext/version cache or write proof is produced by the provisional read.
{
 const {state,graph}=make(),parts=['payroll','originals','2026','05'],name='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.enc';
 const opened=await graph.readOriginalForNavigation(parts,name,1000);
 assert.equal(opened.file.text,original);assert.deepEqual([state.metadata,state.downloads],[1,1]);assert.equal(graph.encryptedReadCache.size,0);
 await opened.verify();assert.deepEqual([state.metadata,state.downloads],[2,1]);assert.equal(graph.encryptedReadCache.size,0);
 state.etag='changed';await assert.rejects(opened.verify(),/世代が変更/);
 const second=await graph.readOriginalForNavigation(parts,name,1000);graph.readCacheEpoch++;await assert.rejects(second.verify(),/保存操作/);
 for(const [path,file] of [[['payroll','statements'],'2026.enc'],[parts,'wrong.enc'],[['other',...parts.slice(1)],name],[['payroll','originals','2026','13'],name]])await assert.rejects(graph.readOriginalForNavigation(path,file,1000),/直接参照先/);
 graph.writeOwner={id:'lock',etag:'owner',text:'synthetic'};await assert.rejects(graph.readOriginalForNavigation(parts,name,1000),/保存操作/);graph.writeOwner=null;
 state.pauseDownload=deferred();state.downloadStarted=deferred();const pending=graph.readOriginalForNavigation(parts,name,1000);await state.downloadStarted.promise;graph.readCacheEpoch++;state.pauseDownload.resolve();await assert.rejects(pending,/保存操作/);
 console.log('PASS Phase 6: warm original has exact delayed proof; wrong path, version and mutation epoch fail closed');
}
