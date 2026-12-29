// トップ・見本・アカウント管理の CSS が、デザインシステムの値と部品だけで書かれているかを確かめる。
//   node .github/scripts/check-design-system.mjs          確かめる（外れていれば行と直し方を出して終了コード 1）
//   node .github/scripts/check-design-system.mjs --css    /design/ と /account/ の共通 CSS を書き出す（build.sh が使う）
//
// 正本は index.html の <style> にある DS_TOKENS（値）と DS_COMPONENTS（部品）の区画。決まりは AGENTS.md「デザインシステム」。
// 調べないのは、DS_OFF〜DS_ON で囲んだ所（遊びの画面など。理由を書く）、宣言と同じ行に「ds-ok: 理由」と書いた所、
// アプリ（magi-app）と同じ中身にしている区画（SHARED）。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const page = name => fs.readFileSync(fileURLToPath(new URL('../../' + name, import.meta.url)), 'utf8');
const SHARED = ['AGENT_EMOJI_STYLE', 'AGENT_REACTION_HOVER_STYLE', 'MAGI_PANEL_CSS'];
const blank = s => s.replace(/[^\n]/g, ' ');

export function sheet(html) {
  const start = html.indexOf('<style>') + '<style>'.length, end = html.indexOf('</style>', start);
  return { css: html.slice(start, end), line: html.slice(0, start).split('\n').length };
}
export function block(css, name) {
  const begin = css.indexOf(`/* ${name}_BEGIN`), end = css.indexOf(`/* ${name}_END */`);
  if (begin < 0 || end < begin) throw new Error(`${name} の区画が index.html にない`);
  return css.slice(begin, end);
}

// 宣言を { selector, at, prop, value, offset } の一覧にする。文字列と括弧の中の ; { } は区切りにしない
export function declarations(css) {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, blank), out = [], stack = [];
  let start = 0, quote = '', depth = 0;
  const flush = end => {
    const m = /^\s*([-\w]+)\s*:([\s\S]*)$/.exec(code.slice(start, end));
    if (m && stack.length) out.push({
      selector: stack.filter(s => !s.startsWith('@')).join(' '), at: stack.filter(s => s.startsWith('@')).join(' '),
      prop: m[1], value: m[2].replace(/\s+/g, ' ').trim(), offset: end - m[2].trimStart().length,
    });
  };
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) { if (c === quote && code[i - 1] !== '\\') quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++; else if (c === ')') depth--;
    if (depth) continue;
    if (c === '{') { stack.push(code.slice(start, i).replace(/\s+/g, ' ').trim()); start = i + 1; }
    else if (c === ';') { flush(i); start = i + 1; }
    else if (c === '}') { flush(i); stack.pop(); start = i + 1; }
  }
  return out;
}

