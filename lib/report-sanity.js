// ========== Report sanity — shared guards for financial-report numbers ==========
//
// One small, dependency-free module used by BOTH sides of the reports feature so they can
// never disagree:
//   • node  — agent-scanner/reports-agent.js, lib/reports-data.js, js/reports-engine.js (require)
//   • browser — js/reports-engine.js + js/reports-view.js (window.ReportSanity, loaded via
//     <script src="lib/report-sanity.js"> BEFORE reports-engine.js)
//
// What it guards:
//   1. Period matching by DATE, not by array position (a missing quarter used to shift every
//      "same quarter last year" comparison by one).
//   2. % changes that are not meaningful: |change| > 300%, or the base and current value have
//      different signs (a loss turning into a profit) → "לא בר השוואה" instead of a number.
//   3. Outliers in a reported series (e.g. one RPO value 10× its neighbours) → flagged as
//      suspect and kept out of % changes.
//   4. The report-date header: which quarter the numbers belong to, when it was published, and
//      whether a NEWER report already exists (so a Q3 release date is never stamped on Q2 data).
//
// Everything here is pure (no I/O) and covered by tests/ (node tests/run-all.js).

(function (root) {
    'use strict';

    const DAY_MS = 864e5;
    const isNum = (v) => typeof v === 'number' && isFinite(v);

    // 'YYYY-MM-DD…' → UTC midnight epoch ms (NaN when unparseable). Time-of-day is ignored so a
    // filing timestamp and a period-end date compare by calendar day.
    function toTime(d) {
        if (!d) return NaN;
        const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
        return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
    }
    // Days from a → b (positive when b is later).
    function daysBetween(a, b) {
        const ta = toTime(a), tb = toTime(b);
        return (isNaN(ta) || isNaN(tb)) ? NaN : Math.round((tb - ta) / DAY_MS);
    }

    // ── 1. Date-based period matching ─────────────────────────────────────────────
    // Index of the point whose date lies `targetDays` (± tolDays) BEFORE refDate; the closest one
    // wins. -1 when none qualifies. `dateKey` defaults to 'date' (RPO points use 'date' too).
    function findIndexDaysBefore(points, refDate, targetDays, tolDays, dateKey) {
        const key = dateKey || 'date';
        let best = -1, bestErr = Infinity;
        if (!Array.isArray(points)) return -1;
        for (let i = 0; i < points.length; i++) {
            const p = points[i];
            if (!p || !p[key]) continue;
            const d = daysBetween(p[key], refDate);
            if (!isFinite(d) || d <= 0) continue;
            const err = Math.abs(d - targetDays);
            if (err <= tolDays && err < bestErr) { best = i; bestErr = err; }
        }
        return best;
    }
    // Same quarter one year earlier: 365 ± 20 days (covers 52/53-week fiscal calendars and
    // sources that stamp the same quarter a few days apart, e.g. 2026-06-28 vs 2026-06-30).
    const YOY_DAYS = 365, YOY_TOL = 20;
    // Previous quarter: 91 ± 25 days (13-week quarters are 84–98 days apart).
    const QOQ_DAYS = 91, QOQ_TOL = 25;
    function findYoyIndex(points, refDate, dateKey) { return findIndexDaysBefore(points, refDate, YOY_DAYS, YOY_TOL, dateKey); }
    function findQoqIndex(points, refDate, dateKey) { return findIndexDaysBefore(points, refDate, QOQ_DAYS, QOQ_TOL, dateKey); }
    function findYoyPoint(points, refDate, dateKey) { const i = findYoyIndex(points, refDate, dateKey); return i >= 0 ? points[i] : null; }
    function findQoqPoint(points, refDate, dateKey) { const i = findQoqIndex(points, refDate, dateKey); return i >= 0 ? points[i] : null; }

    // ── 2. % change guard ─────────────────────────────────────────────────────────
    const MAX_ABS_CHANGE = 3;          // 300%
    const NC_LABEL = 'לא בר השוואה';   // shown instead of a misleading %
    // → { value, comparable, reason, raw }
    //   reason: null | 'missing' | 'zero_base' | 'sign_flip' | 'too_large'
    function pctChange(curr, base) {
        if (!isNum(curr) || !isNum(base)) return { value: null, comparable: false, reason: 'missing', raw: null };
        if (base === 0) return { value: null, comparable: false, reason: 'zero_base', raw: null };
        // A value crossing zero (loss → profit, positive → negative) has no meaningful % change.
        // curr === 0 against a positive base is a clean −100%, so it stays comparable.
        if (curr !== 0 && (curr < 0) !== (base < 0)) return { value: null, comparable: false, reason: 'sign_flip', raw: (curr - base) / Math.abs(base) };
        const raw = (curr - base) / Math.abs(base);
        if (Math.abs(raw) > MAX_ABS_CHANGE) return { value: null, comparable: false, reason: 'too_large', raw };
        return { value: raw, comparable: true, reason: null, raw };
    }
    // Hebrew tooltip for a non-comparable change (used as the title= of the "לא בר השוואה" chip).
    function ncTooltip(reason, raw) {
        switch (reason) {
            case 'sign_flip': return 'הערך עבר בין חיובי לשלילי (למשל מהפסד לרווח) — שינוי באחוזים אינו בעל משמעות';
            case 'too_large': return `שינוי חריג${isNum(raw) ? ` (${raw > 0 ? '+' : ''}${(raw * 100).toFixed(0)}%)` : ''} — מעל 300%, בסיס ההשוואה קטן מכדי שהאחוז יהיה בעל משמעות`;
            case 'zero_base': return 'בסיס ההשוואה הוא אפס';
            case 'suspect': return 'ערך חריג בדיווח — ייתכן שינוי הגדרה';
            default: return '';
        }
    }

    // ── 3. Outliers in a reported series ──────────────────────────────────────────
    // points: [{ date, val }] (any order). Returns a NEW array sorted oldest→newest where each
    // point carries `suspect: true|false`. A point is suspect when it is > 3× or < ⅓ of the
    // MEDIAN of its neighbours: the 2·span points nearest in time (2 each side; at the ends of the
    // series the window extends to the other side). Needs ≥ 3 neighbours, so a single spike can
    // never drag the median far enough to flag the normal point next to it.
    function median(arr) {
        const a = arr.filter(isNum).sort((x, y) => x - y);
        if (!a.length) return null;
        const m = Math.floor(a.length / 2);
        return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
    }
    function markOutliers(points, opts) {
        const ratio = (opts && opts.ratio) || 3;
        const span = (opts && opts.span) || 2;
        const pts = (Array.isArray(points) ? points : []).filter(p => p && p.date && isNum(p.val))
            .map(p => ({ ...p })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
        for (let i = 0; i < pts.length; i++) {
            const idx = [];
            for (let k = 0; k < pts.length; k++) if (k !== i) idx.push(k);
            idx.sort((a, b) => (Math.abs(a - i) - Math.abs(b - i)) || (a - b));
            const nb = idx.slice(0, 2 * span).map(k => pts[k].val);
            const med = nb.length >= 3 ? median(nb) : null;
            let suspect = false;
            if (med != null && med > 0) {
                const v = pts[i].val;
                suspect = v <= 0 || v > ratio * med || v < med / ratio;
            }
            pts[i].suspect = suspect;
            pts[i].neighbourMedian = med;
        }
        return pts;
    }

    // RPO (or any stock-type series): latest value, QoQ + YoY bases matched BY DATE, outlier
    // flags, and guarded % changes. A suspect point never feeds a % change.
    //   → { latest, prev, yoy, qoq: change|null, yoyChange: change|null, history }
    //   where change = pctChange(...) result, or { value:null, comparable:false, reason:'suspect' }.
    function analyzeSeries(points) {
        const hist = markOutliers(points);
        if (!hist.length) return null;
        const latest = hist[hist.length - 1];
        const older = hist.slice(0, -1);
        const prev = findQoqPoint(older, latest.date);
        const yoy = findYoyPoint(older, latest.date);
        const change = (base) => {
            if (!base) return null;
            if (latest.suspect || base.suspect) return { value: null, comparable: false, reason: 'suspect', raw: null };
            return pctChange(latest.val, base.val);
        };
        return { latest, prev, yoy, qoq: change(prev), yoyChange: change(yoy), history: hist };
    }

    // ── 4. Report-date header ─────────────────────────────────────────────────────
    // A release date belongs to the quarter it reports only if it falls within ~100 days AFTER
    // that quarter's end (10-Qs are due in 40–45 days, 10-Ks in 60–90). Later than that, the
    // release is for a NEWER quarter than the numbers on screen.
    const SAME_QUARTER_MAX_DAYS = 100;
    // → 'unknown' (missing date) | 'before' (release predates the quarter end — an older report)
    //   | 'same' (release of THIS quarter) | 'behind' (a newer report exists; data is behind)
    function releaseStatus(asOf, releaseDate) {
        if (!asOf || !releaseDate) return 'unknown';
        const d = daysBetween(asOf, releaseDate);
        if (!isFinite(d)) return 'unknown';
        if (d < 0) return 'before';
        return d <= SAME_QUARTER_MAX_DAYS ? 'same' : 'behind';
    }
    // Calendar quarter a fiscal period belongs to, by the MIDPOINT of the quarter (end − 45 days):
    // NVDA's quarter ending 2026-10-25 (Aug–Oct) is calendar Q3 2026, a quarter ending 2026-01-25
    // is Q4 2025, TER's 2026-09-27 is Q3 2026. Labelling by the end month alone called Oct-25 "Q4".
    function calendarQuarter(dateStr) {
        const t = toTime(dateStr);
        if (isNaN(t)) return null;
        const mid = new Date(t - 45 * DAY_MS);
        const q = Math.floor(mid.getUTCMonth() / 3) + 1;
        const year = mid.getUTCFullYear();
        return { q, year, label: `Q${q} ${year}` };
    }
    // 'YYYY-MM-DD' → 'DD.MM.YYYY'
    function heDate(iso) {
        const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
        return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
    }
    // Header facts for a report whose latest quarter ended `asOf`.
    //   candidates: release dates from different sources, most authoritative first — e.g.
    //   [Yahoo earnings-feed reportedDate (the press release), the report blob's filing date].
    // → { quarterLabel, quarterEnd, published|null, behindDate|null,
    //     quarterText, publishedText|null, behindText|null }
    function headerFacts(asOf, candidates) {
        const cq = calendarQuarter(asOf);
        let published = null, behindDate = null;
        for (const c of (candidates || [])) {
            const st = releaseStatus(asOf, c);
            if (st === 'same' && !published) published = String(c).slice(0, 10);
            else if (st === 'behind' && (!behindDate || String(c).slice(0, 10) > behindDate)) behindDate = String(c).slice(0, 10);
        }
        return {
            quarterLabel: cq ? cq.label : null,
            quarterEnd: asOf ? String(asOf).slice(0, 10) : null,
            published,
            behindDate,
            quarterText: cq ? `רבעון אחרון: ${cq.label} (הסתיים ${heDate(asOf)})` : null,
            publishedText: published ? `פורסם: ${heDate(published)}` : null,
            behindText: behindDate ? `הנתונים מעודכנים לרבעון שהסתיים ב-${heDate(asOf)}; דוח חדש יותר פורסם ב-${heDate(behindDate)}` : null,
        };
    }

    const API = {
        DAY_MS, MAX_ABS_CHANGE, NC_LABEL, SAME_QUARTER_MAX_DAYS, YOY_DAYS, YOY_TOL, QOQ_DAYS, QOQ_TOL,
        toTime, daysBetween,
        findIndexDaysBefore, findYoyIndex, findQoqIndex, findYoyPoint, findQoqPoint,
        pctChange, ncTooltip,
        median, markOutliers, analyzeSeries,
        releaseStatus, calendarQuarter, heDate, headerFacts,
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = API;
    if (typeof root !== 'undefined' && root) root.ReportSanity = API;
})(typeof window !== 'undefined' ? window : globalThis);
