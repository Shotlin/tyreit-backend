-- Vendor app stage 2: the dealer's own GST bill.
CREATE TABLE bill_setup (
  partner_id uuid PRIMARY KEY REFERENCES partners, trade_name text, address text NOT NULL, gstin text NOT NULL, prefix text NOT NULL, start_number int NOT NULL DEFAULT 1,
  terms text, signature_file_id uuid REFERENCES files, stamp_file_id uuid REFERENCES files,
  e_invoice boolean NOT NULL DEFAULT false, composition boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now(),
  -- One GSTIN with two shops must not run the same series twice.
  UNIQUE (gstin, prefix)
);
-- The last number used in a financial year. Taken inside the transaction that issues the bill, so there are no gaps.
CREATE TABLE bill_series (gstin text NOT NULL, prefix text NOT NULL, fy text NOT NULL, last int NOT NULL, PRIMARY KEY (gstin, prefix, fy));
-- What a generated bill printed. Uploaded bills have none.
ALTER TABLE invoices ADD COLUMN data jsonb;
