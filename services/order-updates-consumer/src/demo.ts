/**
 * Demo: runs the Order-updates service against an in-memory stand-in for Kafka, so you can watch
 * steps 1-5 without a Confluent Cloud cluster. The processing code (processor.ts, flatten.ts, db.ts)
 * is exactly what the real consumer (index.ts) runs; only the broker is simulated.
 *
 *   npm run demo
 */
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrderUpdatesStore } from './db.js';
import { processMessage, type InMessage } from './processor.js';
import { SAMPLE_EVENTS } from './sampleEvents.js';

const TOPIC = 'service_now_status_updates';
const GROUP = 'order-updates-consumer';
const PARTITIONS = 2;
// in the OS temp folder: short path, works even from deeply nested project folders on Windows
const DB = process.env.DB_PATH || join(tmpdir(), 'order-updates-demo.db');

const c = { dim: '\x1b[2m', bold: '\x1b[1m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m', reset: '\x1b[0m' };
const colour: Record<string, string> = { '1': c.cyan, '2': c.cyan, '3': c.cyan, '4': c.yellow, '5': c.green, skip: c.red, '!': c.red };
const log = (step: string, text: string) => console.log(`${colour[step] ?? ''}[step ${step.padEnd(4)}]${c.reset} ${text}`);
const heading = (t: string) => console.log(`\n${c.bold}── ${t} ${'─'.repeat(Math.max(0, 70 - t.length))}${c.reset}`);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- in-memory Kafka stand-in
/** Same key -> same partition (as Kafka does). Keying by the order reference keeps each order's updates in order. */
const partitionFor = (key: string) => [...key].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % PARTITIONS;

const log_: InMessage[][] = Array.from({ length: PARTITIONS }, () => []);
function produce(eventKey: string, value: string) {
  const orderRef = eventKey.split('_')[0];      // message key = Giganet order reference
  const p = partitionFor(orderRef);
  log_[p].push({ topic: TOPIC, partition: p, offset: String(log_[p].length), key: Buffer.from(orderRef), value: Buffer.from(value) });
}
/** committed offsets for this consumer group: the next offset to read, per partition */
const committed = new Map<number, string>();

// ---------------------------------------------------------------- produce the sample events
for (const e of SAMPLE_EVENTS) produce(e.key, e.value);

// ---------------------------------------------------------------- one run of the consumer
class SimulatedCrash extends Error {}

async function runConsumer(run: number, opts: { crashAfterDbWriteOf?: string; dbOutageFor?: string }) {
  heading(`Run ${run}: consumer starts`);
  const store = new OrderUpdatesStore(DB);

  log('1', `connect to Confluent Cloud: SASL_SSL, API key from the secrets store ${c.dim}(simulated broker in the demo)${c.reset}`);
  log('2', `join consumer group "${GROUP}"; partitions assigned: ${[...Array(PARTITIONS).keys()].join(', ')}`);
  for (let p = 0; p < PARTITIONS; p++) {
    const from = committed.get(p);
    log('3', `subscribe ${TOPIC} p${p}: ${from === undefined ? 'no committed offset -> start from the EARLIEST (0)' : `resume from committed offset ${from}`}`);
  }

  // Inject a short DB outage for one event, to show retries with backoff
  let outageLeft = 2;
  const flakyStore = Object.create(store) as OrderUpdatesStore;
  flakyStore.upsert = (row, src) => {
    if (row.event_id === opts.dbOutageFor && outageLeft-- > 0) throw new Error('connection reset by DB');
    return store.upsert(row, src);
  };

  try {
    for (let p = 0; p < PARTITIONS; p++) {
      let offset = Number(committed.get(p) ?? 0);
      while (offset < log_[p].length) {
        const msg = log_[p][offset];
        console.log(`${c.dim}            poll p${p}@${msg.offset}  key=${msg.key}${c.reset}`);
        await processMessage(msg, {
          store: flakyStore,
          log,
          maxRetries: 5,
          sleep: (ms) => pause(Math.min(ms, 300)),
          commit: async (_t, part, next) => {
            if (opts.crashAfterDbWriteOf && msg.value?.toString().includes(`"${opts.crashAfterDbWriteOf}`)) {
              throw new SimulatedCrash(`process killed after the DB write of ${opts.crashAfterDbWriteOf}, before its offset was committed`);
            }
            committed.set(part, next);
          },
        });
        offset++;
        await pause(60);
      }
    }
  } catch (e) {
    if (!(e instanceof SimulatedCrash)) throw e;
    log('!', `${c.red}${c.bold}CRASH:${c.reset} ${e.message}`);
    log('!', `committed offsets stay at ${JSON.stringify(Object.fromEntries(committed))}; the platform restarts the service`);
    store.close();
    return false;
  }
  store.close();
  return true;
}

// ---------------------------------------------------------------- the scenario
async function main() {
  rmSync(DB, { force: true }); rmSync(DB + '-wal', { force: true }); rmSync(DB + '-shm', { force: true });
  console.log(`${c.bold}Order-updates service demo${c.reset}  (Architecture v2, steps 1-5)`);
  console.log(`${SAMPLE_EVENTS.length} events produced to ${TOPIC} across ${PARTITIONS} partitions, keyed by Giganet order reference`);

  const crashOn = 'ORD00013125_3';
  const ok = await runConsumer(1, { crashAfterDbWriteOf: crashOn, dbOutageFor: 'ORD00013124_6' });
  if (!ok) await runConsumer(2, {});

  heading('Result: what the portal back end reads');
  const store = new OrderUpdatesStore(DB);
  console.log(`Rows in order_updates: ${store.count()}  (${SAMPLE_EVENTS.length} events delivered, 2 unreadable skipped, duplicates and the replayed event updated their own rows)\n`);
  console.log('Latest status per order (drives the status bar):');
  console.table(store.latestStatus());
  console.log('Summary view for partner 0016700026iKUp1DAAS, newest first:');
  console.table((store.updatesForPartner('0016700026iKUp1DAAS') as Record<string, unknown>[]).map((r) => ({ ...r, comment: String(r.comment ?? '').slice(0, 48) })));
  store.close();
  console.log(`Database file: ${DB}  (open it with any SQLite viewer)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
