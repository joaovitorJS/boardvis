import { defineConfig } from 'astro/config';
import react from '@astrojs/react';

// Em dev, o Astro (4321) repassa /api para o servidor Hono (4317).
export default defineConfig({
  integrations: [react()],
  server: { port: 4321 },
  vite: { server: { proxy: { '/api': 'http://127.0.0.1:4317' } } },
});
