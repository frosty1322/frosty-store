require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const Database = require('better-sqlite3');

const app = express();
const dbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(__dirname, '..', 'frost-store-data', 'frost-store.sqlite');
fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL CHECK(category IN ('Steam','Roblox')),
    price_cents INTEGER NOT NULL CHECK(price_cents BETWEEN 500 AND 10000),
    icon TEXT NOT NULL DEFAULT '🎮',
    description TEXT NOT NULL DEFAULT '',
    stock INTEGER NOT NULL DEFAULT 0 CHECK(stock >= 0),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','rejected','cancelled')),
    payment_id TEXT UNIQUE,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'BRL',
    payer_email TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL REFERENCES orders(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    product_name TEXT NOT NULL,
    unit_price_cents INTEGER NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0)
  );
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
  CREATE TABLE IF NOT EXISTS digital_inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL REFERENCES products(id),
    secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','reserved','delivered')),
    order_id TEXT REFERENCES orders(id),
    UNIQUE(product_id, secret)
  );
`);

const orderColumns = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
if (!orderColumns.includes('access_token_hash')) db.exec('ALTER TABLE orders ADD COLUMN access_token_hash TEXT');
const seed = db.prepare('SELECT COUNT(*) AS n FROM products').get().n;
if (!seed) {
  const insert = db.prepare('INSERT INTO products (id,name,category,price_cents,icon,description,stock) VALUES (?,?,?,?,?,?,?)');
  const rows = [
    [1,'Key Steam Aleatória','Steam',990,'🎲','Key de um jogo Steam selecionado aleatoriamente. Confira região e condições antes da compra.',8],
    [2,'Key Steam Aleatória • Surpresa','Steam',2490,'🎮','Key surpresa de jogo Steam; condições devem ser informadas antes da compra.',5],
    [3,'Key Steam Aleatória • Premium','Steam',4990,'✨','Key aleatória de jogo Steam dentro da faixa anunciada.',3],
    [4,'Conta Blox Fruits • Exemplo','Roblox',1490,'🍈','Produto de demonstração. Verifique os termos da plataforma antes de qualquer transferência.',2],
    [5,'Conta Blox Fruits • Especial','Roblox',3990,'💎','Produto ilustrativo para catálogo.',1],
    [6,'Key Steam Aleatória • Deluxe','Steam',8990,'👑','Key aleatória de jogo Steam em faixa premium.',1]
  ];
  const tx = db.transaction(items => items.forEach(p => insert.run(...p)));
  tx(rows);
}

app.use(express.json({ limit: '100kb' }));
app.use(express.static(__dirname, { dotfiles: 'deny', index: 'index.html' }));

const cents = value => Math.round(Number(value) * 100);
const money = value => (value / 100).toFixed(2);
app.post('/api/admin/login',(req,res)=>{
  const secret=process.env.FROST_ADMIN_TOKEN;
  if(!secret)return res.status(503).json({error:'ADMIN_NOT_CONFIGURED'});
  const supplied=String(req.body?.password||'');
  const a=Buffer.from(supplied),b=Buffer.from(secret);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(401);
  res.json({ok:true});
});

const adminOnly = (req, res, next) => {
  const secret = process.env.FROST_ADMIN_TOKEN;
  if (!secret) return res.status(503).json({ error: 'ADMIN_NOT_CONFIGURED' });
  const supplied = req.get('authorization') || '';
  const expected = 'Bearer ' + secret;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
  next();
};

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'FROST STORE backend',
    database: 'sqlite',
    catalog: 'server_managed',
    payments: process.env.MP_ACCESS_TOKEN && process.env.MP_WEBHOOK_SECRET && process.env.MP_WEBHOOK_URL ? 'configured_but_requires_live_tests' : 'disabled_until_private_credentials_are_configured'
  });
});

app.get('/api/products', (_req, res) => {
  const products = db.prepare('SELECT id,name,category AS cat,price_cents,icon,description AS desc,stock FROM products WHERE active=1 ORDER BY id').all()
    .map(p => ({ ...p, price: p.price_cents / 100, price_cents: undefined }));
  res.set('Cache-Control', 'no-store').json(products);
});

// Catálogo só pode ser alterado por chamada autenticada do servidor/painel administrativo seguro.
app.post('/api/admin/products', adminOnly, (req, res) => {
  const { name, cat, price, stock, icon = '🎮', desc = '' } = req.body || {};
  const priceCents = cents(price);
  if (typeof name !== 'string' || !name.trim() || name.length > 120 ||
      !['Steam','Roblox'].includes(cat) || !Number.isInteger(priceCents) ||
      priceCents < 500 || priceCents > 10000 || !Number.isInteger(stock) || stock < 0 ||
      typeof icon !== 'string' || typeof desc !== 'string') {
    return res.status(400).json({ error: 'INVALID_PRODUCT' });
  }
  const result = db.prepare('INSERT INTO products(name,category,price_cents,icon,description,stock) VALUES(?,?,?,?,?,?)')
    .run(name.trim(), cat, priceCents, icon.slice(0,12), desc.slice(0,2000), stock);
  res.status(201).json({ id: result.lastInsertRowid });
});

app.patch('/api/admin/products/:id', adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const p = db.prepare('SELECT * FROM products WHERE id=?').get(id);
  if (!p) return res.sendStatus(404);
  const name = req.body.name === undefined ? p.name : String(req.body.name).trim();
  const cat = req.body.cat === undefined ? p.category : req.body.cat;
  const price = req.body.price === undefined ? p.price_cents : cents(req.body.price);
  const stock = req.body.stock === undefined ? p.stock : req.body.stock;
  const icon = req.body.icon === undefined ? p.icon : String(req.body.icon);
  const desc = req.body.desc === undefined ? p.description : String(req.body.desc);
  if (!name || name.length > 120 || !['Steam','Roblox'].includes(cat) ||
      !Number.isInteger(price) || price < 500 || price > 10000 ||
      !Number.isInteger(stock) || stock < 0) return res.status(400).json({ error: 'INVALID_PRODUCT' });
  db.prepare('UPDATE products SET name=?,category=?,price_cents=?,stock=?,icon=?,description=? WHERE id=?')
    .run(name,cat,price,stock,icon.slice(0,12),desc.slice(0,2000),id);
  res.json({ ok: true });
});

app.post('/api/admin/products/:id/digital-items',adminOnly,(req,res)=>{
  const productId=Number(req.params.id);
  if(!db.prepare('SELECT id FROM products WHERE id=? AND active=1').get(productId))return res.sendStatus(404);
  const items=req.body?.items;
  if(!Array.isArray(items)||items.length<1||items.length>100||!items.every(v=>typeof v==='string'&&v.trim().length>=4&&v.trim().length<=500))return res.status(400).json({error:'INVALID_DIGITAL_ITEMS'});
  try{
    const add=db.prepare('INSERT INTO digital_inventory(product_id,secret) VALUES(?,?)');
    const tx=db.transaction(values=>values.forEach(v=>add.run(productId,v.trim())));
    tx(items);
    const available=db.prepare("SELECT COUNT(*) AS n FROM digital_inventory WHERE product_id=? AND status='available'").get(productId).n;
    db.prepare('UPDATE products SET stock=? WHERE id=?').run(available,productId);
    res.status(201).json({added:items.length,available});
  }catch(_err){res.status(409).json({error:'DUPLICATE_OR_INVALID_ITEM'});}
});
app.delete('/api/admin/products/:id', adminOnly, (req, res) => {
  db.prepare('UPDATE products SET active=0 WHERE id=?').run(Number(req.params.id));
  res.sendStatus(204);
});


// Resumo financeiro e operacional privado do painel administrativo.
app.get('/api/admin/stats', adminOnly, (_req, res) => {
  const orders = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) AS paid,
      SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status IN ('rejected','cancelled') THEN 1 ELSE 0 END) AS failed,
      COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents ELSE 0 END),0) AS revenue_cents
    FROM orders
  `).get();
  const recent = db.prepare(`
    SELECT id,status,amount_cents,created_at,paid_at
    FROM orders ORDER BY created_at DESC LIMIT 10
  `).all().map(o => ({...o, amount: Number(money(o.amount_cents)), amount_cents: undefined}));
  res.set('Cache-Control','no-store').json({
    total_orders: orders.total || 0,
    paid_orders: orders.paid || 0,
    pending_orders: orders.pending || 0,
    failed_orders: orders.failed || 0,
    revenue: Number(money(orders.revenue_cents || 0)),
    recent_orders: recent
  });
});

