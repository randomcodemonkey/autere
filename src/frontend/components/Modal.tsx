import React, { useEffect, useRef } from 'react';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  /** aurora's full-screen toggle in the header (opt-in per dialog) */
  fullscreen?: boolean;
}

// aurora.js injects the full-screen control itself; markup rendered after page
// load has to be handed to it once. Typed locally: the library has no d.ts.
type AuroraGlobal = { mountModals?: (root: ParentNode) => void };

export const Modal: React.FC<ModalProps> = ({ open, onClose, children, className = '', fullscreen = false }) => {
  const modalRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = modalRef.current;
    if (el) (window as Window & { aurora?: AuroraGlobal }).aurora?.mountModals?.(el);
  }, [fullscreen]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  return (
    <div
      className={`modal-overlay${open ? ' open' : ''}`}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className={`modal${className ? ' ' + className : ''}`}
        ref={modalRef}
        data-fullscreen={fullscreen ? '' : undefined}
      >
        {children}
      </div>
    </div>
  );
};
