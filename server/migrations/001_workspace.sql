CREATE TABLE accounts (
    id uuid PRIMARY KEY,
    provider text NOT NULL CHECK (provider IN ('demo', 'google')),
    subject text NOT NULL,
    name text NOT NULL,
    preferences jsonb NOT NULL DEFAULT '{}',
    UNIQUE (provider, subject)
);

CREATE TABLE sessions (
    token_hash text PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

CREATE TABLE listings (
    id text PRIMARY KEY,
    source text NOT NULL CHECK (source IN ('demo', 'greenhouse')),
    details jsonb NOT NULL,
    active boolean NOT NULL DEFAULT true
);

CREATE TABLE applications (
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    id text NOT NULL,
    company text NOT NULL,
    role text NOT NULL,
    stage text NOT NULL CHECK (stage IN ('Saved', 'Applied', 'Interviewing', 'Offered', 'Rejected', 'Withdrawn')),
    notes text NOT NULL DEFAULT '',
    history jsonb NOT NULL DEFAULT '[]',
    job jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, id)
);

CREATE INDEX applications_company_role_idx
    ON applications (account_id, lower(btrim(company)), lower(btrim(role)));

CREATE TABLE events (
    account_id uuid NOT NULL,
    id text NOT NULL,
    app_id text NOT NULL,
    details jsonb NOT NULL,
    PRIMARY KEY (account_id, id),
    FOREIGN KEY (account_id, app_id) REFERENCES applications(account_id, id) ON DELETE CASCADE
);

CREATE TABLE email_updates (
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    id text NOT NULL,
    proposal jsonb NOT NULL,
    decision jsonb,
    PRIMARY KEY (account_id, id)
);

CREATE TABLE skips (
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    listing_id text NOT NULL REFERENCES listings(id),
    PRIMARY KEY (account_id, listing_id)
);
