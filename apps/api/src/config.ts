import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),

  DATABASE_URL: z.string().min(1),
  POSTGRES_USER: z.string().default('postgres'),
  POSTGRES_PASSWORD: z.string().default('postgres_dev_password'),
  POSTGRES_DB: z.string().default('platform'),
  APP_DB_USER: z.string().default('app'),
  APP_DB_PASSWORD: z.string().min(1),

  REDIS_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 chars — openssl rand -hex 32'),

  ANTHROPIC_API_KEY: z.string().optional(),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  // Fail at boot, not at the first request. A missing secret should never be
  // discovered by a customer.
  const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Invalid environment:\n${issues}`);
}

export const config = parsed.data;

/** Superuser connection string — migrations and role bootstrap only, never request handling. */
export function adminDatabaseUrl(): string {
  const url = new URL(config.DATABASE_URL);
  url.username = config.POSTGRES_USER;
  url.password = config.POSTGRES_PASSWORD;
  return url.toString();
}
