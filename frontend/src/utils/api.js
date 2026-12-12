import { invoke } from '@tauri-apps/api/core'

const _fallback = import.meta.env?.VITE_API_URL || 'http://127.0.0.1:5500';

// Start with the fallback; replaced as soon as the real port arrives.
let _resolvedBase = _fallback;
let apiToken = import.meta.env?.DEV ? import.meta.env.VITE_API_TOKEN || '' : '';
let _readyResolve;
export const apiReady = new Promise(res => { _readyResolve = res; });

(async () => {
  try {
    // Wait as long as needed for Tauri backend startup (e.g., macOS keychain prompt).
    // If not running inside Tauri, `invoke` throws immediately and we fall back to _fallback.
    const maxAttempts = 600; // ~4.5+ minutes with backoff
    for (let i = 0; i < maxAttempts; i++) {
      const connection = await invoke('get_backend_connection');
      if (connection) {
        const [port, token] = connection;
        apiToken = token;
        _resolvedBase = `http://127.0.0.1:${port}`;
        break;
      }
      const delayMs = i < 20 ? 100 : i < 60 ? 250 : 500;
      await new Promise(r => setTimeout(r, delayMs));
    }
  } catch {
    // Not inside Tauri — keep the fallback.
  }
  _readyResolve();
})();

// Synchronous — safe to call from non-async contexts.
export const apiUrl = (path) => {
  if (path.startsWith('http')) return path;
  const url = new URL(path, _resolvedBase);
  if (apiToken && url.origin === new URL(_resolvedBase).origin
    && (url.pathname.startsWith('/api/') || url.pathname === '/health')) {
    url.searchParams.set('_guv_token', apiToken);
  }
  return url.href;
};
