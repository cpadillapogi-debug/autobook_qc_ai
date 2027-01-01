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