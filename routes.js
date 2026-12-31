import express from 'express';
import bcrypt from 'bcryptjs';
import { pool, getTenantPricing, DEFAULT_PRICING } from './db.js';
import {
  signSessionCookie,
  clearSessionCookie,
  requireAuth,
  requirePlatformAdmin,
} from './auth.js';

const router = express.Router();

// ---------- AUTH ----------
router.post('/api/auth/signup', async (req, res) => {
  try {
    const { email, password, shop_name } = req.body || {};
    if (!email || !password || !shop_name) {
      return res.status(400).json({ error: 'Email, password, and shop name are required.' });
    }
    const slug = shop_name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 40) + '-' + Math.floor(100 + Math.random() * 900);

    const hash = await bcrypt.hash(password, 12);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: uRows } = await client.query(
        `INSERT INTO users (email, password_hash, is_platform_admin)
         VALUES ($1, $2, false) RETURNING id, email, is_platform_admin`,
        [email.trim().toLowerCase(), hash]
      );
      const user = uRows[0];

      const { rows: tRows } = await client.query(
        `INSERT INTO tenants (slug, name, plan_code, status, monthly_ai_quota, billing_email)
         VALUES ($1, $2, 'trial', 'active', 100, $3) RETURNING id, slug, name, plan_code, status`,
        [slug, shop_name.trim(), email.trim().toLowerCase()]
      );
      const tenant = tRows[0];

      await client.query(
        `INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [tenant.id, user.id]
      );
      await client.query('COMMIT');

      signSessionCookie(res, {
        userId: user.id,
        email: user.email,
        tenantId: tenant.id,
        role: 'owner',
        is_platform_admin: false,
      });
      res.json({ ok: true, user, tenant, redirect: '/dashboard' });
    } catch (e) {
      await client.query('ROLLBACK');
      if (e.code === '23505') return res.status(409).json({ error: 'Email already registered.' });
      throw e;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password required.' });

    const { rows } = await pool.query(
      'SELECT id, email, password_hash, is_platform_admin FROM users WHERE email = $1',
      [email.trim().toLowerCase()]
    );
    const user = rows[0];
    if (!user || !user.password_hash) return res.status(401).json({ error: 'Invalid credentials.' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials.' });

    const { rows: mRows } = await pool.query(
      'SELECT tenant_id, role FROM memberships WHERE user_id = $1 LIMIT 1',
      [user.id]
    );
    const membership = mRows[0] || {};

    signSessionCookie(res, {
      userId: user.id,
      email: user.email,
      tenantId: membership.tenant_id || null,
      role: user.is_platform_admin ? 'super_admin' : (membership.role || 'owner'),
      is_platform_admin: user.is_platform_admin,
    });

    res.json({
      ok: true,
      is_platform_admin: user.is_platform_admin,
      redirect: user.is_platform_admin ? '/admin' : '/dashboard',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/api/auth/me', requireAuth, async (req, res) => {
  res.json({ user: req.user });
});

// ---------- OWNER DASHBOARD ----------
router.get('/api/owner/overview', requireAuth, async (req, res) => {
  if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked to account.' });
  const { rows: tRows } = await pool.query(
    'SELECT id, slug, name, plan_code, status, monthly_ai_quota, ai_used_month FROM tenants WHERE id = $1',
    [req.user.tenantId]
  );
  const pricing = await getTenantPricing(req.user.tenantId);
  const { rows: leads } = await pool.query(
    'SELECT id, customer_name, phone, car_model, car_size, service_type, quoted_price_php, preferred_slot, stage, created_at FROM leads WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50',
    [req.user.tenantId]
  );
  res.json({ tenant: tRows[0], pricing, leads });
});

router.put('/api/owner/pricing', requireAuth, async (req, res) => {
  if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked.' });
  const { pricing } = req.body || {};
  if (!pricing || typeof pricing !== 'object') return res.status(400).json({ error: 'Invalid pricing object.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [serviceName, sizes] of Object.entries(pricing)) {
      for (const [carSize, pricePhp] of Object.entries(sizes)) {
        const val = parseInt(pricePhp, 10);
        if (Number.isNaN(val) || val < 0) continue;
        await client.query(
          `INSERT INTO tenant_pricing (tenant_id, service_name, car_size, price_php, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (tenant_id, service_name, car_size)
           DO UPDATE SET price_php = EXCLUDED.price_php, updated_at = now()`,
          [req.user.tenantId, serviceName, carSize, val]
        );
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, pricing: await getTenantPricing(req.user.tenantId) });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ---------- SUPER ADMIN ----------
router.get('/api/admin/overview', requirePlatformAdmin, async (_req, res) => {
  const { rows: tenants } = await pool.query(
    'SELECT id, slug, name, plan_code, status, monthly_ai_quota, ai_used_month, billing_email, created_at FROM tenants ORDER BY created_at DESC'
  );
  const { rows: plans } = await pool.query(
    'SELECT code, name, price_php, monthly_ai_quota, features FROM plans ORDER BY price_php ASC'
  );
  const { rows: audits } = await pool.query(
    'SELECT action, tenant_id, metadata, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 50'
  );
  res.json({ tenants, plans, audits, defaultPricing: DEFAULT_PRICING });
});

router.put('/api/admin/plans/:code', requirePlatformAdmin, async (req, res) => {
  const { code } = req.params;
  const { name, price_php, monthly_ai_quota } = req.body || {};
  const { rows } = await pool.query(
    `UPDATE plans SET name = COALESCE($2, name), price_php = COALESCE($3, price_php), monthly_ai_quota = COALESCE($4, monthly_ai_quota), updated_at = now()
     WHERE code = $1 RETURNING *`,
    [code, name, price_php, monthly_ai_quota]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Plan not found.' });
  await pool.query(
    'INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, metadata) VALUES ($1, $2, $3, $4, $5)',
    [req.user.userId, 'admin.plan.update', 'plan', code, JSON.stringify(rows[0])]
  );
  res.json({ ok: true, plan: rows[0] });
});

router.put('/api/admin/tenants/:id', requirePlatformAdmin, async (req, res) => {
  const { id } = req.params;
  const { plan_code, status, monthly_ai_quota } = req.body || {};
  const { rows } = await pool.query(
    `UPDATE tenants
     SET plan_code = COALESCE($2, plan_code),
         status = COALESCE($3, status),
         monthly_ai_quota = COALESCE($4, monthly_ai_quota)
     WHERE id = $1 RETURNING *`,
    [id, plan_code, status, monthly_ai_quota]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Tenant not found.' });
  await pool.query(
    'INSERT INTO audit_logs (actor_user_id, tenant_id, action, target_type, target_id, metadata) VALUES ($1, $2, $3, $4, $5, $6)',
    [req.user.userId, id, 'admin.tenant.update', 'tenant', id, JSON.stringify({ plan_code, status, monthly_ai_quota })]
  );
  res.json({ ok: true, tenant: rows[0] });
});

// ---------- PUBLIC SHOP CHAT (/c/:slug) ----------
router.get('/api/c/:slug/info', async (req, res) => {
  const { rows } = await pool.query(
    'SELECT slug, name, status FROM tenants WHERE slug = $1',
    [req.params.slug]
  );
  if (!rows[0] || rows[0].status === 'suspended') {
    return res.status(404).json({ error: 'Shop not available.' });
  }
  res.json({ shop: rows[0] });
});

router.post('/api/c/:slug/chat', async (req, res) => {
  try {
    const { message } = req.body || {};
    if (!message) return res.status(400).json({ error: 'Message is required.' });

    const { rows } = await pool.query(
      'SELECT id, name, slug, status, monthly_ai_quota, ai_used_month FROM tenants WHERE slug = $1',
      [req.params.slug]
    );
    const tenant = rows[0];
    if (!tenant || tenant.status !== 'active') {
      return res.status(404).json({ error: 'Shop not active.' });
    }
    if (tenant.ai_used_month >= tenant.monthly_ai_quota) {
      return res.status(429).json({ error: 'Monthly AI reply quota reached for this shop.' });
    }

    const pricing = await getTenantPricing(tenant.id);
    const apiKey = process.env.GEMINI_API_KEY;

    let reply = null;
    if (apiKey && apiKey !== 'your_gemini_api_key_here') {
      const prompt = `You are a friendly Taglish AI receptionist for ${tenant.name} in Quezon City. Use this exact PHP price table: ${JSON.stringify(pricing)}. Reply briefly in natural Taglish, quote the right price, and ask for preferred slot.\nCustomer: ${message}`;
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      const data = await r.json();
      reply = data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
    }

    if (!reply) {
      reply = `Hi boss! Salamat sa inquiry sa ${tenant.name}. Anong unit/sasakyan po at service ang hanap niyo, at kailan niyo gusto magpa-reserve?`;
    }

    await pool.query('UPDATE tenants SET ai_used_month = ai_used_month + 1 WHERE id = $1', [tenant.id]);
    res.json({ reply, shop: tenant.name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;