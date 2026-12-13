/** Commit gate: one exact staged-blob extraction shared by all content scanners. */
import {execFileSync,spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
const git=(args,options={})=>execFileSync('git',args,{maxBuffer:128*1024*1024,stdio:['pipe','pipe','pipe'],...options});
const run=(cmd,args)=>{const r=spawnSync(cmd,args,{stdio:'inherit'});if(r.status!==0)throw Error('監査に失敗しました。上の検査結果を確認し、Git操作を再実行してください。');};
const split=b=>b.toString('utf8').split('\0').filter(Boolean);
const stamp=git(['rev-parse','--git-path','payroll-staged-audit']).toString().trim();
const started=Date.now();
const pushRef=process.argv[2];
if(pushRef&&!/^[a-f0-9]{40}$/.test(pushRef))throw Error('invalid push commit');
const operation=pushRef?'pre-push':'pre-commit';
let tmp;
try{
 const tree=git(['write-tree']).toString().trim();
 let parent='';try{parent=git(['rev-parse','HEAD^{tree}']).toString().trim();}catch{}
 const entries=split(git(['ls-files','--stage','-z'])).map(row=>{
  const m=/^(100644|100755) ([a-f0-9]{40}) 0\t([\s\S]+)$/.exec(row);
  if(!m||m[3].split('/').some(p=>!p||p==='.'||p==='..'||p.toLowerCase()==='.git'))throw Error('特殊ファイル・不正なステージパスを検出しました（パス非表示）。');
  return {id:m[2],name:m[3]};
 });
 const changed=new Set(split(git(['diff','--cached','--name-only','--no-renames','-z'])));
 const ruleChange=[...changed].some(f=>/^scripts\/(?:audit-|verify-push-ref-policy|install-git-hooks)/.test(f)||/^\.githooks\//.test(f)||f==='.gitleaksignore'||f==='.github/workflows/deploy.yml');
 let fingerprint='',old='';
 if(!pushRef){
 const version=spawnSync('gitleaks',['version'],{encoding:'utf8'});
 if(version.status!==0)throw Error('Gitleaksを実行できません。brew install gitleaks 後に Git操作を再実行してください。');
 // The local stamp contains only a fingerprint and a fully scanned tree.
 // A different parent, scanner version, dictionary or audit rule requires a full scan.
 const h=createHash('sha256').update(version.stdout).update('\0');
 const encoded=process.env.PAYROLL_PRIVATE_TERMS_B64;
 if(encoded!==undefined)h.update(encoded);else{try{h.update(readFileSync(process.env.PAYROLL_PRIVATE_TERMS_FILE||path.join(os.homedir(),'.config/payroll/private-terms.txt')));}catch{h.update('missing');}}
 for(const key of ['GITLEAKS_CONFIG','GITLEAKS_CONFIG_TOML'])h.update('\0'+(process.env[key]||''));
 if(process.env.GITLEAKS_CONFIG)h.update(readFileSync(process.env.GITLEAKS_CONFIG));
 // Also invalidate the local record if the effective working scanner or config changed.
 for(const file of ['.gitleaksignore','.gitleaks.toml','scripts/audit-staged.mjs','scripts/audit-publish.mjs','scripts/audit-private-data.mjs','scripts/audit-rules.mjs','scripts/audit-ci-workflow.mjs']){
  h.update('\0'+file+'\0');try{h.update(readFileSync(file));}catch{h.update('missing');}
 }
 fingerprint=h.digest('hex');
 try{old=readFileSync(stamp,'utf8').trim();}catch{}
 }
 const full=Boolean(pushRef)||!parent||ruleChange||old!==`${parent} ${fingerprint}`;
 const selected=entries.filter(e=>full||changed.has(e.name));
 tmp=mkdtempSync(path.join(os.tmpdir(),'payroll-staged-'));
 // Batch exact Git objects (no checkout filters). Bound each subprocess buffer.
 const byId=new Map();for(const e of selected){if(!byId.has(e.id))byId.set(e.id,[]);byId.get(e.id).push(e.name);}
 const ids=[...byId.keys()];
 for(let i=0;i<ids.length;i+=16){
  const batch=ids.slice(i,i+16),buf=git(['cat-file','--batch'],{input:batch.join('\n')+'\n'});let offset=0;
  for(const id of batch){
   const end=buf.indexOf(10,offset),match=/^([a-f0-9]{40}) blob (\d+)$/.exec(buf.subarray(offset,end).toString());
   if(end<0||!match||match[1]!==id)throw Error('ステージblob取得に失敗しました。');
   const size=Number(match[2]),start=end+1;offset=start+size+1;
   if(offset>buf.length||buf[offset-1]!==10)throw Error('ステージblobの長さが不正です。');
   for(const name of byId.get(id)){const dest=path.join(tmp,name);mkdirSync(path.dirname(dest),{recursive:true});writeFileSync(dest,buf.subarray(start,start+size));}
  }
  if(offset!==buf.length)throw Error('ステージblob取得結果が不正です。');
 }
 const args=['--staged',`--staged-snapshot=${tmp}`,...(full?[]:['--staged-changes'])];
 run(process.execPath,['scripts/audit-publish.mjs',...args]);
 run(process.execPath,['scripts/audit-private-data.mjs',...args,'--require-private-terms',...(pushRef?['--strict-gitleaks','--skip-current-author',`--history-ref=${pushRef}`]:['--no-history','--check-current-author','--no-gitleaks'])]);
 run(process.execPath,['scripts/audit-ci-workflow.mjs','--staged']);
 if(!pushRef&&selected.length){
  // Do not echo findings or paths. Distinguish detection from scanner failure.
  const r=spawnSync('gitleaks',['dir',tmp,'--redact','--no-banner','--exit-code','42'],{stdio:'ignore'});
  if(r.status===42)throw Error('Gitleaksで秘密情報を検出しました（値・パス非表示）。ステージ内容を確認してください。');
  if(r.status!==0)throw Error('Gitleaksの検査処理が失敗しました（検出とは別）。環境を修正して Git操作を再実行してください。');
 }
 if(git(['write-tree']).toString().trim()!==tree)throw Error('監査中にステージが変更されました。Git操作を再実行してください。');
 if(!pushRef)try{writeFileSync(stamp,`${tree} ${fingerprint}\n`,{mode:0o600});}catch{/* Next commit safely falls back to a full scan. */}
 console.log(`[Payroll] ${operation}: PASS (${full?'全体':'変更分'}、${selected.length}/${entries.length}ファイル、${((Date.now()-started)/1000).toFixed(2)}秒)`);
}catch(e){console.error(`[Payroll] ${operation}: NG: `+(e.status!==undefined?'Gitオブジェクトの取得に失敗しました。':e.code?'監査環境の読み書きに失敗しました（パス非表示）。':e.message));process.exitCode=1;}
finally{if(tmp)rmSync(tmp,{recursive:true,force:true});}
