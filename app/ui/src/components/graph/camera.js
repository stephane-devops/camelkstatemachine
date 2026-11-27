// Graph camera adapted from staemachinescio (app/ui/src/lib/camera.js). React draws the SVG content; the camera
// writes its viewBox directly, so dragging, wheel zoom and animated focus do not re-render the diagram.

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 2.5;
const PAD = 24;
const TWEEN_MS = 320;
const READABLE_SCALE = 0.85;
const MAX_FIT_SCALE = 1;
const DRAG_THRESHOLD = 4;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function createCamera({ onScale } = {}) {
  let svg = null;
  let layout = null;
  let nodes = new Map();
  let view = { cx: 0, cy: 0, scale: 1 };
  // 'fit' keeps the whole graph framed when the canvas resizes; 'readable' waits until the canvas has a size.
  let framing = 'fit';
  let pendingFocus = null;
  let tween = 0;
  let drag = null;
  let swallowClick = false;

  const bounds = () => {
    const rect = svg?.getBoundingClientRect();
    return rect && rect.width > 10 && rect.height > 10 ? rect : null;
  };

  function write() {
    const rect = bounds();
    if (!rect) return;
    const w = rect.width / view.scale;
    const h = rect.height / view.scale;
    svg.setAttribute('viewBox', [view.cx - w / 2, view.cy - h / 2, w, h].map(n => n.toFixed(1)).join(' '));
    onScale?.(view.scale);
  }
  function set(next) {
    view = next;
    write();
  }
  function stop() {
    cancelAnimationFrame(tween);
    tween = 0;
  }
  function animate(target) {
    stop();
    if (reducedMotion()) {
      set(target);
      return;
    }
    const from = view;
    const t0 = performance.now();
    const step = now => {
      const k = Math.min(1, (now - t0) / TWEEN_MS);
      const e = 1 - (1 - k) ** 3;
      set({
        cx: from.cx + (target.cx - from.cx) * e,
        cy: from.cy + (target.cy - from.cy) * e,
        scale: from.scale * (target.scale / from.scale) ** e,
      });
      tween = k < 1 ? requestAnimationFrame(step) : 0;
    };
    tween = requestAnimationFrame(step);
  }

  const fitted = rect => ({
    cx: layout.width / 2,
    cy: layout.height / 2,
    scale: Math.min(MAX_FIT_SCALE, rect.width / (layout.width + 2 * PAD), rect.height / (layout.height + 2 * PAD)),
  });
  const inView = (node, rect, margin) => {
    const w = rect.width / view.scale;
    const h = rect.height / view.scale;
    return Math.abs(node.x - view.cx) + node.width / 2 <= w * (0.5 - margin)
      && Math.abs(node.y - view.cy) + node.height / 2 <= h * (0.5 - margin);
  };

  function apply() {
    const rect = bounds();
    if (!rect || !layout) return;
    if (framing === 'readable') {
      // Large machines open at a legible size on their start state rather than as a thumbnail.
      const fit = fitted(rect);
      const start = nodes.get(layout.start);
      if (fit.scale >= READABLE_SCALE || !start) {
        framing = 'fit';
      } else {
        framing = null;
        set({ cx: start.x, cy: start.y - start.height / 2 - PAD + rect.height / READABLE_SCALE / 2, scale: READABLE_SCALE });
      }
    }
    if (framing === 'fit') set(fitted(rect));
    else write();
    if (pendingFocus) {
      const [name, options] = pendingFocus;
      pendingFocus = null;
      focusNode(name, options);
    }
  }

  /** Centres a state; `readable` zooms in to a legible size, `onlyIfHidden` keeps the view if it is already visible. */
  function focusNode(name, { readable = true, onlyIfHidden = false } = {}) {
    const node = nodes.get(name);
    if (!node) return;
    const rect = bounds();
    if (!rect) {
      pendingFocus = [name, { readable, onlyIfHidden }];
      return;
    }
    const scale = readable ? Math.max(view.scale, READABLE_SCALE) : view.scale;
    if (onlyIfHidden && scale === view.scale && inView(node, rect, 0.1)) return;
    framing = null;
    animate({ cx: node.x, cy: node.y, scale });
  }

  /** Zooms by `factor` around a screen point (the canvas centre by default). */
  function zoom(factor, clientX, clientY) {
    const rect = bounds();
    if (!rect) return;
    stop();
    const scale = clamp(view.scale * factor, MIN_SCALE, MAX_SCALE);
    const px = clientX === undefined ? view.cx : view.cx + (clientX - rect.left - rect.width / 2) / view.scale;
    const py = clientY === undefined ? view.cy : view.cy + (clientY - rect.top - rect.height / 2) / view.scale;
    const k = view.scale / scale;
    framing = null;
    set({ cx: px - (px - view.cx) * k, cy: py - (py - view.cy) * k, scale });
  }

  /** Moves the diagram by screen pixels, like a drag. */
  function pan(dx, dy) {
    if (!bounds()) return;
    stop();
    framing = null;
    set({ ...view, cx: view.cx - dx / view.scale, cy: view.cy - dy / view.scale });
  }

  function fit() {
    stop();
    framing = 'fit';
    pendingFocus = null;
    apply();
  }

  /** New layout to display; `mode` ('fit' or 'readable') reframes it, otherwise the view is kept. */
  function setLayout(next, mode) {
    layout = next;
    nodes = new Map(next.nodes.map(node => [node.name, node]));
    if (mode) {
      stop();
      framing = mode;
      pendingFocus = null;
    }
    apply();
  }

  /** Connects the camera to the mounted <svg>; returns the cleanup function. */
  function attach(element) {
    svg = element;
    apply();
    const onWheel = event => {
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      // Trackpad pinch arrives as ctrl+wheel with small deltas.
      zoom(Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015)), event.clientX, event.clientY);
    };
    const onDown = event => {
      swallowClick = false;
      if (event.button !== 0 || !event.isPrimary) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, from: null };
    };
    const onMove = event => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.from) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        stop();
        framing = null;
        pendingFocus = null;
        drag.from = view;
        element.setPointerCapture(drag.id);
        element.classList.add('dragging');
      }
      set({ ...drag.from, cx: drag.from.cx - dx / drag.from.scale, cy: drag.from.cy - dy / drag.from.scale });
    };
    const onUp = event => {
      if (!drag || event.pointerId !== drag.id) return;
      swallowClick = Boolean(drag.from);
      drag = null;
      element.classList.remove('dragging');
    };
    // A drag that ends on a state must not select it.
    const onClick = event => {
      if (!swallowClick) return;
      swallowClick = false;
      event.stopPropagation();
      event.preventDefault();
    };
    const observer = new ResizeObserver(() => apply());
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('pointerdown', onDown);
    element.addEventListener('pointermove', onMove);
    element.addEventListener('pointerup', onUp);
    element.addEventListener('pointercancel', onUp);
    element.addEventListener('click', onClick, true);
    observer.observe(element);
    return () => {
      observer.disconnect();
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerup', onUp);
      element.removeEventListener('pointercancel', onUp);
      element.removeEventListener('click', onClick, true);
      stop();
      drag = null;
      if (svg === element) svg = null;
    };
  }

  return { attach, setLayout, fit, focusNode, zoom, pan };
}
