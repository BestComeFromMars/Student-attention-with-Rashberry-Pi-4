import { defineConfig, loadEnv, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { backendHealth, resolveBackendTarget } from './dev/backend-health.ts';
import { viteCacheDirectory } from './dev/cache-directory.ts';
import { cameraLifecycle } from './dev/camera-lifecycle.ts';

// Generated files must be deletable by the same Windows account that runs Vite.
// Keep sandbox/admin/user caches separate, including dependency re-optimization.
const cacheDir = viteCacheDirectory(import.meta.url);

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const getBackend = () => resolveBackendTarget(env.BACKEND_URL);
  const apiProxy: ProxyOptions = { target: getBackend(), changeOrigin: true, timeout: 90000, proxyTimeout: 90000 };
  return {
    cacheDir,
    plugins: [react(), backendHealth(getBackend, apiProxy), cameraLifecycle()],
    server: {
      proxy: { '/api': apiProxy },
    },
    build: { chunkSizeWarningLimit: 1500 },
  };
});
