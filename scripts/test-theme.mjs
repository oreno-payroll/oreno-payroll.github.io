/** Dark appearance regression checks: no payroll data or network access. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const pages = [
  'public/index.html', 'public/upload/index.html', 'public/edit/index.html',
  'public/backup/index.html', 'public/year-end-assist/index.html', 'public/view/index.html',
];
for (const page of pages) {
  const html = read(page);
  assert.equal((html.match(/data-theme-toggle/g) ?? []).length, page.endsWith("/view/index.html")?0:1, `${page}: expected theme control count`);
  if(page!=='public/view/index.html'){
  assert.match(html, /class="theme-toggle"/, `${page}: icon-only theme control`);
  assert.match(html, /aria-label="ダークモードに切り替える"/, `${page}: accessible label`);
  assert.match(html, /theme-icon--moon/, `${page}: moon icon`);
  assert.match(html, /theme-icon--sun/, `${page}: sun icon`);
  }
  assert.match(html, /<script src="(?:\.\.\/|\.\/)theme\.js"><\/script>/, `${page}: local external script`);
  assert.match(html, /<link rel="stylesheet" href="(?:\.\.\/|\.\/)styles\/theme\.css">/, `${page}: common palette`);
  const cspAt = html.indexOf('Content-Security-Policy');
  const themeAt = html.indexOf('theme.js');
  assert.ok(cspAt >= 0 && themeAt >= 0 && cspAt < themeAt, `${page}: CSP must exist before script`);
  assert.ok(html.indexOf('theme.js') < html.indexOf('style.css'), `${page}: theme selected before CSS paints`);
  assert.ok(html.indexOf('theme.css') > html.indexOf('style.css'), `${page}: dark rules override base CSS`);
  assert.ok(html.indexOf('theme.css') < html.indexOf('</head>'), `${page}: palette loaded in head`);
  assert.ok(!/\bonclick\s*=/.test(html), `${page}: no inline handler`);
  if(page==='public/view/index.html'){
    assert.doesNotMatch(html,/<header\b|reader-toolbar|reader-home/);
    assert.match(html,/height: 100dvh/);
    continue;
  }
  const header = html.match(/<header class="(?:site-header|reader-toolbar)">([\s\S]*?)<\/header>/);
  assert.ok(header, `${page}: header exists`);
  assert.ok(header[1].includes('data-theme-toggle'), `${page}: theme control in header`);
  if (page !== 'public/view/index.html') {
    const nav = header[1].match(/<nav class="site-nav"[^>]*>([\s\S]*?)<\/nav>/);
    assert.ok(nav, `${page}: shared navigation`);
    const prefix = page === 'public/index.html' ? './' : '../';
    const links = [...nav[1].matchAll(/<a class="site-nav__link" href="([^"]+)"(?: aria-current="page")?>([^<]+)<\/a>/g)];
    assert.deepEqual(links.map(m=>[m[1],m[2]]), [[prefix+'index.html','ホーム'],[prefix+'year-end-assist/index.html','年末調整'],[prefix+'backup/index.html','設定']]);
    const current = links.filter(m=>m[0].includes('aria-current'));
    const active = links.find(m=>page === 'public/'+m[1].replace(/^\.\.?\//,''));
    assert.deepEqual(current.map(m=>m[1]), active ? [active[1]] : []);
    assert.ok(header[1].indexOf('</nav>') < header[1].indexOf('data-theme-toggle'));
    assert.doesNotMatch(header[1], /href="[^"]*upload\/|header-back/);
  }
}
const theme = read('src/theme.ts');
assert.match(theme, /localStorage\.setItem\(key, next\)/, 'choice persists between views');
assert.match(theme, /window\.addEventListener\('storage'/, 'sync across open tabs');
assert.match(theme, /try \{ localStorage\.setItem/, 'storage exceptions handled');
assert.match(theme, /aria-pressed/, 'accessible pressed state');
assert.doesNotMatch(theme, /prefers-color-scheme|matchMedia/, 'no OS theme dependency');
assert.doesNotMatch(theme, /fetch\(|XMLHttpRequest|indexedDB/, 'no payroll/network data side effects');
const css = read('public/styles/theme.css');
for (const expected of ['color-scheme:dark', '.site-header .header-actions', '.app-status', '.yea-month[data-state="actual"]', '.segmented-choice', '.payroll-cloud-dialog input']) {
  assert.ok(css.includes(expected), `Shared dark palette missing ${expected}`);
}
// Regression: a shorthand `background:` on the custom select resets its no-repeat
// rule and draws hundreds of little chevrons in dark mode.
assert.match(css, /html\[data-theme="dark"\] select\.select \{[\s\S]*?background-repeat:no-repeat;/);
assert.match(css, /html\[data-theme="dark"\] select\.select \{[\s\S]*?background-position:right 11px center;/);
assert.match(css, /html\[data-theme="dark"\] \.settings-page \.vault-info \{ background:transparent;/, 'Settings metadata stays unboxed in dark mode');
console.log('PASS: shared navigation, theme control, 6 pages, CSP, persistence, select arrow, backup metadata');
