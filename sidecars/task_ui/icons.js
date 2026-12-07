/**
 * @fileoverview Shared theme-adaptive 16x16 SVG icon registry for Task Progress.
 *
 * Every icon uses `currentColor` so inline `<svg>` elements automatically inherit
 * parent CSS color tokens across dark/light themes and hover/active states.
 */
(() => {
  const ICON_PATHS = Object.freeze({
    'chevron-down': '<path d="M3.75 6 8 10.25 12.25 6"/>',
    'chevron-up': '<path d="M3.75 10 8 5.75 12.25 10"/>',
    check: '<path d="M3.25 8.5 6.5 11.75 12.75 4.75"/>',
    link: '<path d="M6.75 9.25 9.25 6.75"/><path d="M5.75 6.75 4.35 8.15a2.5 2.5 0 0 0 3.54 3.54l1.4-1.4"/><path d="M10.25 9.25l1.4-1.4a2.5 2.5 0 0 0-3.54-3.54l-1.4 1.4"/>',
    minus: '<path d="M3.25 8h9.5"/>',
    plus: '<path d="M8 3.25v9.5M3.25 8h9.5"/>',
    fit: '<path d="M2.75 5.75V3.75a1 1 0 0 1 1-1h2M10.25 2.75h2a1 1 0 0 1 1 1v2M13.25 10.25v2a1 1 0 0 1-1 1h-2M5.75 13.25h-2a1 1 0 0 1-1-1v-2"/>',
    'arrow-up': '<path d="M8 12.5v-9M4.25 7.25 8 3.5l3.75 3.75"/>',
    'arrow-down': '<path d="M8 3.5v9M4.25 8.75 8 12.5l3.75-3.75"/>',
  });

  function svg(name, opts = {}) {
    const inner = ICON_PATHS[name];
    if (!inner) return '';
    const size = Number(opts.size) || 14;
    const strokeWidth = opts.strokeWidth ?? 1.4;
    const cls = opts.className ? `tp-icon ${opts.className}` : 'tp-icon';
    return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  function hydrateIcons(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const nodes = root.querySelectorAll('[data-icon]');
    for (const el of nodes) {
      const name = el.dataset.icon;
      if (!name || !ICON_PATHS[name]) continue;
      const size = Number(el.dataset.size) || 14;
      const className = el.dataset.iconClass || '';
      el.innerHTML = svg(name, { size, className });
    }
  }

  window.TPIcons = Object.freeze({
    ICON_PATHS,
    svg,
    hydrateIcons,
  });
})();