// 値を外側の空白で分ける（calc( … ) の中では分けない）
const parts = value => value.match(/(?:[^\s(]+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|[^\s(])+/g) || [];
const px = v => { const m = /^(-?\d*\.?\d+)(px|rem)$/.exec(v); return m ? m[1] * (m[2] === 'rem' ? 16 : 1) : null; };
const COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|(?:^|[\s,(])(?:white|black|red|green|blue|gray|grey|silver|yellow|orange|purple|pink|brown|navy|teal)(?=$|[\s,)])/i;

// 1つの宣言を調べ、外れていれば直し方を返す
export function problem({ prop, value, at }) {
  if (/keyframes/.test(at)) return '';
  const v = value.replace(/\s*!important$/, '');
  if (prop === 'font-size') return /var\(--fs-|^inherit$|^0$|em$/.test(v) && !/rem$/.test(v) ? '' : '文字の大きさは var(--fs-*)';
  if (prop === 'font' && v !== 'inherit') return /var\(--fs-/.test(v) ? '' : '文字の大きさは var(--fs-*)';
  if (prop === 'font-weight') return /^(400|600|700|inherit)$/.test(v) ? '' : '太さは 400・600・700';
  if (prop === 'line-height') return /^(1|inherit)$|var\(--(leading-|phi|line-height)|px$/.test(v) || /^calc\(/.test(v) ? '' : '行の高さは var(--leading-*)';
  if (prop === 'letter-spacing') return /^(0|normal|inherit)$|var\(--tracking-/.test(v) ? '' : '字間は var(--tracking-*)';
  if (/^border(-(top|bottom)-(left|right))?-radius$/.test(prop)) return parts(v).every(p => /^(0|50%|inherit)$|var\(/.test(p)) ? '' : '角は var(--radius-*)';
  if (/^(margin|padding)(-|$)|^(row-|column-)?gap$/.test(prop)) return parts(v).every(p => {
    const n = px(p);
    return n === null ? (!/^\d/.test(p) && !/^calc\((?!.*env\().*(\d\d|[2-9])(px|rem)/.test(p)) || /^(0|[\d.]+(em|%|vh|ch))$/.test(p) : n <= 0 || (n > 32 && n % 4 === 0);
  }) ? '' : '余白は var(--space-*)（最初の画面は var(--phi-*)。32px を超える時は 4 の倍数）';
  if (prop === 'box-shadow') return /^none$|^var\(--shadow-|^inset |^0 0 0 [\d.]+px /.test(v) ? '' : '影は var(--shadow-*)。枠の代わりの線は 0 0 0 Npx';
  if (prop === 'z-index') return /^var\(--z-/.test(v) || Math.abs(+v) <= 6 ? '' : '重なりは var(--z-*)（部品の中だけなら 6 まで）';
  if (/^transition(-duration)?$/.test(prop)) return /(^|[\s,])(\d*\.\d+|[1-9]\d*)m?s\b/.test(v) ? '動きの長さは var(--duration-*)' : '';
  if (/^(min-)?height$/.test(prop)) { const n = px(v); return n === null || n < 24 || n > 60 || n % 4 === 0 ? '' : '押す物の高さは var(--control-*)（少なくとも 4 の倍数）'; }
  if (prop === 'outline') return /^(none|0)$|var\(--focus-ring\)|currentColor|dashed/.test(v) ? '' : 'フォーカスの枠は var(--focus-ring)';
  if (prop === 'opacity' || prop.startsWith('--')) return '';
  return COLOR.test(v) ? '色は値の区画の変数' : '';
}

export function findings(source, name = 'index.html', tokens = null) {
  const standalone = name.endsWith('.css');
  const { css, line } = standalone ? { css: source, line: 1 } : sheet(source);
  let code = css;
  if (!standalone) {
    code = css.replace(/\/\* DS_OFF[\s\S]*?\/\* DS_ON \*\//g, blank);
    for (const area of ['DS_TOKENS', ...SHARED]) code = code.replace(new RegExp(`/\\* ${area}_BEGIN[\\s\\S]*?${area}_END \\*/`), blank);
  }
  const lines = css.split('\n');
  return declarations(code).flatMap(d => {
    const at = css.slice(0, d.offset).split('\n').length - 1;
    let hint = lines[at].includes('ds-ok:') ? '' : problem(d);
    if (tokens) {
      if (tokens.has(d.prop)) hint = 'DS_TOKENS の変数を再定義しない';
      else if (/\[\s*data-accent\b/i.test(d.selector)) hint = 'アクセントは system.css で指定する';
      else if (d.prop.startsWith('--') && COLOR.test(d.value)) hint = '独自の色も変数から作る';
    }
    return hint ? [`${name}:${line + at}  ${d.selector.slice(0, 70)} { ${d.prop}: ${d.value.slice(0, 70)} }  → ${hint}`] : [];
  });
}

// --- 色の明るさの差（WCAG 2.2 の計算式）。明・暗・ZEN と、設定で選べるアクセント色の全部で確かめる
const rgba = text => {
  let m = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (m) { const h = m[1].length < 5 ? [...m[1]].map(c => c + c).join('') : m[1]; return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)).concat(h.length > 6 ? parseInt(h.slice(6, 8), 16) / 255 : 1); }
  m = /^rgba?\(([^)]+)\)$/.exec(text);
  if (m) { const n = m[1].split(',').map(Number); return n.length > 3 ? n : [...n, 1]; }
  throw new Error('色を読めない: ' + text);
};
const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3])).concat(1);
const light = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

export function palettes(html) {
  const maps = {};
  for (const d of declarations(block(sheet(html).css, 'DS_TOKENS')).filter(d => d.prop.startsWith('--'))) (maps[d.selector] ??= {})[d.prop] = d.value;
  const base = maps[':root'], dark = { ...base, ...maps['[data-theme="dark"]'] };
  const accents = Object.fromEntries([...html.match(/const THEME_COLORS = \{([\s\S]*?)\};/)[1].matchAll(/(\w+): \['(#\w+)', '(#\w+)'\]/g)].map(m => [m[1], [m[2], m[3]]]));
  const [, tintDark, tintLight] = html.match(/'--primary-bg', color \+ \(dark \? '(\w+)' : '(\w+)'\)/);
  const [, hoverDark, hoverLight] = html.match(/'--primary-bg-hover', color \+ \(dark \? '(\w+)' : '(\w+)'\)/);
  const out = {};
  for (const [key, [forDark, forLight]] of Object.entries(accents)) {
    const zen = key === 'zen';
    const accent = (color, tint, hover) => key === 'green' ? {} : { '--primary-color': color, '--primary-bg': color + tint, '--primary-bg-hover': color + hover };
    out[`明・${key}`] = { ...base, ...(zen && maps['html[data-zen][data-theme="light"]']), ...accent(forLight, tintLight, hoverLight) };
    out[`暗・${key}`] = { ...dark, ...(zen && maps['html[data-zen][data-theme="dark"]']), ...accent(forDark, tintDark, hoverDark) };
  }
  return out;
}
const SURFACES = ['--bg-color', '--surface-color', '--surface-alt', '--surface-hover'];
// [前の色, 後ろの色, 必要な差]。読む文字は 4.5、選んだ項目の文字は 4、種類を示す色は 3 を下限にする
export const PAIRS = [
  ...['--text-color', '--secondary-color'].flatMap(color => SURFACES.map(surface => [color, surface, 4.5])),
  ...['--dim-color', '--primary-color'].flatMap(color => SURFACES.slice(0, 3).map(surface => [color, surface, 4.5])),
  ...['--error-color', '--warn-color', '--success-color', '--digital-color', '--music-color', '--bike-color', '--heart-color'].flatMap(color => SURFACES.slice(0, 3).map(surface => [color, surface, 3])),
  ['--text-color', '--primary-bg', 4.5], ['--primary-color', '--primary-bg', 4], ['--on-primary', '--primary-color', 4.5], ['--on-error', '--error-color', 3],
];
export function weakPairs(html) {
  const out = [];
  for (const [name, vars] of Object.entries(palettes(html))) {
    const get = key => { let v = vars[key]; for (let m; (m = /^var\((--[\w-]+)\)$/.exec(v)); ) v = vars[m[1]]; return over(rgba(v), key === '--surface-color' ? [255, 255, 255] : over(rgba(vars['--surface-color']), [255, 255, 255])); };
    for (const [front, back, need] of PAIRS) {
      const ratio = contrast(get(front), get(back));
      if (ratio < need) out.push(`${name}: ${front} と ${back} の差が ${ratio.toFixed(2)}:1（${need}:1 以上にする）`);
    }
  }
  return out;
}

// 認証画面では小さい文字も 4.5:1。実際の宣言から、透過した背景を下の面に重ねて検査する。
export function accountFindings(html, css) {
  const tokens = new Set(declarations(block(sheet(html).css, 'DS_TOKENS')).map(d => d.prop).filter(p => p.startsWith('--')));
  const out = findings(css, 'account/account.css', tokens);
  const rules = {};
  for (const d of declarations(css)) (rules[d.selector] ??= {})[d.prop] = d.value;
  const pairs = [
    ['#account-options .account-alert', '--surface-color'],
    ['#account-options .account-alert.is-error', '--surface-color'],
    ['#account-options .account-button.primary', '--surface-color'],
    ['#account-options .account-button.danger', '--surface-color'],
    ['#account-options .account-remove', '--surface-color', '--surface-hover'],
    ['#account-options button.account-item.danger strong', '--bg-color', '--surface-hover'],
    ['.account-warn strong', '--bg-color', '--surface-hover'],
    ['.account-last-badge, .account-aal', '--bg-color'],
  ];
  for (const [name, vars] of Object.entries(palettes(html))) {
    vars['--account-danger'] = rules['#site-account']?.['--account-danger'];
    const resolve = (value, depth = 0) => {
      if (depth > 8 || !value) throw new Error('配色の参照を解決できない: ' + value);
      const ref = /^var\((--[\w-]+)\)$/.exec(value);
      if (ref) return resolve(vars[ref[1]], depth + 1);
      const mix = /^color-mix\(in srgb, (var\([^)]+\)) (\d+)%, (transparent|var\([^)]+\))\)$/.exec(value);
      if (!mix) return rgba(value);
      const tint = resolve(mix[1], depth + 1);
      tint[3] = Number(mix[2]) / 100;
      return mix[3] === 'transparent' ? tint : over(tint, resolve(mix[3], depth + 1));
    };
    for (const [selector, surface, hover] of pairs) {
      const normal = rules[selector];
      if (!normal?.color) throw new Error('文字色が見つからない: ' + selector);
      for (const state of ['', ':focus-visible', ':hover:not(:disabled)']) {
        const style = { ...normal, ...rules[selector + state] };
        const base = resolve(vars[hover && state.startsWith(':hover') ? hover : surface]);
        const bg = style.background ? over(resolve(style.background), base) : base;
        const ratio = contrast(over(resolve(style.color), bg), bg);
        if (ratio < 4.5) out.push(`${name}: ${selector}${state} の差が ${ratio.toFixed(2)}:1（4.5:1 以上にする）`);
      }
    }
  }
  return out;
}

// Worker 4画面（code-page.js・passkey-page.js・app-page.js）のトークン・ルール・theme-color をトップの DS_TOKENS・THEME_COLORS と照合する
const WORKER_REQUIRED_TOKENS = [
  '--bg-color', '--surface-color', '--surface-alt', '--surface-hover', '--text-color', '--secondary-color', '--dim-color',
  '--primary-color', '--primary-bg', '--primary-bg-hover', '--on-primary', '--border-color', '--error-color', '--on-error',
  '--font-sans', '--font-mono', '--fs-xs', '--fs-sm', '--fs-md', '--fs-lg', '--fs-xl', '--fs-2xl',
  '--leading-tight', '--leading-ui', '--leading-body', '--tracking-mono',
  '--space-4', '--space-6', '--space-8', '--space-10', '--space-12', '--space-16', '--space-20', '--space-24', '--space-28',
  '--control-touch', '--radius-sm', '--radius-md', '--radius-xl', '--shadow-lg', '--phi', '--duration-fast', '--focus-ring', '--opacity-disabled',
];
export function workerFindings(html, css, { codePageSrc = '', appPageSrc = '', name = 'workers/accounts/src/code-page.js' } = {}) {
  const bySelector = {}, out = [];
  for (const d of declarations(css)) if (d.prop.startsWith('--')) (bySelector[d.selector] ??= {})[d.prop] = d.value;
  const base = bySelector[':root'] || {}, dark = { ...base, ...bySelector['[data-theme="dark"]'] };
  const zenLight = bySelector['html[data-zen][data-theme="light"]'] || {}, zenDark = bySelector['html[data-zen][data-theme="dark"]'] || {};
  const referenced = [...css.matchAll(/var\((--[\w-]+)\)/g)].map(m => m[1]);
  const required = [...new Set([...WORKER_REQUIRED_TOKENS, ...referenced, ...Object.keys(base)])];
  const expected = palettes(html);
  for (const [paletteName, vars] of Object.entries(expected)) {
    const [mode, accent] = paletteName.split('・'), isDark = mode === '暗', isZen = accent === 'zen';
    const accentRule = accent === 'green' ? {} : bySelector[`[data-theme="${isDark ? 'dark' : 'light'}"][data-accent="${accent}"]`] || {};
    const actual = { ...(isDark ? dark : base), ...(isZen ? (isDark ? zenDark : zenLight) : {}), ...accentRule };
    for (const prop of required) {
      if (actual[prop] !== vars[prop]) out.push(`${name} (${paletteName}): ${prop} が不一致（Worker=${actual[prop]} / top=${vars[prop]}）`);
    }
  }
  // トークン以外のルール本体にも生の値や違反が無いことを検査する
  const lines = css.split('\n');
  for (const d of declarations(css)) {
    if (d.prop.startsWith('--')) continue;
    const at = css.slice(0, d.offset).split('\n').length - 1;
    const hint = lines[at].includes('ds-ok:') ? '' : problem(d);
    if (hint) out.push(`${name}:${at + 1}  ${d.selector.slice(0, 70)} { ${d.prop}: ${d.value.slice(0, 70)} }  → ${hint}`);
  }
  // meta[name="theme-color"] の 4色がトップの --surface-color と一致することを検査する
  const wantQuad = [expected['暗・zen']['--surface-color'], expected['明・zen']['--surface-color'], expected['暗・green']['--surface-color'], expected['明・green']['--surface-color']];
  if (codePageSrc) {
    const quads = [...codePageSrc.matchAll(/\(\s*\w+\s*\?\s*'(#[\da-f]{6})'\s*:\s*'(#[\da-f]{6})'\s*\)\s*:\s*\(\s*\w+\s*\?\s*'(#[\da-f]{6})'\s*:\s*'(#[\da-f]{6})'\s*\)/gi)];
    if (quads.length < 3) out.push(`${name}: theme-color の4色定義が見つからない（${quads.length}件）`);
    for (const match of quads) {
      const got = match.slice(1, 5).map(v => v.toLowerCase());
      if (got.join(',') !== wantQuad.join(',')) out.push(`${name}: theme-color が不一致（Worker=${got.join(',')} / top=${wantQuad.join(',')}）`);
    }
    const defaultMeta = /const color = fixed \? themeColor\([^)]+\) : '(#[\da-f]{6})'/.exec(codePageSrc)?.[1]?.toLowerCase();
    if (defaultMeta !== wantQuad[3]) out.push(`${name}: 既定の theme-color が不一致（Worker=${defaultMeta} / top=${wantQuad[3]}）`);
  }
  if (appPageSrc) {
    const appMeta = /<meta name="theme-color" content="(#[\da-f]{6})">/.exec(appPageSrc)?.[1]?.toLowerCase();
    if (appMeta !== wantQuad[3]) out.push(`workers/accounts/src/app-page.js: theme-color が不一致（Worker=${appMeta} / top=${wantQuad[3]}）`);
  }
  return out;
}

// 見本と管理画面で共有する。厳格 CSP でもアクセントを切り替えられるよう静的なルールを出す。
export function sampleCss(html = page('index.html')) {
  const { css } = sheet(html);
  const accents = [];
  for (const [key, vars] of Object.entries(palettes(html))) {
    const [mode, name] = key.split('・');
    if (name === 'green') continue;
    const props = ['--primary-color', '--primary-bg', '--primary-bg-hover'].map(p => p + ': ' + vars[p]);
    accents.push(`[data-theme="${mode === '暗' ? 'dark' : 'light'}"][data-accent="${name}"] { ${props.join('; ')} }`);
  }
  return '/* build.sh が index.html の DS_TOKENS・DS_BASE・DS_COMPONENTS から作る。直接直さない */\n'
    + ['DS_TOKENS', 'DS_BASE', 'DS_COMPONENTS'].map(name => block(css, name).replace(/^\/\*[\s\S]*?\*\//, '')).join('\n')
      .replace('    :root {', '    [data-theme="light"], :root {') // 見本のページは、暗い画面の中にも明るい面を並べる
    + '\n:focus-visible { outline: var(--focus-ring); outline-offset: 2px }\n'
    + accents.join('\n') + '\n';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const html = page('index.html');
  if (process.argv.includes('--css')) process.stdout.write(sampleCss(html));
  else {
    const { STYLE: workerStyle } = await import('../../workers/accounts/src/code-page.js');
    const sample = 'design/index.html', found = [
      ...findings(html), ...findings(page(sample), sample), ...weakPairs(html),
      ...accountFindings(html, page('account/account.css')),
      ...workerFindings(html, workerStyle, { codePageSrc: page('workers/accounts/src/code-page.js'), appPageSrc: page('workers/accounts/src/app-page.js') }),
    ];
    if (found.length) { console.error(found.join('\n') + `\n\nデザインシステムから外れている所が ${found.length} か所ある。決まりと直し方は AGENTS.md「デザインシステム」と https://tk.st/design/`); process.exit(1); }
    console.log(`デザインシステムの検査: 合格（配色 ${Object.keys(palettes(html)).length} 通り、共通 ${PAIRS.length} 組と管理画面・Worker4画面）`);
  }
}
