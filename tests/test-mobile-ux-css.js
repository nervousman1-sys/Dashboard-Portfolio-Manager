// Desktop guard for the phone UX layer (css/mobile-ux.css) + the bottom-nav wiring in index.html.
// Rule: from 1024px up nothing changes. So every rule in css/mobile-ux.css must sit inside a
// max-width media query ≤ 1023px; the only top-level rules allowed are ones that HIDE new
// mobile-only elements (display:none), which desktop never had in the first place.
'use strict';
const fs = require('fs');
const path = require('path');
const { test, suite, assert, finishIfMain } = require('./_harness');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'css/mobile-ux.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// Minimal CSS block walker: returns [{ prelude, body, depth, media: [preludes of enclosing @media] }]
function blocks(src) {
    const out = [];
    const stack = [];
    let i = 0, start = 0;
    while (i < src.length) {
        const c = src[i];
        if (c === '{') {
            const prelude = src.slice(start, i).trim();
            stack.push({ prelude, bodyStart: i + 1 });
            start = i + 1;
        } else if (c === '}') {
            const top = stack.pop();
            if (!top) throw new Error('unbalanced } at ' + i);
            const media = stack.map(s => s.prelude).filter(p => p.startsWith('@'));
            out.push({ prelude: top.prelude, body: src.slice(top.bodyStart, i), media });
            start = i + 1;
        }
        i++;
    }
    if (stack.length) throw new Error('unbalanced { — ' + stack.length + ' open');
    return out;
}

suite('css/mobile-ux.css never reaches desktop (≥1024px)');

const all = blocks(css);
const rules = all.filter(b => !b.prelude.startsWith('@'));

test('file parses (balanced braces) and has rules', () => {
    assert.ok(rules.length > 10, 'expected rules, got ' + rules.length);
});

test('every rule is inside @media (max-width: ≤1023px) — or only hides a new mobile-only element', () => {
    const bad = [];
    for (const r of rules) {
        const ok = r.media.some(m => {
            const mm = /^@media\b[^{]*\(\s*max-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)/.exec(m);
            return mm && +mm[1] <= 1023 && !/min-width\s*:\s*(10[2-9]\d|1[1-9]\d\d|[2-9]\d{3})px/.test(m);
        });
        if (ok) continue;
        const decls = r.body.split(';').map(s => s.trim()).filter(Boolean);
        const onlyHides = decls.length === 1 && /^display\s*:\s*none(\s*!important)?$/.test(decls[0]);
        if (!onlyHides) bad.push(r.prelude.slice(0, 80));
    }
    assert.deepStrictEqual(bad, [], 'rules that could apply on desktop:\n' + bad.join('\n'));
});

test('top-level "hide" rules only target elements that are new in this layer', () => {
    const top = rules.filter(r => !r.media.length).map(r => r.prelude);
    const allowed = /^\.(mobile-add-fab|mux-[\w-]+)(\s*,\s*\.(mobile-add-fab|mux-[\w-]+))*$/;
    const bad = top.filter(p => !allowed.test(p.replace(/\s+/g, ' ')));
    assert.deepStrictEqual(bad, [], 'top-level rules must target .mobile-add-fab / .mux-* only:\n' + bad.join('\n'));
});

test('index.html loads mobile-ux.css after main.css and before the app-only app.css', () => {
    const a = html.indexOf('css/main.css'), b = html.indexOf('css/mobile-ux.css'), c = html.indexOf('css/app.css');
    assert.ok(a > 0 && b > a && c > b, `order main(${a}) < mobile-ux(${b}) < app(${c})`);
});

suite('Bottom navigation wiring (index.html)');

const nav = (html.match(/<nav class="mobile-bottom-nav"[\s\S]*?<\/nav>/) || [''])[0];
test('five buttons: דאשבורד · דוחות · מעקב · מאקרו · עוד', () => {
    const labels = [...nav.matchAll(/<span[^>]*>([^<]+)<\/span>/g)].map(m => m[1].trim());
    assert.deepStrictEqual(labels, ['דאשבורד', 'דוחות', 'מעקב', 'מאקרו', 'עוד']);
});
test('מאקרו uses navigateTo (same path as the sidebar), never toggleAlerts()', () => {
    assert.ok(/data-nav="macro"[^>]*onclick="navigateTo\('macro'\)"/.test(nav), 'macro button must call navigateTo');
    assert.ok(!/toggleAlerts/.test(nav), 'toggleAlerts must not be wired to the bottom nav');
});
test('the + (add portfolio) is outside the bar with aria-label="הוסף תיק"', () => {
    assert.ok(!/mobile-fab|openMgmtModal/.test(nav), 'no add button inside the bar');
    assert.ok(/class="mobile-add-fab"[^>]*aria-label="הוסף תיק"/.test(html), 'floating add button with aria-label');
});

finishIfMain(module);
