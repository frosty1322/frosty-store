require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const { PostgresSyncDatabase } = require('./lib/postgres-sync');

const app = express();
const databaseUrl = String(process.env.DATABASE_URL || '').trim();
const db = new PostgresSyncDatabase(databaseUrl);

// O esquema PostgreSQL é aplicado de forma idempotente no início do servidor.
// A base Neon desta migração começa vazia: nenhum dado SQLite é copiado.
const schemaPath = path.join(__dirname, 'migrations', '001_postgres_schema.sql');
db.exec('BEGIN');
try {
  db.prepare('SELECT pg_advisory_xact_lock(?)').run(731904221);
  db.exec(fs.readFileSync(schemaPath, 'utf8'));
  const flexiblePriceMigration = db.prepare("SELECT name FROM app_migrations WHERE name='flexible_product_prices_v1'").get();
  if (!flexiblePriceMigration) {
    db.exec('ALTER TABLE products DROP CONSTRAINT IF EXISTS products_price_cents_check');
    db.exec('ALTER TABLE products DROP CONSTRAINT IF EXISTS products_price_cents_minimum_check');
    db.exec('ALTER TABLE products ADD CONSTRAINT products_price_cents_minimum_check CHECK (price_cents >= 100)');
    db.prepare('INSERT INTO app_migrations(name) VALUES(?)').run('flexible_product_prices_v1');
  }
  db.exec('COMMIT');
} catch (error) {
  try { db.exec('ROLLBACK'); } catch (_) {}
  throw error;
}

// Estoque público é sempre derivado dos códigos digitais realmente disponíveis.
db.prepare("UPDATE products SET active=0 WHERE name IN (?,?,?,?,?,?)").run(
  'Key Steam Aleatória','Key Steam Aleatória • Surpresa','Key Steam Aleatória • Premium',
  'Conta Blox Fruits • Exemplo','Conta Blox Fruits • Especial','Key Steam Aleatória • Deluxe'
);

// Migração única: os produtos já cadastrados antes do destaque automático também entram na seção.
// O marcador impede que a preferência manual do administrador seja sobrescrita em reinicializações futuras.
const existingFeaturedSetup = db.transaction(() => {
  const applied = db.prepare("SELECT name FROM app_migrations WHERE name='existing_products_featured_v1'").get();
  if (applied) return;
  db.prepare('UPDATE products SET featured=1 WHERE active=1').run();
  db.prepare("INSERT INTO app_migrations(name) VALUES('existing_products_featured_v1')").run();
});
existingFeaturedSetup();
db.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM digital_inventory WHERE product_id=products.id AND status='available')").run();

app.disable('x-powered-by');
// Render termina TLS no proxy; confiar somente no primeiro salto para obter IP e HTTPS reais.
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.use(express.json({ limit: '2mb', verify: (req, _res, buffer) => { if (req.path === '/api/abacatepay/webhook') req.rawBody = Buffer.from(buffer); } }));
app.use(express.static(__dirname, { dotfiles: 'deny', index: 'index.html' }));

// Limites de requisição persistidos no PostgreSQL.
function rateLimit(name, maxHits, windowMs) {
  return (req, res, next) => {
    const now = Date.now();
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 100);
    const key = crypto.createHash('sha256').update(name + ':' + ip).digest('hex');
    const previous = db.prepare('SELECT window_started_at,hits FROM rate_limits WHERE key=?').get(key);
    if (!previous || now - previous.window_started_at >= windowMs) {
      db.prepare('INSERT INTO rate_limits(key,window_started_at,hits) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET window_started_at=excluded.window_started_at,hits=1').run(key, now);
    } else if (previous.hits >= maxHits) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (now - previous.window_started_at)) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'RATE_LIMITED', message: 'Muitas tentativas. Aguarde antes de tentar novamente.' });
    } else {
      db.prepare('UPDATE rate_limits SET hits=hits+1 WHERE key=?').run(key);
    }
    if (Math.random() < 0.01) db.prepare('DELETE FROM rate_limits WHERE window_started_at < ?').run(now - 24 * 60 * 60 * 1000);
    next();
  };
}


function readCookie(req,name){
  const raw=req.headers.cookie||'';
  const pair=raw.split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='));
  if(!pair)return '';
  try{return decodeURIComponent(pair.slice(name.length+1));}catch(_err){return '';}
}
function currentUser(req){
  const token=readCookie(req,'frost_session');
  if(!token)return null;
  const hash=crypto.createHash('sha256').update(token).digest('hex');
  return db.prepare('SELECT u.id,u.email,u.display_name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').get(hash,Date.now())||null;
}
function requireUser(req,res,next){
  const user=currentUser(req);
  if(!user)return res.status(401).json({error:'AUTH_REQUIRED'});
  req.user=user;next();
}
function setSession(req,res,userId){
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  const token=crypto.randomBytes(32).toString('hex');
  const hash=crypto.createHash('sha256').update(token).digest('hex');
  const expires=Date.now()+30*24*60*60*1000;
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(hash,userId,expires);
  // Secure em HTTPS (incluindo Render atrás do proxy); Lax mantém a sessão
  // em navegação normal e evita bloqueios desnecessários do cookie Strict.
  const secure=req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie','frost_session='+encodeURIComponent(token)+'; HttpOnly'+secure+'; SameSite=Lax; Path=/; Max-Age=2592000');
}

const cents = value => Math.round(Number(value) * 100);
const money = (value) => (value / 100).toFixed(2);
// Os valores de produto/pedido são armazenados em INTEGER (centavos) no PostgreSQL.
const MIN_PIX_CENTS = 100;
const MAX_MONEY_CENTS = 2147483647;
function auditAdmin(req, action, entityType, entityId = null, details = {}) {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const ipHash = crypto.createHash('sha256').update(ip).digest('hex');
  db.prepare('INSERT INTO admin_audit_log(action,entity_type,entity_id,details_json,ip_hash) VALUES(?,?,?,?,?)')
    .run(String(action).slice(0,80),String(entityType).slice(0,80),entityId==null?null:String(entityId).slice(0,120),JSON.stringify(details).slice(0,2000),ipHash);
}
const ADMIN_ALLOWED_EMAIL = String(process.env.ADMIN_ALLOWED_EMAIL || 'ajpsg98@gmail.com').trim().toLowerCase();
function setAdminDeviceCookie(req,res,token){
  const secure=req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie','frost_admin_device='+encodeURIComponent(token)+'; HttpOnly'+secure+'; SameSite=Strict; Path=/; Max-Age=31536000');
}
function adminDeviceHash(req){
  const token=readCookie(req,'frost_admin_device');
  return token ? crypto.createHash('sha256').update(token).digest('hex') : '';
}
function adminDeviceLabel(req){
  return String(req.get('user-agent')||'Navegador desconhecido').replace(/[<>]/g,'').slice(0,180);
}
app.post('/api/admin/login',rateLimit('admin-login',5,15*60*1000),(req,res)=>{
  res.set('Cache-Control','no-store');
  const user=currentUser(req);
  if(!user)return res.status(401).json({error:'AUTH_REQUIRED',message:'Entre primeiro na conta autorizada da FROST STORE.'});
  if(String(user.email).toLowerCase()!==ADMIN_ALLOWED_EMAIL)return res.status(403).json({error:'EMAIL_NOT_ALLOWED',message:'Este e-mail não tem autorização para o painel.'});
  const secret=process.env.FROST_ADMIN_TOKEN;
  if(!secret || secret.length < 32)return res.status(503).json({error:'ADMIN_TOKEN_TOO_WEAK',message:'Configure um token administrativo aleatório com pelo menos 32 caracteres no Render.'});
  const supplied=String(req.body?.password||'');
  const a=Buffer.from(supplied),b=Buffer.from(secret);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(401);
  const deviceHash=adminDeviceHash(req);
  const trusted=deviceHash ? db.prepare('SELECT id FROM admin_devices WHERE device_hash=? AND email=?').get(deviceHash,ADMIN_ALLOWED_EMAIL) : null;
  if(trusted){
    db.prepare('UPDATE admin_devices SET last_used_at=CURRENT_TIMESTAMP WHERE id=?').run(trusted.id);
    return res.json({ok:true});
  }
  const initialized=db.prepare("SELECT name FROM app_migrations WHERE name='admin_device_setup_v1'").get();
  const deviceToken=crypto.randomBytes(32).toString('hex');
  const newHash=crypto.createHash('sha256').update(deviceToken).digest('hex');
  const label=adminDeviceLabel(req);
  if(!initialized){
    db.prepare('INSERT INTO admin_devices(device_hash,email,label) VALUES(?,?,?)').run(newHash,ADMIN_ALLOWED_EMAIL,label);
    db.prepare("INSERT INTO app_migrations(name) VALUES('admin_device_setup_v1')").run();
    setAdminDeviceCookie(req,res,deviceToken);
    auditAdmin(req,'admin.device.bootstrap','device',null,{label});
    return res.json({ok:true,firstDevice:true});
  }
  db.prepare('DELETE FROM admin_device_requests WHERE expires_at<=?').run(Date.now());
  db.prepare('INSERT INTO admin_device_requests(device_hash,email,label,expires_at) VALUES(?,?,?,?) ON CONFLICT(device_hash) DO UPDATE SET requested_at=CURRENT_TIMESTAMP,expires_at=excluded.expires_at,label=excluded.label')
    .run(newHash,ADMIN_ALLOWED_EMAIL,label,Date.now()+30*60*1000);
  setAdminDeviceCookie(req,res,deviceToken);
  res.status(202).json({error:'DEVICE_PENDING',message:'Este dispositivo precisa ser aprovado pelo dispositivo administrativo já autorizado.'});
});

