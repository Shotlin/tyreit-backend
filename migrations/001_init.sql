CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ------------------------------------------------------------------ reference data
CREATE TABLE brands (
  id text PRIMARY KEY, name text NOT NULL, tagline text, sort_rank int NOT NULL DEFAULT 100, active boolean NOT NULL DEFAULT true
);
CREATE TABLE localities (
  id text PRIMARY KEY, city text NOT NULL, name text NOT NULL, pin text NOT NULL,
  lat double precision NOT NULL, lng double precision NOT NULL, active boolean NOT NULL DEFAULT true
);
CREATE INDEX ON localities (pin);
CREATE INDEX ON localities (lat, lng) WHERE active;

CREATE TABLE partners (
  id uuid PRIMARY KEY,
  legal_name text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_review','active','suspended')),
  gstin text, phone text NOT NULL, whatsapp text, address text NOT NULL,
  locality_id text NOT NULL REFERENCES localities, city text NOT NULL,
  lat double precision NOT NULL, lng double precision NOT NULL,
  opens time NOT NULL DEFAULT '09:00', closes time NOT NULL DEFAULT '19:00', open_hours text NOT NULL DEFAULT '9 AM to 7 PM',
  is_own boolean NOT NULL DEFAULT false, does_pickup boolean NOT NULL DEFAULT true, payout_account_ref text,
  sla_minutes int NOT NULL DEFAULT 60, slot_capacity int NOT NULL DEFAULT 4, rejected_count int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON partners (lat, lng) WHERE status = 'active';

-- ------------------------------------------------------------------ identity
CREATE TABLE users (
  id uuid PRIMARY KEY,
  phone text NOT NULL,
  audience text NOT NULL CHECK (audience IN ('customer','partner','staff')),
  role text NOT NULL CHECK (role IN ('customer','dealer','owner','ops','accounts','driver')),
  partner_id uuid REFERENCES partners,
  name text, email text, lang text NOT NULL DEFAULT 'en',
  password_hash text, totp_secret text,
  active boolean NOT NULL DEFAULT true,
  consent_push boolean NOT NULL DEFAULT false, consent_whatsapp boolean NOT NULL DEFAULT false,
  consent_sms boolean NOT NULL DEFAULT true, consent_marketing boolean NOT NULL DEFAULT false,
  privacy_accepted_at timestamptz,
  referral_code text UNIQUE,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'dealer') = (partner_id IS NOT NULL))
);
CREATE UNIQUE INDEX users_phone_audience ON users (phone, audience) WHERE deleted_at IS NULL;
CREATE INDEX ON users (partner_id) WHERE partner_id IS NOT NULL;

