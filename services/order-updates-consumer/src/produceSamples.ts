/**
 * Test producer: sends the Order Status Updates sample events to service_now_status_updates, standing
 * in for ServiceNow until it publishes for real. Each event is keyed by its Giganet order reference,
 * as ServiceNow should do, so one order's updates share a partition and stay in order.
 *
 *   npm run produce:samples
 *
 * Uses KAFKA_PRODUCER_API_KEY / KAFKA_PRODUCER_API_SECRET (a separate key with WRITE on the topic),
 * so the consumer's own key can stay read-only.
 */
import { Kafka, logLevel } from 'kafkajs';
import { config } from './config.js';
import { readFileSync } from 'node:fs';
import { SAMPLE_EVENTS } from './sampleEvents.js';

const secret = (name: string) => {
  const file = process.env[`${name}_FILE`];
  return file ? readFileSync(file, 'utf8').trim() : (process.env[name] ?? '');
};
const key = secret('KAFKA_PRODUCER_API_KEY');
const pass = secret('KAFKA_PRODUCER_API_SECRET');

async function main() {
  if (!config.brokers.length || !key || !pass) {
    throw new Error('Set KAFKA_BROKERS, KAFKA_PRODUCER_API_KEY and KAFKA_PRODUCER_API_SECRET in .env first');
  }
  const kafka = new Kafka({
    clientId: 'order-updates-sample-producer', brokers: config.brokers, ssl: true,
    sasl: { mechanism: 'plain', username: key, password: pass }, logLevel: logLevel.WARN,
  });
  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  await producer.connect();
  console.log(`connected to ${config.brokers.join(', ')}; sending ${SAMPLE_EVENTS.length} events to ${config.topic}`);

  const results = await producer.send({
    topic: config.topic,
    acks: -1, // wait for all in-sync replicas
    messages: SAMPLE_EVENTS.map((e) => ({ key: e.key.split('_')[0], value: e.value })),
  });
  for (const r of results) console.log(`  partition ${r.partition}: written up to offset ${r.baseOffset}`);
  await producer.disconnect();
  console.log('done: start the consumer with "npm start" to process them');
}

main().catch((e) => { console.error('[failed]', e.message); process.exit(1); });
