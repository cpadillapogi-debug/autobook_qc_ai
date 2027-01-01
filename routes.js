import express from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { pool, getTenantPricing, DEFAULT_PRICING } from './db.js';
import {
  signSessionCookie,
  clearSessionCookie,
  requireAuth,
  requirePlatformAdmin,
} from './auth.js';

const router = express.Router();

const ALLOWED_STATUSES = new Set(['active', 'grace', 'suspended']);
const ALLOWED_SIZES = new Set(['Sedan', 'SUV/Pickup', 'Van']);
const ALLOWED_STAGES = new Set(['New Inquiry', 'Quoted', 'Slot Reserved', 'Completed']);

const TRIAL_DAYS = 14;
const GCASH_INFO = {
  number: '09945952943',
  name: 'Emiliano Jr Padilla',
};
const DEFAULT_PLANS = [
  { code: 'starter', name: 'Starter', price_php: 499, monthly_ai_quota: 150, desc: 'For solo detailing shops' },
  { code: 'growth', name: 'Growth', price_php: 999, monthly_ai_quota: 600, desc: 'Most popular for QC shops' },
  { code: 'pro', name: 'Pro', price_php: 1999, monthly_ai_quota: 2000, desc: 'High-volume multi-bay shops' },
];

function computeTrialMeta(tenant) {
  const createdMs = tenant.created_at ? new Date(tenant.created_at).getTime() : Date.now();
  const trialEndsMs = createdMs + TRIAL_DAYS * 24 * 60 * 60 * 1000;
  const remainingMs = trialEndsMs - Date.now();
  const isTrial = tenant.plan_code === 'trial';
  const daysLeft = isTrial ? Math.max(0, Math.ceil(remainingMs / (24 * 60 * 60 * 1000))) : null;
  const trialExpired = isTrial && remainingMs <= 0;
  return {
    trial_days: TRIAL_DAYS,
    trial_ends_at: isTrial ? new Date(trialEndsMs).toISOString() : null,
    trial_days_left: daysLeft,
    trial_expired: trialExpired,
  };
}


async function requireActiveTenant(req, res, next) {
  try {
    if (!req.user?.tenantId) return res.status(400).json({ error: 'No shop linked.' });
    const { rows } = await pool.query(
      'SELECT id, slug, name, plan_code, status, monthly_ai_quota, ai_used_month, created_at FROM tenants WHERE id = $1',
      [req.user.tenantId]
    );
    const tenant = rows[0];
    if (!tenant) return res.status(404).json({ error: 'Shop not found.' });
    const trialMeta = computeTrialMeta(tenant);
    if (trialMeta.trial_expired && tenant.status === 'active') {
      await pool.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tenant.id]);
      tenant.status = 'suspended';
    }
    if (tenant.status === 'suspended' || trialMeta.trial_expired) {
      return res.status(402).json({
        error: 'Subscription required. Your 14-day free trial has ended or your account is suspended.',
        code: 'SUBSCRIPTION_REQUIRED',
      });
    }
    req.tenant = tenant;
    next();
  } catch (err) {
    console.error('Firewall error:', err.message);
    res.status(500).json({ error: 'Subscription check failed.' });
  }
}

// Verify user still belongs to the tenant in Postgres
async function verifyMembership(userId, tenantId) {
  const { rows } = await pool.query(
    'SELECT role FROM memberships WHERE user_id = $1 AND tenant_id = $2 LIMIT 1',
    [userId, tenantId]
  );
  return rows[0] || null;
}

