'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeSql, bindParameters, PostgresSyncDatabase } = require('../lib/postgres-sync');

assert.equal(
  normalizeSql('INSERT OR IGNORE INTO admin_devices(device_hash) VALUES(?)'),
  'INSERT INTO admin_devices(device_hash) VALUES(?) ON CONFLICT DO NOTHING'
);
assert.equal(
  normalizeSql("SELECT * FROM coupons WHERE expires_at>=date('now')"),
  'SELECT * FROM coupons WHERE expires_at>=CURRENT_DATE'
);
assert.equal(
  normalizeSql("UPDATE coupons SET reserved_count=MAX(0,reserved_count-1) WHERE code=?"),
  'UPDATE coupons SET reserved_count=GREATEST(0, reserved_count-1) WHERE code=?'
);
assert.equal(
  normalizeSql("SELECT datetime(offer_expires_at)>datetime('now')"),
  'SELECT (offer_expires_at::timestamptz)>CURRENT_TIMESTAMP'
);
assert.equal(
  normalizeSql('SELECT date(o.paid_at) AS day WHERE date(o.paid_at)>=date(?)'),
  'SELECT (o.paid_at::date) AS day WHERE (o.paid_at::date)>=(?::date)'
);
assert.equal(
  bindParameters('SELECT ? AS one, \\'?\\' AS literal, "?" AS quoted_identifier, ? AS two'),
  'SELECT $1 AS one, \\'?\\' AS literal, "?" AS quoted_identifier, $2 AS two'
);
assert.throws(() => new PostgresSyncDatabase(''), /DATABASE_URL/);

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
for (const forbidden of ['better-sqlite3', 'dbPath', 'db.pragma', 'db.backup', 'rowid']) {
  assert.equal(server.includes(forbidden), false, 'server.js ainda contém: ' + forbidden);
}
assert.match(server, /database:\s*'postgresql'/);
console.log('PostgreSQL adapter tests: PASS');