const adminApiLimiter = rateLimit('admin-api',300,15*60*1000);
const adminOnly = (req, res, next) => {
  adminApiLimiter(req, res, () => {
    res.set('Cache-Control','no-store');
    const user=currentUser(req);
    if(!user)return res.status(401).json({error:'AUTH_REQUIRED',message:'Faça login na conta administrativa.'});
    if(String(user.email).toLowerCase()!==ADMIN_ALLOWED_EMAIL)return res.status(403).json({error:'EMAIL_NOT_ALLOWED'});
    const deviceHash=adminDeviceHash(req);
    const device=deviceHash ? db.prepare('SELECT id FROM admin_devices WHERE device_hash=? AND email=?').get(deviceHash,ADMIN_ALLOWED_EMAIL) : null;
    if(!device)return res.status(403).json({error:'DEVICE_NOT_APPROVED',message:'Este dispositivo ainda não foi aprovado.'});
    db.prepare('UPDATE admin_devices SET last_used_at=CURRENT_TIMESTAMP WHERE id=?').run(device.id);
    const secret=process.env.FROST_ADMIN_TOKEN;
    if(!secret||secret.length<32)return res.status(503).json({error:'ADMIN_TOKEN_TOO_WEAK',message:'Configure um token administrativo aleatório com pelo menos 32 caracteres no Render.'});
    const supplied=req.get('authorization')||'';
    const expected='Bearer '+secret;
    const a=Buffer.from(supplied),b=Buffer.from(expected);
    if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(401);
    req.adminUser=user;
    next();
  });
};
app.get('/api/admin/device-requests',adminOnly,(req,res)=>{
  db.prepare('DELETE FROM admin_device_requests WHERE expires_at<=?').run(Date.now());
  res.set('Cache-Control','no-store').json(db.prepare('SELECT id,label,requested_at FROM admin_device_requests WHERE email=? ORDER BY requested_at DESC').all(ADMIN_ALLOWED_EMAIL));
});
app.post('/api/admin/device-requests/:id/approve',adminOnly,(req,res)=>{
  const id=Number(req.params.id);
  const request=db.prepare('SELECT * FROM admin_device_requests WHERE id=? AND email=? AND expires_at>?').get(id,ADMIN_ALLOWED_EMAIL,Date.now());
  if(!request)return res.sendStatus(404);
  db.prepare('INSERT OR IGNORE INTO admin_devices(device_hash,email,label) VALUES(?,?,?)').run(request.device_hash,request.email,request.label);
  db.prepare('DELETE FROM admin_device_requests WHERE id=?').run(id);
  auditAdmin(req,'admin.device.approve','device',id,{label:request.label});
  res.json({ok:true});
});
app.delete('/api/admin/device-requests/:id',adminOnly,(req,res)=>{
  const id=Number(req.params.id);
  const result=db.prepare('DELETE FROM admin_device_requests WHERE id=? AND email=?').run(id,ADMIN_ALLOWED_EMAIL);
  if(!result.changes)return res.sendStatus(404);
  auditAdmin(req,'admin.device.deny','device-request',id);
  res.sendStatus(204);
});
app.get('/api/admin/devices',adminOnly,(req,res)=>{
  const current=adminDeviceHash(req);
  const rows=db.prepare('SELECT id,label,created_at,last_used_at,device_hash FROM admin_devices WHERE email=? ORDER BY created_at').all(ADMIN_ALLOWED_EMAIL);
  res.set('Cache-Control','no-store').json(rows.map(d=>({id:d.id,label:d.label,created_at:d.created_at,last_used_at:d.last_used_at,current:d.device_hash===current})));
});

function paymentConfiguration() {
  const token = String(process.env.ABACATEPAY_API_KEY || '');
  const secret = String(process.env.ABACATEPAY_WEBHOOK_SECRET || '');
  const webhookUrl = String(
    process.env.ABACATEPAY_WEBHOOK_URL ||
    'https://frosty-store-2.onrender.com/api/abacatepay/webhook'
  ).trim();
  // A AbacatePay determina o ambiente pelo prefixo da chave; abc_dev_ é sempre Sandbox.
  // Não dependa de uma segunda variável que possa ficar ausente ou divergente no Render.
  const sandboxMode = token.startsWith('abc_dev_');
  let validWebhook = false;
  try {
    const parsed = new URL(webhookUrl);
    validWebhook = parsed.protocol === 'https:' &&
      parsed.pathname === '/api/abacatepay/webhook' &&
      !parsed.search && !parsed.hash;
  } catch (_err) {}
  const sandboxKey = token.startsWith('abc_dev_');
  const webhookSecretConfigured = secret.length >= 32;
  const missing = [];
  if (!sandboxKey) missing.push('ABACATEPAY_API_KEY: configure uma chave de teste iniciada por abc_dev_.');
  if (!webhookSecretConfigured) missing.push('ABACATEPAY_WEBHOOK_SECRET: configure o segredo do webhook (mínimo de 32 caracteres).');
  if (!validWebhook) missing.push('ABACATEPAY_WEBHOOK_URL: configure a URL HTTPS pública terminada em /api/abacatepay/webhook.');

  // Criar um QR Pix depende da chave Sandbox e da permissão TRANSPARENT:CREATE.
  // O segredo do webhook é necessário para notificações; não deve bloquear a criação
  // da cobrança, pois o status também pode ser consultado pela API transparente.
  const pixReady = sandboxMode && Boolean(token);
  const webhookReady = pixReady && webhookSecretConfigured && validWebhook;

  return {
    ready: pixReady,
    pixReady,
    webhookReady,
    environment: sandboxMode ? 'sandbox' : 'blocked',
    apiKeyConfigured: Boolean(token),
    sandboxKey,
    webhookSecretConfigured,
    webhookUrlValid: validWebhook,
    missing
  };
}

