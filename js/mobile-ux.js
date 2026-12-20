// ========== MOBILE UX — phone-only layout helpers (pairs with css/mobile-ux.css) ==========
//
// HARD ISOLATION: every function here checks the 768px phone query first and does nothing
// on a wider screen, so the desktop DOM and behaviour stay exactly as they were. When the
// viewport crosses the breakpoint (rotation, resize) the moved nodes go back to their
// original place and the dashboard re-renders for the new width.
(function () {
    'use strict';
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    var MQ = window.matchMedia ? window.matchMedia('(max-width: 768px)') : null;
    function isPhone() { return MQ ? MQ.matches : window.innerWidth <= 768; }

    // ── Dashboard filters: one row (search + filter button). The filter button opens the
    //    existing "סינונים נוספים" window, shown on phones as a bottom sheet; the
    //    "תשואה מותאמת מט"ח" switch moves into that sheet. The nodes are MOVED, not cloned,
    //    so their inline handlers and checked state keep working. ──
    var fxHome = null;   // where the FX switch lives on desktop (to put it back)
    function sheetIn() {
        var sheet = document.getElementById('additionalFiltersInline');
        var fx = document.querySelector('.fx-toggle-wrap');
        if (!sheet || !fx) return;
        if (!sheet.querySelector('.mux-sheet-x')) {
            var x = document.createElement('button');
            x.type = 'button';
            x.className = 'mux-sheet-x';
            x.setAttribute('aria-label', 'סגור');
            x.textContent = '✕';
            x.addEventListener('click', function (e) {
                e.stopPropagation();
                if (typeof toggleInlineFilters === 'function') toggleInlineFilters(false);
            });
            sheet.insertBefore(x, sheet.firstChild);
        }
        if (fx.parentNode !== sheet) {
            if (!fxHome) fxHome = { parent: fx.parentNode, next: fx.nextSibling };
            sheet.insertBefore(fx, sheet.querySelector('.mux-sheet-x').nextSibling);
        }
    }
    function sheetOut() {
        var sheet = document.getElementById('additionalFiltersInline');
        if (sheet) {
            var x = sheet.querySelector('.mux-sheet-x');
            if (x) x.remove();
        }
        var fx = document.querySelector('.fx-toggle-wrap');
        if (fx && fxHome && fx.parentNode !== fxHome.parent) {
            fxHome.parent.insertBefore(fx, fxHome.next && fxHome.next.parentNode === fxHome.parent ? fxHome.next : null);
        }
    }

    function apply() {
        if (isPhone()) sheetIn(); else sheetOut();
    }

    // Crossing the breakpoint: put things back / move them in, and re-render the dashboard
    // pieces whose phone layout is built in JS (summary row, collapsible list cards).
    function onChange() {
        apply();
        try {
            if (typeof toggleInlineFilters === 'function') toggleInlineFilters(false);
            if (typeof clients !== 'undefined' && clients && clients.length) {
                if (typeof renderSummaryBar === 'function') renderSummaryBar();
                if (typeof renderClientCards === 'function') renderClientCards();
            }
        } catch (e) { /* ignore */ }
    }

    function init() {
        apply();
        if (MQ) {
            if (MQ.addEventListener) MQ.addEventListener('change', onChange);
            else if (MQ.addListener) MQ.addListener(onChange);
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
})();
