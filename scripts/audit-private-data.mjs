/** Supplemental privacy audit. Never print detected secrets, names or email addresses. */
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,readFileSync,mkdtempSync,rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {scanGitHistoryTerms} from './audit-git-history-terms.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const flags=new Set(process.argv.slice(2));
const staged=flags.has('--staged'),working=flags.has('--working');
const snapshot=[...flags].find(a=>a.startsWith('--staged-snapshot='))?.slice('--staged-snapshot='.length);
const changesOnly=flags.has('--staged-changes');
const historyRef=[...flags].find(a=>a.startsWith('--history-ref='))?.slice('--history-ref='.length);
if(historyRef&&!/^[a-f0-9]{40}$/.test(historyRef))throw Error('invalid history ref');
const historyRefs=historyRef?[historyRef]:['--all'];
if((snapshot||changesOnly)&&!staged)throw Error('staged mode required');
if(staged&&working)throw new Error('ステージ済みと作業ファイルは同時指定できません。');
const git=a=>execFileSync('git',a,{cwd:root,encoding:'utf8',maxBuffer:20*1024*1024});
const splitZ=s=>s.split('\0').filter(Boolean);
const privateFile=process.env.PAYROLL_PRIVATE_TERMS_FILE||path.join(os.homedir(),'.config/payroll/private-terms.txt');
// The main-only audit environment supplies a secret; local hooks use a file outside Git.
// Never log dictionary entries. A missing dictionary fails closed when required.
const encoded=process.env.PAYROLL_PRIVATE_TERMS_B64;
let dictionary='';
let dictionaryError='';
if(encoded!==undefined){
  if(!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length%4!==0){
    dictionaryError='個別禁止語句のCI Secretが空、またはBase64形式ではありません。';
  }else{
    const decoded=Buffer.from(encoded,'base64');
    if(decoded.toString('base64')!==encoded)dictionaryError='個別禁止語句のBase64を検証できません。';
    else dictionary=decoded.toString('utf8');
  }
}else if(existsSync(privateFile))dictionary=readFileSync(privateFile,'utf8');
const privateTerms=dictionary.split(/\r?\n/).map(s=>s.trim()).filter(s=>s.length>=3&&!s.startsWith('#'));
const problems=[],notices=[];
if(dictionaryError)problems.push(dictionaryError);
if(flags.has('--require-private-terms')&&!privateTerms.length)problems.push('個別禁止語句が未設定です。~/.config/payroll/private-terms.txt またはCI Secret PAYROLL_PRIVATE_TERMS_B64 を登録してください。');
const patterns=[
 ['口座番号らしい記載',/(?:口座(?:番号)?|振込先(?:口座)?|bank\s*account)\s*[：:=]\s*["']?\s*\d[\d\s-]{5,}\d/iu],
 ['従業員番号らしい記載',/(?:社員番号|従業員番号|employee\s*id)\s*[：:=]\s*["']?\s*[A-Z0-9-]{5,}/iu],
 ['金融機関番号らしい記載',/(?:銀行コード|支店コード|金融機関コード)\s*[：:=]\s*["']?\s*\d{3,4}/u],
];
let files=staged?(snapshot&&!changesOnly?splitZ(git(['ls-files','-z'])):splitZ(git(['diff','--cached','--name-only','--no-renames','--diff-filter=ACMT','-z']))):working?[...new Set([...splitZ(git(['diff','--name-only','--diff-filter=ACMR','-z'])),...splitZ(git(['ls-files','--others','--exclude-standard','-z']))])]:splitZ(git(['ls-files','-z']));
let scanned=0;
for(const f of files){
 const privatePath=privateTerms.some(term=>f.toLocaleLowerCase('ja').includes(term.toLocaleLowerCase('ja')));
 if(privatePath)problems.push('公開予定パスに個別禁止語句が存在（値・パス非表示）');
 if((!/\.(?:ts|tsx|mjs|cjs|js|json|webmanifest|md|html|css|yml|yaml|xml|txt|sh|py)$/i.test(f)&&!['.gitignore','.gitleaksignore','.githooks/pre-commit','.githooks/pre-push'].includes(f))||f.startsWith('public/vendor/'))continue;
 let body;try{body=staged?(snapshot?readFileSync(path.join(snapshot,f),'utf8'):git(['show',`:${f}`])):readFileSync(path.join(root,f),'utf8');}catch{problems.push('ファイルの取得不可（パス非表示）');continue;}
 scanned++;
 for(const [label,re] of patterns)if(re.test(body))problems.push(`${label}（値・パス非表示）`);
 if(privateTerms.some(term=>body.toLocaleLowerCase('ja').includes(term.toLocaleLowerCase('ja'))))problems.push('個別登録した非公開語句に一致（値・パス非表示）');
}
const isPublicAuthor=(name,email)=>{
 const handle=/^[a-z0-9][a-z0-9_.-]{1,39}$/i;
 // Construct the address separator at runtime so the public-email scanner does not
 // mistake its own allowlist regex for a user's private email address.
 const noreply=new RegExp(String.raw`^(?:\d+\+)?[a-z0-9_.-]+`+String.fromCharCode(64)+String.raw`users\.noreply\.github\.com$`,'i');
 return (noreply.test(email)&&handle.test(name))||(name==='GitHub'&&email===['noreply','github.com'].join('@'))||(name==='github-actions[bot]'&&noreply.test(email));
};
if(!flags.has('--no-history')){
 // Root author metadata was knowingly published before the privacy gate existed.
 // This exact root commit alone is grandfathered for author/committer *metadata*;
 // its historical file blobs are still scanned with the private dictionary.
 const reviewedRoot='14a8305d7982aea36b4f89215a0db95ebcb62adf';
 const rootCommits=new Set(git(['rev-list','--max-parents=0',...historyRefs]).trim().split('\n'));
 const flagged=new Set();
 for(const row of git(['log',...historyRefs,'--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00']).split('\n')){
  const [hash,an,ae,cn,ce]=row.split('\0');if(!/^[a-f0-9]{40}$/.test(hash??''))continue;
  if((!isPublicAuthor(an,ae)||!isPublicAuthor(cn,ce)) && !(hash===reviewedRoot&&rootCommits.has(hash)))flagged.add(hash.slice(0,12));
 }
 for(const sha of flagged)problems.push(`Git履歴の作者情報を要確認：${sha}（氏名・メール非表示）`);
 // A removed file remains reachable from prior commits, so check its content.
 // No blanket exception is made for the known root commit's file contents.
 {
  try{
    const result=scanGitHistoryTerms(root,privateTerms,historyRef?[historyRef]:undefined);
    console.log(`[Git履歴の禁止語句監査] テキストblob ${result.scanned}件、パス ${result.paths}件、コミット ${result.commits}件を検査しました。`);
    problems.push(...result.findings);
  }catch(error){
    problems.push('Git履歴の過去ファイルを検査できませんでした（fail closed）。');
  }
 }
}
if(!flags.has('--skip-current-author')&&(!flags.has('--no-history')||flags.has('--check-current-author'))){
 for(const key of ['GIT_AUTHOR_IDENT','GIT_COMMITTER_IDENT']){
  const match=/^(.*?) <(.*?)> \d+ [+-]\d{4}$/.exec(git(['var',key]).trim());
  if(!match||!isPublicAuthor(match[1],match[2]))problems.push('次回コミットの作者・committer情報が公開用ハンドル名＋GitHub noreply形式ではありません（値は非表示）');
 }
}
if(!flags.has('--no-gitleaks')){
 const probe=spawnSync('gitleaks',['version'],{stdio:'ignore'});
 if(probe.error?.code==='ENOENT'){
  const msg='Gitleaks未導入。brew install gitleaks 後に再実行してください。';
  (flags.has('--strict-gitleaks')?problems:notices).push(msg);
 }else if(probe.status!==0)problems.push('Gitleaksの起動に失敗しました。');
 else{
  const temp=mkdtempSync(path.join(os.tmpdir(),'payroll-audit-'));
  try{const r=spawnSync('gitleaks',['git',root,`--log-opts=${historyRef||'--all'}`,'--redact','--no-banner','--exit-code','42','--report-format','json','--report-path',path.join(temp,'report.json')],{cwd:root,stdio:'ignore'});
   if(r.status===42)problems.push('Gitleaksで秘密情報を検出しました（値非表示）。');
   else if(r.status!==0)problems.push('Gitleaksの検査処理が失敗しました（検出とは別）。');
  }finally{rmSync(temp,{recursive:true,force:true});}
 }
}
console.log(`[追加プライバシー監査] ${scanned}ソースファイルを検査しました。`);
for(const note of notices)console.warn('未実施: '+note);
for(const p of problems.slice(0,40))console.error('要確認: '+p);
if(problems.length>40)console.error(`ほか${problems.length-40}件（非表示）`);
if(problems.length){console.error(`NG: ${problems.length}件。Git履歴は変更していません。`);process.exitCode=1;}
else console.log('OK: 実施した項目はPASS（未導入の外部検査は別扱い）');
