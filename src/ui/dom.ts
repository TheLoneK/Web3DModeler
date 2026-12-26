type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

/** Create an element: `on*` props become listeners, `class` and `dataset` work, the rest are properties. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = v as string;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('aria-') || k === 'list') el.setAttribute(k, String(v));
    else (el as unknown as Props)[k] = v;
  }
  el.append(...kids.filter((c): c is Node | string => !!c));
  return el;
}

const ICONS = {
  eye: '<path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/>',
  eyeOff: '<path d="M2 2l12 12M6.500 3.700A6 6 0 0 1 8 3.500c4 0 6.500 4.500 6.500 4.500a12 12 0 0 1-2 2.500M4 5a11 11 0 0 0-2.500 3S4 12.500 8 12.500a6 6 0 0 0 2.500-.500"/>',
  lock: '<rect x="3.500" y="7" width="9" height="6.500" rx="1"/><path d="M5.500 7V5a2.500 2.500 0 0 1 5 0v2"/>',
  unlock: '<rect x="3.500" y="7" width="9" height="6.500" rx="1"/><path d="M5.500 7V4.500a2.500 2.500 0 0 1 4.800-1"/>',
  trash: '<path d="M3 4.500h10M6.500 4.500V3h3v1.500M4.500 4.500l.5 9h6l.5-9"/>',
};
export function icon(name: keyof typeof ICONS, title: string, onclick: (e: MouseEvent) => void, off = false) {
  const b = h('button', { class: `icon${off ? ' off' : ''}`, title, 'aria-label': title, onclick });
  b.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;
  return b;
}

/** Numbers and simple sums such as 25.4*2 or (10+3)/4. Returns NaN for anything else. */
export function evaluate(text: string): number {
  const s = text.replace(/,/g, '.').replace(/\s|mm|°/g, '');
  let i = 0;
  const atom = (): number => {
    if (s[i] === '-') { i++; return -atom(); }
    if (s[i] === '+') { i++; return atom(); }
    if (s[i] === '(') { i++; const v = sum(); if (s[i++] !== ')') return NaN; return v; }
    const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i));
    if (!m) return NaN;
    i += m[0].length;
    return +m[0];
  };
  const product = (): number => { let v = atom(); while (s[i] === '*' || s[i] === '/') v = s[i++] === '*' ? v * atom() : v / atom(); return v; };
  const sum = (): number => { let v = product(); while (s[i] === '+' || s[i] === '-') v = s[i++] === '+' ? v + product() : v - product(); return v; };
  const v = sum();
  return i === s.length && Number.isFinite(v) ? v : NaN;
}

export const fmt = (v: number, digits = 3) => String(+(+v.toFixed(digits)) || 0);

/** A number box that takes sums, steps with the arrow keys, and only reports valid changes. */
export function numberBox(value: number, onset: (v: number) => void, opts: { step?: number; unit?: string; label: string; live?: boolean; disabled?: boolean } ) {
  let shown = fmt(value);
  const input = h('input', {
    type: 'text', inputMode: 'decimal', value: shown, 'aria-label': opts.label, disabled: opts.disabled,
    onfocus: () => input.select(),
    onkeydown: (e: KeyboardEvent) => {
      // Inside a tool card (`live`), Enter and Escape go on to apply or cancel the tool.
      if (e.key === 'Enter') { if (!opts.live) e.stopPropagation(); send(); input.blur(); }
      else if (e.key === 'Escape') { if (!opts.live) e.stopPropagation(); input.value = shown; input.blur(); }
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const v = evaluate(input.value);
        if (Number.isNaN(v)) return;
        input.value = fmt(v + (opts.step ?? 1) * (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1));
        send();
      }
    },
    oninput: () => { if (opts.live && !Number.isNaN(evaluate(input.value))) send(); },
    onchange: () => send(),
  });
  const send = () => {
    const v = evaluate(input.value);
    if (Number.isNaN(v)) { input.value = shown; return; }
    if (fmt(v, 6) === fmt(evaluate(shown), 6)) return;
    shown = fmt(v, 6);
    onset(v);
  };
  /** Show a new value unless the person is typing in this box. */
  const show = (v: number) => { shown = fmt(v); if (document.activeElement !== input) input.value = shown; };
  const root = opts.unit ? h('label', { class: 'num' }, input, h('i', {}, opts.unit)) : input;
  return { root, input, show };
}
