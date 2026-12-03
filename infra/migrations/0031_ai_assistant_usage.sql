-- Durable assistant request reservations. Append-only for the application role.
-- All instances serialize reservation checks with a tenant advisory lock.
-- No invoice content, prompts, provider credentials or financial data here.
CREATE TABLE ai_assistant_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  user_id uuid NOT NULL REFERENCES app_user(id),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX idx_ai_assistant_usage_tenant_time
  ON ai_assistant_usage (tenant_id, reserved_at DESC);
ALTER TABLE ai_assistant_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_assistant_usage
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON ai_assistant_usage TO idepot_app;
