-- Vendor app version 2, stage 1: versioned stock, phones and ringing, opening hours, change tracking.

-- Stock: any change to a count bumps the version, whoever makes it.
ALTER TABLE offers ADD COLUMN version int NOT NULL DEFAULT 1;
CREATE FUNCTION bump_offer_version() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.version := OLD.version + 1; RETURN NEW; END $$;
CREATE TRIGGER offers_version BEFORE UPDATE OF on_hand, damaged ON offers FOR EACH ROW
  WHEN (OLD.on_hand IS DISTINCT FROM NEW.on_hand OR OLD.damaged IS DISTINCT FROM NEW.damaged) EXECUTE FUNCTION bump_offer_version();
-- One row per +/- change, kept: it is what stops a late retry counting twice.
CREATE TABLE stock_moves (
  id uuid PRIMARY KEY, partner_id uuid NOT NULL REFERENCES partners, offer_id uuid NOT NULL REFERENCES offers, user_id uuid NOT NULL REFERENCES users,
  key text NOT NULL, delta int NOT NULL, damaged_delta int NOT NULL DEFAULT 0, reason text NOT NULL, note text, on_hand_after int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (partner_id, key)
);
CREATE INDEX ON stock_moves (offer_id, id);

-- Phones and ringing.
CREATE TABLE partner_devices (
  token text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, partner_id uuid NOT NULL REFERENCES partners, session_id uuid NOT NULL,
  platform text NOT NULL, app_version text, model text, seen_at timestamptz NOT NULL DEFAULT now(), last_error text
);
CREATE INDEX ON partner_devices (partner_id);
ALTER TABLE partner_events
  ADD COLUMN next_ring_at timestamptz, ADD COLUMN ring_from timestamptz, ADD COLUMN rings int NOT NULL DEFAULT 0,
  ADD COLUMN escalated_at timestamptz, ADD COLUMN ring_open boolean NOT NULL DEFAULT false;
CREATE INDEX partner_events_due ON partner_events (next_ring_at) WHERE next_ring_at IS NOT NULL;
CREATE INDEX partner_events_unanswered ON partner_events (partner_id, id) WHERE ring_open;

-- Opening hours. week is null while the shop keeps the same hours every day (opens to closes).
ALTER TABLE partners ADD COLUMN week jsonb, ADD COLUMN paused_until timestamptz;
CREATE TABLE partner_holidays (partner_id uuid NOT NULL REFERENCES partners, day date NOT NULL, note text, PRIMARY KEY (partner_id, day));