app.get('/api/health', (_req, res) => {
  const payment = paymentConfiguration();
  let databaseConnected = false;
  try {
    db.prepare('SELECT 1 AS connected').get();
    databaseConnected = true;
  } catch (_error) {}
  const healthy = databaseConnected;
  res.set('Cache-Control', 'no-store').status(healthy ? 200 : 503).json({
    ok: healthy,
    service: 'FROST STORE backend',
    database: 'postgresql',
    database_status: healthy ? 'connected' : 'unavailable',
    database_storage: 'neon_managed_postgresql',
    admin_token_configured: Boolean(process.env.FROST_ADMIN_TOKEN && process.env.FROST_ADMIN_TOKEN.length >= 32),
    admin_email_configured: Boolean(ADMIN_ALLOWED_EMAIL),
    catalog: 'server_managed',
    payments: payment.pixReady ? 'abacatepay_sandbox_pix_enabled' : 'disabled_until_abacatepay_sandbox_key_is_configured',
    payment_provider: 'abacatepay',
    payment_checks: {
      environment: payment.environment,
      api_key_configured: payment.apiKeyConfigured,
      sandbox_key: payment.sandboxKey,
      pix_creation_ready: payment.pixReady,
      webhook_ready: payment.webhookReady,
      webhook_secret_configured: payment.webhookSecretConfigured,
      webhook_url_valid: payment.webhookUrlValid,
      status_polling_requires_permission: 'TRANSPARENT:READ',
      setup_missing: payment.missing
    }
  });
});

app.get('/api/products', (_req, res) => {
  const products = db.prepare(`SELECT id,name,category AS cat,price_cents,icon,description AS "desc",stock,image_data,featured,
    CASE WHEN offer_price_cents IS NOT NULL AND offer_expires_at IS NOT NULL AND datetime(offer_expires_at)>datetime('now') THEN offer_price_cents ELSE NULL END AS offer_price_cents,
    CASE WHEN offer_price_cents IS NOT NULL AND offer_expires_at IS NOT NULL AND datetime(offer_expires_at)>datetime('now') THEN offer_expires_at ELSE NULL END AS offer_expires_at
    FROM products WHERE active=1 ORDER BY featured DESC,id`).all()
    .map(p => ({ ...p, base_price: p.price_cents / 100, price: (p.offer_price_cents || p.price_cents) / 100, price_cents: undefined, offer_price_cents: p.offer_price_cents == null ? undefined : p.offer_price_cents / 100 }));
  res.set('Cache-Control', 'no-store').json(products);
});

// Catálogo só pode ser alterado por chamada autenticada do servidor/painel administrativo seguro.
app.post('/api/admin/products', adminOnly, (req, res) => {
  const { name, cat, price, icon = '🎮', desc = '' } = req.body || {};
  const priceCents = cents(price);
  const items = req.body?.items === undefined ? [] : req.body.items;
  if (typeof name !== 'string' || !name.trim() || name.length > 120 ||
      !['Steam','Roblox'].includes(cat) || !Number.isSafeInteger(priceCents) ||
      priceCents < MIN_PIX_CENTS || priceCents > MAX_MONEY_CENTS ||
      !Array.isArray(items) || items.length > 100 ||
      !items.every(v => typeof v === 'string' && v.trim().length >= 4 && v.trim().length <= 500) ||
      (req.body?.stock !== undefined && req.body.stock !== 0) ||
      typeof icon !== 'string' || typeof desc !== 'string') {
    return res.status(400).json({ error: 'INVALID_PRODUCT_OR_STOCK', message: 'Informe nome, categoria, preço e até 100 códigos digitais reais (um por linha). O estoque é calculado pelos códigos cadastrados.' });
  }
  try {
    const create = db.transaction(() => {
      const result = db.prepare('INSERT INTO products(name,category,price_cents,icon,description,stock,featured) VALUES(?,?,?,?,?,?,1)')
        .run(name.trim(), cat, priceCents, icon.slice(0,12), desc.slice(0,2000), 0);
      const productId = result.lastInsertRowid;
      if (items.length) {
        const add = db.prepare('INSERT INTO digital_inventory(product_id,secret) VALUES(?,?)');
        items.forEach(value => add.run(productId, value.trim()));
      }
      const available = db.prepare("SELECT COUNT(*) AS n FROM digital_inventory WHERE product_id=? AND status='available'").get(productId).n;
      db.prepare('UPDATE products SET stock=? WHERE id=?').run(available, productId);
      return { id: productId, available };
    });
    const created = create();
    auditAdmin(req,'product.create','product',created.id,{category:cat,price_cents:priceCents,initial_stock:created.available});
    res.status(201).json({ id: created.id, added: items.length, available: created.available });
  } catch (_error) {
    res.status(409).json({ error: 'DUPLICATE_OR_INVALID_ITEM', message: 'Um ou mais códigos são inválidos ou já estão cadastrados. Nenhum estoque foi adicionado.' });
  }
});

app.patch('/api/admin/products/:id', adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const p = db.prepare('SELECT * FROM products WHERE id=?').get(id);
  if (!p) return res.sendStatus(404);
  const name = req.body.name === undefined ? p.name : String(req.body.name).trim();
  const cat = req.body.cat === undefined ? p.category : req.body.cat;
  const price = req.body.price === undefined ? p.price_cents : cents(req.body.price);
  const icon = req.body.icon === undefined ? p.icon : String(req.body.icon);
  const desc = req.body.desc === undefined ? p.description : String(req.body.desc);
  const items = req.body.digital_items === undefined ? [] : req.body.digital_items;
  if (!name || name.length > 120 || !['Steam','Roblox'].includes(cat) ||
      !Number.isSafeInteger(price) || price < MIN_PIX_CENTS || price > MAX_MONEY_CENTS ||
      !Array.isArray(items) || items.length > 100 ||
      !items.every(v => typeof v === 'string' && v.trim().length >= 4 && v.trim().length <= 500) ||
      req.body.stock !== undefined) {
    return res.status(400).json({ error: 'INVALID_PRODUCT_OR_STOCK', message: 'Confira os dados. Para aumentar o estoque, adicione códigos digitais reais no campo de estoque desta edição.' });
  }
  try {
    const update = db.transaction(() => {
      db.prepare('UPDATE products SET name=?,category=?,price_cents=?,icon=?,description=? WHERE id=?')
        .run(name,cat,price,icon.slice(0,12),desc.slice(0,2000),id);
      if (items.length) {
        const add = db.prepare('INSERT INTO digital_inventory(product_id,secret) VALUES(?,?)');
        items.forEach(value => add.run(id, value.trim()));
      }
      const available = db.prepare("SELECT COUNT(*) AS n FROM digital_inventory WHERE product_id=? AND status='available'").get(id).n;
      db.prepare('UPDATE products SET stock=? WHERE id=?').run(available,id);
      return available;
    });
    const available = update();
    auditAdmin(req,'product.update','product',id,{category:cat,price_cents:price,inventory_added:items.length,available});
    res.json({ ok:true, added:items.length, available });
  } catch (_error) {
    res.status(409).json({ error:'DUPLICATE_OR_INVALID_ITEM', message:'Um ou mais códigos são inválidos ou já estão cadastrados. As alterações não foram aplicadas.' });
  }
});

