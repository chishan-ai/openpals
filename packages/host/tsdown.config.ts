import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: 'esm',
    outDir: 'lib',
    fixedExtension: false,
    dts: true,
    clean: true,
    deps: {
      neverBundle: [/^@deepseek-ai\//, '@dsh-multiplayer/protocol', '@dsh-multiplayer/protocol/node', 'ws'],
    },
  },
  {
    // M7: hub-worker is bundled into a self-contained single file with zero non-node:* runtime imports
    // so packaged Desktop / Electron RunAsNode workers never depend on DSH's private worker resolver.
    entry: { 'hub-worker': 'src/hub-worker/worker-entry.ts' },
    format: 'esm',
    outDir: 'lib',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: {
      alwaysBundle: [/.*/],
      neverBundle: [/^node:/],
    },
  },
])
