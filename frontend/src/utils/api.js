import { invoke } from '@tauri-apps/api/core'

const _fallback = import.meta.env?.VITE_API_URL || 'http://127.0.0.1:5500';

// Start with the fallback; replaced as soon as the real port arrives.
let _resolvedBase = _fallback;
let apiToken = import.meta.env?.DEV ? import.meta.env.VITE_API_TOKEN || '' : '';
export const apiReady = (async () => {
  if (typeof window === 'undefined' || !window.__TAURI_INTERNALS__) return null

  try {
    // Allow time for a native secure-storage prompt without polling indefinitely.
    for (let i = 0; i < 600; i++) {
      const connection = await invoke('get_backend_connection');
      if (connection) {
        const [port, token] = connection;
        apiToken = token;
        _resolvedBase = `http://127.0.0.1:${port}`;
        return null;
      }
      const delayMs = i < 20 ? 100 : i < 60 ? 250 : 500;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return new Error('Timed out waiting for the local backend.');
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
})();

export function apiUrl(path) {
  if (typeof path === 'string' && path.startsWith('http')) return path;
  return new URL(path, _resolvedBase).href;
}

export async function apiFetch(path, options = {}) {
  const startupError = await apiReady;
  if (startupError) throw startupError;
  const url = new URL(path, _resolvedBase);
  const headers = new Headers(options.headers);
  if (apiToken && url.origin === new URL(_resolvedBase).origin
    && (url.pathname.startsWith('/api/') || url.pathname === '/health')) {
    headers.set('Authorization', `Bearer ${apiToken}`);
    return fetch(url.href, { ...options, headers, redirect: 'error' });
  }
  return fetch(url.href, options);
}

export async function downloadApiFile(path, filename) {
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`Download failed (${response.status})`);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
