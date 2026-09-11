// Minimal DOM helpers. No framework, and none needed: this app re-renders whole
// panels on change, and the panels are small enough that the cost is invisible.

/**
 * Build an element.
 *   el('div', { class: 'x', onclick: fn, dataset: { k: 'v' } }, child, 'text')
 *
 * Text children are set with textContent, never innerHTML. Several strings on
 * this page are built from user-entered numbers and from assumption notes; a
 * single innerHTML path would be the only injection surface the app has, so
 * there is not one.
 */
export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'dataset') for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = dv;
      else if (k === 'style') node.setAttribute('style', v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(node, c);
    else if (typeof c === 'string' || typeof c === 'number') node.appendChild(document.createTextNode(String(c)));
    else node.appendChild(c);
  }
}

/** Same as el(), for SVG's namespace. */
export function svg(tag, attrs, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'text') { node.textContent = String(v); continue; }
      node.setAttribute(k, String(v));
    }
  }
  append(node, children);
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function byId(id) {
  return document.getElementById(id);
}

export function mount(node, ...children) {
  clear(node);
  append(node, children);
  return node;
}

let toastTimer = 0;

/** A transient status line. Uses role="status", so a screen reader announces it. */
export function toast(message) {
  const t = byId('toast');
  if (!t) return;
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

/**
 * Copy text, preferring the async clipboard API and falling back to a hidden
 * textarea. The fallback matters: the clipboard API needs a secure context, and
 * this page is explicitly meant to work from file://, where it is unavailable.
 */
export function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(
      () => toast('Copied'),
      () => toast('Could not copy — select and copy manually')
    );
    return;
  }
  const ta = el('textarea', { style: 'position:fixed;top:-1000px;opacity:0' });
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  let okay = false;
  try { okay = document.execCommand('copy'); } catch { okay = false; }
  document.body.removeChild(ta);
  toast(okay ? 'Copied' : 'Could not copy — select and copy manually');
}

/** Debounce, for history.replaceState on keystrokes. */
export function debounce(fn, ms) {
  let t = 0;
  return function debounced(...args) {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}