-- What changed for a partner since they last asked. The cursor is a transaction snapshot, so a change that
-- commits late is never skipped. One row per object, so this never grows beyond the data it points at.
CREATE TABLE partner_changes (
  partner_id uuid NOT NULL, kind text NOT NULL, ref uuid NOT NULL, xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  PRIMARY KEY (partner_id, kind, ref)
);
CREATE INDEX ON partner_changes (partner_id, xid);
CREATE FUNCTION partner_changed(p uuid, k text, r uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO partner_changes (partner_id, kind, ref) SELECT p, k, r WHERE p IS NOT NULL
  ON CONFLICT (partner_id, kind, ref) DO UPDATE SET xid = pg_current_xact_id()
$$;

CREATE FUNCTION track_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'order_parts' THEN
    PERFORM partner_changed(NEW.partner_id, 'order', NEW.id);
    IF TG_OP = 'UPDATE' AND OLD.partner_id <> NEW.partner_id THEN PERFORM partner_changed(OLD.partner_id, 'order', OLD.id); END IF;
    PERFORM partner_changed(j.partner_id, 'job', j.id) FROM jobs j WHERE j.order_id = NEW.order_id;
  ELSIF TG_TABLE_NAME = 'orders' THEN
    PERFORM partner_changed(p.partner_id, 'order', p.id) FROM order_parts p WHERE p.order_id = NEW.id;
    PERFORM partner_changed(j.partner_id, 'job', j.id) FROM jobs j WHERE j.order_id = NEW.id;
  ELSIF TG_TABLE_NAME = 'invoices' THEN
    PERFORM partner_changed(p.partner_id, 'order', p.id) FROM order_parts p WHERE p.id = NEW.part_id;
  ELSIF TG_TABLE_NAME = 'tasks' THEN
    PERFORM partner_changed(p.partner_id, 'order', p.id) FROM order_parts p WHERE p.id = NEW.part_id;
    PERFORM partner_changed(j.partner_id, 'job', j.id) FROM jobs j WHERE j.order_id = NEW.order_id;
  ELSIF TG_TABLE_NAME = 'offers' THEN
    PERFORM partner_changed(NEW.partner_id, 'stock', NEW.id);
  ELSIF TG_TABLE_NAME = 'partner_events' THEN
    PERFORM partner_changed(NEW.partner_id, 'event', NEW.id);
  ELSIF TG_TABLE_NAME = 'jobs' THEN
    PERFORM partner_changed(NEW.partner_id, 'job', NEW.id);
  ELSIF TG_TABLE_NAME = 'job_lines' THEN
    PERFORM partner_changed(j.partner_id, 'job', j.id) FROM jobs j WHERE j.id = NEW.job_id;
  ELSIF TG_TABLE_NAME = 'settlements' THEN
    PERFORM partner_changed(NEW.partner_id, 'money', NEW.id);
  ELSIF TG_TABLE_NAME = 'change_requests' THEN
    PERFORM partner_changed(l.partner_id, 'change', NEW.id) FROM order_lines l WHERE l.id = NEW.line_id;
  ELSIF TG_TABLE_NAME = 'partners' THEN
    PERFORM partner_changed(NEW.id, 'profile', NEW.id);
  ELSIF TG_TABLE_NAME = 'partner_holidays' THEN
    IF TG_OP = 'DELETE' THEN PERFORM partner_changed(OLD.partner_id, 'profile', OLD.partner_id);
    ELSE PERFORM partner_changed(NEW.partner_id, 'profile', NEW.partner_id); END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER track AFTER INSERT OR UPDATE ON order_parts FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER UPDATE ON orders FOR EACH ROW
  WHEN ((OLD.status, OLD.paid_paise, OLD.date, OLD.slot, OLD.service, OLD.workshop_partner_id, OLD.address) IS DISTINCT FROM (NEW.status, NEW.paid_paise, NEW.date, NEW.slot, NEW.service, NEW.workshop_partner_id, NEW.address))
  EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT OR UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT ON offers FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track_update AFTER UPDATE ON offers FOR EACH ROW
  WHEN ((OLD.on_hand, OLD.reserved, OLD.damaged, OLD.net_paise, OLD.proposed_net_paise, OLD.sell_at_mrp, OLD.status, OLD.stock_updated_at) IS DISTINCT FROM (NEW.on_hand, NEW.reserved, NEW.damaged, NEW.net_paise, NEW.proposed_net_paise, NEW.sell_at_mrp, NEW.status, NEW.stock_updated_at))
  EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT ON partner_events FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track_ack AFTER UPDATE OF acked_at ON partner_events FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT OR UPDATE ON job_lines FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT OR UPDATE ON settlements FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT OR UPDATE ON change_requests FOR EACH ROW EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER UPDATE ON partners FOR EACH ROW
  WHEN ((OLD.status, OLD.opens, OLD.closes, OLD.week, OLD.paused_until) IS DISTINCT FROM (NEW.status, NEW.opens, NEW.closes, NEW.week, NEW.paused_until))
  EXECUTE FUNCTION track_change();
CREATE TRIGGER track AFTER INSERT OR UPDATE OR DELETE ON partner_holidays FOR EACH ROW EXECUTE FUNCTION track_change();
