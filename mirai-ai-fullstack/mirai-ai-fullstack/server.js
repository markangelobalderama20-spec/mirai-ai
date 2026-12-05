require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ADMIN_KEY = process.env.ADMIN_KEY || 'mirai-admin-2026';

// Persistent file database (data/db.json)
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify({ users: {} }, null, 2));

function readDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return { users: {} };
  }
}
function writeDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function normalizeUserPlan(u) {
  if (!u) return { isPro: false, proExpiresAt: null, grantedModels: [] };
  const now = Date.now();
  const hasActiveTrial = typeof u.proExpiresAt === 'number' && u.proExpiresAt > now;
  const grantedModels = Array.isArray(u.grantedModels) ? u.grantedModels : [];
  return {
    isPro: hasActiveTrial,
    proExpiresAt: hasActiveTrial ? u.proExpiresAt : null,
    grantedModels: hasActiveTrial || grantedModels.length > 0 ? grantedModels : []
  };
}

// Clean page routes: Landing page at /, Chat app at /app
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
app.get('/app', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/landing', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/tools', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tools.html')));
app.get('/upgrade', (req, res) => res.sendFile(path.join(__dirname, 'public', 'upgrade.html')));

// Persistent user data endpoints
app.get('/api/user/data', (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Email required' });
  const db = readDb();
  const u = db.users[email] || null;
  if (!u) return res.json(null);
  const norm = normalizeUserPlan(u);
  u.paidPro = norm.isPro;
  u.plan = norm.isPro ? 'pro' : 'free';
  u.proExpiresAt = norm.proExpiresAt;
  u.grantedModels = norm.grantedModels;
  res.json(u);
});

app.post('/api/user/data', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Email required' });
  const db = readDb();
  const existing = db.users[email] || {};
  const incoming = req.body.data || {};
  const norm = normalizeUserPlan(existing);
  // Server-controlled trial & granted models
  incoming.paidPro = norm.isPro;
  incoming.plan = norm.isPro ? 'pro' : 'free';
  incoming.proExpiresAt = norm.proExpiresAt;
  incoming.grantedModels = norm.grantedModels;
  db.users[email] = incoming;
  writeDb(db);
  res.json({ ok: true });
});

// Admin endpoints
app.get('/api/admin/users', (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const db = readDb();
  const today = new Date().toISOString().slice(0, 10);
  const users = Object.entries(db.users || {}).map(([email, u]) => {
    const norm = normalizeUserPlan(u);
    return {
      email,
      plan: norm.isPro ? 'pro' : 'free',
      proExpiresAt: norm.proExpiresAt,
      grantedModels: norm.grantedModels,
      todayUsage: u?.usage?.date === today ? (u.usage.count || 0) : 0,
      threadCount: Array.isArray(u?.threads) ? u.threads.length : 0
    };
  });
  const payments = Array.isArray(db.payments) ? db.payments : [];
  res.json({ users, payments });
});

// Grant 3-day or 7-day free Pro access (no 30-day or lifetime) + free individual models
app.post('/api/admin/grant-access', (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Email required' });

  const allowedDays = [0, 3, 7];
  const days = allowedDays.includes(Number(req.body.days)) ? Number(req.body.days) : 0;
  const grantedModels = Array.isArray(req.body.grantedModels) ? req.body.grantedModels : [];

  const db = readDb();
  if (!db.users[email]) db.users[email] = {};

  if (days > 0) {
    const expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
    db.users[email].paidPro = true;
    db.users[email].plan = 'pro';
    db.users[email].proExpiresAt = expiresAt;
  } else if (req.body.revokeTrial) {
    db.users[email].paidPro = false;
    db.users[email].plan = 'free';
    db.users[email].proExpiresAt = null;
  }

  db.users[email].grantedModels = grantedModels;
  writeDb(db);
  res.json({ ok: true, email, days, proExpiresAt: db.users[email].proExpiresAt, grantedModels });
});

