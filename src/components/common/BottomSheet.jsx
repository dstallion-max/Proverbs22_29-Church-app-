import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/**
 * Viewport-anchored bottom sheet with three managed regions:
 *   1. a fixed header (drag handle + title + close button),
 *   2. a main region that uses the remaining space and only scrolls when needed,
 *   3. an optional fixed footer for primary actions.
 *
 * It is rendered through a portal on document.body so page-level transforms,
 * entrance animations or overflow can never re-parent the sheet, offset it, or
 * clip it. The panel is a flex column whose height comes from the available
 * viewport (92dvh) instead of hardcoded pixels.
 */
export default function BottomSheet({
  open,
  onClose,
  title,
  children,
  footer,
  bodyClassName = '',
  footerClassName = '',
}) {
  const titleId = useId();

  // Keep the latest onClose without re-running the open/close effect.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return undefined;

    // Prevent the page behind the sheet from scrolling / rubber-banding.
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') onCloseRef.current?.();
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div className="sheet-overlay">
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />

      <section
        className="sheet-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="sheet-handle-row" aria-hidden="true">
          <div className="sheet-handle" />
        </div>

        <header className="sheet-header">
          <h3 id={titleId} className="text-lg font-semibold" style={{ color: 'var(--text)' }}>
            {title}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
            style={{ background: 'var(--card)', border: '1px solid var(--border)' }}
          >
            <X size={16} style={{ color: 'var(--text)' }} />
          </button>
        </header>

        <div className={`sheet-body no-scrollbar ${bodyClassName}`}>
          {children}
        </div>

        {footer && (
          <footer className={`sheet-footer ${footerClassName}`}>
            {footer}
          </footer>
        )}
      </section>
    </div>,
    document.body
  );
}
