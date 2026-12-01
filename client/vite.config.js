import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: { alias: { '@shared': fileURLToPath(new URL('../shared', import.meta.url)) } },
  server: { host: '127.0.0.1', strictPort: true, proxy: { '/api': 'http://127.0.0.1:8000' } },
  build: { cssCodeSplit: false, rollupOptions: { output: { entryFileNames: 'app.js', assetFileNames: '[name][extname]', codeSplitting: false } } },
});
