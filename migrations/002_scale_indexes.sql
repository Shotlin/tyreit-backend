-- Indexes for queries that would otherwise read a whole table once it is large.
CREATE INDEX listings_brand ON listings (city, brand_id, brand_rank, stock_rank, price_paise, product_id);
CREATE INDEX users_customer_name ON users (lower(name) text_pattern_ops) WHERE audience = 'customer' AND deleted_at IS NULL;
CREATE INDEX ON sessions (expires_at);
CREATE INDEX ON files (owner_id, created_at);
CREATE INDEX ON order_parts (fulfilled_at) WHERE fulfilled_at IS NOT NULL;
CREATE INDEX ON modifications (expires_at) WHERE status = 'awaiting_payment';
CREATE INDEX ON payments (change_request_id) WHERE change_request_id IS NOT NULL;
CREATE INDEX ON ledger_entries (account, created_at);
CREATE INDEX ON ledger_entries (created_at);
CREATE INDEX ON refunds (processed_at) WHERE status = 'processed';
CREATE INDEX ON settlements (settled_at) WHERE status = 'settled';
CREATE INDEX ON tasks (part_id) WHERE part_id IS NOT NULL;
CREATE INDEX ON jobs (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX ON exceptions (part_id, kind) WHERE part_id IS NOT NULL;
CREATE INDEX ON exceptions (order_id, kind);
CREATE INDEX ON outbox (done_at) WHERE done_at IS NOT NULL;
