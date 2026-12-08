import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    proxy: { '/api/format-convert': 'http://127.0.0.1:8080' },
    fs: {
      allow: [
        fileURLToPath(new URL('.', import.meta.url)),
        fileURLToPath(new URL('../examples/demo-zh-tw.epub', import.meta.url)),
      ],
    },
  },
});
