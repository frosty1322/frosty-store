#!/usr/bin/env node
'use strict';

// One-time, non-destructive SQLite -> PostgreSQL data copy.
// Requires an empty PostgreSQL application schema (apart from app_migrations).
// Never logs connection strings, passwords, sessions, or digital inventory values.
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { Pool } = require('pg');

const sourcePath = process.env.SQLITE_SOURCE_PATH;
const connectionString = process.env.DATABASE_URL;
if (!sourcePath || !connectionString) {
  console.error('Configure SQLITE_SOURCE_PATH e DATABASE_URL no ambiente local. Nenhuma alteração foi feita.');
  process.exit(1);
}
const sqlitePath = path.resolve(sourcePath);
if (!fs.existsSync(sqlitePath) || !fs.statSync(sqlitePath).isFile()) {
  console.error('O arquivo SQLite indicado em SQLITE_SOURCE_PATH não existe. Nenhuma alteração foi feita.');
  process.exit(1);
}

const tables = [
  ['products', ['id','name','category','price_cents','icon','description','image_data','featured','offer_price_cents','offer_expires_at','stock','active','created_at']],
  ['users', ['id','email','password_salt','password_hash','display_name','created_at']],
  ['orders', ['id','status','payment_id','amount_cents','currency','payer_email','created_at','paid_at','access_token_hash','user_id','coupon_code','discount_cents','redeemed_points','payment_attempted_at']],
  ['order_items', ['id','order_id','product_id','product_name','unit_price_cents','quantity']],
  ['sessions', ['token_hash','user_id','expires_at','created_at']],
  ['points_ledger', ['id','user_id','order_id','points','created_at']],
  ['product_reviews', ['id','product_id','user_id','order_id','rating','comment','created_at']],
  ['coupons', ['code','discount_percent','max_uses','used_count','reserved_count','expires_at','active']],
  ['digital_inventory', ['id','product_id','secret','status','order_id']],
  ['rate_limits', ['key','window_started_at','hits']],
  ['admin_audit_log', ['id','action','entity_type','entity_id','details_json','ip_hash','created_at']],
  ['admin_devices', ['id','device_hash','email','label','created_at','last_used_at']],
  ['admin_device_requests', ['id','device_hash','email','label','requested_at','expires_at']],
  ['processed_payment_events', ['event_id','payment_id','processed_at']],
  ['point_redemptions', ['order_id','user_id','points','status']],
  ['app_migrations', ['name','applied_at']]
];
const identityTables = ['products','users','order_items','points_ledger','product_reviews','digital_inventory','admin_audit_log','admin_devices','admin_device_requests'];

async function main() {
  const sqlite = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10000, application_name: 'frost-store-data-copy' });
  let client;
  let inTransaction = false;
  try {
    // Confirm all expected source tables and columns exist before touching PostgreSQL.
    for (const [table, columns] of tables) {
      const actual = new Set(sqlite.prepare('PRAGMA table_info("' + table + '")').all().map(c => c.name));
      const missing = columns.filter(c => !actual.has(c));
      if (missing.length) throw new Error('SQLite incompatível: ' + table + ' sem colunas: ' + missing.join(', '));
    }

    client = await pool.connect();
    const counts = await Promise.all(tables.filter(([t]) => t !== 'app_migrations')
      .map(async ([table]) => {
        const result = await client.query('SELECT COUNT(*)::int AS n FROM "' + table + '"');
        return { table, count: result.rows[0].n };
      }));
    const occupied = counts.filter(x => x.count > 0);
    if (occupied.length) {
      throw new Error('PostgreSQL não está vazio. Cópia cancelada sem alterações: ' +
        occupied.map(x => x.table + '=' + x.count).join(', '));
    }

    await client.query('BEGIN');
    inTransaction = true;
    await client.query('SELECT pg_advisory_xact_lock($1)', [731904222]);

    for (const [table, columns] of tables) {
      const rows = sqlite.prepare('SELECT "' + columns.join('","') + '" FROM "' + table + '"').all();
      if (!rows.length) continue;
      const quotedColumns = columns.map(c => '"' + c + '"').join(',');
      for (let start = 0; start < rows.length; start += 100) {
        const batch = rows.slice(start, start + 100);
        const values = [];
        const groups = batch.map(row => {
          const marks = columns.map(column => {
            values.push(row[column]);
            return '$' + values.length;
          });
          return '(' + marks.join(',') + ')';
        });
        const conflict = table === 'app_migrations' ? ' ON CONFLICT(name) DO NOTHING' : '';
        await client.query(
          'INSERT INTO "' + table + '" (' + quotedColumns + ') VALUES ' + groups.join(',') + conflict,
          values
        );
      }
      console.log('Copiado: ' + table + ' (' + rows.length + ' registro(s)).');
    }

    for (const table of identityTables) {
      await client.query(
        "SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE(MAX(id), 1), COUNT(*) > 0) FROM \"" + table + '"'
      );
    }
    await client.query(
      "INSERT INTO app_migrations(name) VALUES ('sqlite_to_postgres_data_v1') ON CONFLICT(name) DO NOTHING"
    );
    await client.query('COMMIT');
    inTransaction = false;
    console.log('Cópia concluída. O backend continua usando SQLite até a conversão e os testes finais.');
  } catch (error) {
    if (client && inTransaction) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    console.error('Cópia cancelada/revertida:', error.message);
    process.exitCode = 1;
  } finally {
    if (client) client.release();
    await pool.end();
    sqlite.close();
  }
}

main().catch(error => {
  console.error('Falha na cópia:', error.message);
  process.exitCode = 1;
});
