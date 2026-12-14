import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { readFileSync, writeFileSync } from 'node:fs';
import { publicPages, routeHead } from './src/lib/metadata';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), {
      name: 'route-metadata',
      transformIndexHtml(html, context) {
        if (context.server) return html.replace('<!-- route-head -->', routeHead(context.path));
      },
      writeBundle({ dir }) {
        if (!dir) return;
        // Reuse the final hashed asset references for direct links and social previews.
        const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
        if (!html.includes('<!-- route-head -->')) throw new Error('Route metadata placeholder missing');
        for (const route of [...publicPages.keys(), '/private']) {
          const file = (route.slice(1) || 'index') + '.html';
          writeFileSync(path.join(dir, file), html.replace('<!-- route-head -->', routeHead(route)));
        }
      },
    }],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src'),
      },
    },
    server: {
      fs: {
        allow: [path.resolve(__dirname, '..')],
      },
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    build: {
      outDir: path.resolve(__dirname, 'dist'),
      emptyOutDir: true,
      rollupOptions: {
        output: {
          // Split stable vendor code into cacheable chunks: framework and
          // library updates invalidate independently of app code, so returning
          // visitors keep their cached framework chunks across deploys.
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('react-markdown') || id.includes('remark') || id.includes('unified') || id.includes('micromark') || id.includes('mdast') || id.includes('unist') || id.includes('hast') || id.includes('parse5') || id.includes('property-information') || id.includes('vfile') || id.includes('decamelize') || id.includes('trim-lines') || id.includes('devlop')) {
              return 'vendor-markdown';
            }
            if (id.includes('leaflet')) return 'vendor-leaflet';
            if (id.includes('lucide-react')) return 'vendor-icons';
            if (id.includes('react') || id.includes('scheduler')) return 'vendor-react';
            return 'vendor-misc';
          },
        },
      },
      chunkSizeWarningLimit: 700,
    },
  };
});
