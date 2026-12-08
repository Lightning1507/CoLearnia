import { defineConfig, mergeConfig } from 'vite';
import webConfig from './vite.config.js';

// Mirror staging's private health boundary while retaining the real API/socket proxy.
export default defineConfig(async (env) =>
  mergeConfig(await webConfig(env), {
    plugins: [
      {
        name: 'direct-staging-health-boundary',
        configureServer(server) {
          server.middlewares.use('/health/', (_req, res) => {
            res.statusCode = 404;
            res.end();
          });
        },
      },
    ],
  }),
);