// ---------- AUTH ----------
router.post('/api/auth/signup', async (req, res) => {
  try {
    const { email, password, shop_name } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanShop = String(shop_name || '').trim().slice(0, 80);
    if (!cleanEmail || !password || String(password).length < 8 || !cleanShop) {
      return res.status(400).json({ error: 'Valid email, shop name, and password (8+ chars) are required.' });
    }
    const slug =
      cleanShop.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 40) +
      '-' + Math.floor(100 + Math.random() * 900);

    const hash = await bcrypt.hash(String(password), 12);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: uRows } = await client.query(
        `INSERT INTO users (email, password_hash, is_platform_admin)
         VALUES ($1, $2, false) RETURNING id, email, is_platform_admin`,
        [cleanEmail, hash]
      );
      const user = uRows[0];

      const { rows: tRows } = await client.query(
        `INSERT INTO tenants (slug, name, plan_code, status, monthly_ai_quota, billing_email)
         VALUES ($1, $2, 'trial', 'active', 100, $3) RETURNING id, slug, name, plan_code, status`,
        [slug, cleanShop, cleanEmail]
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
    console.error('Signup error:', err.message);
    res.status(500).json({ error: 'Could not create account.' });
  }
});

router.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password) return res.status(400).json({ error: 'Email and password required.' });

    const { rows } = await pool.query(
      'SELECT id, email, password_hash, is_platform_admin FROM users WHERE email = $1',
      [cleanEmail]
    );
    const user = rows[0];
    if (!user || !user.password_hash) return res.status(401).json({ error: 'Invalid credentials.' });

    const valid = await bcrypt.compare(String(password), user.password_hash);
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
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'Login failed.' });
  }
});

router.post('/api/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// ---------- OWNER DASHBOARD ----------
router.get('/api/owner/overview', requireAuth, async (req, res) => {
  try {
    if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked to account.' });
    const member = await verifyMembership(req.user.userId, req.user.tenantId);
    if (!member && !req.user.is_platform_admin) return res.status(403).json({ error: 'Access denied.' });

    const { rows: tRows } = await pool.query(
      'SELECT id, slug, name, plan_code, status, monthly_ai_quota, ai_used_month, created_at FROM tenants WHERE id = $1',
      [req.user.tenantId]
    );
    const tenant = tRows[0];
    if (!tenant) return res.status(404).json({ error: 'Shop not found.' });

    const trialMeta = computeTrialMeta(tenant);
    if (trialMeta.trial_expired && tenant.status === 'active') {
      await pool.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tenant.id]);
      tenant.status = 'suspended';
    }

    const pricing = await getTenantPricing(req.user.tenantId);
    const { rows: leads } = await pool.query(
      `SELECT id, customer_name, phone, car_model, car_size, service_type, quoted_price_php, preferred_slot, stage, created_at
       FROM leads WHERE tenant_id = $1 AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT 100`,
      [req.user.tenantId]
    );
    const { rows: pendingRows } = await pool.query(
      `SELECT metadata, created_at FROM audit_logs
       WHERE tenant_id = $1 AND action = 'owner.subscription.request'
       ORDER BY created_at DESC LIMIT 1`,
      [req.user.tenantId]
    );

    res.json({
      tenant: { ...tenant, ...trialMeta },
      pricing,
      leads,
      plans: DEFAULT_PLANS,
      gcash: GCASH_INFO,
      lastPaymentRequest: pendingRows[0] || null,
    });
  } catch (err) {
    console.error('Owner overview error:', err.message);
    res.status(500).json({ error: 'Failed to load dashboard.' });
  }
});