// Server-side SSE streaming Gemini proxy with auto-retry & fallback on high demand (503/429)
app.post('/api/chat/stream', async (req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(500).json({ error: { message: 'Server GEMINI_API_KEY is not configured.' } });
  }

  const candidates = [GEMINI_MODEL, 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
  const payload = JSON.stringify(req.body);
  let upstream = null;
  let lastErrText = '';

  try {
    for (const modelName of candidates) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(GEMINI_API_KEY)}`;
      upstream = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      });
      if (upstream.ok) break;
      lastErrText = await upstream.text();
      if (upstream.status !== 503 && upstream.status !== 429 && upstream.status !== 404) {
        return res.status(upstream.status).send(lastErrText);
      }
      await new Promise(r => setTimeout(r, 800));
    }

    if (!upstream || !upstream.ok) {
      return res.status(upstream ? upstream.status : 503).send(lastErrText || JSON.stringify({ error: { message: 'All models are currently busy. Please try again in a moment.' } }));
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const reader = upstream.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});


// Direct GCash/Maya config & instant auto-approval endpoint
app.get('/api/billing/config', (req, res) => {
  const hasGateway = Boolean((process.env.MAYA_PUBLIC_KEY || process.env.PAYMONGO_SECRET_KEY || process.env.PRO_CHECKOUT_URL || '').trim());
  res.json({
    hasGateway,
    gcash: (process.env.DIRECT_GCASH_NUMBER || '').trim(),
    maya: (process.env.DIRECT_MAYA_NUMBER || '').trim()
  });
});

app.post('/api/billing/direct-submit', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const referenceNo = String(req.body.referenceNo || '').trim().toUpperCase();
  const cycle = req.body.cycle === 'annual' ? 'annual' : 'monthly';
  const tier = ['standard', 'plus', 'max'].includes(req.body.tier) ? req.body.tier : 'standard';
  const method = req.body.method === 'maya' ? 'maya' : 'gcash';

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid account email is required.' });
  }
  if (!/^[A-Z0-9-]{8,32}$/.test(referenceNo)) {
    return res.status(400).json({ error: 'Invalid reference number format.' });
  }

  const tierPrices = {
    monthly: { standard: 299, plus: 599, max: 1499 },
    annual: { standard: 2499, plus: 4999, max: 12499 }
  };
  const amountPhp = tierPrices[cycle][tier];

  const db = readDb();
  if (!Array.isArray(db.payments)) db.payments = [];
  if (db.payments.some(p => p.referenceNo === referenceNo)) {
    return res.status(409).json({ error: 'This reference number has already been used.' });
  }

  db.payments.unshift({
    email,
    method,
    tier,
    cycle,
    amountPhp,
    referenceNo,
    status: 'pending',
    createdAt: Date.now()
  });

  writeDb(db);
  res.json({ ok: true, status: 'pending' });
});

// Admin confirm/reject payment -> confirmed buyers
app.post('/api/admin/verify-payment', (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const referenceNo = String(req.body.referenceNo || '').trim().toUpperCase();
  const action = req.body.action === 'confirm' ? 'confirm' : 'reject';
  const db = readDb();
  if (!Array.isArray(db.payments)) db.payments = [];
  const p = db.payments.find(x => x.referenceNo === referenceNo);
  if (!p) return res.status(404).json({ error: 'Payment not found' });

  if (!db.users[p.email]) db.users[p.email] = {};
  if (action === 'confirm') {
    const days = p.cycle === 'annual' ? 365 : 30;
    p.status = 'confirmed';
    p.confirmedAt = Date.now();
    db.users[p.email].paidPro = true;
    db.users[p.email].plan = 'pro';
    db.users[p.email].proExpiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
    db.users[p.email].grantedModels = ['mirai-reasoner', 'mirai-coder', 'mirai-strategist', 'mirai-ultra'];
  } else {
    p.status = 'rejected';
    db.users[p.email].paidPro = false;
    db.users[p.email].plan = 'free';
    db.users[p.email].proExpiresAt = null;
    db.users[p.email].grantedModels = [];
  }
  writeDb(db);
  res.json({ ok: true, payment: p });
});

// Paid upgrade checkout endpoint (supports MAYA_PUBLIC_KEY, PAYMONGO_SECRET_KEY, or PRO_CHECKOUT_URL)
app.post('/api/billing/checkout', async (req, res) => {
  const tierPrices = {
    monthly: { standard: 29900, plus: 59900, max: 149900 },
    annual: { standard: 249900, plus: 499900, max: 1249900 }
  };
  const cycle = req.body.cycle === 'annual' ? 'annual' : 'monthly';
  const tier = String(req.body.tier || 'standard');
  const amount = (tierPrices[cycle] && tierPrices[cycle][tier]) || 29900;
  const method = String(req.body.method || 'gcash');
  const mayaPublicKey = (process.env.MAYA_PUBLIC_KEY || '').trim();
  if (mayaPublicKey) {
    try {
      const origin = `${req.protocol}://${req.get('host')}`;
      const mayaBase = process.env.MAYA_ENV === 'sandbox'
        ? 'https://pg-sandbox.paymaya.com'
        : 'https://pg.paymaya.com';
      const auth = Buffer.from(`${mayaPublicKey}:`).toString('base64');
      const valuePhp = Math.round(amount / 100);
      const rrn = `MIRAI-${Date.now()}`;
      const mayaRes = await fetch(`${mayaBase}/checkout/v1/checkouts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${auth}`
        },
        body: JSON.stringify({
          totalAmount: { value: valuePhp, currency: 'PHP' },
          items: [{ name: `MIRAI Pro (${tier} · ${cycle})`, quantity: 1, totalAmount: { value: valuePhp } }],
          redirectUrl: {
            success: `${origin}/app?upgraded=1`,
            failure: `${origin}/upgrade?status=failed`,
            cancel: `${origin}/upgrade`
          },
          requestReferenceNumber: rrn
        })
      });
      const mayaData = await mayaRes.json();
      if (mayaData?.redirectUrl) {
        return res.json({ checkoutUrl: mayaData.redirectUrl });
      }
      return res.json({ checkoutUrl: null, message: mayaData?.message || 'Maya Checkout error.' });
    } catch (err) {
      return res.json({ checkoutUrl: null, message: err.message });
    }
  }

  const paymongoKey = (process.env.PAYMONGO_SECRET_KEY || '').trim();

  if (paymongoKey) {
    try {
      const origin = `${req.protocol}://${req.get('host')}`;
      const auth = Buffer.from(`${paymongoKey}:`).toString('base64');
      const pmRes = await fetch('https://api.paymongo.com/v1/checkout_sessions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${auth}`
        },
        body: JSON.stringify({
          data: {
            attributes: {
              send_email_receipt: true,
              show_description: true,
              show_line_items: true,
              payment_method_types: [method === 'paymaya' ? 'paymaya' : (method === 'card' ? 'card' : 'gcash')],
              line_items: [{ currency: 'PHP', amount, name: `MIRAI Pro (${tier})`, quantity: 1 }],
              success_url: `${origin}/app?upgraded=1`,
              cancel_url: `${origin}/upgrade`
            }
          }
        })
      });
      const pmData = await pmRes.json();
      const url = pmData?.data?.attributes?.checkout_url;
      if (url) return res.json({ checkoutUrl: url });
      return res.json({ checkoutUrl: null, message: pmData?.errors?.[0]?.detail || 'PayMongo checkout error.' });
    } catch (err) {
      return res.json({ checkoutUrl: null, message: err.message });
    }
  }

  const checkoutUrl = (process.env.PRO_CHECKOUT_URL || '').trim();
  if (!checkoutUrl) {
    return res.json({ checkoutUrl: null });
  }
  res.json({ checkoutUrl });
});

app.listen(PORT, () => console.log(`MIRAI AI running on http://localhost:${PORT}`));
