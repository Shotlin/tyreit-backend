-- Vendor app stage 3: helpers, walk-in sales, barcodes.
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('customer','dealer','owner','ops','accounts','driver','technician','helper'));
-- Both kinds of shop login belong to a shop, and nobody else does.
ALTER TABLE users DROP CONSTRAINT users_check;
ALTER TABLE users ADD CONSTRAINT users_check CHECK ((role IN ('dealer','helper')) = (partner_id IS NOT NULL));
CREATE TABLE counter_sales (
  id uuid PRIMARY KEY, partner_id uuid NOT NULL REFERENCES partners, user_id uuid NOT NULL REFERENCES users, key text NOT NULL,
  items jsonb NOT NULL, note text, created_at timestamptz NOT NULL DEFAULT now(), undone_at timestamptz, undone_by uuid REFERENCES users,
  UNIQUE (partner_id, key)
);
CREATE INDEX ON counter_sales (partner_id, created_at DESC);
CREATE TABLE partner_barcodes (
  partner_id uuid NOT NULL REFERENCES partners, code text NOT NULL, product_id uuid NOT NULL REFERENCES products,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (partner_id, code)
);
