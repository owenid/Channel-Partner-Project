import { flatten, UnreadableEvent, type FlatRow } from './flatten.js';
import type { OrderUpdatesStore } from './db.js';

/** The parts of a Kafka message the processor needs (kafkajs and the demo broker both provide these). */
export interface InMessage {
  topic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
}

export interface Deps {
  store: OrderUpdatesStore;
  /** Commit the offset of the NEXT message to read: Kafka's convention is "last processed + 1". */
  commit: (topic: string, partition: number, nextOffset: string) => Promise<void>;
  /** Optional dead-letter publisher; when absent, unreadable events are logged and skipped. */
  deadLetter?: (msg: InMessage, reason: string) => Promise<void>;
  log: (step: string, text: string) => void;
  maxRetries: number;
  sleep?: (ms: number) => Promise<void>;
}

export type Outcome =
  | { kind: 'stored'; row: FlatRow; action: 'inserted' | 'updated' }
  | { kind: 'skipped'; reason: string };

const nextOffset = (offset: string) => (BigInt(offset) + 1n).toString();

/**
 * Steps 4 and 5 for one message:
 *   4. flatten the nested JSON into one row
 *   5. upsert the row, and only after the DB write commit the offset
 *
 * If the DB write keeps failing, this throws WITHOUT committing: the consumer stops, and on restart
 * Kafka redelivers from the last committed offset, so no event is lost. Because the upsert is keyed
 * by event_id, a redelivered event updates its own row rather than adding a duplicate.
 */
export async function processMessage(msg: InMessage, deps: Deps): Promise<Outcome> {
  const where = `p${msg.partition}@${msg.offset}`;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  // ---- Step 4: flatten ----
  let row: FlatRow;
  try {
    row = flatten(msg.value, msg.key);
  } catch (e) {
    if (!(e instanceof UnreadableEvent)) throw e;
    // Retrying can never fix a malformed event, and stopping would block every event behind it.
    if (deps.deadLetter) {
      await deps.deadLetter(msg, e.message); // if this throws, we do not commit: nothing is lost
      deps.log('skip', `${where} unreadable (${e.message}): sent to the dead-letter topic`);
    } else {
      deps.log('skip', `${where} unreadable (${e.message}): logged and skipped`);
    }
    await deps.commit(msg.topic, msg.partition, nextOffset(msg.offset));
    deps.log('5', `${where} offset committed -> next read starts at ${nextOffset(msg.offset)}`);
    return { kind: 'skipped', reason: e.message };
  }
  deps.log('4', `${where} flattened ${row.event_id}: ${row.giganet_order_reference} | state=${row.state ?? '-'} | stage=${row.order_line_stage ?? '-'}`);

  // ---- Step 5a: upsert, retrying transient DB errors with backoff ----
  let action: 'inserted' | 'updated' | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      action = deps.store.upsert(row, { partition: msg.partition, offset: msg.offset });
      break;
    } catch (e) {
      if (attempt > deps.maxRetries) {
        deps.log('5', `${where} DB write failed ${attempt} times; stopping WITHOUT committing so the event is redelivered`);
        throw e;
      }
      const wait = Math.min(200 * 2 ** (attempt - 1), 5000);
      deps.log('5', `${where} DB write failed (${(e as Error).message}); retry ${attempt}/${deps.maxRetries} in ${wait} ms`);
      await sleep(wait);
    }
  }
  deps.log('5', `${where} upsert ${action} row ${row.event_id}`);

  // ---- Step 5b: commit only now that the row is safely in the DB ----
  await deps.commit(msg.topic, msg.partition, nextOffset(msg.offset));
  deps.log('5', `${where} offset committed -> next read starts at ${nextOffset(msg.offset)}`);
  return { kind: 'stored', row, action };
}
