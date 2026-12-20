#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const input = process.argv[2];
if (!input) {
  console.error('Uso: npm run db:verify-backup -- /caminho/para/backup.sqlite');
  process.exit(2);
}
const file = path.resolve(input);
if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
  console.error('Arquivo de backup não encontrado:', file);
  process.exit(2);
}
let db;
try {
  db = new Database(file, { readonly: true, fileMustExist: true });
  const integrity = db.pragma('integrity_check');
  const foreignKeys = db.pragma('foreign_key_check');
  const ok = integrity.length === 1 && integrity[0].integrity_check === 'ok' && foreignKeys.length === 0;
  console.log(JSON.stringify({
    file: path.basename(file),
    integrity: integrity.map(row => row.integrity_check),
    foreign_key_violations: foreignKeys.length,
    valid: ok
  }, null, 2));
  process.exitCode = ok ? 0 : 1;
} catch (error) {
  console.error('Não foi possível verificar o backup:', error.message);
  process.exitCode = 1;
} finally {
  if (db) db.close();
}
