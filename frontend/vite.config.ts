import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

// Go serves the document and resolves fingerprints through this build's manifest.
export default defineConfig({
  plugins: [vue()],
  base: '/static/',
  build: {
    manifest: true,
    rollupOptions: { input: 'src/main.ts' },
    license: { fileName: 'licenses.txt' },
  },
  test: { environment: 'jsdom', restoreMocks: true, unstubGlobals: true },
})
