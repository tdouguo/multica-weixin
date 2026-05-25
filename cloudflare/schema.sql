CREATE TABLE IF NOT EXISTS bindings (
  id TEXT PRIMARY KEY NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_bindings_updated_at ON bindings(updated_at);
