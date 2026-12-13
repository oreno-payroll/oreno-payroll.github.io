/** 架空の値から生成したPII検出器の回帰テスト。実際のアドレス/電話番号はソースに埋め込まない。 */
import assert from 'node:assert/strict';
import { findSensitiveContent } from './audit-rules.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const email = ['test', 'example.invalid'].join(String.fromCharCode(64));
const mobile = ['090', '1234', '5678'].join('-');
const fixed = ['06', '1234', '5678'].join('-');
const phone = ['080', '1111', '2222'].join('');
const secret = ['client_secret', '"' + 'q'.repeat(26) + '"'].join(' = ');
const key = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
const includes = (source, label) => assert.ok(findSensitiveContent(source).includes(label), label);
includes(email, 'メールアドレス');
for (const value of [mobile, fixed, phone]) includes(value, '日本の電話番号らしい数列');
includes(secret, 'ハードコードされた認証情報');
includes(key, '秘密鍵');
// 全ページでJavaScriptの動的評価を禁止。PDF.js向けのWebAssemblyのみ別途許可。
for (const relative of ['public/index.html', 'public/upload/index.html', 'public/backup/index.html', 'public/edit/index.html', 'public/view/index.html', 'public/year-end-assist/index.html']) {
  const html = fs.readFileSync(path.join(root, relative), 'utf8');
  assert.match(html, /script-src 'self'/);
  assert.doesNotMatch(html, /(?<![\w-])'unsafe-eval'/, 'JavaScript unsafe-eval must be disabled');
}
for (const harmless of ['2026-11-15', 'v1.1.0', 'PAYROLL=2026', '1234567890']) {
  assert.deepEqual(findSensitiveContent(harmless), [], `架空データ誤検出: ${harmless}`);
}

// Favicon is intentionally present on every page, with no external image hosting.
for (const [relative, prefix] of [
  ['public/index.html', './'],
  ['public/upload/index.html', './'],
  ['public/backup/index.html', './'],
  ['public/edit/index.html', './'],
  ['public/view/index.html', '../'],
]) {
  const html = fs.readFileSync(path.join(root, relative), 'utf8');
  assert.ok(html.includes(`rel="icon" type="image/x-icon" href="${prefix}favicon.ico"`), relative);
  assert.ok(html.includes(`rel="icon" type="image/svg+xml" href="${prefix}favicon.svg"`), relative);
  assert.ok(html.includes(`rel="apple-touch-icon" sizes="180x180" href="${prefix}apple-touch-icon.png"`), relative);
}
const favicon = fs.readFileSync(path.join(root, 'public/favicon.ico'));
assert.equal(favicon.readUInt16LE(0), 0, 'ICO header reserved field');
assert.equal(favicon.readUInt16LE(2), 1, 'ICO image type');
assert.ok(favicon.readUInt16LE(4) >= 3, 'multi-resolution favicon');
const touch = fs.readFileSync(path.join(root, 'public/apple-touch-icon.png'));
assert.equal(touch.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG header');
assert.equal(touch.readUInt32BE(16), 180, 'touch width');
assert.equal(touch.readUInt32BE(20), 180, 'touch height');

// The icon must have genuine transparent pixels, not an opaque square.
const {inflateSync} = await import('node:zlib');
const pngFirstAlpha = png => {
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png[25],6,'RGBA PNG required');
  const blocks=[];let at=8;
  while(at<png.length){
    const length=png.readUInt32BE(at),kind=png.toString('ascii',at+4,at+8);
    if(kind==='IDAT')blocks.push(png.subarray(at+8,at+8+length));
    at+=length+12;if(kind==='IEND')break;
  }
  assert.ok(blocks.length>0,'PNG contains IDAT');
  return inflateSync(Buffer.concat(blocks))[4];
};
assert.equal(pngFirstAlpha(touch),0,'Apple icon has a transparent corner');
const firstEntry=6;
const icoLength=favicon.readUInt32LE(firstEntry+8),icoOffset=favicon.readUInt32LE(firstEntry+12);
assert.equal(pngFirstAlpha(favicon.subarray(icoOffset,icoOffset+icoLength)),0,'ICO has a transparent corner');

