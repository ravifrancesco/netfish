import type { AtRule, Declaration, Plugin, Root, Rule } from 'postcss';

/**
 * Rewrites the styles for TV browsers from before 2022 (Chromium 69 on 2020 Samsungs), which
 * don't know clamp()/min()/max(), a flex box's gap, :focus-visible, aspect-ratio or dvh. They
 * only ever show Netfish on a TV, laid out 1280 × 720, so sizes are worked out here for that.
 */
const WIDTH = 1280;
const HEIGHT = 720;
const PX: Record<string, number> = { '': 1, px: 1, rem: 16, vw: WIDTH / 100, vh: HEIGHT / 100, dvh: HEIGHT / 100 };
const MATH = /^(clamp|min|max|calc)$/;

/** Splits on commas outside brackets. */
function split(text: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const c of text) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += c;
  }
  return parts.map((p) => p.trim());
}

/** Every `name(…)` in a value, outermost first, replaced by what `change` makes of it. */
function calls(value: string, change: (name: string, inside: string, whole: string) => string): string {
  const open = /([a-z-]*)\(/gi;
  let out = '';
  let at = 0;
  for (let m = open.exec(value); m; m = open.exec(value)) {
    let depth = 1;
    let end = open.lastIndex;
    while (end < value.length && depth) {
      if (value[end] === '(') depth++;
      if (value[end] === ')') depth--;
      end++;
    }
    out += value.slice(at, m.index) + change(m[1], value.slice(open.lastIndex, end - 1), value.slice(m.index, end));
    at = open.lastIndex = end;
  }
  return out + value.slice(at);
}

/** A length in pixels, or undefined when it depends on something only the page knows (a %, a variable). */
function pixels(text: string, vars: Map<string, string>): number | undefined {
  let known = true;
  const sum = calls(text, (name, inside) => {
    let n: number | undefined;
    if (name === 'env') n = pixels(split(inside)[1] ?? '0', vars);
    else if (name === 'var') {
      const [key] = split(inside);
      n = vars.has(key) ? pixels(vars.get(key)!, vars) : undefined;
    } else if (name === '' || name === 'calc') n = pixels(inside, vars);
    else if (MATH.test(name)) {
      const all = split(inside).map((part) => pixels(part, vars));
      if (all.every((part) => part !== undefined)) {
        n = name === 'clamp' ? Math.max(all[0], Math.min(all[1], all[2])) : Math[name as 'min' | 'max'](...all);
      }
    }
    if (n === undefined) known = false;
    return `(${n ?? 0})`;
  }).replace(/(\d*\.?\d+)([a-z%]*)/gi, (_, n: string, unit: string) => {
    if (!(unit in PX)) known = false;
    return String(Number(n) * (PX[unit] ?? 0));
  });
  // Only numbers, + - * / and brackets are left.
  if (!known || !/^[\d.\s()+*/-]+$/.test(sum)) return undefined;
  const n = Number(new Function(`return ${sum}`)());
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : undefined;
}

/** clamp()/min()/max() as plain lengths. What only the page knows is left out, and given back as `limits`. */
function plain(value: string, vars: Map<string, string>, limits: string[]): string {
  return calls(value, (name, inside, whole) => {
    if (!/^(clamp|min|max)$/.test(name)) return `${name}(${plain(inside, vars, limits)})`;
    const n = pixels(whole, vars);
    // (In rem when it was: the text size setting changes those.)
    if (n !== undefined) return /\drem/.test(whole) ? `${n / 16}rem` : `${n}px`;
    const parts = split(inside);
    const known = parts.map((part) => pixels(part, vars)).filter((part) => part !== undefined);
    if (name === 'min') limits.push(...parts.filter((part) => pixels(part, vars) === undefined && part.includes('%')));
    if (known.length) return `${name === 'min' ? Math.min(...known) : Math.max(...known)}px`;
    return plain(parts[0], vars, limits);
  });
}

/**
 * Buttons laid out as grids, which these browsers can't do with a <button>: flex boxes instead.
 * A new button class with "display: grid" goes here too.
 */
const GRID_BUTTONS = new Set(['.avatar', '.away-drop', '.icon-btn', '.photo-viewer__step', '.pinpad__key', '.profile-tile', '.remote__play', '.round-btn', '.row__arrow']);

const lastClass = (selector: string) => /\.[\w-]+(?=[^.\s>+~]*$)/.exec(selector)?.[0];
/** What a rule is about: its last class, or all of it when it ends in a plain element (".list li"). */
const boxOf = (selector: string) => lastClass(selector) ?? selector;
const ownValue = (rule: Rule, prop: string) => {
  let value: string | undefined;
  rule.each((node) => {
    if (node.type === 'decl' && node.prop === prop) value = node.value;
  });
  return value;
};
/** Rules for screens narrower than a TV's never apply here. */
const narrow = (rule: Rule) => {
  const parent = rule.parent as AtRule | Root | undefined;
  return parent?.type === 'atrule' && Number(/max-width:\s*(\d+)px/.exec((parent as AtRule).params)?.[1] ?? Infinity) < WIDTH;
};

/** Spaces out a flex box's children with margins, where it had a gap. */
function spaceOut(root: Root) {
  const flex = new Map<string, { wrap: boolean; column: boolean }>();
  const rules: Rule[] = [];
  root.walkRules((rule) => {
    if (narrow(rule) || (rule.parent as AtRule).name?.endsWith('keyframes')) return;
    rules.push(rule);
    for (const selector of rule.selectors) {
      const name = boxOf(selector);
      const display = ownValue(rule, 'display');
      if (display && /flex/.test(display)) flex.set(name, { wrap: false, column: false, ...flex.get(name) });
      const box = flex.get(name);
      if (box && ownValue(rule, 'flex-wrap') === 'wrap') box.wrap = true;
      if (box && ownValue(rule, 'flex-direction')?.startsWith('column')) box.column = true;
    }
  });
  const last: Rule[] = [];
  for (const rule of rules) {
    const [rows, columns = rows] = (ownValue(rule, 'gap') ?? '').split(/\s+(?![^(]*\))/);
    const boxes = rule.selectors.filter((s) => flex.has(boxOf(s)) && !/::/.test(s));
    const grid = /grid/.test(ownValue(rule, 'display') ?? '');
    if (rows && boxes.length && !grid) {
      const { wrap, column } = flex.get(boxOf(boxes[0]))!;
      const after = (suffix: string, decls: Record<string, string>) => {
        const added = rule.clone({ selectors: boxes.map((s) => s + suffix), nodes: [] });
        for (const [prop, value] of Object.entries(decls)) added.append({ prop, value });
        rule.parent!.insertAfter(rule, added);
      };
      // Loose text next to an icon isn't an element: page.js marks its neighbours.
      if (!column) {
        after(' > [data-text-before]', { 'margin-left': columns });
        after(' > [data-text-after]', { 'margin-right': columns });
      }
      if (wrap) {
        after(' > :last-child', { 'margin-right': '0' });
        after(' > *', { 'margin-right': columns, 'margin-bottom': rows });
        // The last line's margin, taken back (unless the box says what's under it).
        if (!ownValue(rule, 'margin') && !ownValue(rule, 'margin-bottom')) rule.append({ prop: 'margin-bottom', value: `-${rows}` });
        else if (/^\d+px$/.test(ownValue(rule, 'margin-bottom') ?? '')) rule.append({ prop: 'margin-bottom', value: `calc(${ownValue(rule, 'margin-bottom')} - ${rows})` });
      } else after(' > * + *', { [column ? 'margin-top' : 'margin-left']: columns });
    }
    // Pushed to the far side, or laid over the others: not spaced out.
    const left = ownValue(rule, 'margin-left');
    if (left === 'auto' || /^(absolute|fixed)$/.test(ownValue(rule, 'position') ?? '')) {
      const again = rule.clone({ nodes: [] });
      again.append({ prop: 'margin-left', value: left ?? (/auto$/.test(ownValue(rule, 'margin') ?? '') ? 'auto' : '0') });
      last.push(again);
    }
  }
  // Kept inside the @media they came from.
  for (const again of last) root.append(again);
}

export function olderCss(): Plugin {
  return {
    postcssPlugin: 'netfish-older-tvs',
    OnceExit(root) {
      const vars = new Map<string, string>();
      root.walkRules(':root', (rule) => rule.each((node) => void (node.type === 'decl' && node.prop.startsWith('--') && vars.set(node.prop, node.value))));

      root.walkDecls((decl: Declaration) => {
        if (decl.value === 'clip' && decl.prop.startsWith('overflow')) decl.value = 'hidden';
        if (/\b(clamp|min|max)\(/.test(decl.value)) {
          const limits: string[] = [];
          decl.value = plain(decl.value, vars, limits);
          const limit = limits[0];
          if (limit && /^(width|height)$/.test(decl.prop)) decl.cloneAfter({ prop: `max-${decl.prop}`, value: /^\d+%$/.test(limit) ? limit : `calc(${limit.replace(/^calc\((.*)\)$/, '$1')})` });
        }
        decl.value = decl.value.replace(/(\d)dvh\b/g, '$1vh');
        if (decl.prop === 'inset') {
          const [top, right = top, bottom = top, left = right] = decl.value.split(/\s+(?![^(]*\))/);
          for (const [prop, value] of Object.entries({ top, right, bottom, left })) decl.cloneBefore({ prop, value });
          decl.remove();
          return;
        }
        // A width in pixels and a shape: the height follows.
        if (decl.prop === 'aspect-ratio') {
          const width = pixels(ownValue(decl.parent as Rule, 'width') ?? '', vars);
          const [w, h = 1] = decl.value.split('/').map(Number);
          if (width && w) {
            const height = ownValue(decl.parent as Rule, 'height');
            if (!height || height === 'auto') (decl.parent as Rule).append({ prop: 'height', value: `${Math.round((width * h) / w)}px` });
          }
        }
      });
      // Everything's done with the remote here, so what has focus always shows it.
      root.walkRules(/:focus-visible/, (rule) => {
        rule.selector = rule.selector.replace(/:focus-visible/g, ':focus');
      });
      root.walkDecls('display', (decl) => {
        const rule = decl.parent as Rule;
        if (!/grid$/.test(decl.value) || !rule.selectors.some((s) => GRID_BUTTONS.has(s))) return;
        decl.value = decl.value.replace('grid', 'flex');
        decl.cloneAfter({ prop: 'align-items', value: 'center' });
        if (ownValue(rule, 'place-items') === 'center') decl.cloneAfter({ prop: 'justify-content', value: 'center' });
        else decl.cloneAfter({ prop: 'flex-direction', value: 'column' });
      });
      spaceOut(root);
      // Vite wants to know which file everything came from.
      root.walk((node) => void (node.source ??= node.parent?.source));
    },
  };
}
