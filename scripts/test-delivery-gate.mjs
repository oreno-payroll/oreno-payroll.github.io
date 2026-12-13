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
for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_PREFIX'])delete env[key];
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
 const failure=run('bash',['scripts/create-patch.sh',out],root,{FIXTURE_FAIL:'full'});
 assert.notEqual(failure.status,0,'full verification must fail');assert.match(failure.stderr,/\[停止\]/);
 assert.equal(existsSync(out),false,'no final ZIP after verification failure');sameSource();
 assert.deepEqual(modes(),['full']);
 ok('bash',['scripts/create-patch.sh',out]);assert.equal(existsSync(out),true);sameSource();
 assert.deepEqual(modes(),['full','full'],'one full verification per creation attempt');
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
 for(let i=0;i<2;i++){
  const result=apply('--local-build',tree);assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  assert.equal(ok('git',['write-tree'],receiver),tree);
  assert.equal(readFileSync(path.join(receiver,'new.txt'),'utf8'),'new\n');
 }
 assert.deepEqual(modes(),['full','full','--local-build','--local-build']);
 const localFailure=run('bash',['-c','set -euo pipefail; unzip -p "$1" apply-payroll-patch.sh | bash -s -- "$@"','bash',out,receiver,'--local-build',tree],root,{FIXTURE_FAIL:'--local-build'});
 assert.notEqual(localFailure.status,0);assert.equal(ok('git',['write-tree'],receiver),tree);
 assert.equal(apply().status,0,'standalone application defaults to full gate');
 assert.deepEqual(modes(),['full','full','--local-build','--local-build','--local-build','full']);
 git('worktree','remove','--force',receiver);sameSource();
 console.log('PASS: synthetic delivery gate stops on full verification failure, publishes after one full gate, protects the original source and existing ZIP, rejects unrelated edits, and rehearses exact ZIP reapplication');
}finally{rmSync(tmp,{recursive:true,force:true});}
