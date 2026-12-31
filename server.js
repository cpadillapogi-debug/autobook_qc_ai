import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import path from 'path';
import { seedSuperAdmin, DEFAULT_PRICING } from './db.js';
import appRoutes from './routes.js';

const app = express();
const PORT = process.env.PORT || 8080;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json());
app.use(express.static(path.resolve('public'), { maxAge: '1h', etag: true }));

// Auth, Super Admin, Owner Dashboard, and /c/:slug chat API
app.use(appRoutes);

// Frontend pages
app.get('/login', (_req, res) => res.sendFile(path.resolve('public/login.html')));
app.get('/admin', (_req, res) => res.sendFile(path.resolve('public/admin.html')));
app.get('/dashboard', (_req, res) => res.sendFile(path.resolve('public/dashboard.html')));
app.get('/c/:slug', (_req, res) => res.sendFile(path.resolve('public/chat.html')));

// Health check for Render
app.get('/healthz', (_req, res) => res.json({ ok: true }));

// Legacy/demo Taglish AI endpoint (gemini-3.5-flash-lite)
app.post('/api/ai/reply', async (req, res) => {
  const { message = '', shop_name = 'AutoBook QC' } = req.body || {};
  const apiKey = process.env.GEMINI_API_KEY;
  const useLiveGemini = apiKey && apiKey !== 'your_gemini_api_key_here';

  if (useLiveGemini) {
    try {
      const prompt = `You are a friendly Taglish AI receptionist for ${shop_name} in Quezon City. Use this exact PHP price table: ${JSON.stringify(DEFAULT_PRICING)}. Reply briefly in natural Taglish, quote the right price, and ask for preferred slot.\nCustomer: ${message}`;
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      const data = await r.json();
      const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (reply) {
        return res.json({ reply, mode: 'gemini' });
      }
    } catch {
      // fall through to local mock
    }
  }

  const lower = String(message).toLowerCase();
  const size =
    lower.includes('van') || lower.includes('hiace')
      ? 'Van'
      : lower.includes('suv') || lower.includes('fortuner') || lower.includes('montero') || lower.includes('pickup')
        ? 'SUV/Pickup'
        : 'Sedan';
  const service = lower.includes('ceramic')
    ? 'Ceramic Coating'
    : lower.includes('interior')
      ? 'Interior Deep Clean'
      : lower.includes('exterior') || lower.includes('detail')
        ? 'Full Exterior Detail'
        : 'Exterior Wash & Wax';
  const price = DEFAULT_PRICING[service][size];

  const reply = `Hi boss! Para sa ${size} (${service}), ₱${price.toLocaleString('en-PH')} po ang package natin dito sa ${shop_name}. Anong araw at oras po gusto niyo i-reserve ang bay slot?`;
  res.json({ reply, mode: 'local-mock' });
});

app.listen(PORT, () => {
  console.log(`AutoBook QC listening on port ${PORT}`);
  seedSuperAdmin().catch((err) => console.error('Admin seed error:', err.message));
});