router.post('/api/owner/subscription/request', requireAuth, async (req, res) => {
  try {
    if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked.' });
    const member = await verifyMembership(req.user.userId, req.user.tenantId);
    if (!member && !req.user.is_platform_admin) return res.status(403).json({ error: 'Access denied.' });

    const planCode = String(req.body?.plan_code || '').trim().toLowerCase();
    const gcashRef = String(req.body?.gcash_ref || '').trim().slice(0, 60);
    const senderName = String(req.body?.sender_name || '').trim().slice(0, 80);
    const plan = DEFAULT_PLANS.find((p) => p.code === planCode);
    if (!plan) return res.status(400).json({ error: 'Please select a valid subscription plan.' });
    if (gcashRef.length < 6) return res.status(400).json({ error: 'Please enter a valid GCash reference number.' });

    const { rows: dupRows } = await pool.query(
      "SELECT id FROM audit_logs WHERE action = 'owner.subscription.request' AND metadata->>'gcash_ref' = $1 LIMIT 1",
      [gcashRef]
    );
    if (dupRows[0]) return res.status(409).json({ error: 'This GCash reference number was already submitted.' });

    const meta = {
      plan_code: plan.code,
      plan_name: plan.name,
      amount_php: plan.price_php,
      monthly_ai_quota: plan.monthly_ai_quota,
      gcash_ref: gcashRef,
      sender_name: senderName || req.user.email,
      gcash_receiver: GCASH_INFO.number,
      status: 'pending_verification',
    };

    await pool.query(
      'INSERT INTO audit_logs (actor_user_id, tenant_id, action, target_type, target_id, metadata) VALUES ($1, $2, $3, $4, $5, $6)',
      [req.user.userId, req.user.tenantId, 'owner.subscription.request', 'tenant', req.user.tenantId, JSON.stringify(meta)]
    );

    res.json({ ok: true, request: meta });
  } catch (err) {
    console.error('Subscription request error:', err.message);
    res.status(500).json({ error: 'Failed to submit GCash payment.' });
  }
});

