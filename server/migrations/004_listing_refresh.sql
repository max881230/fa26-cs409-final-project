ALTER TABLE listings DROP CONSTRAINT listings_source_check;
ALTER TABLE listings ADD CONSTRAINT listings_source_check CHECK (source IN ('demo', 'greenhouse', 'simplify'));

CREATE TABLE listing_refreshes (
    source text PRIMARY KEY,
    refreshed_at timestamptz NOT NULL
);
