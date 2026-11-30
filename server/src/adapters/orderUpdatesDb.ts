import { config } from '../config.js';
import { UpstreamError } from '../lib/httpClient.js';
import type { OrderUpdate, OrderUpdateFilter, OrderUpdateRow, Page } from '../types.js';
import type { PortalUser } from '../auth.js';

/**
 * Order-updates DB (Architecture v2, delivered design): the Order-updates service consumes
 * service_now_status_updates, flattens each event and upserts one row into order_updates.
 * The portal back end only reads those flat rows; it no longer queries Confluent Cloud.
 *
 * Table written by services/order-updates-consumer (src/db.ts):
 *   order_updates(event_id PK, partner_id, giganet_order_reference, partner_order_reference, state,
 *                 status_timestamp, comment, domain_order_type, domain_order_reference,
 *                 domain_order_line_stage, order_line_reference, order_line_stage, product_specification, ...)
 *
 * Production: PostgreSQL via ORDER_UPDATES_DB_URL. Local: the SQLite file the consumer writes,
 * via ORDER_UPDATES_DB_PATH (e.g. the consumer demo's database).
 */
const db = config.orderUpdatesDb;
export const enabled = !!(db.url || db.path);

/** partner_id in the stream (and so in the table) is the partner's Salesforce account id. */
export const partnerIdFor = (u: PortalUser) => {
  if (!u.salesforceAccountId) throw new UpstreamError('order-updates-db', 403, 'partner has no salesforce_account_id in its Auth0 organization metadata');
  return u.salesforceAccountId;
};

// ---------------------------------------------------------------- one query interface, two engines
type Row = Record<string, unknown>;
interface Engine { query(sql: string, args: unknown[]): Promise<Row[]> }

let engine: Promise<Engine> | null = null;
function getEngine(): Promise<Engine> {
  engine ??= (async (): Promise<Engine> => {
    if (db.url) {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({ connectionString: db.url, max: 5, idleTimeoutMillis: 30_000, ssl: db.ssl ? { rejectUnauthorized: true } : undefined });
      // the SQL below uses "?" placeholders; PostgreSQL wants $1, $2, ...
      return { query: async (sql, args) => { let i = 0; return (await pool.query(sql.replace(/\?/g, () => `$${++i}`), args)).rows; } };
    }
    const { DatabaseSync } = await import('node:sqlite');
    // readOnly: the portal never writes; the Order-updates service owns the table (option newer than the pinned @types/node)
    const conn = new DatabaseSync(db.path, { readOnly: true } as ConstructorParameters<typeof DatabaseSync>[1]);
    return { query: async (sql, args) => conn.prepare(sql).all(...(args as (string | number)[])) as Row[] };
  })();
  return engine;
}

async function query(sql: string, args: unknown[]): Promise<Row[]> {
  try {
    return await (await getEngine()).query(sql, args);
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    console.error('order-updates-db query failed:', (e as Error).message);
    throw new UpstreamError('order-updates-db', null, (e as Error).message);
  }
}

// ---------------------------------------------------------------- flat row -> portal update
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));

/** "04-May-23 12:01:14 - Owen Idehen (Additional comments) text" -> author, type and text */
export function authorOf(comment: string): { author: string; authorType: OrderUpdate['authorType']; text: string } {
  const m = comment.match(/^\d{2}-\w{3}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+-\s+(.+?)\s+\(([^)]+)\)\s*(.*)$/s);
  if (!m) return { author: 'System', authorType: 'system', text: comment };
  const who = m[1];
  const type: OrderUpdate['authorType'] = /^system$/i.test(who) ? 'system' : /order portal|customer|partner/i.test(who) ? 'customer' : 'agent';
  return { author: who, authorType: type, text: m[3] };
}

function toUpdate(r: Row): OrderUpdateRow {
  const a = authorOf(s(r.comment));
  return {
    id: s(r.event_id),
    orderId: s(r.giganet_order_reference),
    orderReference: s(r.giganet_order_reference),
    update: s(r.domain_order_type) || s(r.product_specification) || 'Order update',
    stage: s(r.order_line_stage),
    status: s(r.state),
    comment: a.text, author: a.author, authorType: a.authorType,
    raisedAt: new Date(s(r.status_timestamp)).toISOString(),
  };
}

const COLUMNS = 'event_id, giganet_order_reference, state, status_timestamp, comment, domain_order_type, order_line_stage, product_specification';

// ---------------------------------------------------------------- the portal's two reads
/** Detail view: one order's history, newest first; the newest row drives the status bar. */
export async function updatesForOrder(u: PortalUser, giganetOrderReference: string) {
  const rows = await query(
    `SELECT ${COLUMNS} FROM order_updates WHERE partner_id = ? AND giganet_order_reference = ? ORDER BY status_timestamp DESC LIMIT 500`,
    [partnerIdFor(u), giganetOrderReference],
  );
  return {
    updates: rows.map(toUpdate),
    latest: rows[0] ? { stage: s(rows[0].order_line_stage), state: s(rows[0].state) } : null,
  };
}

const SORTABLE: Record<string, string> = {
  orderReference: 'giganet_order_reference', update: 'domain_order_type', stage: 'order_line_stage',
  status: 'state', comment: 'comment', raisedAt: 'status_timestamp',
};

/** Summary view (Connections > Order updates): every update for the partner, filtered and paged in SQL. */
export async function updatesForPartner(u: PortalUser, f: OrderUpdateFilter): Promise<Page<OrderUpdateRow>> {
  const where = ['partner_id = ?'];
  const args: unknown[] = [partnerIdFor(u)];
  if (f.orderRef) { where.push('UPPER(giganet_order_reference) LIKE ?'); args.push(`%${f.orderRef.toUpperCase()}%`); }
  if (f.status) { where.push('state = ?'); args.push(f.status); }
  if (f.stage) { where.push('order_line_stage = ?'); args.push(f.stage); }
  if (f.from) { where.push('status_timestamp >= ?'); args.push(`${f.from}T00:00:00.000Z`); }
  if (f.to) { where.push('status_timestamp <= ?'); args.push(`${f.to}T23:59:59.999Z`); }
  const w = where.join(' AND ');
  const order = `${SORTABLE[f.sort ?? ''] ?? 'status_timestamp'} ${f.sort && f.dir === 'asc' ? 'ASC' : 'DESC'}`;
  const [[count], rows] = await Promise.all([
    query(`SELECT COUNT(*) AS n FROM order_updates WHERE ${w}`, args),
    query(`SELECT ${COLUMNS} FROM order_updates WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`, [...args, f.pageSize, (f.page - 1) * f.pageSize]),
  ]);
  return { items: rows.map(toUpdate), page: f.page, pageSize: f.pageSize, total: Number(count?.n ?? 0) };
}

// Filter options, as listed in the Order Status Updates design
export const UPDATE_STATES = ['Draft', 'New', 'Acknowledged', 'Scheduled', 'Rejected', 'In progress', 'Revision in Progress', 'Awaiting Information', 'On Hold', 'Assessing Cancellation', 'Cancellation in Progress', 'Canceled', 'Completed'];
export const UPDATE_STAGES = ['Web order', 'Queued', 'Order rejected', 'Confirmed KCI-2', 'Cancelled', 'Live QA', 'Fulfilled', 'Auto-Approve Failed', 'Completed', 'On hold', 'Appointment request rejected', 'Supplier modify request pending', 'Order confirmed', 'Supplier modify request acknowledged', 'Elevate Done', 'Install Complete', 'Delayed', 'Supplier modify request rejected', 'Appointment confirmed'];
