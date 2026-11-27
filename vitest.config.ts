import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const dshModulesDir = process.env['DSH_MODULES_DIR']
  ?? resolve(import.meta.dirname, '.tools/dsh/node_modules')

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@dsh-multiplayer\/protocol\/node$/,
        replacement: resolve(import.meta.dirname, 'packages/protocol/src/node.ts'),
      },
      {
        find: /^@dsh-multiplayer\/protocol$/,
        replacement: resolve(import.meta.dirname, 'packages/protocol/src/index.ts'),
      },
      {
        find: /^@dsh-multiplayer\/host$/,
        replacement: resolve(import.meta.dirname, 'packages/host/src/index.ts'),
      },
      {
        find: /^@dsh-multiplayer\/relay$/,
        replacement: resolve(import.meta.dirname, 'packages/relay/src/index.ts'),
      },
      {
        find: /^@deepseek-ai\/(.+)$/,
        replacement: resolve(dshModulesDir, '@deepseek-ai/$1'),
      },
    ],
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    testTimeout: 20_000,
  },
})
