/** Exercise ZIP orchestration in a synthetic repository. The fixture verifier
 * intentionally returns controlled statuses; this never replaces Payroll's
 * real build, audits or E2E, and no fixture archive is published. */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, existsSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp=mkdtempSync(path.join(os.tmpdir(),'payroll-delivery-test-'));
const root=path.join(tmp,'repo'),bin=path.join(tmp,'bin'),out=path.join(tmp,'fixture.zip');
const env={...process.env,PATH:bin+path.delimiter+process.env.PATH};
for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_PREFIX','PAYROLL_DELIVERY_TEMP'])delete env[key];
const run=(cmd,args,cwd=root,extra={})=>{
 const r=spawnSync(cmd,args,{cwd,env:{...env,...extra},encoding:'utf8',timeout:60000});
 if(r.error)throw r.error;
 return r;
};
const ok=(cmd,args,cwd=root,extra={})=>{
 const r=run(cmd,args,cwd,extra);
 assert.equal(r.status,0,`${cmd} failed:\n${r.stdout}\n${r.stderr}`);return r.stdout.trim();
};
const git=(...args)=>ok('git',args);
try{
 mkdirSync(root);mkdirSync(bin);mkdirSync(path.join(root,'scripts'));
 // The generator checks that Gitleaks exists. The synthetic verifier below
 // does not run or claim any real audit; it exercises only the gate mechanics.
 writeFileSync(path.join(bin,'gitleaks'),'#!/bin/sh\nexit 99\n',{mode:0o755});
 for(const f of ['create-patch.sh','apply-delivery-patch.sh'])copyFileSync(new URL(f,import.meta.url),path.join(root,'scripts',f));
 const log=path.join(tmp,'verification.log');
 writeFileSync(path.join(root,'scripts/verify-delivery.sh'),`#!/bin/bash\nset -eu\nprintf '%s\\n' "\${1:-full}" >> "\${FIXTURE_LOG:?}"\nif [[ "\${FIXTURE_FAIL:-}" == "\${1:-full}" ]]; then exit 23; fi\n`);
 env.FIXTURE_LOG=log;
 const modes=()=>readFileSync(log,'utf8').trim().split('\n');
 writeFileSync(path.join(root,'sample.txt'),'before\n');
 git('init','-q','--template=');git('config','core.hooksPath',path.join(tmp,'empty-fixture-hooks'));git('config','commit.gpgsign','false');git('config','user.name','synthetic');git('config','user.email','synthetic'+String.fromCharCode(64)+'users.noreply.github.com');git('add','.');git('commit','-qm','fixture');
 const base=git('rev-parse','HEAD');
 writeFileSync(path.join(root,'sample.txt'),'after\n');
 writeFileSync(path.join(root,'new.txt'),'new\n');
 git('add','sample.txt','new.txt');
 const tree=git('write-tree');
 const sameSource=()=>{
  assert.equal(git('rev-parse','HEAD'),base);assert.equal(git('write-tree'),tree);
  assert.equal(readFileSync(path.join(root,'sample.txt'),'utf8'),'after\n');
  assert.equal(git('worktree','list','--porcelain').split('\n').filter(x=>x.startsWith('worktree ')).length,1);
 };
 const failure=run('bash',['scripts/create-patch.sh',out],root,{FIXTURE_FAIL:'--full'});
 assert.notEqual(failure.status,0,'full verification must fail');assert.match(failure.stderr,/\[停止\]/);
 assert.equal(existsSync(out),false,'no final ZIP after verification failure');sameSource();
 assert.deepEqual(modes(),['--full']);
 ok('bash',['scripts/create-patch.sh',out]);assert.equal(existsSync(out),true);sameSource();
 assert.deepEqual(modes(),['--full','--full'],'one full verification per creation attempt');
 const original=readFileSync(out);
 assert.notEqual(run('bash',['scripts/create-patch.sh',out]).status,0);
 assert.deepEqual(readFileSync(out),original,'existing archive must not be overwritten');
 const receiver=path.join(tmp,'receiver');git('worktree','add','--detach',receiver,base);
 const apply=(...args)=>run('bash',['-c','set -euo pipefail; unzip -p "$1" apply-payroll-patch.sh | bash -s -- "$@"','bash',out,receiver,...args]);
 writeFileSync(path.join(receiver,'sample.txt'),'unrelated\n');
 assert.notEqual(apply().status,0);assert.equal(readFileSync(path.join(receiver,'sample.txt'),'utf8'),'unrelated\n');
 ok('git',['restore','sample.txt'],receiver);
 assert.notEqual(apply('--local-build', '0'.repeat(40)).status,0,'wrong verified tree is rejected');
 assert.equal(ok('git',['write-tree'],receiver),ok('git',['rev-parse','HEAD^{tree}'],receiver));
 writeFileSync(path.join(receiver,'new.txt'),'private fixture collision\n');
 assert.notEqual(apply().status,0,'untracked patch target is not overwritten');
 assert.equal(readFileSync(path.join(receiver,'new.txt'),'utf8'),'private fixture collision\n');
 rmSync(path.join(receiver,'new.txt'));
 writeFileSync(path.join(receiver,'unrelated.txt'),'untracked fixture outside build inputs\n');
 for(let i=0;i<2;i++){
  const result=apply();assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  assert.equal(ok('git',['write-tree'],receiver),tree);
  assert.equal(readFileSync(path.join(receiver,'new.txt'),'utf8'),'new\n');
 }
 assert.equal(readFileSync(path.join(receiver,'unrelated.txt'),'utf8'),'untracked fixture outside build inputs\n');
 rmSync(path.join(receiver,'unrelated.txt'));
 assert.deepEqual(modes(),['--full','--full','--local-build','--local-build']);
 const localFailure=run('bash',['-c','set -euo pipefail; unzip -p "$1" apply-payroll-patch.sh | bash -s -- "$@"','bash',out,receiver,'--local-build',tree],root,{FIXTURE_FAIL:'--local-build'});
 assert.notEqual(localFailure.status,0);assert.equal(ok('git',['write-tree'],receiver),tree);
 assert.match(localFailure.stderr,/bash scripts\/verify-delivery\.sh --local-build/);
 // Resume directly without extracting or applying the ZIP again.
 ok('bash',['scripts/verify-delivery.sh','--local-build'],receiver);
 assert.equal(ok('git',['write-tree'],receiver),tree);
 assert.equal(apply().status,0,'standalone application defaults to local build');
 assert.deepEqual(modes(),['--full','--full','--local-build','--local-build','--local-build','--local-build','--local-build']);
 assert.equal(apply('--full').status,0,'explicit full mode remains available');
 assert.deepEqual(modes(),['--full','--full','--local-build','--local-build','--local-build','--local-build','--local-build','--full']);
 git('worktree','remove','--force',receiver);sameSource();
 // Exercise the actual local verifier with an offline npm fixture, no Gitleaks,
 // browser installation or full test commands. Real Payroll builds are separate.
 const local=path.join(tmp,'local-verifier');mkdirSync(local);mkdirSync(path.join(local,'scripts'));mkdirSync(path.join(local,'dep'));
 writeFileSync(path.join(local,'dep/package.json'),JSON.stringify({name:'fixture-dep',version:'1.0.0'}));
 writeFileSync(path.join(local,'package.json'),JSON.stringify({name:'fixture-local',version:'1.0.0',private:true,scripts:{build:'node -e "console.log(123)"'},dependencies:{'fixture-dep':'file:dep'}}));
 writeFileSync(path.join(local,'.gitignore'),'/node_modules/\n');
 copyFileSync(new URL('verify-delivery.sh',import.meta.url),path.join(local,'scripts/verify-delivery.sh'));
 for(const name of ['audit-msal.mjs','audit-dist.mjs'])writeFileSync(path.join(local,'scripts',name),'// synthetic verifier only\n');
 ok('npm',['install','--package-lock-only','--ignore-scripts','--offline','--no-audit'],local);
 ok('git',['init','-q','--template='],local);ok('git',['add','.'],local);
 const verifyLocal=()=>ok('bash',['scripts/verify-delivery.sh','--local-build'],local,{npm_config_offline:'true'});
 const first=verifyLocal();assert.match(first,/依存関係の準備/);
 const second=verifyLocal();assert.match(second,/既存の依存関係を再利用/);assert.doesNotMatch(second,/依存関係の準備/);
 for(const version of ['1.0.1','1.0.2']){
  for(const file of ['package.json','package-lock.json']){
   const filename=path.join(local,file),json=JSON.parse(readFileSync(filename,'utf8'));json.version=version;
   if(json.packages)json.packages[''].version=version;
   writeFileSync(filename,JSON.stringify(json,null,2));
  }
  ok('git',['add','package.json','package-lock.json'],local);
  const changed=verifyLocal();assert.match(changed,/既存の依存関係を再利用/);assert.doesNotMatch(changed,/依存関係の準備/,'release number alone must not reinstall');
 }
 const depLock=path.join(local,'package-lock.json'),modified=JSON.parse(readFileSync(depLock,'utf8'));
 // An actual dependency graph change cannot reuse the old install stamp.
 modified.packages.dep.version='1.0.1';writeFileSync(depLock,JSON.stringify(modified));
 ok('git',['add','package-lock.json'],local);
 assert.match(verifyLocal(),/依存関係の準備/,'dependency version change invalidates stamp');
 rmSync(path.join(local,'node_modules/fixture-dep'),{force:true});
 assert.match(verifyLocal(),/依存関係の準備/,'missing installed package triggers reinstall');

 console.log('PASS: synthetic delivery gate stops on full verification failure, publishes after one full gate, protects the original source and existing ZIP, rejects unrelated edits, and rehearses exact ZIP reapplication');
}finally{rmSync(tmp,{recursive:true,force:true});}
