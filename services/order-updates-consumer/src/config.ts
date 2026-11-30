import { readFileSync } from 'node:fs';

/**
 * Step 1 (connect): settings come from the environment; the API key and secret can instead be
 * read from files that a secrets store mounts (Kubernetes secrets, Docker secrets, Vault agent),
 * so they never sit in the image, the repo or the process list.
 */
function secret(name: string): string {
  const file = process.env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  return process.env[name] ?? '';
}

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export const config = {
  brokers: (process.env.KAFKA_BROKERS ?? '').split(',').map((b) => b.trim()).filter(Boolean),
  apiKey: secret('KAFKA_API_KEY'),
  apiSecret: secret('KAFKA_API_SECRET'),
  clientId: process.env.KAFKA_CLIENT_ID || 'order-updates-consumer',
  groupId: process.env.KAFKA_GROUP_ID || 'order-updates-consumer',
  topic: process.env.KAFKA_TOPIC || 'service_now_status_updates',
  /** optional; empty means unreadable events are logged and skipped, as in the v2 design */
  dlqTopic: process.env.KAFKA_DLQ_TOPIC || '',
  dbPath: process.env.DB_PATH || './data/order-updates.db',
  dbMaxRetries: num(process.env.DB_MAX_RETRIES, 5),
};

export function assertKafkaConfig() {
  const missing = [
    !config.brokers.length && 'KAFKA_BROKERS',
    !config.apiKey && 'KAFKA_API_KEY (or KAFKA_API_KEY_FILE)',
    !config.apiSecret && 'KAFKA_API_SECRET (or KAFKA_API_SECRET_FILE)',
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(`Missing Kafka settings: ${missing.join(', ')}. Copy .env.example to .env, or run "npm run demo" to try it without Kafka.`);
  }
}
