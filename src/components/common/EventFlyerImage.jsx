import { useEffect, useState } from 'react';
import { fetchEventFlyerObjectUrl } from '../../lib/eventFlyerApi';

/**
 * Renders a private event flyer via the backend (Authorization header).
 * Prefers flyerPath (source of truth). Falls back to flyerUrl for legacy rows.
 */
export default function EventFlyerImage({
  flyerPath,
  flyerUrl,
  alt = '',
  className = '',
  style,
  loading = 'lazy',
  fallback = null,
  onError,
}) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);

    const path = typeof flyerPath === 'string' ? flyerPath : '';
    const legacy = typeof flyerUrl === 'string' ? flyerUrl : '';

    if (!path) {
      setSrc(/^https?:\/\//i.test(legacy) ? legacy : '');
      return () => { cancelled = true; };
    }

    (async () => {
      try {
        const url = await fetchEventFlyerObjectUrl(path);
        if (!cancelled) setSrc(url);
      } catch {
        if (!cancelled) {
          // Legacy fallback only when path-based fetch fails (e.g. old public row)
          const hasLegacy = /^https?:\/\//i.test(legacy);
          setSrc(hasLegacy ? legacy : '');
          setFailed(!hasLegacy);
        }
      }
    })();

    return () => { cancelled = true; };
  }, [flyerPath, flyerUrl]);

  if (!src || failed) return fallback;

  return (
    <img
      src={src}
      alt={alt}
      loading={loading}
      className={className}
      style={style}
      onError={(e) => {
        setFailed(true);
        if (onError) onError(e);
      }}
    />
  );
}
