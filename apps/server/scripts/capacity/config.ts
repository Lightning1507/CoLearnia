import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const capacityConfigSchema = z.strictObject({
  profile: z.enum(['smoke', 'control', 'login-burst']).default('smoke'),
  users: z.number().int().min(2).max(25).default(3),
  seconds: z.number().int().min(2).max(180).default(8),
  rate: z.number().int().min(1).max(20).default(2),
  messageChars: z.number().int().min(1).max(4000).default(128),
  history: z.number().int().min(1).max(100_000).default(100),
  concurrency: z.number().int().min(1).max(32).default(8),
  mongoPort: z.number().int().min(1024).max(65535).default(27017),
});
export type CapacityConfig = z.infer<typeof capacityConfigSchema>;
export function parseCapacityArgs(args: string[]): CapacityConfig {
  if (args[0] === '--') args = args.slice(1);
  const values: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i],
      raw = args[i + 1];
    if (!flag?.startsWith('--') || !raw || raw.startsWith('--'))
      throw new Error('Use explicit --option value pairs');
    const key = flag.slice(2);
    if (!(key in capacityConfigSchema.shape) || key in values)
      throw new Error('Unknown or repeated capacity option');
    values[key] = key === 'profile' ? raw : /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  }
  const result = capacityConfigSchema.parse(values);
  if (result.history * result.messageChars > 64 * 1024 * 1024)
    throw new Error('Local fixture text budget exceeds 64 MiB');
  return result;
}
export function ownedDatabaseName(id: string = randomUUID()) {
  if (!z.uuid().safeParse(id).success) throw new Error('Invalid run identifier');
  return 'colearnia_capacity_' + id.replaceAll('-', '');
}
export function localMongoUri(databaseName: string, port: number) {
  if (
    !/^colearnia_capacity_[a-f0-9]{32}$/.test(databaseName) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535
  )
    throw new Error('Refusing non-owned local capacity database');
  return (
    'mongodb://127.0.0.1:' + port + '/' + databaseName + '?replicaSet=rs0&directConnection=true'
  );
}
export const capacitySloMs: Record<string, number> = {
  login: 2000,
  metadata: 1000,
  history: 1000,
  dmHistory: 1000,
  threadHistory: 1000,
  textHttp: 500,
  textSocket: 500,
  direct: 500,
  thread: 500,
  textDelivery: 1000,
  directDelivery: 1000,
  threadDelivery: 1000,
  meetingEveryone: 500,
  meetingDelivery: 1000,
  meetingHostDelivery: 5000,
};
