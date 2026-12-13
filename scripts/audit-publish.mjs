/**
 * GitHub Pages公開前のフェイルクローズ検査。
 * 対象はGit管理対象ファイル（CIではコミットに含まれる内容）。
 * 個人情報や秘密情報の完全な検出器ではないため、人間による確認も必要。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { findSensitiveContent } from './audit-rules.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root })
  .toString('utf8').split('\0').filter(Boolean);
const required = [
  'public/favicon.ico',
  'public/favicon.svg',
  'public/apple-touch-icon.png',
  'public/icon-192.png',
  'public/icon-512.png',
  'public/manifest.webmanifest',
  'public/view/index.html',
  'public/view/pdf-sw.js',
  'public/payroll-cloud-session.js',
  'public/auth/redirect.html',
  'public/frame-guard.js',
  'scripts/msal-entry.mjs',
  'scripts/msal-redirect-bridge.mjs',
  'scripts/audit-msal.mjs',
  'src/view.ts',
  'src/export/sidePdfs.ts',
  'scripts/audit-publish.mjs',
  'scripts/test-audit-fixes.mjs',
  'scripts/audit-ci-workflow.mjs',
  'scripts/audit-pr-target.mjs',
  'scripts/audit-dist.mjs',
  'scripts/audit-private-artifact.py',
  'scripts/install-git-hooks.sh',
  '.githooks/pre-commit',
  '.githooks/pre-push',
];
const allowed = (file) => [
  '.gitignore', '.gitleaksignore', 'README.md', 'CHANGELOG.md', 'AGENTS.md', 'package.json', 'package-lock.json', 'tsconfig.json',
  '.github/workflows/deploy.yml', '.githooks/pre-commit', '.githooks/pre-push',
].includes(file)
  || /^src\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.tsx?$/.test(file)
  || /^public\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:html|css)$/.test(file)
  || file === 'public/release-notes.json'
  || file === 'public/favicon.svg'
  || file === 'public/favicon.ico'
  || file === 'public/apple-touch-icon.png'
  || file === 'public/icon-192.png'
  || file === 'public/icon-512.png'
  || file === 'public/manifest.webmanifest'
  || file === 'public/view/pdf-sw.js'
  || file === 'public/payroll-cloud-session.js'
  || file === 'public/frame-guard.js'
  || file === 'scripts/audit-private-artifact.py'
  || /^scripts\/[a-zA-Z0-9_-]+\.(?:mjs|js|cjs|sh)$/.test(file);
const problems = [];
// Do not print untrusted paths from the local commit gate.
const reportProblem=s=>{
 if(!snapshot)return s;
 // All messages are constructed locally; only retain the fixed category,
 // never the path (which may itself contain private data).
 const end=s.indexOf(': ');
 return (end<0?s:s.slice(0,end))+'（パス非表示）';
};
const indexEntries = execFileSync('git',['ls-files','--stage','-z'],{cwd:root})
  .toString('utf8').split('\0').filter(Boolean);
for (const row of indexEntries) {
  const match=/^(\d{6}) [a-f0-9]{40,64} (\d)\t(.+)$/.exec(row);
  if(!match){problems.push('Gitインデックスの形式が不正です');continue;}
  const [,mode,stage,file]=match;
  if(stage!=='0'||!['100644','100755'].includes(mode))
    problems.push(`Gitへ特殊ファイル・未解決マージを追加できません: ${file}`);
  if(mode==='100755' && !(/^\.githooks\/(?:pre-commit|pre-push)$/.test(file)||/^scripts\/[^/]+\.sh$/.test(file)))
    problems.push(`実行可能なファイルが許可リスト外です: ${file}`);
}
const staged = process.argv.includes('--staged');
const snapshot=process.argv.find(a=>a.startsWith('--staged-snapshot='))?.slice('--staged-snapshot='.length);
const changesOnly=process.argv.includes('--staged-changes');
if((snapshot||changesOnly)&&!staged)throw Error('staged mode required');
const selected=changesOnly?new Set(execFileSync('git',['diff','--cached','--name-only','--no-renames','-z'],{cwd:root}).toString('utf8').split('\0').filter(Boolean)):null;
const stagedBytes=file=>snapshot?readFileSync(path.join(snapshot,file)):execFileSync('git',['show',`:${file}`],{cwd:root,maxBuffer:32*1024*1024});
// Unstaged deletions still exist in the index. Audit that content until the
// deletion is staged; required assets must remain present in the worktree.
const deleted = new Set(staged ? [] : execFileSync('git', ['diff','--name-only','--diff-filter=D','-z'], {cwd:root})
  .toString('utf8').split('\0').filter(Boolean));
// パッチ適用時限定。未追跡の指定アセットも内容・ハッシュを検査する。
// 通常実行および--stagedではGit登録を必須とする。CIの審査は緩めない。
const installCheck = process.argv.includes('--install-check');
if (staged && installCheck) problems.push('--staged と --install-check は併用できません');
const installAssets=['public/frame-guard.js','public/auth/redirect.html','public/payroll-cloud-session.js','public/favicon.ico','public/apple-touch-icon.png'];
const untrackedVendor = [];
for (const file of required) {
  if (tracked.includes(file)) continue;
  if (!installCheck || !installAssets.includes(file)) {
    problems.push(`必要なファイルがGit未追跡です: ${file}`);
    continue;
  }
  if (!existsSync(path.join(root, file))) {
    problems.push(`必要な導入用ソースがありません: ${file}`);
    continue;
  }
  try {
    // ignore指定されたvendorは次のGitコミットに含められないため失敗させる。
    execFileSync('git', ['check-ignore', '-q', '--', file], { cwd: root, stdio: 'pipe' });
    problems.push(`必要な導入用ソースが.gitignoreで除外されています: ${file}`);
  } catch (error) {
    if (error.status !== 1) problems.push(`Git除外状態を検査できません: ${file}`);
  }
  untrackedVendor.push(file);
}
const reviewedIcons = new Map([
  ['public/favicon.svg', 'f0f4f64f7420b3dd799bc26770c95254693beb390551b680afc1c8d12fda1c90'],
  ['public/favicon.ico', 'a0e7f11ecd05f2f7315bfd65b6db3d795c8022be2045c923dea2d138db380d01'],
  ['public/apple-touch-icon.png', 'd57d00544d1bd4d813b97262ddeaf77aaa8d4337522e5ac149f3572b724ef895'],
  ['public/icon-192.png', '13aa3678c9398ccd94629e987a5f690c5249b753b05cb42ad87b074220fa2784'],
  ['public/icon-512.png', '7d8b7946e49e00270a215d8d9de808dcd184350c95865bb5e0447f3c0247fb5b'],
]);
for (const file of [...tracked, ...untrackedVendor]) {
  if (!allowed(file)) {
    problems.push(`Git公開対象に想定外のファイルがあります: ${file}`);
    continue;
  }
  if(selected&&!selected.has(file))continue;
  // Review approved icon binaries by their exact SHA-256. No generic PNG/ICO allowlist.
  if (reviewedIcons.has(file)) {
    const expected = reviewedIcons.get(file);
    try {
      const bytes = staged
        ? stagedBytes(file)
        : readFileSync(path.join(root, file));
      if (createHash('sha256').update(bytes).digest('hex') !== expected)
        problems.push(`アプリアイコンが監査済みの内容と一致しません: ${file}`);
    } catch { problems.push(`アプリアイコンを読み取れません: ${file}`); }
    if(file!=='public/favicon.svg')continue;
  }
  // 通常は作業ディレクトリを検査。--stagedならコミット予定のGit indexを検査。
  let contents;
  try {
    contents = staged || (deleted.has(file) && !required.includes(file))
      ? stagedBytes(file).toString('utf8')
      : readFileSync(path.join(root, file), 'utf8');
  } catch {
    problems.push(`追跡対象を読み取れません: ${file}`);
    continue;
  }
  for (const label of findSensitiveContent(contents)) {
    problems.push(`公開前の手動確認が必要（${label}）: ${file}`);
  }
}
if (problems.length) {
  console.error('[公開前監査] 検査不合格:\n' + problems.map(s => `  - ${reportProblem(s)}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`[公開前監査] OK: Git管理${tracked.length}ファイル${changesOnly?`（変更内容 ${selected.size}件）`:""}${installCheck ? `・適用前vendor ${untrackedVendor.length}件` : ''}。必要なPDF閲覧・認証ブリッジソースが揃い、禁止ファイル・主要な秘密情報パターンは検出されませんでした。`);
}

// Additional deep audit, opt-in so legacy Git author findings are not silently suppressed.
if (process.argv.includes('--privacy')) {
  const {spawnSync}=await import('node:child_process');
  const scan=spawnSync(process.execPath,['scripts/audit-private-data.mjs',...(staged?['--staged']:['--working']),'--strict-gitleaks'],{cwd:root,stdio:'inherit'});
  if(scan.status!==0)process.exitCode=1;
}
