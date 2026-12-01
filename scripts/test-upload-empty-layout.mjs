/** Upload picker wiring and startup guard, without real PDFs or accounts. Layout is covered by browser E2E. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const html = read('public/upload/index.html');
const ui = read('src/upload.ts');
assert.match(html, /class="workspace is-empty"/);
assert.match(html, /id="drop-zone" role="button"/);
assert.match(html, /id="mobile-file-picker"/);
assert.match(ui, /workspace\.classList\.toggle\('is-empty',isEmpty\)/);
assert.match(ui, /dropZone\.addEventListener\("click"/);
assert.match(ui, /mobileFilePicker\.addEventListener\("click"/);

// Startup UI is inert until the first render and every event handler are installed.
assert.match(html, /id="file-input"[^>]*\bdisabled\b/);
assert.match(html, /id="mobile-file-picker"[^>]*\bdisabled\b/);
assert.match(html, /id="drop-zone"[^>]*tabindex="-1"[^>]*aria-disabled="true"/);
assert.match(ui, /function updateFilePickerState\(\): void \{\s*if \(!uploadInitialized\) return;/);
assert.match(ui, /render\(\);\s*uploadInitialized = true;\s*updateFilePickerState\(\);\s*\/\/[^\n]*\nvoid refreshEmployerChoices\(false\);\s*scope\.blockWhile\(/);
assert.ok(ui.indexOf('fileInput.addEventListener("change"') < ui.lastIndexOf('uploadInitialized = true;'));
console.log('PASS: upload picker wiring and disabled startup state');
