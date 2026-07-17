import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Built into the same public/ tree Caddy already serves, under /app. Same origin as
  // the API it talks to, so the session cookie needs no SameSite=None and no CORS.
  base: '/',
  build: { outDir: '../../public/app', emptyOutDir: true },
  server: {
    proxy: { '/api': { target: 'http://localhost:3000', rewrite: (p) => p.replace(/^\/api/, '') } },
  },
});