app.put('/api/admin/products/:id/image',adminOnly,(req,res)=>{
  const id=Number(req.params.id),product=db.prepare('SELECT id FROM products WHERE id=? AND active=1').get(id);
  if(!product)return res.sendStatus(404);
  const image= req.body?.image_data;
  if(image!==null && (typeof image!=='string' || image.length>1400000 ||
     !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image))) {
    return res.status(400).json({error:'INVALID_IMAGE',message:'Envie PNG, JPG ou WEBP de até 1 MB.'});
  }
  db.prepare('UPDATE products SET image_data=? WHERE id=?').run(image,id);
  auditAdmin(req,image?'product.image.update':'product.image.remove','product',id,{has_image:Boolean(image)});
  res.json({ok:true,has_image:Boolean(image)});
});
app.patch('/api/admin/products/:id/featured',adminOnly,(req,res)=>{
  const id=Number(req.params.id),featured=req.body?.featured===true?1:req.body?.featured===false?0:-1;
  if(featured<0)return res.status(400).json({error:'INVALID_FEATURED'});
  const result=db.prepare('UPDATE products SET featured=? WHERE id=? AND active=1').run(featured,id);
  if(!result.changes)return res.sendStatus(404);
  auditAdmin(req,featured?'product.feature':'product.unfeature','product',id,{featured:Boolean(featured)});
  res.json({ok:true,featured:Boolean(featured)});
});
app.patch('/api/admin/products/:id/offer',adminOnly,(req,res)=>{
  const id=Number(req.params.id),product=db.prepare('SELECT id,price_cents FROM products WHERE id=? AND active=1').get(id);
  if(!product)return res.sendStatus(404);
  if(req.body?.clear===true){
    db.prepare('UPDATE products SET offer_price_cents=NULL,offer_expires_at=NULL WHERE id=?').run(id);
    auditAdmin(req,'product.offer.remove','product',id);
    return res.json({ok:true,offer:null});
  }
  const offer=cents(req.body?.price),expires=String(req.body?.expires_at||'');
  const expiry=Date.parse(expires);
  if(!Number.isSafeInteger(offer)||offer<MIN_PIX_CENTS||offer>=product.price_cents||!Number.isFinite(expiry)||expiry<=Date.now()||expiry>Date.now()+90*24*60*60*1000)
    return res.status(400).json({error:'INVALID_OFFER',message:'A oferta deve ser menor que o preço normal e vencer em até 90 dias.'});
  db.prepare('UPDATE products SET offer_price_cents=?,offer_expires_at=? WHERE id=?').run(offer,new Date(expiry).toISOString(),id);
  auditAdmin(req,'product.offer.set','product',id,{offer_price_cents:offer,expires_at:new Date(expiry).toISOString()});
  res.json({ok:true,offer_price:Number(money(offer)),expires_at:new Date(expiry).toISOString()});
});


