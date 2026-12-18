import { invoke } from '@tauri-apps/api/core'
import { notify } from './notify.js'

const _fallback = import.meta.env?.VITE_API_URL || 'http://127.0.0.1:5500';

export function isNativeDownloadAvailable() {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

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

export function sanitizeDownloadFilename(filename) {
  const basename = String(filename ?? '').split(/[/\\]/).pop();
  return basename
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^[ .]+|[ .]+$/g, '') || 'attachment';
}

export async function saveNativeDownload(blob, filename) {
  const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
  const result = await invoke('save_export_file', {
    suggestedName: sanitizeDownloadFilename(filename),
    bytes,
  }).catch(error => {
    throw error instanceof Error ? error : new Error(String(error));
  });
  if (result !== 'saved' && result !== 'cancelled') {
    throw new Error('Unexpected native save result');
  }
  return result;
}

export function downloadBlob(blob, filename) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = sanitizeDownloadFilename(filename);
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  } finally {
    link.remove();
  }
  return 'started';
}

export async function downloadApiFile(path, filename) {
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`Download failed (${response.status})`);
  const blob = await response.blob();
  return isNativeDownloadAvailable() ? saveNativeDownload(blob, filename) : downloadBlob(blob, filename);
}

// Existing attachment, calendar, and contact actions create Blob download
// links in the main and detached views. Consume them before WebKit does.
if (isNativeDownloadAvailable() && typeof document !== 'undefined') {
  // Keep the source Blob available even when CSP blocks fetching its URL
  // or the originating action revokes the URL while the picker is open.
  const blobs = new Map();
  const createObjectURL = window.URL.createObjectURL.bind(window.URL);
  const revokeObjectURL = window.URL.revokeObjectURL.bind(window.URL);
  window.URL.createObjectURL = object => {
    const url = createObjectURL(object);
    if (object instanceof Blob) blobs.set(url, object);
    return url;
  };
  window.URL.revokeObjectURL = url => {
    blobs.delete(String(url));
    revokeObjectURL(url);
  };

  document.addEventListener('click', async event => {
    const link = event.target?.closest?.('a[download]');
    const blob = blobs.get(link?.href);
    if (event.defaultPrevented || !blob) return;
    event.preventDefault();

    try {
      await saveNativeDownload(blob, link.download);
    } catch (error) {
      console.error('Download failed:', error);
      notify.error(error?.message || 'Download failed.');
    }
  }, { capture: true });
}
