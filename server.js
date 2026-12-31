import express from 'express';
import helmet from 'helmet';
import crypto from 'node:crypto';

const app = express();
const PORT = Number(process.env.PORT || 8080);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

// ---- Seeded In-Memory Store (replace with Postgres + RLS in prod) ----
const tenants = new Map([
  ['qc-shine', {
    id: 'qc-shine',
    name: 'QC Shine Auto Detailing',
    plan_code: 'founding_qc',
    price_php: 1299,
    monthly_ai_quota: 1500,
    ai_used_month: 42,
    status: 'active',
  }],
]);

const leads = [
  {
    id: 'lead-1',
    tenant_id: 'qc-shine',
    customer_name: 'Mark Santos',
    phone: '0917-555-0101',
    car_model: 'Toyota Vios 2023',
    car_size: 'Sedan',
    service_type: 'Ceramic Coating',
    quoted_price_php: 12000,
    preferred_slot: 'Sat 9:00 AM',
    stage: 'Slot Reserved',
    created_at: new Date().toISOString(),
  },
  {
    id: 'lead-2',
    tenant_id: 'qc-shine',
    customer_name: 'Paolo Reyes',
    phone: '0918-555-0244',
    car_model: 'Toyota Fortuner 2024',
    car_size: 'SUV/Pickup',
    service_type: 'Interior Deep Clean',
    quoted_price_php: 4500,
    preferred_slot: 'Sun 1:00 PM',
    stage: 'Quoted',
    created_at: new Date().toISOString(),
  },
  {
    id: 'lead-3',
    tenant_id: 'qc-shine',
    customer_name: 'Kaye Mendoza',
    phone: '0919-555-0881',
    car_model: 'Toyota Hiace GL Grandia',
    car_size: 'Van',
    service_type: 'Full Exterior Detail',
    quoted_price_php: 6500,
    preferred_slot: 'Mon 10:00 AM',
    stage: 'Completed',
    completed_at: new Date(Date.now() - 29 * 86400_000).toISOString(),
    created_at: new Date(Date.now() - 32 * 86400_000).toISOString(),
  },
];

const PRICING = {
  'Exterior Wash & Wax': { Sedan: 1200, 'SUV/Pickup': 1600, Van: 2200 },
  'Interior Deep Clean': { Sedan: 3200, 'SUV/Pickup': 4500, Van: 5800 },
  'Full Exterior Detail': { Sedan: 4500, 'SUV/Pickup': 5800, Van: 6500 },
  'Ceramic Coating': { Sedan: 12000, 'SUV/Pickup': 16000, Van: 20000 },
};

const auditLogs = [];

function logAudit(action, tenant_id, metadata = {}) {
  auditLogs.unshift({
    id: crypto.randomUUID(),
    action,
    tenant_id,
    metadata,
    created_at: new Date().toISOString(),
  });
}

// ---- Health ----
app.get('/api/health', (_, res) => {
  res.json({ ok: true, mode: 'in-memory', time: new Date().toISOString() });
});

// ---- Pricing Calculator ----
app.get('/api/pricing', (_, res) => {
  res.json({ currency: 'PHP', packages: PRICING });
});

// ---- Tenant Overview ----
app.get('/api/tenants/:tenantId', (req, res) => {
  const tenant = tenants.get(req.params.tenantId);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
  res.json(tenant);
});

// ---- Leads / Bay Pipeline ----
app.get('/api/tenants/:tenantId/leads', (req, res) => {
  const rows = leads.filter((l) => l.tenant_id === req.params.tenantId);
  res.json({ leads: rows });
});

app.post('/api/tenants/:tenantId/leads', (req, res) => {
  const { tenantId } = req.params;
  if (!tenants.has(tenantId)) return res.status(404).json({ error: 'Tenant not found' });

  const { customer_name, phone, car_model, car_size, service_type, preferred_slot } = req.body || {};
  if (!customer_name || !car_size || !service_type) {
    return res.status(400).json({ error: 'customer_name, car_size, and service_type are required' });
  }

  const price = PRICING[service_type]?.[car_size];
  if (typeof price !== 'number') {
    return res.status(400).json({ error: 'Invalid service_type or car_size' });
  }

  const lead = {
    id: `lead-${crypto.randomBytes(3).toString('hex')}`,
    tenant_id: tenantId,
    customer_name: String(customer_name).trim(),
    phone: String(phone || 'TBD').trim(),
    car_model: String(car_model || car_size).trim(),
    car_size,
    service_type,
    quoted_price_php: price,
    preferred_slot: String(preferred_slot || 'Next Available').trim(),
    stage: 'New Inquiry',
    created_at: new Date().toISOString(),
  };

  leads.unshift(lead);
  logAudit('lead.created', tenantId, { lead_id: lead.id, quoted_price_php: price });
  res.status(201).json(lead);
});

