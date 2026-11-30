import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FlatRow } from './flatten.js';

/**
 * Step 5 (part 1): the Order-updates DB. One flat row per event, keyed by event_id.
 *
 * The demo uses SQLite (built into Node). In production the same table and upsert run on
 * PostgreSQL; only the driver changes:
 *
 *   INSERT INTO order_updates (...) VALUES ($1, ...)
 *   ON CONFLICT (event_id) DO UPDATE SET state = EXCLUDED.state, ..., updated_at = now();
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS order_updates (
  event_id                TEXT PRIMARY KEY,
  partner_id              TEXT NOT NULL,
  giganet_order_reference TEXT NOT NULL,
  partner_order_reference TEXT,
  state                   TEXT,
  status_timestamp        TEXT NOT NULL,
  comment                 TEXT,
  domain_order_type       TEXT,
  domain_order_reference  TEXT,
  domain_order_line_stage TEXT,
  order_line_reference    TEXT,
  order_line_stage        TEXT,
  product_specification   TEXT,
  source_partition        INTEGER,
  source_offset           TEXT,
  updated_at              TEXT NOT NULL
);
-- the portal's two queries: one order's history, and all updates for a partner
CREATE INDEX IF NOT EXISTS ix_order_updates_order   ON order_updates (partner_id, giganet_order_reference, status_timestamp);
CREATE INDEX IF NOT EXISTS ix_order_updates_partner ON order_updates (partner_id, status_timestamp);

-- latest update per order: drives the status bar
CREATE VIEW IF NOT EXISTS order_status_latest AS
SELECT u.* FROM order_updates u
WHERE u.status_timestamp = (
  SELECT MAX(x.status_timestamp) FROM order_updates x
  WHERE x.partner_id = u.partner_id AND x.giganet_order_reference = u.giganet_order_reference);
`;

const COLUMNS = [
  'event_id', 'partner_id', 'giganet_order_reference', 'partner_order_reference', 'state', 'status_timestamp',
  'comment', 'domain_order_type', 'domain_order_reference', 'domain_order_line_stage', 'order_line_reference',
  'order_line_stage', 'product_specification',
] as const;

export class OrderUpdatesStore {
  private db: DatabaseSync;
  private upsertStmt;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    const all = [...COLUMNS, 'source_partition', 'source_offset', 'updated_at'];
    const updates = all.filter((c) => c !== 'event_id').map((c) => `${c} = excluded.${c}`).join(', ');
    this.upsertStmt = this.db.prepare(
      `INSERT INTO order_updates (${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')})
       ON CONFLICT (event_id) DO UPDATE SET ${updates}`,
    );
  }

  /** Insert the row, or update it in place if this event was already stored (redelivery after a restart). */
  upsert(row: FlatRow, source: { partition: number; offset: string }): 'inserted' | 'updated' {
    const existed = this.db.prepare('SELECT 1 FROM order_updates WHERE event_id = ?').get(row.event_id) !== undefined;
    this.upsertStmt.run(...COLUMNS.map((c) => row[c]), source.partition, source.offset, new Date().toISOString());
    return existed ? 'updated' : 'inserted';
  }

  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM order_updates').get() as { n: number }).n);
  }

  /** What the portal back end reads (summary view): every update for a partner, newest first. */
  updatesForPartner(partnerId: string) {
    return this.db.prepare(
      `SELECT giganet_order_reference, domain_order_type, order_line_stage, state, status_timestamp, comment
       FROM order_updates WHERE partner_id = ? ORDER BY status_timestamp DESC`,
    ).all(partnerId);
  }

  /** What the portal back end reads (detail view): latest status of each order. */
  latestStatus() {
    return this.db.prepare(
      'SELECT partner_id, giganet_order_reference, state, order_line_stage, status_timestamp FROM order_status_latest ORDER BY giganet_order_reference',
    ).all();
  }

  close() { this.db.close(); }
}
