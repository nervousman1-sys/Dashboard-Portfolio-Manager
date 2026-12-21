// RTL number helpers in js/render.js (_bidiNum / _bidiName / _bidiProse). They wrap values in
// <span class="num"> so a sign / currency / trailing period renders on the correct side on phones.
// The helpers are extracted from the browser file and evaluated here (no DOM needed).
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test, suite, assert, finishIfMain } = require('./_harness');

const src = fs.readFileSync(path.join(__dirname, '../js/render.js'), 'utf8');
const start = src.indexOf('const _HEB_RE');
const end = src.indexOf('if (typeof window !== \'undefined\') { window._bidiNum');
if (start < 0 || end < 0) throw new Error('bidi helpers not found in js/render.js');
const ctx = {};
vm.runInNewContext(src.slice(start, end) + '\nthis._bidiNum=_bidiNum;this._bidiName=_bidiName;this._bidiProse=_bidiProse;', ctx);
const { _bidiNum, _bidiName, _bidiProse } = ctx;
const N = (s) => `<span class="num">${s}</span>`;

suite('_bidiNum / _bidiName');
test('wraps a value, leaves empty / null alone', () => {
    assert.strictEqual(_bidiNum('+2.19%'), N('+2.19%'));
    assert.strictEqual(_bidiNum(''), '');
    assert.strictEqual(_bidiNum(null), null);
});
test('English names are wrapped, Hebrew names stay in the RTL flow', () => {
    assert.strictEqual(_bidiName('Apple Inc.'), N('Apple Inc.'));
    assert.strictEqual(_bidiName('Teva Pharmac…'), N('Teva Pharmac…'));
    assert.strictEqual(_bidiName('בזק'), 'בזק');
    assert.strictEqual(_bidiName('מזומן (USD)'), 'מזומן (USD)');
});

suite('_bidiProse — values inside Hebrew sentences');
test('signed percent / thousands / currency values are wrapped', () => {
    assert.strictEqual(_bidiProse('תוספת משרות -6K — שוק'), `תוספת משרות ${N('-6K')} — שוק`);
    assert.strictEqual(_bidiProse('נורמלית (+0.71%) — ציפיות'), `נורמלית (${N('+0.71%')}) — ציפיות`);
    assert.strictEqual(_bidiProse('השקעה ברכוש קבוע $-2.24B, ופחת'), `השקעה ברכוש קבוע ${N('$-2.24B')}, ופחת`);
    assert.strictEqual(_bidiProse('תזרים −$4.26B.'), `תזרים ${N('−$4.26B')}.`);
});
test('Hebrew prefix hyphen ("ב-19%", "ה-ECB"), dates and plain numbers are left alone', () => {
    for (const s of ['ירד ב-19.0% מול אשתקד', 'החלטת ה-ECB', 'נכון ל-18.12.2026', 'אבטלה 4.3% ויציבה', 'טווח 10-20 ימים']) {
        assert.strictEqual(_bidiProse(s), s, s);
    }
});
test('tags and attribute values are never touched', () => {
    const html = '<b title="-5% +3%">אינפלציה:</b> <span class="x" data-v="+1">עלתה</span> ל-3%';
    assert.strictEqual(_bidiProse(html), html);
    assert.strictEqual(_bidiProse('<p>שינוי +1.5% היום</p>'), `<p>שינוי ${N('+1.5%')} היום</p>`);
});

finishIfMain(module);