// PWA metadata must be the same from all application pages, without an auth
// redirect manifest. The static shell worker is generated, not copied from public/. Icons are real PNG assets.
const manifest=JSON.parse(fs.readFileSync(path.join(root,'public/manifest.webmanifest'),'utf8'));
assert.deepEqual([manifest.id,manifest.start_url,manifest.scope,manifest.display,manifest.name,manifest.short_name,manifest.lang],['./','./','./','standalone','Payroll','Payroll','ja']);
assert.equal(manifest.theme_color,'#f5f7fb');
assert.deepEqual(manifest.icons.map(x=>[x.src,x.sizes,x.type,x.purpose]),[192,512].map(n=>[`./icon-${n}.png`,`${n}x${n}`,'image/png','any']));
for(const base of ['https://example.invalid/','https://example.invalid/payroll/']){
 const url=new URL('manifest.webmanifest',base);
 for(const key of ['id','start_url','scope'])assert.equal(new URL(manifest[key],url).href,base);
 for(const file of ['index.html','upload/index.html','edit/index.html','backup/index.html','view/index.html','year-end-assist/index.html']){
  const html=fs.readFileSync(path.join(root,'public',file),'utf8');
  if(file!=='view/index.html'){
   const logos=[...html.matchAll(/<img class="brand__icon" src="([^"]+)" width="32" height="32" alt="">/g)];
   assert.equal(logos.length,1,file);
   assert.equal(new URL(logos[0][1],new URL('index.html',base)).href,new URL('favicon.svg',base).href,file);
   assert.doesNotMatch(html,/#icon-ledger|id="icon-ledger"/,file);
  }
  const links=[...html.matchAll(/<link rel="manifest" href="([^"]+)"/g)];
  assert.equal(links.length,1,file);
  assert.equal(new URL(links[0][1],new URL(file==='view/index.html'?file:'index.html',base)).href,url.href,file);
 }
}
assert.doesNotMatch(fs.readFileSync(path.join(root,'public/auth/redirect.html'),'utf8'),/rel="manifest"/);
for(const n of [192,512]){
 const png=fs.readFileSync(path.join(root,`public/icon-${n}.png`));
 assert.equal(png.readUInt32BE(16),n);assert.equal(png.readUInt32BE(20),n);
 assert.equal(pngFirstAlpha(png),0);
}
const workers=fs.readdirSync(path.join(root,'public'),{recursive:true}).filter(x=>/(?:^|\/)(?:[^/]*-)?sw\.js$|service-worker\.js$/.test(x));
assert.deepEqual(workers,['view/pdf-sw.js']);

// Simulate complete minimal tracked checkout and modified staged content.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'payroll-audit-test-'));
try {
 const required=[
  'scripts/audit-publish.mjs','scripts/audit-rules.mjs','scripts/test-audit-fixes.mjs',
  'scripts/audit-staged.mjs','scripts/audit-private-data.mjs','scripts/audit-git-history-terms.mjs',
  'scripts/playwright-config.mjs','package.json','.github/workflows/deploy.yml',
  'scripts/audit-ci-workflow.mjs','scripts/audit-pr-target.mjs','scripts/audit-dist.mjs','scripts/audit-private-artifact.py','scripts/install-git-hooks.sh',
  '.githooks/pre-commit','.githooks/pre-push',
  'scripts/msal-entry.mjs','scripts/msal-redirect-bridge.mjs','scripts/audit-msal.mjs',
  'public/auth/redirect.html','public/frame-guard.js',
  'public/view/index.html','public/view/pdf-sw.js','src/view.ts','src/export/sidePdfs.ts',
  'public/payroll-cloud-session.js','public/favicon.ico','public/favicon.svg','public/apple-touch-icon.png',
  'public/manifest.webmanifest','public/icon-192.png','public/icon-512.png',
 ];
 for(const relative of required){
  fs.mkdirSync(path.dirname(path.join(temp,relative)),{recursive:true});
  fs.copyFileSync(path.join(root,relative),path.join(temp,relative));
 }
 const git=(...args)=>execFileSync('git',args,{cwd:temp,stdio:'pipe'});
 git('init','-q');git('add','--','scripts','public','src','.githooks','.github','package.json');
 const audit=(...args)=>spawnSync(process.execPath,['scripts/audit-publish.mjs',...args],{cwd:temp,encoding:'utf8'});
 assert.equal(audit('--staged').status,0,'all required files must be tracked');
 const icon=path.join(temp,'public/icon-512.png');
 const original=fs.readFileSync(icon);
 fs.appendFileSync(icon,'altered');assert.notEqual(audit().status,0,'modified icon is blocked');
 fs.writeFileSync(icon,original);
 const arbitrary=path.join(temp,'public/arbitrary.png');
 fs.writeFileSync(arbitrary,original);git('add','public/arbitrary.png');
 assert.notEqual(audit('--staged').status,0,'arbitrary PNG must not become approved');
 fs.unlinkSync(arbitrary);git('add','-u');
 const manifestPath=path.join(temp,'public/manifest.webmanifest');
 const originalManifest=fs.readFileSync(manifestPath);
 fs.writeFileSync(manifestPath,JSON.stringify({description:email}));
 assert.notEqual(audit().status,0,'manifest text is scanned');
 fs.writeFileSync(manifestPath,originalManifest);

 // A legitimate source deletion can be audited before staging; an old
 // sensitive index blob is still rejected until the deletion is staged.
 const retired=path.join(temp,'scripts/retired.mjs');
 fs.writeFileSync(retired,'// retired fixture');git('add','scripts/retired.mjs');
 fs.unlinkSync(retired);assert.equal(audit().status,0,'unstaged source deletion audits index blob');
 fs.writeFileSync(retired,`// ${email}`);git('add','scripts/retired.mjs');fs.unlinkSync(retired);
 assert.notEqual(audit().status,0,'deleted sensitive index blob is still scanned');git('add','-u');
 fs.unlinkSync(path.join(temp,'public/frame-guard.js'));
 assert.notEqual(audit().status,0,'unstaged deletion of required asset blocked');
 git('add','-u');
 assert.notEqual(audit('--staged').status,0,'missing frame guard blocked');
 fs.copyFileSync(path.join(root,'public/frame-guard.js'),path.join(temp,'public/frame-guard.js'));
 git('add','-A');
 assert.equal(audit('--staged').status,0,'restored guard accepted');
 const target=path.join(temp,'src/view.ts');
 fs.appendFileSync(target,`\n// ${mobile}\n`);
 assert.notEqual(audit().status,0,'sensitive uncommitted input caught');
 assert.equal(audit('--staged').status,0,'staged content unaffected by unstaged edits');
 git('add','src/view.ts');
 assert.notEqual(audit('--staged').status,0,'sensitive staged data blocked');
 // Exercise the actual hook, with only the external Gitleaks executable mocked.
 fs.copyFileSync(path.join(root,'src/view.ts'),target);git('add','src/view.ts');
 git('config','user.name','Fixture');git('config','user.email',['123+fixture','users.noreply.github.com'].join(String.fromCharCode(64)));
 const bin=path.join(temp,'.git','fixture-bin');fs.mkdirSync(bin);
 fs.writeFileSync(path.join(bin,'gitleaks'),`#!/bin/bash
case "$1" in
version) echo fixture-version;;
dir) find "$2" -type f | wc -l > "$FIXTURE_COUNT"; exit "${'${FIXTURE_SCAN_EXIT:-0}'}";;
*) exit 1;;
esac
`,{mode:0o755});
 const count=path.join(temp,'.git','fixture-count');
 const term='synthetic-staged-private-marker';
 const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,FIXTURE_COUNT:count,PAYROLL_PRIVATE_TERMS_B64:Buffer.from(term).toString('base64')};
 const hook=(overrides={})=>spawnSync('bash',['.githooks/pre-commit'],{cwd:temp,env:{...env,...overrides},encoding:'utf8'});
 const commit=()=>git('-c','core.hooksPath=/dev/null','commit','-qm','synthetic fixture');
 let result=hook();assert.equal(result.status,0,result.stdout+result.stderr);assert.match(result.stdout,/全体/);const fullCount=Number(fs.readFileSync(count,'utf8'));assert.ok(fullCount>5);commit();
 const extra=path.join(temp,'scripts/ordinary.mjs');fs.writeFileSync(extra,'// ordinary fixture');git('add','scripts/ordinary.mjs');
 // Unstaged contents must not affect the staged scan.
 fs.appendFileSync(extra,'\n// '+term);
 result=hook();assert.equal(result.status,0,result.stdout+result.stderr);assert.match(result.stdout,/変更分/);assert.equal(Number(fs.readFileSync(count,'utf8')),1);commit();
 // Dictionary change must re-scan unchanged blobs, not only the next diff.
 fs.appendFileSync(target,'\n// unrelated modification');git('add','src/view.ts');
 result=hook({PAYROLL_PRIVATE_TERMS_B64:Buffer.from('ordinary fixture').toString('base64')});assert.notEqual(result.status,0);assert.ok(!(result.stdout+result.stderr).includes('ordinary fixture'));
 fs.copyFileSync(path.join(root,'src/view.ts'),target);git('add','src/view.ts');
 fs.writeFileSync(extra,'// '+term);git('add','scripts/ordinary.mjs');result=hook();assert.notEqual(result.status,0);assert.ok(!(result.stdout+result.stderr).includes(term));
 fs.writeFileSync(extra,'// safe fixture');git('add','scripts/ordinary.mjs');
 assert.notEqual(hook({GIT_COMMITTER_EMAIL:email}).status,0,'private committer rejected');
 assert.notEqual(hook({FIXTURE_SCAN_EXIT:'42'}).status,0,'Gitleaks detection rejected');
 assert.notEqual(hook({FIXTURE_SCAN_EXIT:'2'}).status,0,'Gitleaks scanner error rejected');
 result=hook();assert.equal(result.status,0,result.stdout+result.stderr);commit();
 fs.appendFileSync(path.join(temp,'scripts/audit-rules.mjs'),'\n// changed rule fixture');git('add','scripts/audit-rules.mjs');
 result=hook();assert.equal(result.status,0,result.stdout+result.stderr);assert.match(result.stdout,/全体/);assert.ok(Number(fs.readFileSync(count,'utf8'))>=fullCount);
 console.log(`PASS: actual staged hook, full scan ${fullCount} blobs, ordinary update 1 blob; dictionary/rule changes, author and scanner failures`);

}finally{fs.rmSync(temp,{recursive:true,force:true});}
console.log('PASS: private-data detector, denylist source guard and staged audit behavior');
