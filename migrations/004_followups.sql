-- Partner timing for scores, and a marker for payments that settle approved workshop extras.
ALTER TABLE order_parts ADD COLUMN accepted_at timestamptz, ADD COLUMN ready_at timestamptz;
ALTER TABLE payments ADD COLUMN extras boolean NOT NULL DEFAULT false;
