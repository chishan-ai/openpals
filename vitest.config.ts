import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const dshModulesDir = process.env['DSH_MODULES_DIR']
  ?? resolve(import.meta.dirname, '.tools/dsh/node_modules')

export default defineConfig({
  resolve: {
    alias: [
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
