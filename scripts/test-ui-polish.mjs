/** UI layout regression test: settings, unified back buttons, mobile PDF picker. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const home = source('public/index.html');
const settings = source('public/backup/index.html');
const upload = source('public/upload/index.html');
const shared = source('public/styles/style.css');
const uploadCss = source('public/styles/upload.css');
const uploadTs = source('src/upload.ts');
assert.match(home, /<nav class="site-nav"/);
assert.match(home, /<button class="site-nav__link" type="button" data-payroll-screen="backup">設定<\/button>/);
assert.match(home, /<div class="page-heading">[\s\S]*?<button class="btn btn--primary dashboard-upload" type="button" data-payroll-screen="upload" aria-label="PDFを追加">/);
assert.doesNotMatch(home, /本業と副業の収入を、ひとつの場所で。/);
const dashboardCss = source('public/styles/dashboard.css');

assert.match(dashboardCss, /\.period-switcher__options \{ box-sizing: border-box; height: 44px; padding: 3px; \}/);
assert.match(shared, /--control-height: 44px;/);
assert.match(dashboardCss, /\.period-switcher \.select-field \.select \{ height: var\(--control-height\); min-height: var\(--control-height\); \}/);
assert.match(dashboardCss, /\.period-switcher__caption,[\s\S]*?\.period-switcher \.select-field label \{ display: block; margin: 0; line-height: 14px; \}/);
assert.doesNotMatch(home, /<use href="#icon-backup"/);
for(const page of [settings,upload]) assert.match(page, /<nav class="site-nav"[\s\S]*?<button class="site-nav__link" type="button" data-payroll-screen="main">ホーム<\/button>/);
assert.match(upload, /<div class="upload-heading">[\s\S]*?<button class="btn btn--secondary btn--small" type="button" data-payroll-screen="main">[\s\S]*?ホームへ戻る<\/span><\/button>/);
assert.match(upload, /id="mobile-file-picker"[^>]*type="button"/);
assert.match(upload, /id="file-input"[^>]*multiple hidden/);
assert.match(uploadCss, /@media\(max-width:640px\)[\s\S]*?\.upload-zone-card #drop-zone\{display:none\}/);
assert.match(uploadCss, /\.mobile-file-picker-wrap\{display:flex/);
assert.match(uploadTs, /mobileFilePicker\.addEventListener\("click", \(\) => \{ if \(!fileInput\.disabled\) fileInput\.click\(\); \}\)/);
// Both cloud writes and read-only recovery checks must block new PDF selection.
assert.match(uploadTs, /mobileFilePicker\.disabled = saving \|\| uploadSaveRecoveryChecking;/);
assert.match(uploadTs, /fileInput\.disabled = saving \|\| uploadSaveRecoveryChecking;/);
assert.match(uploadTs, /clearButton\.disabled = saving \|\| uploadSaveRecoveryChecking;/);
assert.match(uploadTs, /saveButton\.disabled = saving \|\| uploadSaveRecoveryRequired \|\| uploadSaveRecoveryChecking \|\|/);
assert.match(uploadTs, /uploadRecoveryRecheck\.disabled = saving \|\| uploadSaveRecoveryChecking \|\| !uploadSaveRecoveryRequired;/);
console.log('PASS: shared settings navigation, matched period controls, home navigation, mobile picker, desktop drop zone');