// Cria pedido usando somente IDs e quantidades; preço e estoque vêm do SQLite.
app.post('/api/orders', (req, res) => {
  if (!process.env.MP_ACCESS_TOKEN || !process.env.MP_WEBHOOK_SECRET || !process.env.MP_WEBHOOK_URL) {
    return res.status(503).json({ error: 'CHECKOUT_NOT_CONFIGURED', message: 'Checkout bloqueado até configurar o ambiente de pagamento.' });
  }
  const { items, email } = req.body || {};
  if (!Array.isArray(items) || items.length < 1 || items.length > 20 ||
      typeof email !== 'string' || email.length > 200 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'INVALID_ORDER' });
  }
  const normalized = new Map();
  for (const item of items) {
    const id = Number(item?.id), qty = Number(item?.qty);
    if (!Number.isSafeInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 10) {
      return res.status(400).json({ error: 'INVALID_ITEM' });
    }
    normalized.set(id, (normalized.get(id) || 0) + qty);
  }
  const orderId = crypto.randomUUID();
  const accessToken = crypto.randomBytes(32).toString('hex');
  const accessHash = crypto.createHash('sha256').update(accessToken).digest('hex');
  try {
    const create = db.transaction(() => {
      let total = 0;
      const lines = [];
      for (const [id, qty] of normalized) {
        const product = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(id);
        if (!product || product.stock < qty) throw new Error('OUT_OF_STOCK');
        const digital=db.prepare("SELECT id FROM digital_inventory WHERE product_id=? AND status='available' ORDER BY id LIMIT ?").all(id,qty);
        if(digital.length!==qty)throw new Error('DIGITAL_STOCK_UNAVAILABLE');
        total += product.price_cents * qty;
        lines.push({ product, qty, digital });
      }
      if (total < 1 || total > 1000000) throw new Error('INVALID_TOTAL');
      db.prepare('INSERT INTO orders(id,amount_cents,payer_email,access_token_hash) VALUES(?,?,?,?)').run(orderId,total,email.trim().toLowerCase(),accessHash);
      for (const { product, qty, digital } of lines) {
        const changed = db.prepare('UPDATE products SET stock=stock-? WHERE id=? AND stock>=?').run(qty, product.id, qty);
        if (changed.changes !== 1) throw new Error('OUT_OF_STOCK');
        const reserve=db.prepare("UPDATE digital_inventory SET status='reserved',order_id=? WHERE id=? AND status='available'");
        digital.forEach(item=>{if(reserve.run(orderId,item.id).changes!==1)throw new Error('DIGITAL_STOCK_UNAVAILABLE')});
      }
      const addLine = db.prepare('INSERT INTO order_items(order_id,product_id,product_name,unit_price_cents,quantity) VALUES(?,?,?,?,?)');
      lines.forEach(({product,qty}) => addLine.run(orderId,product.id,product.name,product.price_cents,qty));
      return total;
    });
    const total = create();
    res.status(201).json({ order_id: orderId, access_token: accessToken, amount: Number(money(total)), currency: 'BRL', status: 'pending' });
  } catch (err) {
    res.status(['OUT_OF_STOCK','DIGITAL_STOCK_UNAVAILABLE'].includes(err.message) ? 409 : 400).json({ error: err.message === 'OUT_OF_STOCK' ? 'OUT_OF_STOCK' : err.message === 'DIGITAL_STOCK_UNAVAILABLE' ? 'DIGITAL_STOCK_UNAVAILABLE' : 'ORDER_REJECTED' });
  }
});

