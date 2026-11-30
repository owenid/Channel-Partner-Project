# Order-updates service (Portal users)

Step-by-step guide and demo for the **Order-updates service** in *Architecture v2: container
view (delivered design)*. It reads every event from the Kafka topic `service_now_status_updates`
on Confluent Cloud, **flattens** the nested JSON into one row, **upserts** the row into the
Order-updates DB, and only then **commits the offset**. The portal back end reads those flat rows.

```
service_now_status_updates ──► ① connect ─► ② consumer group ─► ③ subscribe & poll
                                                                      │
                     Order-updates DB ◄── ⑤ upsert, then commit ◄── ④ flatten
```

## Try it in one minute (no Kafka needed)

```bash
npm install                 # from the repository root
npm run demo:consumer       # or, in this folder: npm run demo
npm test                    # 10 tests: flatten, commit-after-write, replays, retries, skips
```

The demo runs the real processing code against an in-memory stand-in for Kafka, using the sample
events from the Order Status Updates design. It also plays out a duplicate delivery, two
unreadable events, a short database outage, and a crash between the database write and the
offset commit, so you can see each safeguard work.

---

## Step 1: Connect (SASL_SSL with an API key from the secrets store)

Confluent Cloud only accepts TLS connections authenticated with an **API key and secret**
(SASL/PLAIN over SSL).

**In Confluent Cloud**
1. Create a **service account** for this service, e.g. `sa-order-updates`.
2. Create an **API key** owned by that service account, scoped to the cluster.
3. Grant it the least it needs (ACLs):
   - `READ` and `DESCRIBE` on topic `service_now_status_updates`
   - `READ` on consumer group `order-updates-consumer`
   - (only if you enable the optional dead-letter topic) `WRITE` on that topic
4. Copy the **bootstrap server** from *Cluster settings → Endpoints*.
5. Store the key and secret in your **secrets store** (AWS Secrets Manager, Vault, Kubernetes
   secrets), never in the repository or the image.

**In the service** ([src/config.ts](src/config.ts), [src/index.ts](src/index.ts))

```ts
// secrets: from env, or from files mounted by the secrets store (KAFKA_API_KEY_FILE=/run/secrets/...)
const kafka = new Kafka({
  clientId: 'order-updates-consumer',
  brokers: ['pkc-xxxxx.eu-west-2.aws.confluent.cloud:9092'],
  ssl: true,                                                   // TLS
  sasl: { mechanism: 'plain', username: apiKey, password: apiSecret }, // API key + secret
});
```

## Step 2: Join the service's own consumer group

```ts
const consumer = kafka.consumer({ groupId: 'order-updates-consumer', sessionTimeout: 30_000, heartbeatInterval: 3_000 });
await consumer.connect();
```

- Each service has **its own group** (`order-updates-consumer`, `partner-notification`), so each
  gets its own copy of every event and keeps its own offsets. A slow webhook delivery never
  delays the portal's updates, and the reverse.
- Within a group, Kafka gives each partition to one instance. To scale out, run more instances,
  up to the topic's number of partitions.

## Step 3: Subscribe and poll, from the earliest offset on first start

```ts
await consumer.subscribe({ topic: 'service_now_status_updates', fromBeginning: true });
await consumer.run({ autoCommit: false, eachMessage: async ({ topic, partition, message }) => { /* steps 4-5 */ } });
```

- `fromBeginning: true` only matters the **first** time the group starts (no committed offset
  yet): it reads every event already in the topic. After that, each partition resumes from its
  committed offset.
- `autoCommit: false` turns off time-based commits. The service commits each offset by hand in
  step 5, after the database write.
- **Ordering:** Kafka keeps order only within a partition. ServiceNow should send each event
  with the **Giganet order reference as the message key** (in the Confluent REST API v3 produce
  call), so all updates for one order land on the same partition and are applied in order.

## Step 4: Flatten the nested JSON into one row

Each event nests the order-line and supplier-order details two levels deep. The service turns
them into one row with plain columns ([src/flatten.ts](src/flatten.ts)):

