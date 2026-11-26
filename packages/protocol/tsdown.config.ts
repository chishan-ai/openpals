import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/node.ts'],
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: true,
  clean: true,
})
