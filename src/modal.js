/**
 * Accessible modal dialog controller.
 *
 * Implements WAI-ARIA Dialog (Modal) behavior:
 * - Moves initial focus into the dialog when opened
 * - Traps Tab / Shift+Tab cycling and recaptures stray focusin events
 * - Closes on Escape (delegating to caller's onRequestClose)
 * - Marks background app root inert + aria-hidden and locks body scroll
 * - Restores focus to the triggering element when closed
 */

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const openModals = new Set();

function isElementVisible(el) {
  if (!el) return false;
  if (
    el.hasAttribute('hidden') ||
    el.closest?.('.hidden, [hidden], [inert], [aria-hidden="true"]')
  ) {
    return false;
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
  }
  return true;
}

export function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.disabled && isElementVisible(el),
  );
}

function focusSafely(el) {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
}

export function createModalController({
  modalEl,
  dialogEl,
  backgroundEl = null,
  onRequestClose = () => {},
}) {
  let isOpen = false;
  let returnFocusTarget = null;

  const getInitialTarget = (preferred) => {
    if (
      preferred &&
      !preferred.disabled &&
      isElementVisible(preferred) &&
      dialogEl.contains(preferred)
    ) {
      return preferred;
    }
    const focusables = getFocusableElements(dialogEl);
    return focusables[0] || dialogEl;
  };

  const handleKeydown = (e) => {
    if (!isOpen) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onRequestClose();
      return;
    }

    if (e.key !== 'Tab') return;

    const focusables = getFocusableElements(dialogEl);
    if (focusables.length === 0) {
      e.preventDefault();
      focusSafely(dialogEl);
      return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;

    if (e.shiftKey) {
      if (!dialogEl.contains(active) || active === first || active === dialogEl) {
        e.preventDefault();
        last.focus();
      }
    } else if (!dialogEl.contains(active) || active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const handleFocusIn = (e) => {
    if (!isOpen) return;
    if (dialogEl.contains(e.target)) return;
    focusSafely(getInitialTarget(null));
  };

  const open = ({ returnFocusTo = null, initialFocus = null } = {}) => {
    if (isOpen) return;
    isOpen = true;

    returnFocusTarget =
      returnFocusTo ||
      (document.activeElement && document.activeElement !== document.body
        ? document.activeElement
        : null);

    modalEl.classList.remove('hidden');

    openModals.add(controller);
    if (backgroundEl) {
      backgroundEl.inert = true;
      backgroundEl.setAttribute('aria-hidden', 'true');
    }
    document.body.classList.add('modal-open');

    document.addEventListener('keydown', handleKeydown, true);
    document.addEventListener('focusin', handleFocusIn, true);

    focusSafely(getInitialTarget(initialFocus));
  };

  const close = ({ restoreFocus = true } = {}) => {
    if (!isOpen) return;
    isOpen = false;

    document.removeEventListener('keydown', handleKeydown, true);
    document.removeEventListener('focusin', handleFocusIn, true);

    modalEl.classList.add('hidden');

    openModals.delete(controller);
    if (openModals.size === 0) {
      if (backgroundEl) {
        backgroundEl.inert = false;
        backgroundEl.removeAttribute('aria-hidden');
      }
      document.body.classList.remove('modal-open');
    }

    const target = returnFocusTarget;
    returnFocusTarget = null;
    if (restoreFocus && target && target.isConnected && !target.disabled) {
      focusSafely(target);
    }
  };

  const controller = {
    open,
    close,
    isOpen: () => isOpen,
  };

  return controller;
}
