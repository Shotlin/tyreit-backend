-- Vendor app stage 4: the shop's own numbers, WhatsApp alerts, warranty claims.
ALTER TABLE partners ADD COLUMN whatsapp_alerts boolean NOT NULL DEFAULT false, ADD COLUMN alert_whatsapp text;
-- Messages to the shop. The number is kept masked.
CREATE TABLE partner_messages (
  id uuid PRIMARY KEY, partner_id uuid NOT NULL REFERENCES partners, template text NOT NULL, to_masked text NOT NULL,
  status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON partner_messages (partner_id, id DESC);
-- What a shop was asked for and could not give.
CREATE TABLE partner_misses (
  id uuid PRIMARY KEY, partner_id uuid NOT NULL REFERENCES partners, product_id uuid NOT NULL REFERENCES products,
  qty int NOT NULL CHECK (qty > 0), order_id uuid NOT NULL REFERENCES orders, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON partner_misses (partner_id, created_at);
CREATE INDEX stock_moves_by_time ON stock_moves (partner_id, created_at);
CREATE SEQUENCE warranty_number;
CREATE TABLE warranty_claims (
  id uuid PRIMARY KEY, number text NOT NULL UNIQUE, partner_id uuid NOT NULL REFERENCES partners, user_id uuid NOT NULL REFERENCES users,
  order_id uuid REFERENCES orders, tyre_name text NOT NULL, size text, week_code text, serial text, damage text NOT NULL, notes text,
  customer_name text, customer_phone text, file_ids jsonb NOT NULL, status text NOT NULL DEFAULT 'submitted', office_note text,
  history jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON warranty_claims (partner_id, id DESC);
CREATE INDEX ON warranty_claims (status, id DESC);
