import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Match @garden/db: Testcontainers Postgres and the `node --import tsx`
    // child processes the deploy-script tests start exceed the 5s/10s
    // defaults on a cold machine.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