// A cobrança Pix só é criada no servidor. Token e documento do pagador nunca ficam no HTML.
app.post('/api/orders/:id/pix', async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.sendStatus(404);
  if (order.status !== 'pending') return res.status(409).json({ error: 'ORDER_NOT_PENDING' });
  if (!process.env.MP_ACCESS_TOKEN || !process.env.MP_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'PIX_NOT_CONFIGURED', message: 'Credenciais privadas do Mercado Pago ainda não configuradas.' });
  }
  const { identificationType, identificationNumber } = req.body || {};
  if (typeof identificationType !== 'string' || typeof identificationNumber !== 'string' ||
      !/^[0-9]{8,14}$/.test(identificationNumber)) {
    return res.status(400).json({ error: 'PAYER_IDENTIFICATION_REQUIRED' });
  }
  const idempotencyKey = crypto.createHash('sha256').update(order.id).digest('hex');
  try {
    const response = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.MP_ACCESS_TOKEN,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({
        transaction_amount: Number(money(order.amount_cents)),
        description: 'Pedido FROST STORE ' + order.id,
        payment_method_id: 'pix',
        external_reference: order.id,
        notification_url: process.env.MP_WEBHOOK_URL,
        payer: {
          email: order.payer_email,
          identification: { type: identificationType, number: identificationNumber }
        }
      })
    });
    const payment = await response.json();
    if (!response.ok || !payment.id) {
      releaseReservedOrder(order.id, 'rejected');
      return res.status(502).json({ error: 'PAYMENT_PROVIDER_ERROR', detail: payment.message || 'Falha ao criar pagamento.' });
    }
    db.prepare('UPDATE orders SET payment_id=? WHERE id=?').run(String(payment.id), order.id);
    res.status(201).json({
      payment_id: String(payment.id),
      status: payment.status,
      qr_code: payment.point_of_interaction?.transaction_data?.qr_code || null,
      qr_code_base64: payment.point_of_interaction?.transaction_data?.qr_code_base64 || null,
      ticket_url: payment.point_of_interaction?.transaction_data?.ticket_url || null
    });
  } catch (_err) {
    releaseReservedOrder(order.id, 'rejected');
    res.status(502).json({ error: 'PAYMENT_PROVIDER_UNAVAILABLE' });
  }
});

