import { supabase } from './supabaseClient';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

const flyerObjectUrlCache = new Map();

export const MAX_FLYER_BYTES = 5 * 1024 * 1024;
export const MAX_FLYER_MB = 5;
export const ACCEPTED_FLYER_MIME = ['image/jpeg', 'image/png', 'image/webp'];
export const FLYER_ACCEPT_ATTR = '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp';

function resolveContentType(file) {
  if (ACCEPTED_FLYER_MIME.includes(file.type)) return file.type;
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  return '';
}

/**
 * Returns a human readable error string, or null when the file is valid.
 */
export function validateFlyerFile(file) {
  if (!file) return 'Please choose an image.';
  const contentType = resolveContentType(file);
  if (!contentType) return 'Unsupported file type. Please use JPG, PNG or WebP.';
  if (file.size > MAX_FLYER_BYTES) return `Image is too large. Maximum size is ${MAX_FLYER_MB} MB.`;
  if (file.size <= 0) return 'The selected file is empty.';
  return null;
}

async function getAuthHeader() {
  const { data, error } = await supabase.auth.getSession();
  if (error || !data?.session?.access_token) {
    throw new Error('Your session has expired. Please sign in again.');
  }
  return { Authorization: `Bearer ${data.session.access_token}` };
}

function postMultipart(url, formData, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);

    Object.entries(headers || {}).forEach(([key, value]) => {
      xhr.setRequestHeader(key, value);
    });

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };

    xhr.onload = () => {
      let payload = {};
      try { payload = JSON.parse(xhr.responseText || '{}'); } catch { payload = {}; }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload);
      } else {
        reject(new Error(payload.error || 'The flyer could not be uploaded. Please try again.'));
      }
    };

    xhr.onerror = () => reject(new Error('Could not reach the server. Check your connection and try again.'));
    xhr.onabort = () => reject(new Error('Flyer upload was cancelled.'));

    xhr.send(formData);
  });
}

/**
 * Uploads the flyer to our Express backend (multipart/form-data). The backend
 * authenticates the admin and uploads directly to Filebase server-side.
 * The browser never talks to Filebase and never receives a signed upload URL.
 */
export async function uploadEventFlyer({ file, eventId, onProgress }) {
  const validationError = validateFlyerFile(file);
  if (validationError) throw new Error(validationError);

  const headers = await getAuthHeader();
  const formData = new FormData();
  formData.append('file', file);
  if (eventId) formData.append('eventId', eventId);

  const payload = await postMultipart(
    `${API_BASE}/api/events/upload-flyer`,
    formData,
    headers,
    onProgress,
  );

  if (!payload?.fileUrl || !payload?.filePath) {
    throw new Error('The server did not return the uploaded flyer details. Please try again.');
  }

  return { fileUrl: payload.fileUrl, filePath: payload.filePath };
}

/**
 * Returns a backend-served URL for a private Filebase flyer object.
 * Prefers flyer_path (source of truth). Includes a token query param because
 * <img> tags cannot attach Authorization headers.
 */
export async function getEventFlyerSrc({ flyerPath, flyerUrl }) {
  const path = typeof flyerPath === 'string' ? flyerPath : '';
  if (path && path.startsWith('events/')) {
    const { data, error } = await supabase.auth.getSession();
    if (error || !data?.session?.access_token) return '';
    const token = encodeURIComponent(data.session.access_token);
    const qp = encodeURIComponent(path);
    return `${API_BASE}/api/events/flyer?path=${qp}&token=${token}`;
  }

  // Legacy fallback (e.g. old public URL stored before private-delivery change).
  if (typeof flyerUrl === 'string' && /^https?:\/\//i.test(flyerUrl)) return flyerUrl;
  return '';
}

/**
 * Fetches a private flyer as a blob URL (with auth header) so it can be used in
 * <img src> without exposing a token in the URL. Cached per flyerPath.
 */
export async function fetchEventFlyerObjectUrl(flyerPath) {
  const path = typeof flyerPath === 'string' ? flyerPath : '';
  if (!path || !path.startsWith('events/')) return '';

  const cached = flyerObjectUrlCache.get(path);
  if (cached) return cached;

  const headers = await getAuthHeader();
  const response = await fetch(`${API_BASE}/api/events/flyer?path=${encodeURIComponent(path)}`, {
    method: 'GET',
    headers,
  });

  if (!response.ok) {
    let message = 'The flyer could not be loaded.';
    try {
      const payload = await response.json();
      if (payload?.error) message = payload.error;
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(message);
  }

  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  flyerObjectUrlCache.set(path, objectUrl);
  return objectUrl;
}

export function revokeEventFlyerObjectUrl(flyerPath) {
  const path = typeof flyerPath === 'string' ? flyerPath : '';
  const cached = flyerObjectUrlCache.get(path);
  if (cached) {
    URL.revokeObjectURL(cached);
    flyerObjectUrlCache.delete(path);
  }
}

/**
 * Best-effort cleanup of a flyer in storage. Throws a readable error so the
 * caller can decide whether to surface it (it should never block saving).
 */
export async function deleteEventFlyer(filePath) {
  if (!filePath) return;

  const headers = await getAuthHeader();

  const response = await fetch(`${API_BASE}/api/events/delete-flyer`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ filePath }),
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || 'The flyer could not be removed from storage.');
  }
}
