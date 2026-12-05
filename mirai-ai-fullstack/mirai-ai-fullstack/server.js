require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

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

// Clean page routes
app.get('/landing', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/tools', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tools.html')));

// Persistent user data endpoints
app.get('/api/user/data', (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Email required' });
  const db = readDb();
  res.json(db.users[email] || null);
});

app.post('/api/user/data', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Email required' });
  const db = readDb();
  const existing = db.users[email] || {};
  const incoming = req.body.data || {};
  // Preserve server-granted paidPro flag
  if (existing.paidPro === true) {
    incoming.paidPro = true;
    incoming.plan = 'pro';
  }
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
  const users = Object.entries(db.users || {}).map(([email, u]) => ({
    email,
    plan: u?.paidPro === true ? 'pro' : 'free',
    todayUsage: u?.usage?.date === today ? (u.usage.count || 0) : 0,
    threadCount: Array.isArray(u?.threads) ? u.threads.length : 0
  }));
  res.json({ users });
});

app.post('/api/admin/set-plan', (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const email = String(req.body.email || '').trim().toLowerCase();
  const plan = req.body.plan === 'pro' ? 'pro' : 'free';
  const db = readDb();
  if (!db.users[email]) db.users[email] = {};
  db.users[email].paidPro = plan === 'pro';
  db.users[email].plan = plan;
  writeDb(db);
  res.json({ ok: true, email, plan });
});

// Server-side SSE streaming Gemini proxy (API key stays 100% hidden in .env)
app.post('/api/chat/stream', async (req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(500).json({ error: { message: 'Server GEMINI_API_KEY is not configured.' } });
  }
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    });

    if (!upstream.ok) {
      const errText = await upstream.text();
      return res.status(upstream.status).send(errText);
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

// Paid upgrade checkout endpoint (set PRO_CHECKOUT_URL in Render Env Vars)
app.post('/api/billing/checkout', (req, res) => {
  const checkoutUrl = (process.env.PRO_CHECKOUT_URL || '').trim();
  if (!checkoutUrl) {
    return res.json({ checkoutUrl: null });
  }
  res.json({ checkoutUrl });
});

app.listen(PORT, () => console.log(`MIRAI AI running on http://localhost:${PORT}`));
