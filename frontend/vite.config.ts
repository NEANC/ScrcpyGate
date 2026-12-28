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
  test: { environment: 'jsdom', setupFiles:['./tests/setup.ts'], restoreMocks: true, unstubGlobals: true },
})
