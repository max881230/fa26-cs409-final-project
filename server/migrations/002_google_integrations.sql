CREATE TABLE google_integrations (
    account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    gmail_refresh bytea,
    calendar_refresh bytea,
    gmail_cursor text,
    auto_confirm boolean NOT NULL DEFAULT false,
    gmail_error text,
    calendar_error text
);

CREATE TABLE gmail_messages (
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    id text NOT NULL,
    payload jsonb,
    processed boolean NOT NULL DEFAULT false,
    PRIMARY KEY (account_id, id)
);

CREATE INDEX gmail_pending ON gmail_messages (account_id)
    WHERE NOT processed;

CREATE TABLE calendar_sync (
    account_id uuid NOT NULL,
    event_id text NOT NULL,
    external_id text,
    revision integer NOT NULL DEFAULT 1,
    synced_revision integer NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, event_id),
    FOREIGN KEY (account_id, event_id) REFERENCES events(account_id, id) ON DELETE CASCADE
);
