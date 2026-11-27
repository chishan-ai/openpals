import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@deepseek-ai\/(.+)$/,
        replacement: resolve(import.meta.dirname, '.tools/dsh/node_modules/@deepseek-ai/$1'),
      },
    ],
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    testTimeout: 20_000,
  },
})
