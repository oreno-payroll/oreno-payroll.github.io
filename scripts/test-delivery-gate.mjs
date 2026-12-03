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
 writeFileSync(path.join(root,'scripts/verify-delivery.sh'),`#!/bin/bash\nset -eu\ncase "\${FIXTURE_FAIL:-}" in\n  first|second) if [[ "\$(basename "$PWD")" == "$FIXTURE_FAIL" ]]; then exit 23; fi;;\nesac\n`);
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
 for(const phase of ['first','second']){
  const failure=run('bash',['scripts/create-patch.sh',out],root,{FIXTURE_FAIL:phase});
  assert.notEqual(failure.status,0,`${phase} verification must fail`);assert.match(failure.stderr,/\[停止\]/);
  assert.equal(existsSync(out),false,`no final ZIP after ${phase} failure`);sameSource();
 }
 ok('bash',['scripts/create-patch.sh',out]);assert.equal(existsSync(out),true);sameSource();
 const original=readFileSync(out);
 assert.notEqual(run('bash',['scripts/create-patch.sh',out]).status,0);
 assert.deepEqual(readFileSync(out),original,'existing archive must not be overwritten');
 const receiver=path.join(tmp,'receiver');git('worktree','add','--detach',receiver,base);
 const apply=()=>run('bash',['-c','set -euo pipefail; unzip -p "$1" apply-payroll-patch.sh | bash -s -- "$1" "$2"','bash',out,receiver]);
 writeFileSync(path.join(receiver,'sample.txt'),'unrelated\n');
 assert.notEqual(apply().status,0);assert.equal(readFileSync(path.join(receiver,'sample.txt'),'utf8'),'unrelated\n');
 ok('git',['restore','sample.txt'],receiver);
 for(let i=0;i<2;i++){
  const result=apply();assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  assert.equal(ok('git',['write-tree'],receiver),tree);
  assert.equal(readFileSync(path.join(receiver,'new.txt'),'utf8'),'new\n');
 }
 git('worktree','remove','--force',receiver);sameSource();
 console.log('PASS: synthetic delivery gate stops on either verification failure, publishes only after both, protects the original source and existing ZIP, rejects unrelated edits, and rehearses exact ZIP reapplication');
}finally{rmSync(tmp,{recursive:true,force:true});}
