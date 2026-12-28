import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

// Go serves the document and resolves fingerprints through this build's manifest.
export default defineConfig({
  plugins: [vue(), tailwindcss()],
  base: '/static/',
  build: {
    outDir: '../server/internal/web/dist',
    emptyOutDir: true,
    manifest: 'manifest.json',
    rollupOptions: { input: 'src/main.ts' },
    license: { fileName: 'licenses.txt' },
  },
  test: { environment: 'jsdom', setupFiles: ['./tests/setup.ts'], restoreMocks: true, unstubGlobals: true },
});