CREATE TABLE sessions (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, audience text NOT NULL,
  refresh_hash text NOT NULL UNIQUE, previous_hash text, device text,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE INDEX ON sessions (user_id);
CREATE INDEX ON sessions (previous_hash) WHERE previous_hash IS NOT NULL;

CREATE TABLE otp_requests (
  id uuid PRIMARY KEY, phone text NOT NULL, audience text NOT NULL, purpose text NOT NULL DEFAULT 'login',
  user_id uuid, code_hash text NOT NULL, attempts int NOT NULL DEFAULT 0, used_at timestamptz,
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON otp_requests (expires_at);

CREATE TABLE files (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users, partner_id uuid REFERENCES partners,
  purpose text NOT NULL, content_type text NOT NULL, size int NOT NULL, sha256 text NOT NULL, path text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE partner_documents (
  id uuid PRIMARY KEY, partner_id uuid NOT NULL REFERENCES partners, file_id uuid NOT NULL REFERENCES files,
  kind text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------ catalogue
CREATE TABLE vehicle_models (
  id text PRIMARY KEY, segment text NOT NULL, make text NOT NULL, model text NOT NULL,
  year_from int NOT NULL, year_to int NOT NULL, image_key text
);
CREATE TABLE vehicle_variants (
  id text PRIMARY KEY, model_id text NOT NULL REFERENCES vehicle_models, name text NOT NULL,
  front_size text NOT NULL, rear_size text NOT NULL, front_key text NOT NULL, rear_key text NOT NULL
);
CREATE INDEX ON vehicle_variants (model_id);

CREATE TABLE products (
  id uuid PRIMARY KEY, sku text NOT NULL UNIQUE, brand_id text NOT NULL REFERENCES brands,
  name text NOT NULL, pattern text,
  type text NOT NULL DEFAULT 'tyre' CHECK (type IN ('tyre','tube')),
  condition text NOT NULL DEFAULT 'new' CHECK (condition IN ('new','retread','refurbished','used')),
  segment text NOT NULL, size_label text NOT NULL, size_key text NOT NULL,
  width numeric, aspect numeric, rim numeric, construction text,
  load_index text, speed_rating text, tube_type text, use text,
  warranty_months int NOT NULL DEFAULT 0, warranty_terms text, origin text, description text, image_key text,
  mrp_paise bigint NOT NULL CHECK (mrp_paise > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON products (brand_id);
CREATE INDEX ON products (size_key);

CREATE TABLE brand_assignments (
  id uuid PRIMARY KEY, brand_id text NOT NULL REFERENCES brands, city text NOT NULL, partner_id uuid NOT NULL REFERENCES partners,
  locked boolean NOT NULL DEFAULT false, from_at timestamptz NOT NULL DEFAULT now(), to_at timestamptz, created_by uuid, reason text
);
CREATE UNIQUE INDEX one_primary_per_brand_city ON brand_assignments (brand_id, city) WHERE to_at IS NULL;

CREATE TABLE price_rules (
  id uuid PRIMARY KEY, scope text NOT NULL CHECK (scope IN ('sku','brand_band','brand','global')),
  brand_id text REFERENCES brands, product_id uuid REFERENCES products,
  min_net_paise bigint, max_net_paise bigint,
  mode text NOT NULL CHECK (mode IN ('percent','fixed')), value int NOT NULL CHECK (value >= 0),
  active boolean NOT NULL DEFAULT true, created_by uuid, created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE offers (
  id uuid PRIMARY KEY, partner_id uuid NOT NULL REFERENCES partners, product_id uuid NOT NULL REFERENCES products,
  net_paise bigint NOT NULL CHECK (net_paise > 0), proposed_net_paise bigint,
  price_paise bigint, override_paise bigint, sell_at_mrp boolean NOT NULL DEFAULT false,
  price_rule_id uuid, blocked_reason text,
  on_hand int NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved int NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  damaged int NOT NULL DEFAULT 0 CHECK (damaged >= 0),
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','active','paused','rejected')),
  retreader text, inspection_note text, tread_depth_mm numeric, manufactured text,
  stock_updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (partner_id, product_id)
);
CREATE INDEX ON offers (product_id);

-- Read model for browsing: one row per city and product, already priced, so catalogue queries touch one table.
CREATE TABLE listings (
  city text NOT NULL, product_id uuid NOT NULL REFERENCES products, offer_id uuid NOT NULL REFERENCES offers,
  partner_id uuid NOT NULL, brand_id text NOT NULL, brand_rank int NOT NULL,
  segment text NOT NULL, type text NOT NULL, condition text NOT NULL, size_key text NOT NULL,
  price_paise bigint NOT NULL, stock_rank smallint NOT NULL, search_text text NOT NULL,
  PRIMARY KEY (city, product_id)
);
CREATE INDEX listings_recommended ON listings (city, brand_rank, stock_rank, price_paise, product_id);
CREATE INDEX listings_segment ON listings (city, segment, brand_rank, stock_rank, price_paise, product_id);
CREATE INDEX listings_size ON listings (city, size_key, brand_rank, stock_rank, price_paise, product_id);
CREATE INDEX listings_price ON listings (city, price_paise, product_id);
CREATE INDEX listings_search ON listings USING gin (search_text gin_trgm_ops);

CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid);

-- ------------------------------------------------------------------ customer belongings
CREATE TABLE addresses (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, label text NOT NULL, name text NOT NULL, phone text NOT NULL,
  line text NOT NULL, landmark text, locality_id text REFERENCES localities, pin text NOT NULL,
  lat double precision, lng double precision, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON addresses (user_id) WHERE deleted_at IS NULL;
CREATE TABLE customer_vehicles (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, variant_id text REFERENCES vehicle_variants,
  label text NOT NULL, segment text NOT NULL, year int NOT NULL, plate text, odometer_km int,
  front_size text, rear_size text, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON customer_vehicles (user_id) WHERE deleted_at IS NULL;
CREATE TABLE cart_items (
  user_id uuid NOT NULL REFERENCES users, product_id uuid NOT NULL REFERENCES products, qty int NOT NULL CHECK (qty > 0),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, product_id)
);
CREATE TABLE wishlist (user_id uuid NOT NULL REFERENCES users, product_id uuid NOT NULL REFERENCES products, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, product_id));
CREATE TABLE stock_alerts (user_id uuid NOT NULL REFERENCES users, product_id uuid NOT NULL REFERENCES products, notified_at timestamptz, PRIMARY KEY (user_id, product_id));
CREATE INDEX ON stock_alerts (product_id) WHERE notified_at IS NULL;
CREATE TABLE tyre_checks (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, vehicle_id uuid, depths numeric[] NOT NULL, dot text, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON tyre_checks (user_id);
CREATE TABLE reminders (user_id uuid NOT NULL REFERENCES users, code text NOT NULL, since timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, code));

-- ------------------------------------------------------------------ buying
CREATE TABLE quotes (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, payload jsonb NOT NULL,
  expires_at timestamptz NOT NULL, order_id uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON quotes (expires_at) WHERE order_id IS NULL;

CREATE TABLE orders (
  id uuid PRIMARY KEY, number text NOT NULL UNIQUE, user_id uuid NOT NULL REFERENCES users, city text NOT NULL,
  status text NOT NULL, payment_status text NOT NULL DEFAULT 'none', service text NOT NULL,
  date date NOT NULL, slot text NOT NULL, promised_at timestamptz, hold_expires_at timestamptz,
  address jsonb, lat double precision, lng double precision, vehicle_id uuid,
  extras jsonb NOT NULL DEFAULT '[]', helper jsonb, location_note text,
  bill jsonb NOT NULL, total_paise bigint NOT NULL,
  paid_paise bigint NOT NULL DEFAULT 0, refunded_paise bigint NOT NULL DEFAULT 0,
  handover_otp text NOT NULL, workshop_partner_id uuid REFERENCES partners, free_fitting boolean NOT NULL DEFAULT false,
  pickup_fee_paise bigint NOT NULL DEFAULT 0, attention boolean NOT NULL DEFAULT false,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON orders (user_id, id DESC);
CREATE INDEX ON orders (status, id DESC);
CREATE INDEX ON orders (created_at);
CREATE INDEX orders_holds ON orders (hold_expires_at) WHERE hold_expires_at IS NOT NULL;
CREATE INDEX orders_attention ON orders (id DESC) WHERE attention;

CREATE TABLE order_parts (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, partner_id uuid NOT NULL REFERENCES partners,
  status text NOT NULL, net_paise bigint NOT NULL, items_paise bigint NOT NULL, fee_paise bigint NOT NULL DEFAULT 0,
  reject_reason text, accept_by timestamptz, ready_by timestamptz, fulfilled_at timestamptz,
  collect_code text, serials jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON order_parts (order_id);
CREATE INDEX ON order_parts (partner_id, id DESC);
CREATE INDEX ON order_parts (partner_id, status, id DESC);
CREATE INDEX parts_accept_sla ON order_parts (accept_by) WHERE status = 'placed';

CREATE TABLE order_lines (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, part_id uuid NOT NULL REFERENCES order_parts,
  partner_id uuid NOT NULL, product_id uuid NOT NULL, offer_id uuid NOT NULL REFERENCES offers,
  sku text NOT NULL, name text NOT NULL, brand_id text NOT NULL, brand_name text NOT NULL, size text NOT NULL,
  segment text NOT NULL, type text NOT NULL, unit_fitting_paise bigint NOT NULL DEFAULT 0,
  qty int NOT NULL CHECK (qty > 0), unit_price_paise bigint NOT NULL, mrp_paise bigint NOT NULL, unit_net_paise bigint NOT NULL,
  price_rule_id uuid, warranty_months int NOT NULL DEFAULT 0
);
CREATE INDEX ON order_lines (order_id);
CREATE INDEX ON order_lines (part_id);

CREATE TABLE order_events (
  id uuid NOT NULL, order_id uuid NOT NULL, part_id uuid, code text NOT NULL, message text NOT NULL,
  actor_id uuid, actor_role text, customer_visible boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE order_events_default PARTITION OF order_events DEFAULT;
CREATE INDEX ON order_events (order_id, id);

CREATE TABLE modifications (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, payload jsonb NOT NULL,
  old_total_paise bigint NOT NULL, new_total_paise bigint NOT NULL,
  status text NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','awaiting_payment','applied','expired')),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON modifications (order_id);
CREATE TABLE change_requests (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, line_id uuid NOT NULL REFERENCES order_lines, user_id uuid NOT NULL,
  type text NOT NULL, status text NOT NULL DEFAULT 'requested', reason text NOT NULL, new_product_id uuid,
  difference_paise bigint NOT NULL DEFAULT 0, file_ids jsonb NOT NULL DEFAULT '[]', note text, replacement_offer_id uuid,
  decided_by uuid, decided_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON change_requests (order_id);
CREATE INDEX ON change_requests (status);
CREATE TABLE promo_redemptions (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, promo text NOT NULL, order_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('held','used','released')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_redemption_per_user ON promo_redemptions (user_id, promo) WHERE state <> 'released';
CREATE INDEX ON promo_redemptions (order_id);
CREATE TABLE reviews (order_id uuid PRIMARY KEY REFERENCES orders, user_id uuid NOT NULL, rating int NOT NULL CHECK (rating BETWEEN 1 AND 5), comment text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE visits (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, partner_id uuid NOT NULL REFERENCES partners,
  date date NOT NULL, slot text NOT NULL, services jsonb NOT NULL, vehicle_id uuid,
  status text NOT NULL DEFAULT 'booked', estimate_paise bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON visits (user_id, id DESC);
CREATE TABLE slot_bookings (partner_id uuid NOT NULL, date date NOT NULL, slot text NOT NULL, booked int NOT NULL CHECK (booked >= 0), PRIMARY KEY (partner_id, date, slot));

-- ------------------------------------------------------------------ money
CREATE TABLE payments (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, user_id uuid NOT NULL, modification_id uuid, change_request_id uuid,
  provider text NOT NULL, provider_order_id text NOT NULL UNIQUE, provider_payment_id text, method text,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0), status text NOT NULL DEFAULT 'created',
  created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz
);
CREATE INDEX ON payments (order_id);
CREATE INDEX ON payments (status, created_at);
CREATE TABLE payment_events (id text PRIMARY KEY, provider_order_id text NOT NULL, type text NOT NULL, payload jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE refunds (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, payment_id uuid REFERENCES payments, part_id uuid,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0), reason text NOT NULL,
  status text NOT NULL, provider_ref text, requested_by uuid, approved_by uuid, manual boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz
);
CREATE INDEX ON refunds (order_id);
CREATE INDEX ON refunds (status);
CREATE TABLE ledger_entries (
  id uuid PRIMARY KEY, journal_id uuid NOT NULL, account text NOT NULL, partner_id uuid,
  debit_paise bigint NOT NULL DEFAULT 0 CHECK (debit_paise >= 0), credit_paise bigint NOT NULL DEFAULT 0 CHECK (credit_paise >= 0),
  order_id uuid, memo text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((debit_paise = 0) <> (credit_paise = 0))
);
CREATE INDEX ON ledger_entries (order_id);
CREATE INDEX ON ledger_entries (journal_id);
CREATE INDEX ON ledger_entries (account, id);
CREATE TABLE settlements (
  id uuid PRIMARY KEY, part_id uuid NOT NULL UNIQUE REFERENCES order_parts, order_id uuid NOT NULL REFERENCES orders,
  partner_id uuid NOT NULL REFERENCES partners, net_paise bigint NOT NULL, adjustment_paise bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending', reference text,
  created_at timestamptz NOT NULL DEFAULT now(), settled_at timestamptz
);
CREATE INDEX ON settlements (partner_id, id DESC);
CREATE INDEX ON settlements (status);
CREATE TABLE invoices (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, part_id uuid REFERENCES order_parts,
  kind text NOT NULL CHECK (kind IN ('tyre_invoice','service_invoice')), number text, amount_paise bigint NOT NULL,
  file_id uuid REFERENCES files, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON invoices (order_id);
CREATE UNIQUE INDEX one_tyre_invoice_per_part ON invoices (part_id) WHERE kind = 'tyre_invoice';

-- ------------------------------------------------------------------ operations
CREATE TABLE tasks (
  id uuid PRIMARY KEY, type text NOT NULL, status text NOT NULL DEFAULT 'open', order_id uuid NOT NULL REFERENCES orders,
  driver_id uuid REFERENCES users, scheduled_for text NOT NULL, from_text text NOT NULL, to_text text NOT NULL,
  contact jsonb NOT NULL, lat double precision, lng double precision, notes text, part_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON tasks (order_id);
CREATE INDEX ON tasks (driver_id, status);
CREATE INDEX ON tasks (status, id DESC);
CREATE TABLE task_proofs (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks, status text NOT NULL, odometer_km int, fuel text, notes text,
  file_ids jsonb NOT NULL DEFAULT '[]', lat double precision, lng double precision, authorised boolean,
  by_user uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON task_proofs (task_id);
CREATE TABLE jobs (
  id uuid PRIMARY KEY, order_id uuid REFERENCES orders, visit_id uuid REFERENCES visits, partner_id uuid NOT NULL REFERENCES partners,
  date date NOT NULL, slot text NOT NULL, status text NOT NULL DEFAULT 'scheduled', odometer_km int, notes text, refused_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON jobs (date, status);
CREATE INDEX ON jobs (order_id);
CREATE TABLE job_lines (
  id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES jobs, code text NOT NULL, name text NOT NULL, qty int NOT NULL,
  price_paise bigint NOT NULL, approval text NOT NULL DEFAULT 'included'
);
CREATE INDEX ON job_lines (job_id);
CREATE SEQUENCE ticket_numbers START 1001;
CREATE TABLE tickets (
  id uuid PRIMARY KEY, number text NOT NULL UNIQUE DEFAULT 'TK' || nextval('ticket_numbers'),
  user_id uuid NOT NULL REFERENCES users, partner_id uuid REFERENCES partners, topic text NOT NULL,
  status text NOT NULL DEFAULT 'open', order_id uuid REFERENCES orders, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON tickets (user_id, id DESC);
CREATE INDEX ON tickets (partner_id, id DESC) WHERE partner_id IS NOT NULL;
CREATE INDEX ON tickets (status, id DESC);
CREATE TABLE ticket_messages (
  id uuid PRIMARY KEY, ticket_id uuid NOT NULL REFERENCES tickets, author_id uuid NOT NULL, from_support boolean NOT NULL,
  body text NOT NULL, file_ids jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON ticket_messages (ticket_id, id);
CREATE TABLE exceptions (
  id uuid PRIMARY KEY, kind text NOT NULL, order_id uuid REFERENCES orders, part_id uuid, detail text NOT NULL,
  status text NOT NULL DEFAULT 'open', resolution text, resolved_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz
);
CREATE UNIQUE INDEX one_open_exception ON exceptions (kind, coalesce(order_id, '00000000-0000-0000-0000-000000000000'), coalesce(part_id, '00000000-0000-0000-0000-000000000000')) WHERE status = 'open';
CREATE INDEX ON exceptions (status, id DESC);
CREATE TABLE partner_events (
  id uuid PRIMARY KEY, partner_id uuid NOT NULL REFERENCES partners, kind text NOT NULL, part_id uuid, order_number text,
  message text NOT NULL, needs_ack boolean NOT NULL DEFAULT false, acked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON partner_events (partner_id, id);

CREATE TABLE notifications (
  id uuid NOT NULL, user_id uuid NOT NULL, channel text NOT NULL, template text NOT NULL, body text NOT NULL,
  status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE notifications_default PARTITION OF notifications DEFAULT;
CREATE INDEX ON notifications (user_id, created_at);

CREATE TABLE outbox (
  id bigserial PRIMARY KEY, topic text NOT NULL, payload jsonb NOT NULL, attempts int NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(), done_at timestamptz, last_error text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_due ON outbox (available_at, id) WHERE done_at IS NULL;

CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL, key text NOT NULL, request_hash text NOT NULL, status int, response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, key)
);
CREATE INDEX ON idempotency_keys (created_at);

CREATE TABLE audit_events (
  id uuid NOT NULL, actor_id uuid, actor_role text, action text NOT NULL, entity text NOT NULL, entity_id text,
  reason text, detail jsonb, ip text, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE audit_events_default PARTITION OF audit_events DEFAULT;
CREATE INDEX ON audit_events (entity, entity_id, id);

-- Posted money and audit records are never edited or removed.
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER ledger_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- A journal must balance when its transaction commits.
CREATE FUNCTION journal_balances() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT sum(debit_paise) - sum(credit_paise) FROM ledger_entries WHERE journal_id = NEW.journal_id) <> 0 THEN
    RAISE EXCEPTION 'journal % does not balance', NEW.journal_id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_balanced AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_balances();

-- Monthly partitions for the tables that grow without limit. The worker keeps a few months ahead.
CREATE FUNCTION ensure_partitions(months_ahead int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; m date; i int; part text;
BEGIN
  FOREACH t IN ARRAY ARRAY['order_events','notifications','audit_events'] LOOP
    FOR i IN 0..months_ahead LOOP
      m := (date_trunc('month', now()) + make_interval(months => i))::date;
      part := t || '_' || to_char(m, 'YYYYMM');
      IF to_regclass(part) IS NULL THEN
        BEGIN
          EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)', part, t, m, (m + interval '1 month')::date);
        EXCEPTION WHEN check_violation THEN NULL; -- rows for that month are already in the default partition
        END;
      END IF;
    END LOOP;
  END LOOP;
END $$;
SELECT ensure_partitions(3);

-- Second wall for partner reads: inside a partner transaction the database itself hides other partners' rows.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tyreit_partner') THEN CREATE ROLE tyreit_partner NOLOGIN; END IF;
END $$;
GRANT tyreit_partner TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO tyreit_partner;
GRANT SELECT ON partners, orders, order_parts, order_lines, offers, products, brands, partner_events, settlements, invoices, brand_assignments, localities, modifications, tasks TO tyreit_partner;
ALTER TABLE partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_assignments ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION current_partner() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.partner_id', true), '')::uuid $$;
CREATE POLICY own ON partners TO tyreit_partner USING (id = current_partner());
CREATE POLICY own ON order_parts TO tyreit_partner USING (partner_id = current_partner());
CREATE POLICY own ON order_lines TO tyreit_partner USING (partner_id = current_partner());
CREATE POLICY own ON offers TO tyreit_partner USING (partner_id = current_partner());
CREATE POLICY own ON partner_events TO tyreit_partner USING (partner_id = current_partner());
CREATE POLICY own ON settlements TO tyreit_partner USING (partner_id = current_partner());
CREATE POLICY own ON brand_assignments TO tyreit_partner USING (partner_id = current_partner());
CREATE POLICY own ON orders TO tyreit_partner USING (EXISTS (SELECT 1 FROM order_parts p WHERE p.order_id = orders.id AND p.partner_id = current_partner()));
CREATE POLICY own ON invoices TO tyreit_partner USING (EXISTS (SELECT 1 FROM order_parts p WHERE p.id = invoices.part_id AND p.partner_id = current_partner()));
