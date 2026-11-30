import { createHash } from 'node:crypto';

/**
 * Step 4: flatten one service_now_status_updates event into one flat row.
 *
 * The event (see the Order Status Updates design) nests the order-line and supplier-order
 * details two levels deep:
 *
 *   { KEY, PARTNER_ID, GIGANET_ORDER_REFERENCE, PARTNER_ORDER_REFERENCE, COMMENT, STATE, STATUS_TIMESTAMP,
 *     ORDER_LINE_UPDATE: {
 *       DOMAIN_ORDER_UPDATE: { DOMAIN_ORDER_TYPE, DOMAIN_ORDER_REFERENCE, DOMAIN_ORDER_LINE_STAGE },
 *       ORDER_LINE_REFERENCE, ORDER_LINE_STAGE, PRODUCT_SPECIFICATION } }
 *
 * The portal needs one row per event with plain columns, so it never parses nested JSON.
 */
export interface FlatRow {
  event_id: string;
  partner_id: string;
  giganet_order_reference: string;
  partner_order_reference: string | null;
  state: string | null;
  status_timestamp: string;            // ISO 8601, UTC
  comment: string | null;              // HTML entities decoded (&apos; -> ')
  domain_order_type: string | null;    // portal "Update"
  domain_order_reference: string | null;
  domain_order_line_stage: string | null;
  order_line_reference: string | null;
  order_line_stage: string | null;     // portal "Stage" and status bar
  product_specification: string | null;
}

/** An event that can never be processed, however often it is retried: it is logged and skipped (or sent to an optional dead-letter topic). */
export class UnreadableEvent extends Error {
  constructor(message: string) { super(message); this.name = 'UnreadableEvent'; }
}

type Obj = Record<string, unknown>;

/** Field names arrive upper case from ksqlDB and sometimes lower case from other producers: normalise them. */
function upperKeys(v: unknown): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v as Obj).map(([k, val]) => [k.toUpperCase(), val]));
}

/** Empty strings and the "[object Object]" artefact seen in the design's sample data become null. */
function text(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  return s === '' || s === '""' || s === '[object Object]' ? null : s;
}

const decodeHtml = (s: string) =>
  s.replace(/&apos;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** "2023-05-04 11:01:14" (UTC, as in the stream) -> "2023-05-04T11:01:14.000Z" */
function toIso(v: unknown): string {
  const s = text(v);
  if (!s) throw new UnreadableEvent('STATUS_TIMESTAMP is missing');
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s.replace(' ', 'T') : s.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) throw new UnreadableEvent(`STATUS_TIMESTAMP "${s}" is not a date`);
  return d.toISOString();
}

/**
 * Parse the raw Kafka value and flatten it.
 * @param value   the message value bytes
 * @param key     the message key, used as the event id when present (e.g. "ORD00013124_4")
 */
export function flatten(value: Buffer | string | null, key?: Buffer | string | null): FlatRow {
  if (value === null || value === undefined || value.length === 0) throw new UnreadableEvent('empty message value');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.toString());
  } catch {
    throw new UnreadableEvent('message value is not valid JSON');
  }
  const e = upperKeys(parsed);
  const line = upperKeys(e.ORDER_LINE_UPDATE);
  const domain = upperKeys(line.DOMAIN_ORDER_UPDATE);

  const partnerId = text(e.PARTNER_ID);
  const orderRef = text(e.GIGANET_ORDER_REFERENCE);
  if (!partnerId) throw new UnreadableEvent('PARTNER_ID is missing');
  if (!orderRef) throw new UnreadableEvent('GIGANET_ORDER_REFERENCE is missing');
  const ts = toIso(e.STATUS_TIMESTAMP);

  const rowWithoutId = {
    partner_id: partnerId,
    giganet_order_reference: orderRef,
    partner_order_reference: text(e.PARTNER_ORDER_REFERENCE),
    state: text(e.STATE),
    status_timestamp: ts,
    comment: text(e.COMMENT) && decodeHtml(text(e.COMMENT)!),
    domain_order_type: text(domain.DOMAIN_ORDER_TYPE),
    domain_order_reference: text(domain.DOMAIN_ORDER_REFERENCE),
    domain_order_line_stage: text(domain.DOMAIN_ORDER_LINE_STAGE),
    order_line_reference: text(line.ORDER_LINE_REFERENCE),
    order_line_stage: text(line.ORDER_LINE_STAGE),
    product_specification: text(line.PRODUCT_SPECIFICATION),
  };

  // The event id makes the upsert idempotent: a redelivered event updates its own row, never adds a second one.
  const fromKey = text(e.KEY)?.replace(/"/g, '') || (key ? text(key.toString())?.replace(/"/g, '') : null);
  const eventId = fromKey || createHash('sha256')
    .update([orderRef, ts, rowWithoutId.order_line_reference, rowWithoutId.state, rowWithoutId.comment].join('|'))
    .digest('hex').slice(0, 32);

  return { event_id: eventId, ...rowWithoutId };
}
