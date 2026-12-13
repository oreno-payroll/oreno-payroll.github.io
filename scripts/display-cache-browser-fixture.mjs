/** Synthetic browser scenario for the real IndexedDB + WebCrypto cache code. */
export async function exerciseDisplayCache(){
 const api=await import('/__payroll-display-cache-test.js');
 const {BROWSER_KEY_DB,createSalt,deriveKey,saveRememberedBrowserKey,readRememberedBrowserKey,forgetRememberedBrowserKey,forgetAllRememberedBrowserKeys,openDisplayCache,publishDisplayCache,invalidateDisplayCache}=api;
 const check=(condition,message)=>{if(!condition)throw Error(message);};
 const scope='11111111-1111-4111-8111-111111111111:fixture-A',other='11111111-1111-4111-8111-111111111111:fixture-B';
 const salt=createSalt(),key=await deriveKey('synthetic-cache-test-passphrase',salt),allowed=()=>true;
 const open=(version)=>new Promise((resolve,reject)=>{
  const req=version===undefined?indexedDB.open(BROWSER_KEY_DB):indexedDB.open(BROWSER_KEY_DB,version);
  req.onerror=()=>reject(req.error);req.onblocked=()=>reject(Error('blocked'));
  req.onupgradeneeded=()=>req.result.createObjectStore('keys',{keyPath:'scope'});
  req.onsuccess=()=>resolve(req.result);
 });
 const operation=async(store,mode,action,version)=>{
  const db=await open(version);
  try{return await new Promise((resolve,reject)=>{
   const tx=db.transaction(store,mode),request=action(tx.objectStore(store));
   tx.oncomplete=()=>resolve(request.result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
 };
 // A real v1 database from the previous release, not a mock of the upgrade.
 await operation('keys','readwrite',store=>store.put({version:1,scope,vault:'Payroll:graph-appfolder:payroll/index.enc:v1',salt,generation:null,key}),1);
 const first=await openDisplayCache(scope,allowed);
 check(first?.snapshot===null,'v1 registration survives upgrade without a fabricated cache');
 check(first.lease.remembered.key.extractable===false,'remembered key is not extractable');
 const rec={id:1,fileName:'fixture.pdf',originalId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',originalMonth:'2026-11',pdfSize:12,pdfType:'application/pdf',savedAt:'2026-11-16',pages:1,warningsAcknowledged:true,form:{job:'main',kind:'salary',targetMonth:'2026-11',paymentDate:'2026-11-27',gross:'123456'}};
 const employer={id:'emp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',name:'Synthetic employer',role:'main',current:true};
 const version={id:'fixture-index',etag:'fixture-etag',size:20};
 const snapshot={confirmedAt:123456789,years:['2025','2026'],directory:[employer],indexVersion:version,annual:[{year:'2026',version:{...version,id:'fixture-year'},document:{format:'payroll-annual-v1',records:[rec],deleted:[]}}]};
 check(await publishDisplayCache(first.lease,snapshot,allowed),'first publication failed');
 const stored=await operation('display','readonly',store=>store.get(scope));
 check(Object.keys(stored).sort().join(',')==='ciphertext,revision,scope','plaintext metadata escaped');
 const envelope=JSON.parse(stored.ciphertext);
 check(Object.keys(envelope).sort().join(',')==='data,format,iv,kind'&&envelope.kind==='display-cache','unexpected plaintext envelope fields');
 check(!JSON.stringify(stored).includes('Synthetic employer')&&!JSON.stringify(stored).includes('fixture-etag'),'plaintext leaked');
 const reopened=await openDisplayCache(scope,allowed);
 check(reopened?.snapshot?.annual[0].document.records[0].form.gross==='123456','decryption failed');
 check(reopened.snapshot.years.length===2&&reopened.snapshot.annual.length===1,'unfetched year was materialized');
 check(await openDisplayCache(scope,()=>false)===null,'lock guard ignored');
 check(!await publishDisplayCache(first.lease,snapshot,allowed),'old lease overwrote newer revision');
 check(!await publishDisplayCache(reopened.lease,snapshot,()=>false),'revoked operation wrote');
 check(await publishDisplayCache(reopened.lease,snapshot,allowed),'second publication failed');
 const nextStored=await operation('display','readonly',store=>store.get(scope));
 check(JSON.parse(stored.ciphertext).iv!==JSON.parse(nextStored.ciphertext).iv,'IV reused');
 let domainRejected=false;try{await api.decryptJson('index',nextStored.ciphertext,key);}catch{domainRejected=true;}
 check(domainRejected,'cache ciphertext accepted as cloud index');
 // The same key in a different scope must not make copied ciphertext usable.
 await saveRememberedBrowserKey(other,key,salt,null);
 const isolated=await openDisplayCache(other,allowed);check(isolated?.snapshot===null,'account isolation failed');
 await operation('display','readwrite',store=>store.put({scope:other,revision:isolated.lease.revision,ciphertext:nextStored.ciphertext}));
 check((await openDisplayCache(other,allowed))?.snapshot===null,'copied ciphertext was accepted');
 check(!!await readRememberedBrowserKey(other),'corruption deleted the remembered key');
 // Tampering removes only the bad cache. The key and other account remain.
 const bad=JSON.parse(nextStored.ciphertext);bad.data=(bad.data[0]==='A'?'B':'A')+bad.data.slice(1);
 await operation('display','readwrite',store=>store.put({...nextStored,ciphertext:JSON.stringify(bad)}));
 const recovered=await openDisplayCache(scope,allowed);
 check(recovered?.snapshot===null&&!!await readRememberedBrowserKey(scope),'corruption did not fall back safely');
 check(await publishDisplayCache(recovered.lease,snapshot,allowed),'cache rebuild failed');
 const beforeForget=await openDisplayCache(scope,allowed);
 await forgetRememberedBrowserKey(scope);
 check(await operation('display','readonly',store=>store.get(scope))===undefined,'forget left ciphertext');
 await saveRememberedBrowserKey(scope,key,salt,null);
 check(!await publishDisplayCache(beforeForget.lease,snapshot,allowed),'stale writer resurrected forgotten data');
 const newLease=await openDisplayCache(scope,allowed);
 check(await publishDisplayCache(newLease.lease,snapshot,allowed),'new registration could not publish');
 const beforeRotation=await openDisplayCache(scope,allowed);
 await saveRememberedBrowserKey(scope,key,salt,'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
 check((await openDisplayCache(scope,allowed))?.snapshot===null,'key generation replacement retained cache');
 check(!await publishDisplayCache(beforeRotation.lease,snapshot,allowed),'old generation wrote');
 const ready=await openDisplayCache(scope,allowed);
 check(await publishDisplayCache(ready.lease,snapshot,allowed),'rotated cache could not publish');
 const beforeClear=await openDisplayCache(scope,allowed);
 check(await invalidateDisplayCache(beforeClear.lease,allowed),'cache-only invalidation failed');
 check((await openDisplayCache(scope,allowed))?.snapshot===null,'invalidated cache reopened');
 check(!await publishDisplayCache(beforeClear.lease,snapshot,allowed),'stale writer resurrected invalidated data');
 await forgetAllRememberedBrowserKeys();
 check(await operation('keys','readonly',store=>store.count())===0&&await operation('display','readonly',store=>store.count())===0,'logout left records');
 // Actual vault integration with synthetic encrypted OneDrive bodies.
 const files=new Map();let serial=0;
 const put=async(name,kind,value)=>{
  const text=await api.encryptJson(kind,value,key,salt);
  files.set(name,{id:'fixture-'+name,etag:'revision-'+(++serial),size:new TextEncoder().encode(text).length,text});
 };
 const remoteIndex={format:'payroll-index-v2',years:['2025','2026'],employers:[employer]};
 const annual=records=>({format:'payroll-annual-v1',records,deleted:[]});
 const older={...rec,id:2,originalMonth:'2025-11',form:{...rec.form,targetMonth:'2025-11',paymentDate:'2025-11-27'}};
 await put('index.enc','index',remoteIndex);await put('2025.enc','year',annual([older]));await put('2026.enc','year',annual([rec]));
 let failRead=false,contradict=false,mutateAtCheckpoint=false;
 const epochKey='payroll-navigation-write-epoch-v1';
 const graph={
  async withWriteLock(fn){return fn();},
  async write(_parts,name,text,prior){const old=files.get(name);if(!old||old.etag!==prior?.etag)throw Error('synthetic write conflict');files.set(name,{...old,text,etag:'revision-'+(++serial),size:new TextEncoder().encode(text).length});localStorage.setItem(epochKey,crypto.randomUUID());},
  async read(_parts,name){if(failRead&&name==='2026.enc')throw Error('synthetic unavailable');return files.get(name)??null;},
  async metadata(_parts,name){if(contradict&&name==='2026.enc')return null;const item=files.get(name);return item?{id:item.id,etag:item.etag,size:item.size}:null;},
  async listFolder(){return [...files].filter(([name])=>name!=='index.enc').map(([name,item])=>({...item,name,folder:false}));},
  async markUploadCheckpoint(){if(mutateAtCheckpoint)localStorage.setItem(epochKey,crypto.randomUUID());},
 };
 await saveRememberedBrowserKey(scope,key,salt,null);
 const live=new api.PayrollVault(graph);live.setNavigationScope(scope);await live.unlockWithKey(key,salt);
 let permit=true;
 live.setDisplayCacheCapture((salt,generation)=>api.captureDisplayCachePublisher(scope,salt,generation,()=>permit&&live.isUnlocked()));
 await live.loadDisplayYears(['2025']);
 check((await openDisplayCache(scope,allowed))?.snapshot?.annual[0].year==='2025','live read did not publish');
 await live.loadDisplayYears(['2026'],false,true);
 let verified=await openDisplayCache(scope,allowed);
 check(verified?.snapshot?.annual.length===2,'narrow live read discarded checked older coverage');
 check(live.records().length===0,'persistent display populated authoritative inventory');
 const renamed={...employer,name:'Synthetic updated employer'};
 await live.writeEmployerDirectory([employer],[renamed]);
 verified=await openDisplayCache(scope,allowed);
 check(verified?.snapshot?.directory[0].name===renamed.name&&verified.snapshot.annual.length===2,'confirmed directory change did not preserve checked annual coverage');
 const priorRevision=verified.lease.revision;
 contradict=true;let inconsistent=false;try{await live.loadDisplayYears(['2026'],false,true);}catch{inconsistent=true;}contradict=false;check(inconsistent,'contradictory version released as fresh');
 check((await openDisplayCache(scope,allowed))?.lease.revision===priorRevision,'contradictory remote metadata replaced the cache');
 failRead=true;let rejected=false;try{await live.loadDisplayYears(['2026'],false,true);}catch{rejected=true;}failRead=false;
 check(rejected&&(await openDisplayCache(scope,allowed))?.lease.revision===priorRevision,'failed retrieval replaced valid cache');
 // A new vault verifies the live index, then compares each cached annual file
 // using the same readIfChanged contract as the real Graph client.
 const bodies=[];const conditional=[];const originalRead=graph.read;
 graph.read=async(parts,name)=>{if(name!=='index.enc')bodies.push(name);return originalRead(parts,name);};
 graph.readIfChanged=async(parts,name,_limit,proof)=>{
  const file=files.get(name);conditional.push(name);
  if(!file)return null;
  if(file.id===proof.id&&file.etag===proof.etag&&file.size===proof.size)return undefined;
  return graph.read(parts,name);
 };
 const resumed=new api.PayrollVault(graph);resumed.setNavigationScope(scope);await resumed.unlockWithKey(key,salt);
 resumed.setDisplayCacheCapture((salt,generation)=>api.captureDisplayCachePublisher(scope,salt,generation,()=>resumed.isUnlocked()));
 let display=await resumed.loadDisplayYears(['2026'],true);
 check(bodies.length===0&&conditional.includes('2025.enc')&&conditional.includes('2026.enc'),'unchanged annual bodies were downloaded');
 check(display.records.length===2&&resumed.records().length===0,'persistent display populated live inventory');
 await resumed.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});
 check(bodies.includes('2025.enc')&&bodies.includes('2026.enc'),'display projection entered authoritative inventory');
 bodies.length=0;conditional.length=0;
 await put('2026.enc','year',annual([]));
 display=await resumed.loadDisplayYears(['2026'],true,true);
 check(bodies.join(',')==='2026.enc'&&display.records.length===1&&display.records[0].id===2,'changed annual file or deletion not reflected');
 bodies.length=0;await resumed.loadDisplayYears(['2025']);
 check(bodies.length===0,'already verified older coverage was downloaded');
 resumed.lock();delete graph.readIfChanged;graph.read=originalRead;
 localStorage.setItem(epochKey,crypto.randomUUID());
 check((await openDisplayCache(scope,allowed))?.snapshot===null,'local mutation left old cache readable');
 await put('2026.enc','year',annual([]));
 await live.confirmAuthoritativeWrite(rows=>check(rows.length===1&&rows[0].id===2,'unexpected confirmed inventory'));
 verified=await openDisplayCache(scope,allowed);
 check(verified?.snapshot?.annual.find(item=>item.year==='2026')?.document.records.length===0,'confirmed deletion did not refresh cache');
 mutateAtCheckpoint=true;await live.confirmAuthoritativeWrite(()=>{});mutateAtCheckpoint=false;
 check((await openDisplayCache(scope,allowed))?.snapshot===null,'stale checkpoint became a durable success');
 await live.loadDisplayYears(['2025'],false,true);
 const pending=await api.captureDisplayCachePublisher(scope,salt,null,allowed);
 check(!!pending?.previous,'cache not rebuilt');
 await api.clearDisplayCacheForScope(scope);
 await pending.publish(pending.previous,allowed);
 check((await openDisplayCache(scope,allowed))?.snapshot===null&&!!await readRememberedBrowserKey(scope),'retired scope reappeared or lost key');
 permit=false;await live.loadDisplayYears(['2026'],false,true);
 check((await openDisplayCache(scope,allowed))?.snapshot===null,'no-consent live read persisted data');
 live.lock();
 // Three or more cached annual files can use one authenticated inventory.
 // Exercise the new path with real encrypted bodies and IndexedDB.
 await put('index.enc','index',{...remoteIndex,years:['2024','2025','2026']});
 const earliest={...older,id:3,originalMonth:'2024-11',form:{...older.form,targetMonth:'2024-11',paymentDate:'2024-11-27'}};
 await put('2024.enc','year',annual([earliest]));
 const many=new api.PayrollVault(graph);many.setNavigationScope(scope);await many.unlockWithKey(key,salt);
 many.setDisplayCacheCapture((salt,generation)=>api.captureDisplayCachePublisher(scope,salt,generation,()=>many.isUnlocked()));
 await many.loadDisplayYears([],true);
 let inventories=0,annualReads=0;const list=graph.listFolder,read=graph.read;
 graph.listFolder=async(...args)=>{inventories++;return list(...args);};
 graph.read=async(...args)=>{if(args[1]!=='index.enc')annualReads++;return read(...args);};
 await many.loadDisplayYears([],true,true);
 check(inventories===1&&annualReads===0,'unchanged multi-year cache performed redundant reads');
 inventories=0;await put('2025.enc','year',annual([]));
 const updated=await many.loadDisplayYears([],true,true);
 check(inventories===2&&annualReads===1&&updated.records.length===1&&updated.records[0].id===3,'changed multi-year cache did not revalidate after body download');
 many.lock();await forgetAllRememberedBrowserKeys();localStorage.removeItem(epochKey);
 return 'PASS';
}

/** Seed only authenticated synthetic display observations, exactly as an earlier
 * successful sync would. The startup under test is the real built dashboard. */
export async function seedDashboardDisplayCache(complete=false){
 const api=await import('/__payroll-display-cache-test.js');
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',account='synthetic-account-a';
 const scope=id+':'+account,salt=api.createSalt(),key=await api.deriveKey('synthetic-startup-cache-only',salt);
 localStorage.setItem('finance-onedrive-public-client-id-v1',id);
 localStorage.setItem('payroll-msal-last-account-v1:'+id,account);
 localStorage.setItem('payroll-browser-auto-unlock-epoch-v1','initial');
 await api.saveRememberedBrowserKey(scope,key,salt,null);
 const lease=await api.openDisplayCache(scope,()=>true);
 const version={id:'synthetic-index',etag:'synthetic-v1',size:100};
 const make=(year,gross)=>({id:Number(year),fileName:`synthetic-${year}.pdf`,originalId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',originalMonth:year+'-11',pdfSize:12,pdfType:'application/pdf',savedAt:year+'-11-27',pages:1,warningsAcknowledged:true,form:{job:'main',kind:'salary',targetMonth:year+'-11',paymentDate:year+'-11-27',gross,net:gross}});
 const annual=[['2024','65432'],['2026','123456']].map(([year,gross])=>({year,version:{...version,id:'synthetic-'+year},document:{format:'payroll-annual-v1',records:[make(year,gross)],deleted:[]}}));
 if(complete)annual.push({year:'2025',version:{...version,id:'synthetic-2025'},document:{format:'payroll-annual-v1',records:[],deleted:[]}});
 if(!lease||!await api.publishDisplayCache(lease.lease,{confirmedAt:Date.now(),years:['2024','2025','2026'],directory:[],indexVersion:version,annual},()=>true))throw Error('synthetic cache seed failed');
}
