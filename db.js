import pg from 'pg';
import bcrypt from 'bcryptjs';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost')
    ? false
    : { rejectUnauthorized: false },
});

export const DEFAULT_PRICING = {
  'Exterior Wash & Wax': { Sedan: 450, 'SUV/Pickup': 650, Van: 850 },
  'Interior Deep Clean': { Sedan: 1500, 'SUV/Pickup': 2200, Van: 2800 },
  'Full Exterior Detail': { Sedan: 2500, 'SUV/Pickup': 3500, Van: 4500 },
  'Ceramic Coating': { Sedan: 8500, 'SUV/Pickup': 12000, Van: 15000 },
};

export async function getTenantPricing(tenantId) {
  const { rows } = await pool.query(
    'SELECT service_name, car_size, price_php FROM tenant_pricing WHERE tenant_id = $1',
    [tenantId]
  );
  const pricing = structuredClone(DEFAULT_PRICING);
  for (const r of rows) {
    if (!pricing[r.service_name]) pricing[r.service_name] = {};
    pricing[r.service_name][r.car_size] = r.price_php;
  }
  return pricing;
}

export async function seedSuperAdmin() {
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) {
    console.warn('ADMIN_EMAIL or ADMIN_PASSWORD not set; skipping admin seed.');
    return;
  }
  const hash = await bcrypt.hash(password, 12);
  await pool.query(
    `INSERT INTO users (email, password_hash, email_verified_at, is_platform_admin)
     VALUES ($1, $2, now(), true)
     ON CONFLICT (email) DO UPDATE
     SET password_hash = EXCLUDED.password_hash, is_platform_admin = true`,
    [email, hash]
  );
  console.log('Super admin account ready:', email);
}