router.put('/api/owner/pricing', requireAuth, requireActiveTenant, async (req, res) => {
  try {
    if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked.' });
    const member = await verifyMembership(req.user.userId, req.user.tenantId);
    if (!member && !req.user.is_platform_admin) return res.status(403).json({ error: 'Access denied.' });

    const { pricing } = req.body || {};
    if (!pricing || typeof pricing !== 'object') return res.status(400).json({ error: 'Invalid pricing object.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const [serviceName, sizes] of Object.entries(pricing)) {
        if (!sizes || typeof sizes !== 'object') continue;
        const cleanSvc = String(serviceName).trim().slice(0, 60);
        for (const [carSize, pricePhp] of Object.entries(sizes)) {
          if (!ALLOWED_SIZES.has(carSize)) continue;
          const val = parseInt(pricePhp, 10);
          if (Number.isNaN(val) || val < 0 || val > 500000) continue;
          await client.query(
            `INSERT INTO tenant_pricing (tenant_id, service_name, car_size, price_php, updated_at)
             VALUES ($1, $2, $3, $4, now())
             ON CONFLICT (tenant_id, service_name, car_size)
             DO UPDATE SET price_php = EXCLUDED.price_php, updated_at = now()`,
            [req.user.tenantId, cleanSvc, carSize, val]
          );
        }
      }
      await client.query('COMMIT');
      res.json({ ok: true, pricing: await getTenantPricing(req.user.tenantId) });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Pricing update error:', err.message);
    res.status(500).json({ error: 'Failed to save pricing.' });
  }
});

router.put('/api/owner/leads/:id', requireAuth, requireActiveTenant, async (req, res) => {
  try {
    if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked.' });
    const member = await verifyMembership(req.user.userId, req.user.tenantId);
    if (!member && !req.user.is_platform_admin) return res.status(403).json({ error: 'Access denied.' });

    const { stage } = req.body || {};
    if (!ALLOWED_STAGES.has(stage)) return res.status(400).json({ error: 'Invalid stage.' });

    const { rows } = await pool.query(
      `UPDATE leads
       SET stage = $1, completed_at = CASE WHEN $1 = 'Completed' THEN now() ELSE completed_at END
       WHERE id = $2 AND tenant_id = $3 AND deleted_at IS NULL
       RETURNING id, stage`,
      [stage, req.params.id, req.user.tenantId]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Booking not found.' });
    res.json({ ok: true, lead: rows[0] });
  } catch (err) {
    console.error('Lead update error:', err.message);
    res.status(500).json({ error: 'Failed to update booking.' });
  }
});

router.delete('/api/owner/leads/:id', requireAuth, requireActiveTenant, async (req, res) => {
  try {
    if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked.' });
    const member = await verifyMembership(req.user.userId, req.user.tenantId);
    if (!member && !req.user.is_platform_admin) return res.status(403).json({ error: 'Access denied.' });

    const { rows } = await pool.query(
      `UPDATE leads
       SET deleted_at = now()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING id`,
      [req.params.id, req.user.tenantId]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Booking not found.' });
    res.json({ ok: true, id: rows[0].id });
  } catch (err) {
    console.error('Lead delete error:', err.message);
    res.status(500).json({ error: 'Failed to delete booking.' });
  }
});

// ---------- SUPER ADMIN ----------
router.get('/api/admin/overview', requirePlatformAdmin, async (_req, res) => {
  try {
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
  } catch (err) {
    console.error('Admin overview error:', err.message);
    res.status(500).json({ error: 'Failed to load admin overview.' });
  }
});

router.put('/api/admin/plans/:code', requirePlatformAdmin, async (req, res) => {
  try {
    const { code } = req.params;
    const { name, price_php, monthly_ai_quota } = req.body || {};
    const { rows } = await pool.query(
      `UPDATE plans SET name = COALESCE($2, name), price_php = COALESCE($3, price_php), monthly_ai_quota = COALESCE($4, monthly_ai_quota), updated_at = now()
       WHERE code = $1 RETURNING *`,
      [code, name ? String(name).slice(0, 60) : null, Number.isFinite(Number(price_php)) ? Number(price_php) : null, Number.isFinite(Number(monthly_ai_quota)) ? Number(monthly_ai_quota) : null]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Plan not found.' });
    await pool.query(
      'INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, metadata) VALUES ($1, $2, $3, $4, $5)',
      [req.user.userId, 'admin.plan.update', 'plan', code, JSON.stringify(rows[0])]
    );
    res.json({ ok: true, plan: rows[0] });
  } catch (err) {
    console.error('Plan update error:', err.message);
    res.status(500).json({ error: 'Failed to update plan.' });
  }
});

router.put('/api/admin/tenants/:id', requirePlatformAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { plan_code, status, monthly_ai_quota } = req.body || {};
    if (status && !ALLOWED_STATUSES.has(status)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    const { rows } = await pool.query(
      `UPDATE tenants
       SET plan_code = COALESCE($2, plan_code),
           status = COALESCE($3, status),
           monthly_ai_quota = COALESCE($4, monthly_ai_quota)
       WHERE id = $1 RETURNING *`,
      [id, plan_code || null, status || null, Number.isFinite(Number(monthly_ai_quota)) ? Number(monthly_ai_quota) : null]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Tenant not found.' });
    await pool.query(
      'INSERT INTO audit_logs (actor_user_id, tenant_id, action, target_type, target_id, metadata) VALUES ($1, $2, $3, $4, $5, $6)',
      [req.user.userId, id, 'admin.tenant.update', 'tenant', id, JSON.stringify({ plan_code, status, monthly_ai_quota })]
    );
    res.json({ ok: true, tenant: rows[0] });
  } catch (err) {
    console.error('Tenant update error:', err.message);
    res.status(500).json({ error: 'Failed to update shop.' });
  }
});

router.post('/api/admin/subscription/approve', requirePlatformAdmin, async (req, res) => {
  try {
    const { tenant_id, plan_code, gcash_ref } = req.body || {};
    const plan = DEFAULT_PLANS.find((p) => p.code === String(plan_code || '').toLowerCase());
    if (!tenant_id || !plan) {
      return res.status(400).json({ error: 'Valid tenant_id and plan_code are required.' });
    }
    const { rows } = await pool.query(
      `UPDATE tenants
       SET plan_code = $2, status = 'active', monthly_ai_quota = $3
       WHERE id = $1
       RETURNING id, name, slug, plan_code, status, monthly_ai_quota`,
      [tenant_id, plan.code, plan.monthly_ai_quota]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Tenant not found.' });

    await pool.query(
      'INSERT INTO audit_logs (actor_user_id, tenant_id, action, target_type, target_id, metadata) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        req.user.userId,
        tenant_id,
        'admin.subscription.approved',
        'tenant',
        tenant_id,
        JSON.stringify({ plan_code: plan.code, amount_php: plan.price_php, gcash_ref: gcash_ref || null }),
      ]
    );
    res.json({ ok: true, tenant: rows[0] });
  } catch (err) {
    console.error('Approve subscription error:', err.message);
    res.status(500).json({ error: 'Failed to approve subscription.' });
  }
});

// ---------- PUBLIC SHOP CHAT & BOOKING (/c/:slug) ----------
router.get('/api/c/:slug/info', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, slug, name, status FROM tenants WHERE slug = $1',
      [req.params.slug]
    );
    if (!rows[0] || rows[0].status === 'suspended') {
      return res.status(404).json({ error: 'Shop not available.' });
    }
    const pricing = await getTenantPricing(rows[0].id);
    res.json({ shop: { slug: rows[0].slug, name: rows[0].name, status: rows[0].status }, pricing });
  } catch (err) {
    console.error('Shop info error:', err.message);
    res.status(500).json({ error: 'Failed to load shop.' });
  }
});

router.post('/api/c/:slug/chat', async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim().slice(0, 600);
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
      const prompt = `You are a top-performing, friendly Taglish sales receptionist for ${tenant.name} in Quezon City.
Use ONLY this exact PHP price table (never invent discounts not listed): ${JSON.stringify(pricing)}.

Follow this 4-step closing playbook briefly and naturally (max 4 short sentences):
1. Identify the customer's vehicle size (Sedan, SUV/Pickup, or Van) and desired service. If missing, ask politely.
2. Quote the exact PHP price from the table.
3. Suggest ONE relevant high-value add-on or package upgrade (only if it exists in the price table) to protect their car better.
4. Close the booking by offering TWO concrete time slots (e.g., "tomorrow at 9:00 AM or 1:30 PM") and asking them to fill out the "Book a Slot" form below with their name and mobile number.

If they ask for "last price" or walk-ins, stay warm and firm: explain that slots fill up fast and booking online locks their exact rate and bay time.

Customer message: ${message}`;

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
      reply = `Hi boss! Salamat sa inquiry sa ${tenant.name}. Anong unit/sasakyan po (Sedan, SUV/Pickup, or Van) at service ang hanap niyo? Available po kami bukas ng 9:00 AM o 1:30 PM — pwede niyo na i-lock ang slot sa "Book a Slot" form sa baba!`;
    }

    await pool.query('UPDATE tenants SET ai_used_month = ai_used_month + 1 WHERE id = $1', [tenant.id]);
    res.json({ reply, shop: tenant.name });
  } catch (err) {
    console.error('Shop chat error:', err.message);
    res.status(500).json({ error: 'Could not generate reply.' });
  }
});

