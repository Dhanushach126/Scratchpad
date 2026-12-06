import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineConfig, loadEnv } from 'vite';

const DEV_API_ROUTES = {
  '/api/b2-status': 'api/b2-status.js',
  '/api/b2-presign': 'api/b2-presign.js',
  '/api/b2-delete': 'api/b2-delete.js'
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');

  return {
    root: '.',
    build: {
      outDir: 'dist',
      sourcemap: false,
      minify: 'esbuild',
      rollupOptions: {
        output: {
          manualChunks: {
            supabase: ['@supabase/supabase-js']
          }
        }
      }
    },
    server: {
      port: 5173,
      open: true
    },
    plugins: [
      {
        name: 'scratchpad-b2-dev-api',
        configureServer(server) {
          Object.assign(process.env, env);

          server.middlewares.use(async (req, res, next) => {
            const urlObj = new URL(req.url || '/', 'http://localhost');
            const relFile = DEV_API_ROUTES[urlObj.pathname];
            if (!relFile) {
              return next();
            }

            if (!res.status) {
              res.status = (code) => {
                res.statusCode = code;
                return res;
              };
            }
            if (!res.json) {
              res.json = (data) => {
                if (!res.getHeader('Content-Type')) {
                  res.setHeader('Content-Type', 'application/json');
                }
                res.end(JSON.stringify(data));
              };
            }

            try {
              const absUrl = pathToFileURL(path.resolve(process.cwd(), relFile)).href;
              const { default: handler } = await import(absUrl);
              await handler(req, res);
            } catch (err) {
              console.error('Dev API error:', err);
              if (!res.headersSent) {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: err.message || 'Internal server error' }));
              }
            }
          });
        }
      }
    ]
  };
});
