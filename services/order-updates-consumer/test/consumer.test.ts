import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flatten, UnreadableEvent } from '../src/flatten.js';
import { OrderUpdatesStore } from '../src/db.js';
import { processMessage, type InMessage } from '../src/processor.js';
import { SAMPLE_EVENTS } from '../src/sampleEvents.js';

const msg = (value: string | null, key = 'k', offset = '0'): InMessage =>
  ({ topic: 't', partition: 0, offset, key: Buffer.from(key), value: value === null ? null : Buffer.from(value) });

test('flatten: maps the nested design example to one flat row', () => {
  const row = flatten(SAMPLE_EVENTS[0].value);
  assert.equal(row.event_id, 'ORD00012885_1');
  assert.equal(row.partner_id, '7806000005iLi4XYZ');
  assert.equal(row.giganet_order_reference, 'ORD00012885');
  assert.equal(row.state, 'In progress');
  assert.equal(row.status_timestamp, '2023-05-04T11:01:14.000Z');
  assert.equal(row.domain_order_type, 'Service Order for FTTP Installation Service');
  assert.equal(row.domain_order_reference, 'SO00018612');
  assert.equal(row.domain_order_line_stage, 'Appointment confirmed');
  assert.equal(row.order_line_reference, 'ORDL00014784');
  assert.equal(row.order_line_stage, 'Confirmed KCI-2');
  assert.equal(row.partner_order_reference, null, '"[object Object]" becomes null');
  assert.match(row.comment!, /'Installation date has passed/, '&apos; is decoded');
});

test('flatten: accepts lower-case field names', () => {
  const row = flatten(JSON.stringify({ partner_id: 'P', giganet_order_reference: 'ORD1', status_timestamp: '2023-01-01 00:00:00', order_line_update: { order_line_stage: 'Web order' } }));
  assert.equal(row.order_line_stage, 'Web order');
});

test('flatten: same content without a key gives the same stable event id', () => {
  const v = JSON.stringify({ PARTNER_ID: 'P', GIGANET_ORDER_REFERENCE: 'ORD1', STATUS_TIMESTAMP: '2023-01-01 00:00:00', STATE: 'New' });
  assert.equal(flatten(v).event_id, flatten(v).event_id);
});

test('flatten: unreadable events are rejected with UnreadableEvent', () => {
  for (const bad of ['not json', '', JSON.stringify({ PARTNER_ID: 'P' }), JSON.stringify({ PARTNER_ID: 'P', GIGANET_ORDER_REFERENCE: 'O', STATUS_TIMESTAMP: 'yesterday' })]) {
    assert.throws(() => flatten(bad), UnreadableEvent, bad);
  }
});

const deps = (store: OrderUpdatesStore, commits: string[], extra = {}) => ({
  store, log: () => {}, maxRetries: 3, sleep: async () => {},
  commit: async (_t: string, _p: number, next: string) => { commits.push(next); },
  ...extra,
});

test('processMessage: upserts, then commits offset + 1', async () => {
  const store = new OrderUpdatesStore(':memory:');
  const commits: string[] = [];
  const out = await processMessage(msg(SAMPLE_EVENTS[0].value, 'k', '41'), deps(store, commits));
  assert.equal(out.kind, 'stored');
  assert.deepEqual(commits, ['42']);
  assert.equal(store.count(), 1);
});

test('processMessage: a redelivered event updates its row, never duplicates it', async () => {
  const store = new OrderUpdatesStore(':memory:');
  const commits: string[] = [];
  await processMessage(msg(SAMPLE_EVENTS[2].value, 'k', '0'), deps(store, commits));
  const again = await processMessage(msg(SAMPLE_EVENTS[2].value, 'k', '1'), deps(store, commits));
  assert.equal(again.kind === 'stored' && again.action, 'updated');
  assert.equal(store.count(), 1);
});

test('processMessage: the offset is NOT committed when the DB write keeps failing', async () => {
  const store = new OrderUpdatesStore(':memory:');
  store.upsert = () => { throw new Error('db down'); };
  const commits: string[] = [];
  await assert.rejects(processMessage(msg(SAMPLE_EVENTS[0].value), deps(store, commits)), /db down/);
  assert.deepEqual(commits, [], 'nothing committed, so Kafka redelivers after restart');
});

test('processMessage: a transient DB error is retried, then committed', async () => {
  const store = new OrderUpdatesStore(':memory:');
  const real = store.upsert.bind(store);
  let fails = 2;
  store.upsert = (r, s) => { if (fails-- > 0) throw new Error('blip'); return real(r, s); };
  const commits: string[] = [];
  const out = await processMessage(msg(SAMPLE_EVENTS[0].value, 'k', '5'), deps(store, commits));
  assert.equal(out.kind, 'stored');
  assert.deepEqual(commits, ['6']);
});

test('processMessage: an unreadable event is skipped and committed so the partition keeps moving', async () => {
  const store = new OrderUpdatesStore(':memory:');
  const commits: string[] = [];
  const out = await processMessage(msg('not json', 'k', '9'), deps(store, commits));
  assert.equal(out.kind, 'skipped');
  assert.deepEqual(commits, ['10']);
  assert.equal(store.count(), 0);
});

test('processMessage: with a dead-letter topic, a failed DLQ publish prevents the commit', async () => {
  const store = new OrderUpdatesStore(':memory:');
  const commits: string[] = [];
  const deadLetter = async () => { throw new Error('dlq unavailable'); };
  await assert.rejects(processMessage(msg('not json'), deps(store, commits, { deadLetter })), /dlq unavailable/);
  assert.deepEqual(commits, []);
});
