/** Retired local payroll DB must never be reopened, migrated or deleted by the app. */
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
const html=read('public/backup/index.html'),backup=read('src/backup.ts');
const files=readdirSync(new URL('../src/',import.meta.url),{recursive:true}).filter(name=>name.endsWith('.ts'));
for(const name of files){
 const code=read('src/'+name).replace(/^\s*\*.*$/gm,'');
 assert.doesNotMatch(code,/migrateFromLegacyIndexedDb|inspectLegacyIndexedDb|verifyLegacyIndexedDbCloudBeforeDelete|deleteLegacyIndexedDb|['"]payroll-local-v1['"]/,name);
}
assert.doesNotMatch(html+backup,/legacy-cleanup-|migrate-legacy-cloud|旧ブラウザ保存データ/);
assert.match(html,/id="remember-browser-register"/);
assert.match(html,/id="cloud-cleanup-check"/);
assert.match(backup,/vault\.inspectOldEncryptedData\(/);
assert.match(backup,/vault\.cleanupOldEncryptedData\(/);
assert.match(read('src/cloud/rememberedBrowser.ts'),/indexedDB/);
assert.doesNotMatch(backup,/prepareBackupView|loadBackupCount/);
console.log('PASS: retired browser payroll DB is inaccessible; OneDrive cleanup and browser key storage remain');
