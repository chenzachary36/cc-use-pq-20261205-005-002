export const VERSION = 2;

export const DEFAULT_GLOBAL_PENDING_LIMIT = 512;
export const DEFAULT_SITE_PENDING_LIMIT = 64;
export const MAX_PENDING_LIMIT = 1_000_000;

const capacityTables = `
CREATE TABLE IF NOT EXISTS capacity_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  global_limit INTEGER NOT NULL CHECK (global_limit >= 0),
  site_limit INTEGER NOT NULL CHECK (site_limit >= 0),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
) STRICT;

-- Frames that passed authentication and the sequence window but were turned
-- away solely because the pending space was exhausted. These rows are observability
-- records only: they never become frame positions, so the identical original
-- frame remains retryable and no receipt is issued.
CREATE TABLE IF NOT EXISTS backpressure_events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  site TEXT NOT NULL REFERENCES sites(id),
  gateway TEXT NOT NULL REFERENCES gateways(id),
  epoch INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  digest TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('site-pending-limit', 'station-pending-limit')),
  site_pending INTEGER NOT NULL,
  site_limit INTEGER NOT NULL,
  station_pending INTEGER NOT NULL,
  station_limit INTEGER NOT NULL,
  retryable INTEGER NOT NULL DEFAULT 1 CHECK (retryable IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS backpressure_by_gateway ON backpressure_events(gateway, id);
CREATE INDEX IF NOT EXISTS backpressure_by_site ON backpressure_events(site, id);

INSERT OR IGNORE INTO capacity_config(id, global_limit, site_limit, revision, updated_at)
  VALUES (1, ${DEFAULT_GLOBAL_PENDING_LIMIT}, ${DEFAULT_SITE_PENDING_LIMIT}, 1, 0);
`;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY,
  policy_rev INTEGER NOT NULL DEFAULT 1,
  pressure_min INTEGER NOT NULL,
  flow_max INTEGER NOT NULL,
  freshness_ms INTEGER NOT NULL,
  pending_limit INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS gateways (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL REFERENCES sites(id),
  epoch INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS gateways_by_site ON gateways(site, id);

CREATE TABLE IF NOT EXISTS epochs (
  gateway TEXT NOT NULL REFERENCES gateways(id),
  number INTEGER NOT NULL,
  public_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'revoked')),
  contiguous INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (gateway, number)
) STRICT;

CREATE TABLE IF NOT EXISTS frames (
  gateway TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  digest TEXT NOT NULL,
  packet_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('held', 'applied', 'ignored', 'discarded')),
  reason TEXT,
  PRIMARY KEY (gateway, epoch, sequence),
  FOREIGN KEY (gateway, epoch) REFERENCES epochs(gateway, number)
) STRICT;

CREATE TABLE IF NOT EXISTS latest (
  gateway TEXT PRIMARY KEY REFERENCES gateways(id),
  epoch INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  pressure INTEGER NOT NULL,
  flow INTEGER NOT NULL,
  FOREIGN KEY (gateway, epoch, sequence) REFERENCES frames(gateway, epoch, sequence)
) STRICT;

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY,
  site TEXT NOT NULL REFERENCES sites(id),
  gateway TEXT NOT NULL REFERENCES gateways(id),
  kind TEXT NOT NULL CHECK (kind IN ('low-pressure', 'high-flow')),
  policy_rev INTEGER NOT NULL,
  open_at INTEGER NOT NULL,
  open_epoch INTEGER NOT NULL,
  open_seq INTEGER NOT NULL,
  last_observed INTEGER NOT NULL,
  closed_at INTEGER,
  close_reason TEXT,
  acknowledged_at INTEGER,
  acknowledgement TEXT
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_open_incident
ON incidents(gateway, kind) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS incidents_by_site ON incidents(site, id);

CREATE TABLE IF NOT EXISTS audit (
  position INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  site TEXT NOT NULL REFERENCES sites(id),
  details TEXT NOT NULL,
  previous TEXT NOT NULL,
  digest TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_by_event ON audit(site, kind, position);

${capacityTables}
`;

// Incremental migrations for databases created by earlier revisions of the
// frozen project. The key is the source user_version; each script advances it.
export const MIGRATIONS = {
  1: `
    ALTER TABLE sites ADD COLUMN pending_limit INTEGER;
    ${capacityTables}
    PRAGMA user_version = 2;
  `,
};
