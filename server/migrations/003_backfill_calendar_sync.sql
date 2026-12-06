INSERT INTO calendar_sync (account_id, event_id)
SELECT e.account_id, e.id
FROM email_updates AS u
JOIN accounts AS a ON a.id = u.account_id AND a.provider = 'google'
JOIN events AS e ON e.account_id = u.account_id AND e.id = u.decision->'event'->>'id'
WHERE u.decision->>'status' = 'accepted'
ON CONFLICT (account_id, event_id) DO NOTHING;
