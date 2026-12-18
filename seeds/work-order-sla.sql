INSERT INTO sla_rules (priority, hours) VALUES
  ('urgent', 2),
  ('high', 8),
  ('normal', 48),
  ('low', 168)
ON CONFLICT (priority) DO NOTHING;
