import { z } from 'zod';

export type Role = 'reader' | 'writer' | 'admin';

export interface ApiKey {
  name: string;
  role: Role;
  secret: string;
}

const ROLE = z.enum(['reader', 'writer', 'admin']);

const apiKeys = z.string().transform((value, ctx): ApiKey[] => {
  const keys = value
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const [name, role, ...secret] = entry.trim().split(':');
      const parsed = ROLE.safeParse(role);
      if (!name || !parsed.success || secret.join(':').length < 16) {
        ctx.addIssue({
          code: 'custom',
          message: 'each key must be name:reader|writer|admin:secret, with a 16+ character secret',
        });
      }
      return { name, role: parsed.data ?? 'reader', secret: secret.join(':') };
    });
  if (!keys.length) ctx.addIssue({ code: 'custom', message: 'at least one key is required' });
  return keys;
});

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  TUPLEGATE_API_KEYS: apiKeys,
  TUPLEGATE_TOKEN_SECRET: z.string().min(16),
  /** How stale a `minimize_latency` read may be. Longer means more cache sharing. */
  TUPLEGATE_STALENESS_MS: z.coerce.number().int().min(0).max(30_000).default(2000),
  /** How long old revisions stay readable. Must comfortably exceed the request timeout. */
  TUPLEGATE_HISTORY_SECONDS: z.coerce.number().int().min(60).default(86_400),
  TUPLEGATE_GC_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(60),
  TUPLEGATE_CACHE_ENTRIES: z.coerce.number().int().min(0).default(100_000),
  TUPLEGATE_CONSOLE_DIR: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  if (!result.success) throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
}