router.post('/api/c/:slug/book', async (req, res) => {
  try {
    const { customer_name, phone, car_model, car_size, service_type, preferred_slot, npc_consent } = req.body || {};
    if (!customer_name || !phone || !car_model || !preferred_slot || !npc_consent) {
      return res.status(400).json({ error: 'Please complete all booking fields and privacy consent.' });
    }
    if (!ALLOWED_SIZES.has(car_size)) {
      return res.status(400).json({ error: 'Invalid vehicle size.' });
    }

    const { rows: tRows } = await pool.query(
      'SELECT id, name, status FROM tenants WHERE slug = $1',
      [req.params.slug]
    );
    const tenant = tRows[0];
    if (!tenant || tenant.status !== 'active') {
      return res.status(404).json({ error: 'Shop not available.' });
    }

    const pricing = await getTenantPricing(tenant.id);
    const svc = pricing[service_type] ? service_type : Object.keys(pricing)[0];
    const quotedPrice = Number(pricing[svc]?.[car_size] ?? 0);

    const { rows } = await pool.query(
      `INSERT INTO leads (tenant_id, customer_name, phone, car_model, car_size, service_type, quoted_price_php, preferred_slot, stage, npc_consent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'New Inquiry',true)
       RETURNING id, quoted_price_php, service_type, preferred_slot`,
      [
        tenant.id,
        String(customer_name).trim().slice(0, 80),
        String(phone).trim().slice(0, 30),
        String(car_model).trim().slice(0, 80),
        car_size,
        svc,
        quotedPrice,
        String(preferred_slot).trim().slice(0, 60),
      ]
    );
    res.json({ ok: true, booking: rows[0] });
  } catch (err) {
    console.error('Booking error:', err.message);
    res.status(500).json({ error: 'Could not save booking.' });
  }
});


