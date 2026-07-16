import { defineConfig } from 'vitest/config';

// Tests run against a real PostgreSQL. The isolation guarantees under test are enforced
// by the database itself — RLS policies, FORCE, role attributes, SET LOCAL semantics.
// A mocked database would test nothing that matters here.
//
// Configuration comes only from TEST_PG_* — never from .env. The suite drops and
// recreates its database on every run, so it must be impossible to aim it at the dev or
// production instance by leaving a stray variable set. Defaults match
// docker-compose.test.yml; CI overrides the port.
const host = process.env.TEST_PG_HOST ?? 'localhost';
const port = process.env.TEST_PG_PORT ?? '5433';
const superUser = process.env.TEST_PG_USER ?? 'postgres';
const superPassword = process.env.TEST_PG_PASSWORD ?? 'postgres_test_password';

const testDb = 'platform_test';
const appUser = 'app_test';
const appPassword = 'app_test_password';

process.env.NODE_ENV = 'test';
process.env.POSTGRES_USER = superUser;
process.env.POSTGRES_PASSWORD = superPassword;
process.env.POSTGRES_DB = testDb;
process.env.APP_DB_USER = appUser;
process.env.APP_DB_PASSWORD = appPassword;
process.env.DATABASE_URL = `postgres://${appUser}:${appPassword}@${host}:${port}/${testDb}`;
process.env.REDIS_URL = `redis://${host}:6379`;
process.env.SESSION_SECRET = 'test_session_secret_at_least_32_characters_long';

export default defineConfig({
  test: {
    globalSetup: ['./tests/globalSetup.ts'],
    // Every file truncates the same database. Running them in parallel would have them
    // deleting each other's rows — the failures would look like isolation bugs, which is
    // exactly the signal this suite must never blur.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
