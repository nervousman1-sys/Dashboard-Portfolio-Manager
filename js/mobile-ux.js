// ========== MOBILE UX — phone-only layout helpers (pairs with css/mobile-ux.css) ==========
//
// HARD ISOLATION: every function here checks the 768px phone query first (the "עוד" drawer:
// 1023px, where the bottom nav opens it) and does nothing on a wider screen, so the desktop
// DOM and behaviour stay exactly as they were. When the viewport crosses the breakpoint
// (rotation, resize) the moved nodes go back to their original place and the dashboard
// re-renders for the new width.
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

    // ── One header on every screen: the screen's name on the start side, then a small
    //    Fear & Greed chip, the bell and the avatar. Pages keep hiding the header on desktop;
    //    on phones css/mobile-ux.css keeps it and hides the page's own title row instead. ──
    var TITLES = {
        dashboard: 'דאשבורד', portfolio: 'דאשבורד', reports: 'דוחות כספיים', macro: 'נתוני מאקרו',
        technical: 'ניתוח טכני', disconews: 'חדשות', riskmodel: 'ניתוח CML/SML', bulkmgr: 'ניהול תיקים חכם',
        stresstest: 'סימולטור תרחישים', correlation: 'מחשבון קורלציה', lhe: 'מנוע נזילות',
        options: 'אופציות ואסטרטגיות', agent: 'סוכן AI', tradingagent: 'סוכן מסחר AI', scanneragent: 'Scanner Agent'
    };
    function screenTitle() {
        var key = document.documentElement.getAttribute('data-nav') || 'dashboard';
        if (TITLES[key]) return TITLES[key];
        var lbl = document.querySelector('.sidebar-item[data-nav="' + key + '"] .sidebar-label');
        return (lbl && lbl.textContent.trim()) || 'Finextium';
    }
    function titleIn() {
        var header = document.querySelector('.header');
        if (!header) return;
        var t = document.getElementById('muxScreenTitle');
        if (!t) {
            t = document.createElement('h1');
            t.id = 'muxScreenTitle';
            t.className = 'mux-screen-title';
            header.insertBefore(t, header.firstChild);
        }
        var txt = screenTitle();
        if (t.textContent !== txt) t.textContent = txt;
    }
    function titleOut() {
        var t = document.getElementById('muxScreenTitle');
        if (t) t.remove();
    }

    // ── USD/ILS display-currency toggle lives in the "עוד" menu on phones (moved, not cloned:
    //    setCurrency() syncs every .currency-btn, and the handlers come along). ──
    var curHome = null;
    function currencyIn() {
        var tog = document.getElementById('currencyToggle');
        var footer = document.querySelector('.sidebar .sidebar-footer');
        if (!tog || !footer) return;
        var row = footer.querySelector('.mux-cur-row');
        if (!row) {
            row = document.createElement('div');
            row.className = 'mux-cur-row';
            row.setAttribute('role', 'group');
            row.setAttribute('aria-label', 'מטבע תצוגה');
            var lbl = document.createElement('span');
            lbl.className = 'mux-cur-lbl';
            lbl.textContent = 'מטבע תצוגה';
            row.appendChild(lbl);
            var anchor = footer.querySelector('.sidebar-profile-btn');
            footer.insertBefore(row, anchor || footer.firstChild);
        }
        if (tog.parentNode !== row) {
            if (!curHome) curHome = { parent: tog.parentNode, next: tog.nextSibling };
            row.appendChild(tog);
        }
    }
    function currencyOut() {
        var tog = document.getElementById('currencyToggle');
        if (tog && curHome && tog.parentNode !== curHome.parent) {
            curHome.parent.insertBefore(tog, curHome.next && curHome.next.parentNode === curHome.parent ? curHome.next : curHome.parent.firstChild);
        }
        var row = document.querySelector('.sidebar .mux-cur-row');
        if (row) row.remove();
    }

    // ── "עוד" drawer (≤1023px — wherever the bottom nav opens it): the pages under four
    //    headings. Items are MOVED, not cloned (handlers and the active state come along);
    //    above 1023px the original order comes back and the headings go away. ──
    var NAV_MQ = window.matchMedia ? window.matchMedia('(max-width: 1023px)') : null;
    function isDrawer() { return NAV_MQ ? NAV_MQ.matches : window.innerWidth <= 1023; }
    var NAV_GROUPS = [
        ['תיקים', ['dashboard', 'bulkmgr', 'riskmodel', 'stresstest', 'correlation', 'lhe']],
        ['מחקר', ['reports', 'technical', 'options']],
        ['שוק', ['disconews', 'macro']],
        ['AI', ['agent', 'tradingagent', 'scanneragent']]
    ];
    var navOrig = null;   // the nav's children in their desktop order
    function navIn() {
        var nav = document.querySelector('.sidebar .sidebar-nav');
        if (!nav || nav.querySelector('.mux-nav-h')) return;
        navOrig = Array.prototype.slice.call(nav.children);
        var listed = {};
        NAV_GROUPS.forEach(function (g) {
            var h = document.createElement('div');
            h.className = 'mux-nav-h';
            h.setAttribute('role', 'heading');
            h.setAttribute('aria-level', '2');
            h.textContent = g[0];
            nav.appendChild(h);
            g[1].forEach(function (k) {
                listed[k] = true;
                var it = nav.querySelector('.sidebar-item[data-nav="' + k + '"]');
                if (it) nav.appendChild(it);
            });
        });
        // A page added later but not grouped yet stays reachable at the end of the list.
        navOrig.forEach(function (el) { if (!listed[el.getAttribute('data-nav')]) nav.appendChild(el); });
    }
    function navOut() {
        var nav = document.querySelector('.sidebar .sidebar-nav');
        if (!nav) return;
        Array.prototype.slice.call(nav.querySelectorAll('.mux-nav-h')).forEach(function (h) { h.remove(); });
        if (navOrig) navOrig.forEach(function (el) { nav.appendChild(el); });
    }
    function applyDrawer() { if (isDrawer()) navIn(); else navOut(); }

    function apply() {
        if (isPhone()) { sheetIn(); titleIn(); currencyIn(); }
        else { sheetOut(); titleOut(); currencyOut(); }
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
            if (typeof _repRenderList === 'function') _repRenderList();   // reports board (no-op off the list)
            var rs = document.getElementById('repSearch');
            if (rs && typeof _repSearchPh === 'function' && typeof _repMarket !== 'undefined') rs.placeholder = _repSearchPh(_repMarket);
        } catch (e) { /* ignore */ }
    }

    function init() {
        apply();
        applyDrawer();
        if (NAV_MQ) {
            if (NAV_MQ.addEventListener) NAV_MQ.addEventListener('change', applyDrawer);
            else if (NAV_MQ.addListener) NAV_MQ.addListener(applyDrawer);
        }
        // Screen name follows navigation (sidebar.js _setActiveNav writes <html data-nav>).
        try {
            new MutationObserver(function () { if (isPhone()) titleIn(); })
                .observe(document.documentElement, { attributes: true, attributeFilter: ['data-nav'] });
        } catch (e) { /* ignore */ }
        if (MQ) {
            if (MQ.addEventListener) MQ.addEventListener('change', onChange);
            else if (MQ.addListener) MQ.addListener(onChange);
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
})();
