import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Relative paths, so the build works from any folder, including GitHub Pages project sites.
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
});
