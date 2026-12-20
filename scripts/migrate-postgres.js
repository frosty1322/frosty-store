#!/usr/bin/env node
'use strict';

// Applies the reviewed Neon PostgreSQL schema. The backend now uses PostgreSQL;
// this utility can also apply the schema manually. It never copies SQLite records.
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL não está configurada. Nenhuma alteração foi feita.');
  process.exit(1);
}

const pool = new Pool({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 5000,
  application_name: 'frost-store-schema-migration'
});

async function main() {
  const schemaPath = path.join(__dirname, '..', 'migrations', '001_postgres_schema.sql');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  const client = await pool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;
    await client.query('SELECT pg_advisory_xact_lock($1)', [731904221]);
    await client.query(schema);
    await client.query(
      'INSERT INTO app_migrations(name) VALUES ($1) ON CONFLICT(name) DO NOTHING',
      ['001_postgres_schema']
    );
    await client.query('COMMIT');
    inTransaction = false;
    console.log('Schema PostgreSQL aplicado com sucesso.');
    console.log('O schema está pronto para o backend PostgreSQL da FROST STORE.');
  } catch (error) {
    if (inTransaction) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    console.error('Falha ao aplicar o schema. A transação foi revertida.');
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    client.release();
  }
}

main()
  .catch(error => {
    console.error('Não foi possível conectar ao PostgreSQL:', error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