app.delete('/api/admin/products/:id', adminOnly, (req, res) => {
  const id=Number(req.params.id),result=db.prepare('UPDATE products SET active=0 WHERE id=?').run(id);
  if(!result.changes)return res.sendStatus(404);
  auditAdmin(req,'product.archive','product',id);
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



app.get('/api/admin/products',adminOnly,(_req,res)=>{
  const rows=db.prepare(`SELECT p.id,p.name,p.category AS cat,p.price_cents,p.icon,p.description AS "desc",p.stock,p.active,
    COALESCE(SUM(CASE WHEN d.status='available' THEN 1 ELSE 0 END),0) AS available_codes,
    COALESCE(SUM(CASE WHEN d.status='reserved' THEN 1 ELSE 0 END),0) AS reserved_codes,
    COALESCE(SUM(CASE WHEN d.status='delivered' THEN 1 ELSE 0 END),0) AS delivered_codes
    ,p.image_data,p.featured,p.offer_price_cents,p.offer_expires_at
    FROM products p LEFT JOIN digital_inventory d ON d.product_id=p.id GROUP BY p.id ORDER BY p.id DESC`).all();
  res.set('Cache-Control','no-store').json(rows.map(p=>({...p,price:Number(money(p.price_cents)),price_cents:undefined})));
});
app.delete('/api/admin/products/:id/digital-items/:itemId',adminOnly,(req,res)=>{
  const productId=Number(req.params.id),itemId=Number(req.params.itemId);
  const result=db.prepare("DELETE FROM digital_inventory WHERE id=? AND product_id=? AND status='available'").run(itemId,productId);
  if(!result.changes)return res.status(409).json({error:'ITEM_NOT_REMOVABLE',message:'Somente códigos disponíveis podem ser removidos.'});
  const available=db.prepare("SELECT COUNT(*) AS n FROM digital_inventory WHERE product_id=? AND status='available'").get(productId).n;
  db.prepare('UPDATE products SET stock=? WHERE id=?').run(available,productId);
  auditAdmin(req,'inventory.remove','product',productId,{item_id:itemId,available});
  res.json({ok:true,available});
});
app.get('/api/admin/orders',adminOnly,(req,res)=>{
  const status=String(req.query.status||''),page=Math.max(1,Math.min(10000,Number(req.query.page)||1)),limit=50,offset=(page-1)*50;
  if(status&&!['pending','paid','rejected','cancelled'].includes(status))return res.status(400).json({error:'INVALID_STATUS'});
  const where=status?'WHERE status=?':'',args=status?[status]:[];
  const total=db.prepare(`SELECT COUNT(*) AS n FROM orders ${where}`).get(...args).n;
  const rows=db.prepare(`SELECT id,status,amount_cents,payer_email,created_at,paid_at,user_id,
    (SELECT COUNT(*) FROM order_items i WHERE i.order_id=orders.id) AS line_count,
    (SELECT COALESCE(SUM(quantity),0) FROM order_items i WHERE i.order_id=orders.id) AS units
    FROM orders ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args,limit,offset);
  res.set('Cache-Control','no-store').json({orders:rows.map(o=>({...o,amount:Number(money(o.amount_cents)),amount_cents:undefined})),page,limit,total});
});
app.get('/api/admin/orders/:id',adminOnly,(req,res)=>{
  const order=db.prepare('SELECT id,status,amount_cents,currency,payer_email,created_at,paid_at,user_id,coupon_code,discount_cents,redeemed_points FROM orders WHERE id=?').get(req.params.id);
  if(!order)return res.sendStatus(404);
  const items=db.prepare('SELECT product_id,product_name,unit_price_cents,quantity FROM order_items WHERE order_id=?').all(order.id).map(i=>({...i,unit_price:Number(money(i.unit_price_cents)),unit_price_cents:undefined}));
  res.set('Cache-Control','no-store').json({...order,amount:Number(money(order.amount_cents)),amount_cents:undefined,items});
});
app.get('/api/admin/inventory/:productId/items',adminOnly,(req,res)=>{
  const productId=Number(req.params.productId);
  if(!Number.isSafeInteger(productId)||productId<1)return res.status(400).json({error:'INVALID_PRODUCT'});
  const rows=db.prepare("SELECT id,status FROM digital_inventory WHERE product_id=? ORDER BY id DESC LIMIT 200").all(productId);
  res.set('Cache-Control','no-store').json(rows);
});
// Diagnóstico isolado do provedor: cria somente uma cobrança de R$ 1,00 no Sandbox.
 // Não cria pedido, não reserva estoque e não libera produto.
app.post('/api/admin/pix-test',adminOnly,rateLimit('admin-pix-test',3,15*60*1000),async (_req,res)=>{
  const config=paymentConfiguration();
  if(!config.pixReady||!config.sandboxKey){
    return res.status(503).json({error:'PIX_SANDBOX_NOT_READY',message:'O teste exige uma chave AbacatePay do Modo Teste (abc_dev_).'});
  }
  try{
    const externalId='frost-store-pix-test-'+crypto.randomUUID();
    const response=await fetch('https://api.abacatepay.com/v2/transparents/create',{
      method:'POST',
      headers:{
        Authorization:'Bearer '+process.env.ABACATEPAY_API_KEY,
        'Content-Type':'application/json'
      },
      body:JSON.stringify({
        method:'PIX',
        data:{
          amount:123,
          description:'Teste de integração Pix FROST STORE',
          expiresIn:600,
          externalId,
          metadata:{purpose:'admin_pix_diagnostic',externalId}
        }
      }),
      signal:AbortSignal.timeout(20000)
    });
    const payload=await response.json().catch(()=>({}));
    const charge=payload?.data;
    if(!response.ok){
      const detail=typeof payload?.error==='string'
        ? payload.error
        : typeof payload?.error?.message==='string'
          ? payload.error.message
          : typeof payload?.message==='string'
            ? payload.message
            : '';
      const permissionError=response.status===401||response.status===403;
      return res.status(502).json({
        error:permissionError?'ABACATEPAY_KEY_OR_PERMISSION':'ABACATEPAY_PROVIDER_ERROR',
        provider_status:response.status,
        message:permissionError
          ? 'A AbacatePay recusou a chave ou a permissão. Um responsável deve conferir se esta chave Sandbox tem TRANSPARENT:CREATE.'
          : (detail||'A AbacatePay não conseguiu criar a cobrança de teste.')
      });
    }
    if(!charge?.id||charge.status!=='PENDING'||charge.devMode!==true||!charge.brCode||!charge.brCodeBase64){
      return res.status(502).json({
        error:'ABACATEPAY_UNEXPECTED_RESPONSE',
        message:'A AbacatePay respondeu, mas não retornou todos os campos esperados para um QR Pix de teste.'
      });
    }
    res.set('Cache-Control','no-store').status(201).json({
      ok:true,
      sandbox:true,
      amount:1.23,
      payment_id:String(charge.id),
      status:charge.status,
      qr_code:charge.brCode,
      qr_code_base64:charge.brCodeBase64,
      expires_at:charge.expiresAt||null
    });
  }catch(_error){
    res.status(502).json({
      error:'ABACATEPAY_UNAVAILABLE',
      message:'Não foi possível conectar à AbacatePay agora. Nenhuma cobrança de teste foi confirmada.'
    });
  }
});

app.get('/api/admin/inventory',adminOnly,(_req,res)=>{
  const rows=db.prepare(`SELECT p.id,p.name,p.category AS cat,p.stock,
    COALESCE(SUM(CASE WHEN d.status='available' THEN 1 ELSE 0 END),0) AS available,
    COALESCE(SUM(CASE WHEN d.status='reserved' THEN 1 ELSE 0 END),0) AS reserved,
    COALESCE(SUM(CASE WHEN d.status='delivered' THEN 1 ELSE 0 END),0) AS delivered
    FROM products p LEFT JOIN digital_inventory d ON d.product_id=p.id WHERE p.active=1 GROUP BY p.id ORDER BY p.name`).all();
  res.set('Cache-Control','no-store').json(rows);
});
app.get('/api/admin/reports',adminOnly,(req,res)=>{
  const from=String(req.query.from||'').slice(0,10),to=String(req.query.to||'').slice(0,10);
  const validDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(v)&&!Number.isNaN(Date.parse(v+'T00:00:00Z'));
  if((from&&!validDate(from))||(to&&!validDate(to))||(from&&to&&from>to))return res.status(400).json({error:'INVALID_DATE_RANGE'});
  const clauses=["o.status='paid'"],args=[];
  if(from){clauses.push("date(o.paid_at)>=date(?)");args.push(from)}
  if(to){clauses.push("date(o.paid_at)<=date(?)");args.push(to)}
  const where='WHERE '+clauses.join(' AND ');
  const totals=db.prepare(`SELECT COUNT(*) AS orders,COALESCE(SUM(o.amount_cents),0) AS revenue_cents FROM orders o ${where}`).get(...args);
  const daily=db.prepare(`SELECT date(o.paid_at) AS day,COUNT(*) AS orders,COALESCE(SUM(o.amount_cents),0) AS revenue_cents FROM orders o ${where} GROUP BY date(o.paid_at) ORDER BY day DESC LIMIT 90`).all(...args).map(x=>({...x,revenue:Number(money(x.revenue_cents)),revenue_cents:undefined}));
  const top=db.prepare(`SELECT i.product_id,i.product_name,SUM(i.quantity) AS units,SUM(i.quantity*i.unit_price_cents) AS gross_cents FROM order_items i JOIN orders o ON o.id=i.order_id ${where} GROUP BY i.product_id,i.product_name ORDER BY units DESC LIMIT 10`).all(...args).map(x=>({...x,gross:Number(money(x.gross_cents)),gross_cents:undefined}));
  res.set('Cache-Control','no-store').json({orders:totals.orders,revenue:Number(money(totals.revenue_cents)),daily,top_products:top});
});
app.get('/api/admin/audit',adminOnly,(req,res)=>{
  const rows=db.prepare('SELECT id,action,entity_type,entity_id,details_json,created_at FROM admin_audit_log ORDER BY id DESC LIMIT 100').all();
  res.set('Cache-Control','no-store').json(rows.map(x=>({...x,details:JSON.parse(x.details_json||'{}'),details_json:undefined})));
});

app.post('/api/auth/register',rateLimit('auth-register',5,60*60*1000),(req,res)=>{
  const email=String(req.body?.email||'').trim().toLowerCase();
  const password=String(req.body?.password||'');
  const name=String(req.body?.name||'').trim().slice(0,80);
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>200||password.length<10||password.length>200)
    return res.status(400).json({error:'INVALID_REGISTRATION',message:'Informe e-mail válido e senha com pelo menos 10 caracteres.'});
  const salt=crypto.randomBytes(16).toString('hex');
  const hash=crypto.scryptSync(password,salt,64).toString('hex');
  try{
    const result=db.prepare('INSERT INTO users(email,password_salt,password_hash,display_name) VALUES(?,?,?,?)').run(email,salt,hash,name);
    setSession(req,res,result.lastInsertRowid);
    res.set('Cache-Control','no-store').status(201).json({user:{id:result.lastInsertRowid,email,name,points:0}});
  }catch(_e){res.status(409).json({error:'EMAIL_IN_USE'});}
});
app.post('/api/auth/login',rateLimit('auth-login',10,15*60*1000),(req,res)=>{
  const email=String(req.body?.email||'').trim().toLowerCase(),password=String(req.body?.password||'');
  const user=db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if(!user||password.length>200)return res.status(401).json({error:'INVALID_CREDENTIALS'});
  const actual=crypto.scryptSync(password,user.password_salt,64);
  const expected=Buffer.from(user.password_hash,'hex');
  if(actual.length!==expected.length||!crypto.timingSafeEqual(actual,expected))return res.status(401).json({error:'INVALID_CREDENTIALS'});
  setSession(req,res,user.id);
  res.set('Cache-Control','no-store').json({user:{id:user.id,email:user.email,name:user.display_name}});
});
app.post('/api/auth/logout',(req,res)=>{
  const token=readCookie(req,'frost_session');
  if(token)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(token).digest('hex'));
  res.setHeader('Set-Cookie','frost_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');
  res.sendStatus(204);
});
app.get('/api/auth/me',requireUser,(req,res)=>{
  const points=db.prepare('SELECT COALESCE(SUM(points),0) AS n FROM points_ledger WHERE user_id=?').get(req.user.id).n;
  res.set('Cache-Control','no-store').json({user:req.user,points});
});
app.get('/api/account/orders',requireUser,(req,res)=>{
  const orders=db.prepare('SELECT id,status,amount_cents,created_at,paid_at FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 50').all(req.user.id);
  res.set('Cache-Control','no-store').json(orders.map(o=>({...o,amount:Number(money(o.amount_cents)),amount_cents:undefined})));
});
app.get('/api/account/points',requireUser,(req,res)=>{
  const rows=db.prepare('SELECT points,order_id,created_at FROM points_ledger WHERE user_id=? ORDER BY id DESC LIMIT 100').all(req.user.id);
  const earned=db.prepare('SELECT COALESCE(SUM(points),0) AS n FROM points_ledger WHERE user_id=?').get(req.user.id).n;
  const spent=db.prepare("SELECT COALESCE(SUM(points),0) AS n FROM point_redemptions WHERE user_id=? AND status IN ('reserved','used')").get(req.user.id).n;
  const total=earned-spent;
  const redemptions=db.prepare('SELECT order_id,points,status FROM point_redemptions WHERE user_id=? ORDER BY created_at DESC LIMIT 100').all(req.user.id);
  res.set('Cache-Control','no-store').json({balance:total,entries:rows,redemptions});
});
app.post('/api/reviews',requireUser,(req,res)=>{
  const productId=Number(req.body?.product_id),orderId=String(req.body?.order_id||''),rating=Number(req.body?.rating),comment=String(req.body?.comment||'').trim().slice(0,1000);
  if(!Number.isSafeInteger(productId)||!Number.isInteger(rating)||rating<1||rating>5)return res.status(400).json({error:'INVALID_REVIEW'});
  const purchase=db.prepare("SELECT 1 FROM orders o JOIN order_items i ON i.order_id=o.id WHERE o.id=? AND o.user_id=? AND o.status='paid' AND i.product_id=?").get(orderId,req.user.id,productId);
  if(!purchase)return res.status(403).json({error:'PURCHASE_REQUIRED'});
  try{db.prepare('INSERT INTO product_reviews(product_id,user_id,order_id,rating,comment) VALUES(?,?,?,?,?)').run(productId,req.user.id,orderId,rating,comment);res.status(201).json({ok:true});}
  catch(_e){res.status(409).json({error:'REVIEW_ALREADY_EXISTS'});}
});
app.get('/api/products/:id/reviews',(req,res)=>{
 const rows=db.prepare('SELECT r.rating,r.comment,r.created_at,u.display_name FROM product_reviews r JOIN users u ON u.id=r.user_id WHERE r.product_id=? ORDER BY r.created_at DESC LIMIT 50').all(Number(req.params.id));
 res.json(rows);
});
app.get('/api/products/:id/review-orders',requireUser,(req,res)=>{
 const productId=Number(req.params.id);
 if(!Number.isSafeInteger(productId)||productId<1)return res.status(400).json({error:'INVALID_PRODUCT'});
 const rows=db.prepare("SELECT o.id,o.paid_at FROM orders o JOIN order_items i ON i.order_id=o.id LEFT JOIN product_reviews r ON r.order_id=o.id AND r.product_id=i.product_id AND r.user_id=o.user_id WHERE o.user_id=? AND o.status='paid' AND i.product_id=? AND r.id IS NULL ORDER BY o.paid_at DESC LIMIT 30").all(req.user.id,productId);
 res.set('Cache-Control','no-store').json(rows);
});
app.post('/api/admin/coupons',adminOnly,(req,res)=>{
 const code=String(req.body?.code||'').trim().toUpperCase(),discount=Number(req.body?.discount_percent),max=Number(req.body?.max_uses||100),rawExpiry=req.body?.expires_at?String(req.body.expires_at):'';
 const expiryMs=rawExpiry?Date.parse(rawExpiry):NaN;
 const expires=rawExpiry&&Number.isFinite(expiryMs)?new Date(expiryMs).toISOString():null;
 if(!/^[A-Z0-9_-]{3,24}$/.test(code)||!Number.isInteger(discount)||discount<1||discount>80||!Number.isInteger(max)||max<1||max>100000||(rawExpiry&&!expires))return res.status(400).json({error:'INVALID_COUPON'});
 try{db.prepare('INSERT INTO coupons(code,discount_percent,max_uses,expires_at) VALUES(?,?,?,?)').run(code,discount,max,expires);auditAdmin(req,'coupon.create','coupon',code,{discount_percent:discount,max_uses:max});res.status(201).json({ok:true});}
 catch(_e){res.status(409).json({error:'COUPON_EXISTS'});}
});
app.get('/api/admin/coupons',adminOnly,(_req,res)=>res.json(db.prepare('SELECT * FROM coupons ORDER BY code').all()));
app.patch('/api/admin/coupons/:code',adminOnly,(req,res)=>{
 const active=req.body?.active?1:0,code=String(req.params.code).toUpperCase();const result=db.prepare('UPDATE coupons SET active=? WHERE code=?').run(active,code);if(result.changes)auditAdmin(req,'coupon.toggle','coupon',code,{active:Boolean(active)});res.sendStatus(result.changes?204:404);
});
// Cria pedido usando somente IDs e quantidades; preço e estoque vêm do PostgreSQL.
app.post('/api/orders', rateLimit('create-order',15,15*60*1000), (req, res) => {
  if (!paymentConfiguration().pixReady) {
    return res.status(503).json({ error: 'CHECKOUT_NOT_CONFIGURED', message: 'Configure uma chave AbacatePay Sandbox com permissão TRANSPARENT:CREATE.' });
  }
  const { items, email } = req.body || {};
  const buyer = currentUser(req);
  const couponCode = String(req.body?.coupon_code||'').trim().toUpperCase();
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
        const offerActive = product.offer_price_cents && product.offer_expires_at && Date.parse(product.offer_expires_at) > Date.now();
        const unitPrice = offerActive ? product.offer_price_cents : product.price_cents;
        if (!Number.isSafeInteger(unitPrice) || unitPrice < MIN_PIX_CENTS || unitPrice > MAX_MONEY_CENTS) throw new Error('INVALID_PRICE');
        total += unitPrice * qty;
        if (!Number.isSafeInteger(total) || total > MAX_MONEY_CENTS) throw new Error('INVALID_TOTAL');
        lines.push({ product, qty, digital, unit_price_cents: unitPrice });
      }
      if (total < MIN_PIX_CENTS || total > MAX_MONEY_CENTS) throw new Error('INVALID_TOTAL');
      let discount=0;
      if(couponCode){
        const coupon=db.prepare("SELECT * FROM coupons WHERE code=? AND active=1 AND used_count+reserved_count<max_uses AND (expires_at IS NULL OR expires_at>=CURRENT_TIMESTAMP)").get(couponCode);
        if(!coupon)throw new Error('INVALID_COUPON');
        discount=Math.floor(total*coupon.discount_percent/100);
        const reserved=db.prepare('UPDATE coupons SET reserved_count=reserved_count+1 WHERE code=? AND active=1 AND used_count+reserved_count<max_uses').run(couponCode);
        if(reserved.changes!==1)throw new Error('INVALID_COUPON');
      }
      total-=discount;
      let redeemedPoints=0;
      if(buyer && req.body?.redeem_points){
        const requested=Number(req.body.redeem_points);
        if(!Number.isSafeInteger(requested)||requested<1000||requested%1000!==0)throw new Error('INVALID_POINTS_REDEMPTION');
        const earned=db.prepare('SELECT COALESCE(SUM(points),0) AS n FROM points_ledger WHERE user_id=?').get(buyer.id).n;
        const spent=db.prepare("SELECT COALESCE(SUM(points),0) AS n FROM point_redemptions WHERE user_id=? AND status IN ('reserved','used')").get(buyer.id).n;
        const available=earned-spent;
        const maxByTotal=Math.floor(Math.max(0,total-100)/100)*1000;
        redeemedPoints=Math.min(requested,available,maxByTotal);
        if(redeemedPoints!==requested)throw new Error('INSUFFICIENT_POINTS');
        discount+=Math.floor(redeemedPoints/1000)*100;
        total-=Math.floor(redeemedPoints/1000)*100;
      } else if(req.body?.redeem_points){throw new Error('LOGIN_REQUIRED_FOR_POINTS')}
      if (!Number.isSafeInteger(total) || total < MIN_PIX_CENTS || total > MAX_MONEY_CENTS) throw new Error('INVALID_TOTAL');
      db.prepare('INSERT INTO orders(id,amount_cents,payer_email,access_token_hash,user_id,coupon_code,discount_cents,redeemed_points) VALUES(?,?,?,?,?,?,?,?)').run(orderId,total,email.trim().toLowerCase(),accessHash,buyer?.id||null,couponCode||null,discount,redeemedPoints);
      if(redeemedPoints)db.prepare("INSERT INTO point_redemptions(order_id,user_id,points,status) VALUES(?,?,?,'reserved')").run(orderId,buyer.id,redeemedPoints);
      for (const { product, qty, digital } of lines) {
        const changed = db.prepare('UPDATE products SET stock=stock-? WHERE id=? AND stock>=?').run(qty, product.id, qty);
        if (changed.changes !== 1) throw new Error('OUT_OF_STOCK');
        const reserve=db.prepare("UPDATE digital_inventory SET status='reserved',order_id=? WHERE id=? AND status='available'");
        digital.forEach(item=>{if(reserve.run(orderId,item.id).changes!==1)throw new Error('DIGITAL_STOCK_UNAVAILABLE')});
      }
      const addLine = db.prepare('INSERT INTO order_items(order_id,product_id,product_name,unit_price_cents,quantity) VALUES(?,?,?,?,?)');
      lines.forEach(({product,qty,unit_price_cents}) => addLine.run(orderId,product.id,product.name,unit_price_cents,qty));
      return total;
    });
    const total = create();
    res.status(201).json({ order_id: orderId, access_token: accessToken, amount: Number(money(total)), currency: 'BRL', status: 'pending' });
  } catch (err) {
    const knownErrors = {
      OUT_OF_STOCK: 'Este produto está sem estoque disponível. O pedido e o QR Pix não podem ser criados até haver itens digitais disponíveis.',
      DIGITAL_STOCK_UNAVAILABLE: 'Não há códigos digitais livres suficientes para este pedido.',
      INVALID_COUPON: 'O cupom informado não está ativo ou não tem mais usos disponíveis.',
      INVALID_PRICE: 'O preço deste produto está fora do intervalo aceito para o Pix.',
      INVALID_TOTAL: 'O total do pedido deve ser de pelo menos R$ 1,00 e caber no limite de armazenamento do sistema.'
    };
    const code = knownErrors[err.message] ? err.message : 'ORDER_REJECTED';
    res.status(knownErrors[err.message] ? 409 : 400).json({
      error: code,
      message: knownErrors[err.message] || 'Não foi possível criar o pedido. Confira os dados e tente novamente.'
    });
  }
});

// A cobrança Pix só é criada no servidor. Token e documento do pagador nunca ficam no HTML.
app.post('/api/orders/:id/pix', rateLimit('create-pix',10,15*60*1000), async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.sendStatus(404);
  if (order.status !== 'pending') return res.status(409).json({ error: 'ORDER_NOT_PENDING' });
  if (!paymentConfiguration().pixReady) {
    return res.status(503).json({ error: 'PIX_NOT_CONFIGURED', message: 'Configure uma chave AbacatePay Sandbox com permissão TRANSPARENT:CREATE.' });
  }
  if (order.payment_id || order.payment_attempted_at) return res.status(409).json({ error: 'PIX_ALREADY_CREATED_OR_PENDING', message: 'A solicitação de Pix já foi iniciada. Aguarde a confirmação ou fale com o suporte antes de tentar novamente.' });
  db.prepare('UPDATE orders SET payment_attempted_at=CURRENT_TIMESTAMP WHERE id=? AND status=\'pending\' AND payment_attempted_at IS NULL').run(order.id);
  try {
    const response = await fetch('https://api.abacatepay.com/v2/transparents/create', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.ABACATEPAY_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        method: 'PIX',
        data: {
          amount: order.amount_cents,
          description: 'Pedido FROST STORE ' + order.id,
          expiresIn: 1800,
          externalId: order.id,
          metadata: { frostOrderId: order.id }
        }
      }),
      signal: AbortSignal.timeout(20000)
    });
    const payload = await response.json().catch(() => ({}));
    const charge = payload?.data;
    if (!response.ok || !charge?.id || charge.status !== 'PENDING' || charge.devMode !== true ||
        !charge.brCode || !charge.brCodeBase64) {
      if (response.status >= 400 && response.status < 500) {
        db.prepare('UPDATE orders SET payment_attempted_at=NULL WHERE id=? AND status=\'pending\' AND payment_id IS NULL').run(order.id);
        releaseReservedOrder(order.id, 'rejected');
      }
      return res.status(502).json({
        error: 'PAYMENT_PROVIDER_ERROR',
        message: payload?.error?.message || payload?.error || 'A AbacatePay não retornou uma cobrança de teste válida.'
      });
    }
    db.prepare('UPDATE orders SET payment_id=? WHERE id=? AND status=\'pending\' AND payment_id IS NULL')
      .run(String(charge.id), order.id);
    res.status(201).json({
      payment_id: String(charge.id),
      status: charge.status,
      qr_code: charge.brCode,
      qr_code_base64: charge.brCodeBase64,
      expires_at: charge.expiresAt || null,
      provider: 'abacatepay'
    });
  } catch (_err) {
    // Resultado de rede é incerto: não liberar estoque nem permitir nova cobrança duplicada.
    res.status(502).json({ error: 'PAYMENT_PROVIDER_UNAVAILABLE', message: 'Não foi possível confirmar a resposta da AbacatePay. Não tente pagar novamente; aguarde ou fale com o suporte.' });
  }
});

function releaseReservedOrder(orderId, status) {
  const release = db.transaction(() => {
    const changed = db.prepare("UPDATE orders SET status=? WHERE id=? AND status='pending'").run(status, orderId);
    if (changed.changes !== 1) return;
    const lines = db.prepare('SELECT product_id,quantity FROM order_items WHERE order_id=?').all(orderId);
    lines.forEach(line => db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(line.quantity,line.product_id));
    db.prepare("UPDATE digital_inventory SET status='available',order_id=NULL WHERE order_id=? AND status='reserved'").run(orderId);
    const coupon=db.prepare('SELECT coupon_code FROM orders WHERE id=?').get(orderId);
    if(coupon?.coupon_code)db.prepare('UPDATE coupons SET reserved_count=MAX(0,reserved_count-1) WHERE code=?').run(coupon.coupon_code);
    db.prepare("DELETE FROM point_redemptions WHERE order_id=? AND status='reserved'").run(orderId);
  });
  release();
}

// Corte único: pedidos pendentes sem cobrança vinculada são cancelados e suas reservas liberadas. Cobranças antigas com ID são preservadas para conferência manual.
if (!db.prepare("SELECT name FROM app_migrations WHERE name='abacatepay_cutover_v1'").get()) {
  const pendingOrders = db.prepare("SELECT id FROM orders WHERE status='pending' AND payment_id IS NULL").all();
  for (const pending of pendingOrders) releaseReservedOrder(pending.id, 'cancelled');
  db.prepare("INSERT INTO app_migrations(name) VALUES('abacatepay_cutover_v1')").run();
}

function confirmPaidOrderFromProvider(orderId, paymentId) {
  const confirm = db.transaction(() => {
    const current = db.prepare('SELECT status,payment_id FROM orders WHERE id=?').get(orderId);
    if (!current || current.status !== 'pending' || String(current.payment_id || '') !== String(paymentId)) return false;

    db.prepare("UPDATE orders SET status='paid',paid_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending' AND payment_id=?")
      .run(orderId, String(paymentId));
    db.prepare("UPDATE digital_inventory SET status='delivered' WHERE order_id=? AND status='reserved'").run(orderId);

    const paidOrder = db.prepare('SELECT user_id,amount_cents,coupon_code FROM orders WHERE id=?').get(orderId);
    if (paidOrder.coupon_code) {
      db.prepare('UPDATE coupons SET reserved_count=MAX(0,reserved_count-1),used_count=used_count+1 WHERE code=?')
        .run(paidOrder.coupon_code);
    }
    db.prepare("UPDATE point_redemptions SET status='used' WHERE order_id=? AND status='reserved'").run(orderId);
    if (paidOrder.user_id) {
      const points = Math.floor(paidOrder.amount_cents);
      if (points > 0) db.prepare('INSERT OR IGNORE INTO points_ledger(user_id,order_id,points) VALUES(?,?,?)').run(paidOrder.user_id,orderId,points);
    }
    return true;
  });
  return confirm();
}

function verifyAbacatePaySignature(rawBody, signature) {
  if (!Buffer.isBuffer(rawBody) || !signature) return false;
  // Chave pública oficial publicada pela AbacatePay para validar X-Webhook-Signature.
  const publicKey = 't9dXRhHHo3yDEj5pVDYz0frf7q6bMKyMRmxxCPIPp3RCplBfXRxqlC6ZpiWmOqj4L63qEaeUOtrCI8P0VMUgo6iIga2ri9ogaHFs0WIIywSMg0q7RmBfybe1E5XJcfC4IW3alNqym0tXoAKkzvfEjZxV6bE0oG2zJrNNYmUCKZyV0KZ3JS8Votf9EAWWYdiDkMkpbMdPggfh1EqHlVkMiTady6jOR3hyzGEHrIz2Ret0xHKMbiqkr9HS1JhNHDX9';
  const expected = crypto.createHmac('sha256', publicKey).update(rawBody).digest('base64');
  const a = Buffer.from(expected), b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/abacatepay/webhook', rateLimit('abacatepay-webhook',120,60*1000), (req, res) => {
    const config = paymentConfiguration();
    if (!config.webhookReady) return res.sendStatus(503);
    const expectedSecret = String(process.env.ABACATEPAY_WEBHOOK_SECRET || '');
    const receivedSecret = String(req.get('x-webhook-secret') || req.query.webhookSecret || '');
    const a = Buffer.from(receivedSecret), b = Buffer.from(expectedSecret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
    if (!verifyAbacatePaySignature(req.rawBody, req.get('x-webhook-signature'))) return res.sendStatus(401);

    const event = req.body;
    if (!event || typeof event !== 'object' || Array.isArray(event)) return res.sendStatus(400);
    if (event?.apiVersion !== 2 || event?.devMode !== true) return res.sendStatus(200);
    if (event.event !== 'transparent.completed') return res.sendStatus(200);
    const eventId = String(event.id || '');
    const charge = event?.data?.transparent;
    if (!eventId || eventId.length > 160 || !charge?.id) return res.sendStatus(400);

    try {
      const existing = db.prepare('SELECT event_id FROM processed_payment_events WHERE event_id=?').get(eventId);
      if (existing) return res.sendStatus(200);
      const orderId = String(charge.externalId || charge.metadata?.frostOrderId || '');
      const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
      if (!order || order.status !== 'pending' ||
          (order.payment_id && String(order.payment_id) !== String(charge.id)) ||
          Number(charge.amount) !== order.amount_cents ||
          !['PAID','APPROVED'].includes(String(charge.status))) return res.sendStatus(200);

      const approve = db.transaction(() => {
        const current = db.prepare('SELECT status,payment_id FROM orders WHERE id=?').get(order.id);
        if (!current || current.status !== 'pending' ||
            (current.payment_id && String(current.payment_id) !== String(charge.id))) return false;
        db.prepare('UPDATE orders SET payment_id=?,status=\'paid\',paid_at=CURRENT_TIMESTAMP WHERE id=? AND status=\'pending\'')
          .run(String(charge.id), order.id);
        db.prepare("UPDATE digital_inventory SET status='delivered' WHERE order_id=? AND status='reserved'").run(order.id);
        const paidOrder = db.prepare('SELECT user_id,amount_cents,coupon_code FROM orders WHERE id=?').get(order.id);
        if (paidOrder.coupon_code) db.prepare('UPDATE coupons SET reserved_count=MAX(0,reserved_count-1),used_count=used_count+1 WHERE code=?').run(paidOrder.coupon_code);
        db.prepare("UPDATE point_redemptions SET status='used' WHERE order_id=? AND status='reserved'").run(order.id);
        if (paidOrder.user_id) {
          const points = Math.floor(paidOrder.amount_cents);
          if (points > 0) db.prepare('INSERT OR IGNORE INTO points_ledger(user_id,order_id,points) VALUES(?,?,?)').run(paidOrder.user_id,order.id,points);
        }
        db.prepare('INSERT INTO processed_payment_events(event_id,payment_id) VALUES(?,?)').run(eventId,String(charge.id));
        return true;
      });
      approve();
      return res.sendStatus(200);
    } catch (_err) {
      return res.sendStatus(500);
    }
  });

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


app.get('/api/orders/:id/status', rateLimit('order-status',30,60*1000), async (req, res) => {
  let order = db.prepare('SELECT id,status,amount_cents,currency,created_at,paid_at,payment_id FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.sendStatus(404);

  // Fallback ao webhook: consulta o status oficial do Pix usando o ID salvo pelo servidor.
  // A chave precisa ter TRANSPARENT:READ. Só o provedor pode mudar o pedido para pago.
  let providerCheck = 'not_needed';
  if (order.status === 'pending' && order.payment_id && paymentConfiguration().pixReady) {
    try {
      const url = new URL('https://api.abacatepay.com/v2/transparents/check');
      url.searchParams.set('id', String(order.payment_id));
      const response = await fetch(url, {
        headers: { Authorization: 'Bearer ' + process.env.ABACATEPAY_API_KEY },
        signal: AbortSignal.timeout(10000)
      });
      const payload = await response.json().catch(() => ({}));
      const charge = payload?.data;
      if (response.ok && charge?.id === order.payment_id) {
        providerCheck = 'available';
        if (['PAID','APPROVED'].includes(String(charge.status))) {
          confirmPaidOrderFromProvider(order.id, order.payment_id);
        }
      } else if (response.status === 401 || response.status === 403) {
        providerCheck = 'permission_required';
      } else if (!response.ok) {
        providerCheck = 'temporarily_unavailable';
      } else {
        providerCheck = 'unconfirmed';
      }
    } catch (_error) {
      providerCheck = 'temporarily_unavailable';
    }
    order = db.prepare('SELECT id,status,amount_cents,currency,created_at,paid_at,payment_id FROM orders WHERE id=?').get(req.params.id);
  }

  res.set('Cache-Control','no-store').json({
    ...order,
    amount: Number(money(order.amount_cents)),
    amount_cents: undefined,
    payment_id: undefined,
    provider_status_check: providerCheck
  });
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

// Os backups e a restauração do PostgreSQL são gerenciados pelo Neon.
const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => console.log(`FROST STORE backend PostgreSQL em http://localhost:${port}`));

function shutdown(signal) {
  console.log(`[server] Recebido ${signal}; encerrando conexões.`);
  server.close(() => {
    try { db.close(); } catch (error) { console.error('[database] Erro ao fechar conexão:', error.message); }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
