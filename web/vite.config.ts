import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@contracts': fileURLToPath(new URL('../src/contracts', import.meta.url)) } },
  server: { proxy: { '/api': 'http://localhost:3000', '/config.json': 'http://localhost:3000' } }, // `npm run dev -w web` beside `npm run start:web`
  build: { outDir: 'dist', target: 'es2022' },
});
