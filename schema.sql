CREATE EXTENSION IF NOT EXISTS citext;
CREATE TABLE tenants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),slug text UNIQUE NOT NULL,name text NOT NULL,plan_code text NOT NULL DEFAULT 'founding_qc',status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','grace','suspended','deleted')),monthly_ai_quota int NOT NULL DEFAULT 1500,ai_used_month int NOT NULL DEFAULT 0,tin_number text,billing_email text,deleted_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),email citext UNIQUE NOT NULL,password_hash text,email_verified_at timestamptz,mfa_enabled boolean NOT NULL DEFAULT false,mfa_totp_secret_enc text,recovery_codes_hash jsonb NOT NULL DEFAULT '[]'::jsonb,is_platform_admin boolean NOT NULL DEFAULT false,locked_until timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE memberships (tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,role text NOT NULL CHECK (role IN ('owner','admin','member','viewer')),PRIMARY KEY (tenant_id,user_id));
CREATE TABLE sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,active_tenant_id uuid REFERENCES tenants(id),refresh_token_hash text NOT NULL,step_up_until timestamptz,revoked_at timestamptz,expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,customer_name text NOT NULL,phone text NOT NULL,car_model text NOT NULL,car_size text NOT NULL CHECK (car_size IN ('Sedan','SUV/Pickup','Van')),service_type text NOT NULL,quoted_price_php int NOT NULL CHECK (quoted_price_php >= 0),preferred_slot text NOT NULL,stage text NOT NULL DEFAULT 'New Inquiry' CHECK (stage IN ('New Inquiry','Quoted','Slot Reserved','Completed')),npc_consent boolean NOT NULL DEFAULT true,completed_at timestamptz,deleted_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE usage_ledger (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,idempotency_key text NOT NULL,metric text NOT NULL CHECK (metric IN ('ai_reply','sms_reminder','export_csv')),units int NOT NULL,est_cost_php numeric(10,4) NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE (tenant_id,idempotency_key));
CREATE TABLE feature_flags (tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,flag_key text NOT NULL,enabled boolean NOT NULL DEFAULT false,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY (tenant_id,flag_key));
CREATE TABLE audit_logs (id bigserial PRIMARY KEY,actor_user_id uuid REFERENCES users(id),impersonator_admin_id uuid REFERENCES users(id),impersonation_reason text,tenant_id uuid REFERENCES tenants(id),action text NOT NULL,target_type text,target_id text,ip_address inet,metadata jsonb NOT NULL DEFAULT '{}'::jsonb,created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY leads_tenant_isolation ON leads USING (tenant_id = current_setting('app.current_tenant_id',true)::uuid) WITH CHECK (tenant_id = current_setting('app.current_tenant_id',true)::uuid);
CREATE TABLE IF NOT EXISTS plans (
  code text PRIMARY KEY,
  name text NOT NULL,
  price_php int NOT NULL DEFAULT 0,
  monthly_ai_quota int NOT NULL DEFAULT 500,
  features jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO plans (code, name, price_php, monthly_ai_quota, features) VALUES
  ('trial', 'Free Trial', 0, 100, '["Taglish AI Receptionist","Public Chat Link"]'::jsonb),
  ('founding_qc', 'Founding QC', 1499, 1500, '["Taglish AI Receptionist","Public Chat Link","Website Widget","Custom Pricing"]'::jsonb),
  ('pro', 'Pro', 2999, 5000, '["Everything in Founding QC","Priority Support","Multi-bay Tracking"]'::jsonb)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS tenant_pricing (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  service_name text NOT NULL,
  car_size text NOT NULL CHECK (car_size IN ('Sedan','SUV/Pickup','Van')),
  price_php int NOT NULL CHECK (price_php >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, service_name, car_size)
);