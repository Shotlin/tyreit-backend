-- What the dashboard and partner app asked for after contract v1: workshop staff, driver checks, approvals,
-- staged imports, coupons, routing pauses, and triage fields on exceptions and tickets.

ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('customer','dealer','owner','ops','accounts','driver','technician'));
ALTER TABLE users ADD COLUMN refund_limit_paise bigint, ADD COLUMN gstin text;

CREATE TABLE driver_profiles (
  user_id uuid PRIMARY KEY REFERENCES users,
  licence_number text, licence_expires date, insurance_ref text, insurance_expires date,
  vehicle_type text, vehicle_number text, available boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE jobs ADD COLUMN bay text, ADD COLUMN technician_id uuid REFERENCES users, ADD COLUMN walk_in jsonb,
  ADD COLUMN fitment_verified boolean NOT NULL DEFAULT false, ADD COLUMN signed_off_by uuid, ADD COLUMN signed_off_at timestamptz;
CREATE INDEX ON jobs (technician_id, date) WHERE technician_id IS NOT NULL;

ALTER TABLE partners ADD COLUMN checks jsonb NOT NULL DEFAULT '{}', ADD COLUMN settlement_days int NOT NULL DEFAULT 2, ADD COLUMN commission_terms text;

-- A paused brand keeps new paid parts back from its partner until a person releases them.
ALTER TABLE brand_assignments ADD COLUMN paused boolean NOT NULL DEFAULT false;
ALTER TABLE order_parts ADD COLUMN held boolean NOT NULL DEFAULT false;
DROP POLICY own ON order_parts;
CREATE POLICY own ON order_parts TO tyreit_partner USING (partner_id = current_partner() AND NOT held);

ALTER TABLE change_requests ADD COLUMN received_condition text CHECK (received_condition IN ('good','damaged','unusable')),
  ADD COLUMN received_notes text, ADD COLUMN received_file_ids jsonb NOT NULL DEFAULT '[]', ADD COLUMN received_at timestamptz;
CREATE INDEX ON change_requests (line_id);

ALTER TABLE exceptions ADD COLUMN assignee_id uuid REFERENCES users,
  ADD COLUMN severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high')), ADD COLUMN due_at timestamptz;

ALTER TABLE tickets ADD COLUMN priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  ADD COLUMN assignee_id uuid REFERENCES users, ADD COLUMN escalated boolean NOT NULL DEFAULT false;
ALTER TABLE ticket_messages ADD COLUMN internal boolean NOT NULL DEFAULT false;

-- A rule can be proposed by operations, approved by the owner, and start on a later date.
ALTER TABLE price_rules ADD COLUMN status text NOT NULL DEFAULT 'approved' CHECK (status IN ('proposed','approved','rejected')),
  ADD COLUMN effective_from timestamptz NOT NULL DEFAULT now(), ADD COLUMN applied boolean NOT NULL DEFAULT true, ADD COLUMN decided_by uuid;
CREATE INDEX ON price_rules (effective_from) WHERE NOT applied;

CREATE TABLE product_imports (
  id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'staged' CHECK (status IN ('staged','applied','rejected','rolled_back')),
  rows jsonb NOT NULL, errors jsonb NOT NULL, before jsonb, created_by uuid NOT NULL, decided_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz
);

-- Platform-funded discounts on tyres. The partner still invoices and is paid for the full price.
CREATE TABLE coupons (
  code text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('percent','fixed')), value int NOT NULL CHECK (value > 0),
  max_discount_paise bigint, min_items_paise bigint NOT NULL DEFAULT 0, brand_id text REFERENCES brands,
  starts_at timestamptz NOT NULL DEFAULT now(), ends_at timestamptz, max_redemptions int, per_customer int NOT NULL DEFAULT 1,
  used int NOT NULL DEFAULT 0, campaign text, active boolean NOT NULL DEFAULT true, created_by uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE coupon_redemptions (
  order_id uuid PRIMARY KEY REFERENCES orders, code text NOT NULL REFERENCES coupons, user_id uuid NOT NULL REFERENCES users,
  discount_paise bigint NOT NULL, state text NOT NULL DEFAULT 'held' CHECK (state IN ('held','released')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON coupon_redemptions (user_id, code) WHERE state = 'held';
ALTER TABLE orders ADD COLUMN coupon jsonb;
