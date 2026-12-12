import { invoke } from '@tauri-apps/api/core'

const _fallback = import.meta.env?.VITE_API_URL || 'http://127.0.0.1:5500';

// Start with the fallback; replaced as soon as the real port arrives.
let _resolvedBase = _fallback;
let apiToken = import.meta.env?.DEV ? import.meta.env.VITE_API_TOKEN || '' : '';
let _readyResolve;
export const apiReady = new Promise(res => { _readyResolve = res; });

(async () => {
  try {
    for (let i = 0; i < 50; i++) {
      const connection = await invoke('get_backend_connection');
      if (connection) {
        const [port, token] = connection;
        apiToken = token;
        _resolvedBase = `http://127.0.0.1:${port}`;
        break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
  } catch {
    // Not inside Tauri — keep the fallback.
  }
  _readyResolve();
})();

export async function apiFetch(path, options = {}) {
  await apiReady;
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