app.patch('/api/tenants/:tenantId/leads/:leadId/stage', (req, res) => {
  const { tenantId, leadId } = req.params;
  const { stage } = req.body || {};
  const allowed = ['New Inquiry', 'Quoted', 'Slot Reserved', 'Completed'];
  if (!allowed.includes(stage)) return res.status(400).json({ error: 'Invalid stage' });

  const lead = leads.find((l) => l.tenant_id === tenantId && l.id === leadId);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  lead.stage = stage;
  if (stage === 'Completed') lead.completed_at = new Date().toISOString();
  logAudit('lead.stage_updated', tenantId, { lead_id: leadId, stage });
  res.json(lead);
});

// ---- +30-Day Booster Wash Due ----
app.get('/api/tenants/:tenantId/boosters', (req, res) => {
  const rows = leads
    .filter((l) => l.tenant_id === req.params.tenantId && l.stage === 'Completed' && l.completed_at)
    .map((l) => {
      const days = Math.floor((Date.now() - new Date(l.completed_at).getTime()) / 86400_000);
      return { ...l, days_since_completed: days, booster_due: days >= 28 };
    });
  res.json({ boosters: rows });
});

// ---- Server-Proxied Taglish AI Receptionist ----
app.post('/api/tenants/:tenantId/ai/receptionist', async (req, res) => {
  const tenant = tenants.get(req.params.tenantId);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

  const { message } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message is required' });

  if (tenant.ai_used_month >= tenant.monthly_ai_quota) {
    return res.status(429).json({ error: 'Monthly AI quota reached' });
  }

  tenant.ai_used_month += 1;
  const apiKey = process.env.GEMINI_API_KEY;
  const useLiveGemini = apiKey && apiKey !== 'your_gemini_api_key_here';

  if (useLiveGemini) {
    try {
      const prompt = `You are a friendly Taglish AI receptionist for ${tenant.name} in Quezon City. Use this exact PHP price table: ${JSON.stringify(PRICING)}. Reply briefly in natural Taglish, quote the right price, and ask for preferred slot.\nCustomer: ${message}`;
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
      if (!r.ok) { return res.json({ reply: '[Gemini ' + r.status + '] ' + (data?.error?.message || 'Error'), mode: 'local-mock', ai_used_month: tenant.ai_used_month }); } if (reply) {
        logAudit('ai.reply', tenant.id, { mode: 'gemini' });
        return res.json({ reply, mode: 'gemini', ai_used_month: tenant.ai_used_month });
      }
    } catch (err) { return res.json({ reply: '[Gemini catch] ' + err.message, mode: 'local-mock', ai_used_month: tenant.ai_used_month }); } //
      // fall through to local smart reply
    }
  }

  // Fallback smart Taglish reply when GEMINI_API_KEY isn't set yet
  const lower = String(message).toLowerCase();
  const size = lower.includes('van') || lower.includes('hiace') ? 'Van'
    : lower.includes('suv') || lower.includes('fortuner') || lower.includes('montero') || lower.includes('pickup') ? 'SUV/Pickup'
    : 'Sedan';
  const service = lower.includes('ceramic') ? 'Ceramic Coating'
    : lower.includes('interior') ? 'Interior Deep Clean'
    : lower.includes('exterior') || lower.includes('detail') ? 'Full Exterior Detail'
    : 'Exterior Wash & Wax';
  const price = PRICING[service][size];

  const reply = `Hi boss! Para sa ${size} (${service}), ₱${price.toLocaleString('en-PH')} po ang package natin dito sa ${tenant.name}. Anong araw at oras po gusto niyo i-reserve ang bay slot?`;
  logAudit('ai.reply', tenant.id, { mode: 'local-mock', size, service, price });
  res.json({ reply, mode: 'local-mock', ai_used_month: tenant.ai_used_month });
});

// ---- Super-Admin Audit Log ----
app.get('/api/admin/audit', (_, res) => {
  res.json({ logs: auditLogs.slice(0, 50) });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`LIVE: http://127.0.0.1:${PORT}`);
});
