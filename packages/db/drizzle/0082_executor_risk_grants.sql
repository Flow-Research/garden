SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
UPDATE capability
SET risk_class = 'send_external'
WHERE (connector_type, name) IN (
  ('gmail', 'gmail.users.drafts.send'),
  ('gmail', 'gmail.users.messages.send'),
  ('slack', 'slack_create_canvas'),
  ('slack', 'slack_send_message')
);
--> statement-breakpoint
UPDATE permission_grant
SET trust_level = 'ask'
WHERE capability_id IN (
  SELECT id FROM capability
  WHERE (connector_type, name) IN (
    ('gmail', 'gmail.users.drafts.send'),
    ('gmail', 'gmail.users.messages.send'),
    ('slack', 'slack_create_canvas'),
    ('slack', 'slack_send_message')
  )
);
--> statement-breakpoint
INSERT INTO permission_grant (
  id,
  agent_id,
  capability_id,
  trust_level,
  granted_by,
  granted_at
)
SELECT
  gen_random_uuid(),
  agent.id,
  capability.id,
  'ask',
  agent.owner_user_id,
  now()
FROM capability
CROSS JOIN agent
WHERE (capability.connector_type, capability.name) IN (
  ('gmail', 'gmail.users.drafts.send'),
  ('gmail', 'gmail.users.messages.send'),
  ('slack', 'slack_create_canvas'),
  ('slack', 'slack_send_message')
)
ON CONFLICT (agent_id, capability_id) DO NOTHING;
