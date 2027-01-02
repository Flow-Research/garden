import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Integration suites start and stop their own Postgres containers; teardown
    // can exceed Vitest's 10s default hook timeout.
    hookTimeout: 120_000,
  },
})