| Event field | Row column | Portal field |
|---|---|---|
| `KEY` (or the message key, or a content hash) | `event_id` | (identifies the event) |
| `PARTNER_ID` | `partner_id` | (partner filter) |
| `GIGANET_ORDER_REFERENCE` | `giganet_order_reference` | Order reference |
| `STATE` | `state` | Status |
| `STATUS_TIMESTAMP` (UTC) | `status_timestamp` (ISO 8601) | Date raised |
| `COMMENT` (`&apos;` decoded) | `comment` | Comment |
| `ORDER_LINE_UPDATE.ORDER_LINE_STAGE` | `order_line_stage` | Stage, status bar |
| `ORDER_LINE_UPDATE.ORDER_LINE_REFERENCE` | `order_line_reference` | |
| `ORDER_LINE_UPDATE.PRODUCT_SPECIFICATION` | `product_specification` | |
| `ORDER_LINE_UPDATE.DOMAIN_ORDER_UPDATE.DOMAIN_ORDER_TYPE` | `domain_order_type` | Update |
| `….DOMAIN_ORDER_UPDATE.DOMAIN_ORDER_REFERENCE` | `domain_order_reference` | |
| `….DOMAIN_ORDER_UPDATE.DOMAIN_ORDER_LINE_STAGE` | `domain_order_line_stage` | |

Field names are matched in any case, empty strings and the `[object Object]` value seen in the
sample data become `NULL`, and HTML entities in comments are decoded.

**Unreadable events** (not JSON, no partner ID, no order reference, a timestamp that isn't a
date) can never succeed, so retrying them would block the partition forever. As in the v2
design, the service **logs them and skips them**, committing their offset. To keep them for
replay, set `KAFKA_DLQ_TOPIC` and they are published there first. If that publish fails, the
offset is not committed.

## Step 5: Upsert the row, then commit the offset

```ts
const row = flatten(message.value, message.key);                  // step 4
store.upsert(row, { partition, offset: message.offset });          // step 5a: write first
await consumer.commitOffsets([{ topic, partition,                  // step 5b: then commit
  offset: (BigInt(message.offset) + 1n).toString() }]);            // Kafka commits "next offset to read"
```

The table ([src/db.ts](src/db.ts)) has one row per event, keyed by `event_id`:

```sql
INSERT INTO order_updates (event_id, partner_id, giganet_order_reference, …, updated_at)
VALUES (…)
ON CONFLICT (event_id) DO UPDATE SET state = excluded.state, …, updated_at = excluded.updated_at;
```

**Why this order matters**

| What happens | Result |
|---|---|
| Write succeeds, commit succeeds | Normal case |
| Process dies **after** the write, **before** the commit | On restart Kafka redelivers the event; the upsert updates the same row, so no duplicate |
| Database briefly unavailable | Retried with backoff (200 ms, 400 ms, … up to 5 s, `DB_MAX_RETRIES` times) |
| Database down for longer | The service stops **without committing**; once restarted it resumes from the last committed offset, so nothing is lost |
| Same event delivered twice by the producer | Same `event_id`, so the row is updated, not duplicated |

Kafka guarantees each event is delivered **at least once**. Making the write idempotent (upsert
by `event_id`) turns that into each event being stored **exactly once**.

Indexes and the `order_status_latest` view support the portal's two reads: all updates for a
partner (summary view) and each order's latest stage and state (detail view and status bar).

---

## Run against Confluent Cloud

```bash
cp .env.example .env     # set KAFKA_BROKERS, KAFKA_API_KEY, KAFKA_API_SECRET (or the *_FILE variants)
npm start
```

## Production notes

- **Database:** the demo uses SQLite (built into Node). In production use PostgreSQL: same table,
  same `ON CONFLICT … DO UPDATE`, with the `pg` driver.
- **Monitoring:** alert on **consumer lag** for group `order-updates-consumer` (Confluent Cloud
  metrics) and on `unreadable … skipped` log lines.
- **Shutdown:** on `SIGTERM` the consumer leaves the group cleanly, so its partitions move to
  other instances straight away.
- **Schema changes:** a schema registry with versioned event contracts would stop malformed
  events at the producer rather than here.

## Files

| File | Purpose |
|---|---|
| [src/index.ts](src/index.ts) | Steps 1-3: connect, join the group, subscribe, manual commits, shutdown |
| [src/processor.ts](src/processor.ts) | Steps 4-5 for one message: flatten, upsert with retries, then commit |
| [src/flatten.ts](src/flatten.ts) | Step 4: nested event → flat row, unreadable-event detection |
| [src/db.ts](src/db.ts) | Step 5: Order-updates DB schema, idempotent upsert, portal queries |
| [src/demo.ts](src/demo.ts) | Demo with an in-memory Kafka stand-in |
| [src/sampleEvents.ts](src/sampleEvents.ts) | Sample events from the Order Status Updates design |
| [test/consumer.test.ts](test/consumer.test.ts) | Tests for every rule above |