router.get('/api/owner/subscription/status', requireAuth, async (req, res) => {
  try {
    if (!req.user.tenantId) return res.status(400).json({ error: 'No shop linked.' });
    const { rows } = await pool.query(
      'SELECT id, plan_code, status, monthly_ai_quota, ai_used_month, created_at FROM tenants WHERE id = $1',
      [req.user.tenantId]
    );
    const tenant = rows[0];
    if (!tenant) return res.status(404).json({ error: 'Shop not found.' });
    const trialMeta = computeTrialMeta(tenant);
    res.json({
      active: tenant.status === 'active' && !trialMeta.trial_expired,
      plan_code: tenant.plan_code,
      status: tenant.status,
      monthly_ai_quota: tenant.monthly_ai_quota,
      ...trialMeta,
    });
  } catch (err) {
    console.error('Subscription status error:', err.message);
    res.status(500).json({ error: 'Failed to check subscription.' });
  }
});

router.post('/api/webhooks/hitpay', async (req, res) => {
  try {
    const salt = process.env.HITPAY_WEBHOOK_SALT;
    const signature = req.headers['hitpay-signature'];
    const rawPayload = JSON.stringify(req.body || {});
    if (salt && signature) {
      const expected = crypto.createHmac('sha256', salt).update(rawPayload).digest('hex');
      const a = Buffer.from(String(signature), 'utf8');
      const b = Buffer.from(expected, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).json({ error: 'Invalid webhook signature.' });
      }
    }
    const eventObject = String(req.headers['hitpay-event-object'] || '');
    const eventType = String(req.headers['hitpay-event-type'] || '');
    const data = req.body || {};
    const tenantId = data.reference_number || data.metadata?.tenant_id || null;
    if (eventObject === 'recurring_billing' && eventType === 'subscription_updated' && tenantId) {
      await pool.query('UPDATE tenants SET status = $2 WHERE id = $1', [tenantId, data.status === 'active' ? 'active' : 'suspended']);
    } else if (eventObject === 'charge' && eventType === 'created' && tenantId && data.status === 'succeeded') {
      await pool.query("UPDATE tenants SET status = 'active' WHERE id = $1", [tenantId]);
    }
    await pool.query(
      'INSERT INTO audit_logs (tenant_id, action, target_type, target_id, metadata) VALUES ($1, $2, $3, $4, $5)',
      [tenantId, 'webhook.hitpay.' + eventObject + '.' + eventType, 'tenant', tenantId, rawPayload]
    );
    res.status(200).json({ received: true });
  } catch (err) {
    console.error('HitPay webhook error:', err.message);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
});
router.delete('/api/admin/tenants/:id', requireAuth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
    const { rows } = await pool.query(
      'DELETE FROM tenants WHERE id = $1 RETURNING id, name, slug',
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Shop not found.' });
    res.json({ deleted: true, tenant: rows[0] });
  } catch (err) {
    console.error('Delete tenant error:', err.message);
    res.status(500).json({ error: 'Failed to delete shop.' });
  }
});
// Update a shop's subscription status and/or plan
router.put('/api/admin/tenants/:id', requireAuth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });

    const { status, plan_code } = req.body || {};
    const allowedStatuses = ['active', 'grace', 'trial', 'suspended'];
    const allowedPlans = ['starter', 'growth', 'pro'];

    if (status && !allowedStatuses.includes(String(status).toLowerCase())) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    if (plan_code && !allowedPlans.includes(String(plan_code).toLowerCase())) {
      return res.status(400).json({ error: 'Invalid plan.' });
    }

    const updates = [];
    const params = [];

    if (status) {
      params.push(String(status).toLowerCase());
      updates.push(`status = $${params.length}`);
    }
    if (plan_code) {
      params.push(String(plan_code).toLowerCase());
      updates.push(`plan_code = $${params.length}`);
    }

    if (!updates.length) {
      return res.status(400).json({ error: 'Nothing to update.' });
    }

    params.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE tenants SET ${updates.join(', ')} WHERE id = $${params.length} RETURNING id, name, slug, plan_code, status`,
      params
    );

    if (!rows[0]) return res.status(404).json({ error: 'Shop not found.' });
    res.json({ updated: true, tenant: rows[0] });
  } catch (err) {
    console.error('Update tenant error:', err.message);
    res.status(500).json({ error: 'Failed to update shop.' });
  }
});
// Role & permission helpers (separate Super Admin from shop owners)
function currentUser(req) {
  return req.user || req.session?.user || null;
}

function isSuperAdminUser(user) {
  if (!user) return false;
  const role = String(user.role || '').toLowerCase();
  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  return role === 'super_admin' || role === 'admin' || perms.includes('*');
}

function requireSuperAdmin(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  if (!isSuperAdminUser(user)) return res.status(403).json({ error: 'Admin only.' });
  next();
}

function requirePermission(perm) {
  return (req, res, next) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    const perms = Array.isArray(user.permissions) ? user.permissions : [];
    if (isSuperAdminUser(user) || perms.includes(perm)) return next();
    return res.status(403).json({ error: `Missing permission: ${perm}` });
  };
}

// Check current signed-in user role & permissions
router.get('/api/auth/me', requireAuth, (req, res) => {
  const u = currentUser(req) || {};
  res.json({
    id: u.id,
    email: u.email,
    role: u.role || 'owner',
    permissions: Array.isArray(u.permissions) ? u.permissions : [],
    tenant_id: u.tenant_id || null
  });
});

// Update a shop's status and/or plan
router.put('/api/admin/tenants/:id', requireAuth, requireSuperAdmin, requirePermission('tenants:write'), async (req, res) => {
  try {
    const { status, plan_code } = req.body || {};
    const allowedStatuses = ['active', 'grace', 'trial', 'suspended'];
    const allowedPlans = ['starter', 'growth', 'pro'];

    if (status && !allowedStatuses.includes(String(status).toLowerCase())) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    if (plan_code && !allowedPlans.includes(String(plan_code).toLowerCase())) {
      return res.status(400).json({ error: 'Invalid plan.' });
    }

    const updates = [];
    const params = [];

    if (status) {
      params.push(String(status).toLowerCase());
      updates.push(`status = $${params.length}`);
    }
    if (plan_code) {
      params.push(String(plan_code).toLowerCase());
      updates.push(`plan_code = $${params.length}`);
    }

    if (!updates.length) {
      return res.status(400).json({ error: 'Nothing to update.' });
    }

    params.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE tenants SET ${updates.join(', ')} WHERE id = $${params.length} RETURNING id, name, slug, plan_code, status`,
      params
    );

    if (!rows[0]) return res.status(404).json({ error: 'Shop not found.' });
    res.json({ updated: true, tenant: rows[0] });
  } catch (err) {
    console.error('Update tenant error:', err.message);
    res.status(500).json({ error: 'Failed to update shop.' });
  }
});

// Permanently delete a shop
router.delete('/api/admin/tenants/:id', requireAuth, requireSuperAdmin, requirePermission('tenants:delete'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM audit_logs WHERE tenant_id = $1', [req.params.id]);
    const { rows } = await client.query(
      'DELETE FROM tenants WHERE id = $1 RETURNING id, name, slug',
      [req.params.id]
    );
    await client.query('COMMIT');

    if (!rows[0]) return res.status(404).json({ error: 'Shop not found.' });
    res.json({ deleted: true, tenant: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Delete tenant error:', err.message);
    res.status(500).json({ error: 'Failed to delete shop.' });
  } finally {
    client.release();
  }
});
export default router;