function releaseReservedOrder(orderId, status) {
  const release = db.transaction(() => {
    const changed = db.prepare("UPDATE orders SET status=? WHERE id=? AND status='pending'").run(status, orderId);
    if (changed.changes !== 1) return;
    const lines = db.prepare('SELECT product_id,quantity FROM order_items WHERE order_id=?').all(orderId);
    lines.forEach(line => db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(line.quantity,line.product_id));
    db.prepare("UPDATE digital_inventory SET status='available',order_id=NULL WHERE order_id=? AND status='reserved'").run(orderId);
  });
  release();
}

function validSignature(signature, requestId, dataId, secret) {
  if (!signature || !requestId || !dataId || !secret) return false;
  const parts = Object.fromEntries(signature.split(',').map(part => {
    const index = part.indexOf('=');
    return index < 0 ? ['', ''] : [part.slice(0,index).trim(), part.slice(index+1).trim()];
  }));
  if (!parts.ts || !parts.v1) return false;
  const manifest = `id:${String(dataId).toLowerCase()};request-id:${requestId};ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a,b);
}

app.post('/api/mercadopago/webhook', async (req, res) => {
  const dataId = req.query['data.id'];
  if (!validSignature(req.get('x-signature'), req.get('x-request-id'), dataId, process.env.MP_WEBHOOK_SECRET)) {
    return res.sendStatus(401);
  }
  if (req.body?.type !== 'payment' || !dataId) return res.sendStatus(200);
  try {
    const response = await fetch('https://api.mercadopago.com/v1/payments/' + encodeURIComponent(dataId), {
      headers: { Authorization: 'Bearer ' + process.env.MP_ACCESS_TOKEN }
    });
    if (!response.ok) return res.sendStatus(502);
    const payment = await response.json();
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(payment.external_reference);
    if (!order || String(order.payment_id) !== String(payment.id) ||
        Math.round(Number(payment.transaction_amount) * 100) !== order.amount_cents ||
        payment.currency_id !== 'BRL') return res.sendStatus(200);
    if (payment.status === 'approved' && order.status === 'pending') {
      const approve=db.transaction(()=>{db.prepare("UPDATE orders SET status='paid',paid_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").run(order.id);db.prepare("UPDATE digital_inventory SET status='delivered' WHERE order_id=? AND status='reserved'").run(order.id)});approve();
    } else if (['rejected','cancelled'].includes(payment.status) && order.status === 'pending') {
      const release = db.transaction(() => {
        db.prepare("UPDATE orders SET status='rejected' WHERE id=? AND status='pending'").run(order.id);
        const lines = db.prepare('SELECT product_id,quantity FROM order_items WHERE order_id=?').all(order.id);
        lines.forEach(line => db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(line.quantity,line.product_id));
        db.prepare("UPDATE digital_inventory SET status='available',order_id=NULL WHERE order_id=? AND status='reserved'").run(order.id);
      });
      release();
    }
    res.sendStatus(200);
  } catch (_err) {
    res.sendStatus(502);
  }
});

app.get('/api/orders/:id/status', (req, res) => {
  const order = db.prepare('SELECT id,status,amount_cents,currency,created_at,paid_at FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.sendStatus(404);
  res.json({ ...order, amount: Number(money(order.amount_cents)), amount_cents: undefined });
});


app.get('/api/orders/:id/delivery',(req,res)=>{
  const order=db.prepare('SELECT status,access_token_hash FROM orders WHERE id=?').get(req.params.id);
  const token=String(req.get('x-order-token')||'');
  const hash=crypto.createHash('sha256').update(token).digest('hex');
  const a=Buffer.from(hash),b=Buffer.from(order?.access_token_hash||'');
  if(!order||!order.access_token_hash||a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(404);
  if(order.status!=='paid')return res.status(409).json({status:order.status,message:'Entrega disponível somente após confirmação.'});
  const items=db.prepare("SELECT p.name AS product,d.secret AS delivery FROM digital_inventory d JOIN products p ON p.id=d.product_id WHERE d.order_id=? AND d.status='delivered'").all(req.params.id);
  res.set('Cache-Control','no-store').json({status:'delivered',items});
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`FROST STORE backend em http://localhost:${port}`));
