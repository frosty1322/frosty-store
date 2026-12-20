'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Client, types } = require('pg');

types.setTypeParser(20, value => Number(value));
types.setTypeParser(1082, value => value);
types.setTypeParser(1114, value => value);
types.setTypeParser(1184, value => value);

const shared = new Int32Array(workerData.buffer, 0, 4);
const bytes = new Uint8Array(workerData.buffer, 16);
const decoder = new TextDecoder();
const encoder = new TextEncoder();
let client = null;
let lastConnectionError = null;

async function connect() {
  if (client) return client;
  const next = new Client({
    connectionString: workerData.connectionString,
    connectionTimeoutMillis: 15000,
    query_timeout: 30000,
    keepAlive: true
  });
  next.on('error', error => {
    lastConnectionError = error;
    client = null;
  });
  await next.connect();
  client = next;
  lastConnectionError = null;
  return client;
}

async function execute(request) {
  const connection = await connect();
  if (request.op === 'ping') {
    await connection.query('SELECT 1');
    return { connected: true };
  }
  if (request.op === 'exec') {
    await connection.query(request.sql);
    return { ok: true };
  }
  if (request.op === 'query') {
    const result = await connection.query({
      text: request.sql,
      values: request.params || []
    });
    return {
      rows: result.rows,
      rowCount: result.rowCount,
      command: result.command
    };
  }
  if (request.op === 'close') {
    await connection.end();
    client = null;
    return { closed: true };
  }
  throw new Error('Operação PostgreSQL desconhecida.');
}

function writeResponse(response) {
  const encoded = encoder.encode(JSON.stringify(response));
  if (encoded.length > bytes.length) {
    const fallback = encoder.encode(JSON.stringify({
      ok: false,
      error: { message: 'Resposta do PostgreSQL excedeu o limite interno.' }
    }));
    bytes.set(fallback);
    Atomics.store(shared, 2, fallback.length);
  } else {
    bytes.set(encoded);
    Atomics.store(shared, 2, encoded.length);
  }
  Atomics.store(shared, 1, 1);
  Atomics.notify(shared, 1);
}

async function main() {
  for (;;) {
    Atomics.wait(shared, 0, 0);
    if (Atomics.load(shared, 0) !== 1) continue;

    const length = Atomics.load(shared, 2);
    const request = JSON.parse(decoder.decode(bytes.slice(0, length)));
    Atomics.store(shared, 0, 0);

    try {
      const value = await execute(request);
      writeResponse({ ok: true, value });
    } catch (error) {
      if (client && (error.code === '57P01' || error.code === 'ECONNRESET' ||
          error.code === 'EPIPE' || error.code === '08006' || error.code === '08003')) {
        try { await client.end(); } catch (_) {}
        client = null;
      }
      writeResponse({
        ok: false,
        error: {
          message: error.message || String(error),
          code: error.code || null,
          detail: error.detail || null
        }
      });
    }
  }
}

main().catch(error => {
  writeResponse({
    ok: false,
    error: { message: error.message || String(error), code: error.code || null }
  });
});
