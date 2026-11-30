import { Kafka, logLevel, type Producer } from 'kafkajs';
import { assertKafkaConfig, config } from './config.js';
import { OrderUpdatesStore } from './db.js';
import { processMessage, type InMessage } from './processor.js';

const log = (step: string, text: string) => console.log(`[step ${step}] ${text}`);

async function main() {
  assertKafkaConfig();

  // ---- Step 1: connect to Confluent Cloud over SASL_SSL with an API key ----
  const kafka = new Kafka({
    clientId: config.clientId,
    brokers: config.brokers,
    ssl: true,                                   // TLS to the brokers
    sasl: { mechanism: 'plain', username: config.apiKey, password: config.apiSecret }, // SASL/PLAIN = API key + secret
    connectionTimeout: 10_000,
    logLevel: logLevel.WARN,
  });
  log('1', `connecting to ${config.brokers.join(', ')} as ${config.clientId} (SASL_SSL, API key ${config.apiKey.slice(0, 4)}…)`);

  const store = new OrderUpdatesStore(config.dbPath);

  // ---- Step 2: join this service's own consumer group ----
  // Each service has its own group, so it gets its own copy of every event and its own offsets.
  const consumer = kafka.consumer({
    groupId: config.groupId,
    sessionTimeout: 30_000,
    heartbeatInterval: 3_000,
  });

  let producer: Producer | undefined;
  if (config.dlqTopic) {
    producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
    await producer.connect();
  }

  await consumer.connect();
  log('2', `joined consumer group "${config.groupId}"`);

  // ---- Step 3: subscribe; with no committed offset yet, start from the earliest event ----
  await consumer.subscribe({ topic: config.topic, fromBeginning: true });
  log('3', `subscribed to ${config.topic} (earliest offset on first start, committed offset after that)`);

  consumer.on(consumer.events.GROUP_JOIN, (e) =>
    log('2', `partitions assigned: ${JSON.stringify(e.payload.memberAssignment)}`));

  // ---- Steps 4 and 5 for every message; offsets are committed by hand, never automatically ----
  await consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message, heartbeat }) => {
      const msg: InMessage = { topic, partition, offset: message.offset, key: message.key, value: message.value };
      await processMessage(msg, {
        store,
        log,
        maxRetries: config.dbMaxRetries,
        commit: (t, p, next) => consumer.commitOffsets([{ topic: t, partition: p, offset: next }]),
        deadLetter: producer && (async (m, reason) => {
          await producer!.send({
            topic: config.dlqTopic,
            messages: [{
              key: m.key, value: m.value,
              headers: { 'x-error': reason, 'x-source-topic': m.topic, 'x-source-partition': String(m.partition), 'x-source-offset': m.offset },
            }],
          });
        }),
      });
      await heartbeat(); // keep the group membership alive during long batches
    },
  });

  // Graceful shutdown: leave the group cleanly so partitions rebalance at once.
  const stop = async (signal: string) => {
    log('-', `${signal}: disconnecting`);
    await consumer.disconnect().catch(() => undefined);
    await producer?.disconnect().catch(() => undefined);
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((e) => {
  console.error('[fatal]', e.message);
  process.exit(1); // the platform restarts the service; it resumes from the last committed offset
});
