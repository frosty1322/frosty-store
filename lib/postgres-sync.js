'use strict';

// Compatibilidade temporária com a interface síncrona do better-sqlite3.
// Consultas são executadas em um worker PostgreSQL dedicado; a thread HTTP
// aguarda cada operação. Isso evita uma reescrita insegura de todas as rotas,
// mas serializa consultas e não é a arquitetura ideal para alto tráfego.
// A evolução correta é converter os handlers para async/await e usar pg.Pool.
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const HEADER_BYTES = 16;
const SHARED_CAPACITY = 48 * 1024 * 1024;

function normalizeSql(source) {
  let sql = String(source).trim();
  const ignoredInsert = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(sql);
  sql = sql.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');
  sql = sql.replace(/\bdatetime\s*\(\s*'now'\s*\)/gi, 'CURRENT_TIMESTAMP');
  sql = sql.replace(/\bdatetime\s*\(\s*([a-z_][a-z0-9_.]*)\s*\)/gi, '($1::timestamptz)');
  sql = sql.replace(/\bdate\s*\(\s*'now'\s*\)/gi, 'CURRENT_DATE');
  sql = sql.replace(/\bdate\s*\(\s*([a-z_][a-z0-9_.]*)\s*\)/gi, '($1::date)');
  sql = sql.replace(/\bdate\s*\(\s*\?\s*\)/gi, '(?::date)');
  sql = sql.replace(/\bMAX\s*\(\s*0\s*,\s*([a-z_][a-z0-9_.]*\s*[-+]\s*\d+)\s*\)/gi, 'GREATEST(0, $1)');
  if (ignoredInsert && !/\bON\s+CONFLICT\b/i.test(sql)) {
    sql = sql.replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
  }
  return sql;
}

function bindParameters(source) {
  let output = '';
  let index = 0;
  let single = false;
  let double = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (single) {
      output += char;
      if (char === "'" && source[i + 1] === "'") output += source[++i];
      else if (char === "'") single = false;
    } else if (double) {
      output += char;
      if (char === '"' && source[i + 1] === '"') output += source[++i];
      else if (char === '"') double = false;
    } else if (char === "'") {
      single = true;
      output += char;
    } else if (char === '"') {
      double = true;
      output += char;
    } else if (char === '?') {
      output += '$' + (++index);
    } else {
      output += char;
    }
  }
  return output;
}

class PostgresStatement {
  constructor(database, sql) {
    this.database = database;
    this.sql = normalizeSql(sql);
  }

  all(...params) {
    return this.database._query(this.sql, params).rows;
  }

  get(...params) {
    return this.database._query(this.sql, params).rows[0];
  }

  run(...params) {
    let sql = this.sql;
    const insert = /^\s*INSERT\s+INTO\s+(products|users)\b/i.exec(sql);
    if (insert && !/\bRETURNING\b/i.test(sql)) sql += ' RETURNING id';
    const result = this.database._query(sql, params);
    return {
      changes: Number(result.rowCount || 0),
      lastInsertRowid: result.rows[0]?.id ?? 0
    };
  }
}

class PostgresSyncDatabase {
  constructor(connectionString) {
    if (!connectionString) {
      throw new Error('DATABASE_URL não configurada. Adicione a conexão do Neon no ambiente do servidor.');
    }
    const sharedBuffer = new SharedArrayBuffer(HEADER_BYTES + SHARED_CAPACITY);
    this.shared = new Int32Array(sharedBuffer, 0, 4);
    this.bytes = new Uint8Array(sharedBuffer, HEADER_BYTES);
    this.encoder = new TextEncoder();
    this.decoder = new TextDecoder();
    this.workerError = null;
    this.worker = new Worker(path.join(__dirname, 'postgres-worker.js'), {
      workerData: { buffer: sharedBuffer, connectionString }
    });
    this.worker.on('error', error => { this.workerError = error; });
    this.worker.on('exit', code => {
      if (code !== 0) this.workerError = new Error('Worker PostgreSQL encerrou com código ' + code);
    });
    try {
      const status = this._request({ op: 'ping' }, 20000);
      if (!status.connected) throw new Error('Não foi possível conectar ao PostgreSQL do Neon.');
    } catch (error) {
      this.worker.terminate();
      throw error;
    }
  }

  _request(request, timeoutMs = 30000) {
    if (this.workerError) throw this.workerError;
    const payload = this.encoder.encode(JSON.stringify(request));
    if (payload.length > this.bytes.length) throw new Error('Consulta excedeu o limite interno.');
    this.bytes.set(payload);
    Atomics.store(this.shared, 2, payload.length);
    Atomics.store(this.shared, 0, 1);
    Atomics.notify(this.shared, 0);

    const deadline = Date.now() + timeoutMs;
    while (Atomics.load(this.shared, 1) !== 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const error = new Error('Tempo limite aguardando resposta do PostgreSQL.');
        this.workerError = error;
        this.worker.terminate();
        throw error;
      }
      const result = Atomics.wait(this.shared, 1, 0, remaining);
      if (result === 'timed-out') {
        const error = new Error('Tempo limite aguardando resposta do PostgreSQL.');
        this.workerError = error;
        this.worker.terminate();
        throw error;
      }
      if (this.workerError) throw this.workerError;
    }

    const length = Atomics.load(this.shared, 2);
    const response = JSON.parse(this.decoder.decode(this.bytes.slice(0, length)));
    Atomics.store(this.shared, 1, 0);
    if (!response.ok) {
      const error = new Error(response.error?.message || 'Erro PostgreSQL.');
      if (response.error?.code) error.code = response.error.code;
      if (response.error?.detail) error.detail = response.error.detail;
      throw error;
    }
    return response.value;
  }

  _query(sql, params = []) {
    return this._request({
      op: 'query',
      sql: bindParameters(normalizeSql(sql)),
      params
    });
  }

  prepare(sql) {
    return new PostgresStatement(this, sql);
  }

  exec(sql) {
    return this._request({ op: 'exec', sql: String(sql) });
  }

  transaction(callback) {
    if (typeof callback !== 'function') throw new TypeError('A transação exige uma função.');
    return (...args) => {
      this.exec('BEGIN');
      try {
        const result = callback(...args);
        if (result && typeof result.then === 'function') {
          throw new Error('A compatibilidade de transação exige callback síncrono.');
        }
        this.exec('COMMIT');
        return result;
      } catch (error) {
        try { this.exec('ROLLBACK'); } catch (_) {}
        throw error;
      }
    };
  }

  close() {
    try { this._request({ op: 'close' }); } finally { this.worker.terminate(); }
  }
}

module.exports = { PostgresSyncDatabase, normalizeSql, bindParameters };
