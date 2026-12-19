// ══ AI Agent hub — "סוכן AI" (#agentPage) + the portfolio window's "תובנות" tab ══
// Everything a user's OWN AI agent (Claude / Claude Duet custom connector, Claude Code, any MCP or REST
// client) writes into the account lands in public.agent_items through the agent-api edge function
// (supabase/functions/agent-api). This file is the user's side of that:
//   • Inbox    — agent items (position insights, stock ideas, options strategies, market updates) with a
//                clear "AI Agent" provenance mark; approve / dismiss / pin / delete, filters, realtime.
//   • Connect  — how to add Finextium to Claude (Duet uses the account's connectors), personal keys
//                (create · show once · rotate · revoke · permissions) and the live OAuth connections.
//   • Portfolio "תובנות" tab — insights on that portfolio's holdings + the user's own notes ("אני").
// Agents never trade: nothing here places orders or edits holdings. Every query runs under RLS as the
// signed-in user; keys are generated and hashed inside Postgres and shown exactly once.

const AG_ORIGIN = 'https://www.finextium.com';
const AG_MCP_URL = AG_ORIGIN + '/api/agent/mcp';
const AG_REST_URL = AG_ORIGIN + '/api/agent/v1';
const AG_DOCS_URL = '/docs/agent-api.md';
const AG_KINDS = {
    position_insight: { he: 'תובנות', one: 'תובנה על פוזיציה' },
    stock_idea: { he: 'רעיונות למניות', one: 'רעיון למניה' },
    options_strategy: { he: 'אסטרטגיות אופציות', one: 'אסטרטגיית אופציות' },
    news: { he: 'עדכוני שוק', one: 'עדכון שוק' },
};
const AG_SCOPES = {
    read: { he: 'קריאה', d: 'תיקים, אחזקות, סיכון ומאקרו' },
    write: { he: 'תובנות והמלצות', d: 'תובנות, רעיונות ואסטרטגיות' },
    news: { he: 'חדשות', d: 'התראות ופיד העדכונים' },
};
const AG_STANCE = { add: ['הגדלה', 'up'], hold: ['החזקה', 'flat'], trim: ['צמצום', 'warn'], exit: ['יציאה', 'down'], watch: ['מעקב', 'info'] };
const AG_CATEGORY = { macro: 'מאקרו', company: 'חברה', sector: 'סקטור', market: 'שוק', policy: 'מדיניות', earnings: 'דוחות' };
const AG_STATUS = [['open', 'פתוחים'], ['new', 'חדשים'], ['approved', 'אושרו'], ['pinned', 'נעוצים'], ['dismissed', 'נדחו'], ['all', 'הכול']];

let _agTab = 'inbox';
const _agRows = new Map();          // id → row (shared by the inbox and the portfolio tab)
let _agLoadedAt = 0;
let _agFilter = { kind: 'all', status: 'open', source: 'all', q: '' };
let _agChannel = null;
let _agTokens = null;               // agent_token_list() rows
let _agQuotes = {};                 // SYM → quote (stock-idea tracking)
let _agQuotesAt = 0;
let _agSummary = { unseen: 0, newCount: 0, maxId: 0, insights: new Map() };
let _agPfClient = null;             // portfolio whose "תובנות" tab is mounted
let _agDelArm = 0;                  // two-step delete: id armed for confirmation

const _agEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const _AG_LRM = '‎';
function _agSafeUrl(u) { try { const x = new URL(String(u)); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch (e) { return null; } }
function _agHost(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
function _agToast(m, t) { if (typeof showToast === 'function') showToast(m, t || 'info'); }
function _agMoney(v, dec = 2) {
    if (v === 'unlimited') return 'ללא הגבלה';
    if (v == null || v === '' || !isFinite(+v)) return '—';
    const n = +v;
    return _AG_LRM + (n < 0 ? '−' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + _AG_LRM;
}
function _agPct(v) { if (v == null || !isFinite(v)) return '—'; const r = Math.round(v * 10) / 10; return _AG_LRM + (r > 0 ? '+' : r < 0 ? '−' : '') + Math.abs(r).toFixed(1) + '%' + _AG_LRM; }
function _agDay(iso) { const d = new Date(iso); return isFinite(d) ? d.toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' }) : ''; }
function _agStamp(iso) { const d = new Date(iso); return isFinite(d) ? d.toLocaleString('he-IL', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''; }
function _agAgo(iso) {
    const t = new Date(iso).getTime();
    if (!isFinite(t)) return '';
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return 'הרגע';
    const m = Math.floor(s / 60); if (m < 60) return m === 1 ? 'לפני דקה' : `לפני ${m} דק׳`;
    const h = Math.floor(m / 60); if (h < 24) return h === 1 ? 'לפני שעה' : `לפני ${h} שעות`;
    const d = Math.floor(h / 24); if (d < 30) return d === 1 ? 'אתמול' : `לפני ${d} ימים`;
    return _agDay(iso);
}
const _agNormSym = (s) => String(s || '').toUpperCase().replace(/\.TA$/, '');
const _agClientName = (pid) => { try { const c = (typeof clients !== 'undefined' ? clients : []).find(x => x.id === pid); return c ? c.name : ''; } catch (e) { return ''; } };
async function _agReady() {
    if (typeof ensureSupabaseReady !== 'function' || !(await ensureSupabaseReady()) || typeof supabaseClient === 'undefined' || !supabaseClient) return null;
    try { const { data } = await supabaseClient.auth.getSession(); return data && data.session ? data.session : null; } catch (e) { return null; }
}

// ═════ Summary: bell dot, sidebar count, per-holding insight index (one light query, every 10 min) ═════
let _agUid = null;
const _agSeenKey = () => 'fx_ag_seen_' + (_agUid || 'anon');
async function agRefreshSummary() {
    const s = await _agReady();
    if (!s) return;
    _agUid = s.user.id;
    try {
        const { data, error } = await supabaseClient.from('agent_items')
            .select('id,kind,author,status,symbol,portfolio_id').neq('status', 'dismissed').order('id', { ascending: false }).limit(500);
        if (error || !data) return;
        _agApplySummary(data);
    } catch (e) { /* summary is best-effort */ }
}
function _agApplySummary(rows) {
    const seen = +(localStorage.getItem(_agSeenKey()) || 0);
    let maxId = 0, unseen = 0, newCount = 0;
    const ins = new Map();
    for (const r of rows) {
        if (r.status === 'dismissed') continue;
        if (r.author === 'agent') {
            if (r.id > maxId) maxId = r.id;
            if (r.status === 'new') { newCount++; if (r.id > seen) unseen++; }
        }
        if (r.kind === 'position_insight' && r.symbol) {
            const k = _agNormSym(r.symbol);
            if (!ins.has(k)) ins.set(k, []);
            ins.get(k).push(r.portfolio_id || null);
        }
    }
    _agSummary = { unseen, newCount, maxId, insights: ins };
    window._agUnseen = unseen;
    if (typeof _saRefreshBell === 'function') _saRefreshBell();
    const b = document.getElementById('agNavBadge');
    if (b) { b.textContent = newCount > 99 ? '99+' : String(newCount); b.hidden = !newCount; }
}
function _agSummaryFromRows() { _agApplySummary([..._agRows.values()]); }
function agMarkSeen() {
    if (!_agSummary.maxId) return;
    try { localStorage.setItem(_agSeenKey(), String(_agSummary.maxId)); } catch (e) { /* ignore */ }
    _agSummary.unseen = 0; window._agUnseen = 0;
    if (typeof _saRefreshBell === 'function') _saRefreshBell();
}
// Small "AI · n" chip on a holdings row that has insights (js/modals.js _buildHoldingsTable).
function agHoldingChip(clientId, ticker) {
    const list = _agSummary.insights.get(_agNormSym(ticker));
    if (!list) return '';
    const n = list.filter(pid => pid == null || pid === clientId).length;
    if (!n) return '';
    return `<span class="ag-hold-chip" role="button" tabindex="0" onclick="event.stopPropagation(); switchModalTab('insights')" title="${n === 1 ? 'תובנה אחת' : n + ' תובנות'} על הנכס — לחץ לצפייה">AI · ${n}</span>`;
}
function _agReset() {
    _agUnsubscribe();
    _agRows.clear(); _agLoadedAt = 0; _agTokens = null; _agQuotes = {}; _agQuotesAt = 0; _agUid = null;
    _agSummary = { unseen: 0, newCount: 0, maxId: 0, insights: new Map() };
    window._agUnseen = 0;
    const b = document.getElementById('agNavBadge'); if (b) b.hidden = true;
}

// ═════ Page open / close (mirrors the other routed pages) ═════
function openAgentPage() {
    const page = document.getElementById('agentPage');
    if (!page) return;
    const header = document.querySelector('.header'); if (header) header.style.display = 'none';
    const heroFold = document.querySelector('.hero-above-fold');
    if (heroFold) Array.from(heroFold.children).forEach(el => { if (el.id !== 'agentPage') el.style.display = 'none'; });
    const grid = document.getElementById('clientsGrid'); if (grid) grid.style.display = 'none';
    const psh = document.querySelector('.portfolio-section-header'); if (psh) psh.style.display = 'none';
    page.classList.add('active');
    if (typeof _setActiveNav === 'function') _setActiveNav('agent');
    const q = new URLSearchParams(location.search);
    if (q.get('view') === 'agent') _agTab = q.get('tab') === 'connect' ? 'connect' : 'inbox';
    if (typeof updateURLState === 'function') updateURLState(_agUrlParams());
    _agRenderShell();
    _agRenderTab();
    _agSubscribe();
    _agLoadTokens().then(_agPaintStatus);
    window.scrollTo(0, 0);
}
function closeAgentPage() {
    const page = document.getElementById('agentPage');
    if (!page) return;
    _agUnsubscribe();
    page.classList.remove('active');
    page.innerHTML = '';
    const header = document.querySelector('.header'); if (header) header.style.display = '';
    const heroFold = document.querySelector('.hero-above-fold'); if (heroFold) Array.from(heroFold.children).forEach(el => { el.style.display = ''; });
    const grid = document.getElementById('clientsGrid'); if (grid) grid.style.display = '';
    const psh = document.querySelector('.portfolio-section-header'); if (psh) psh.style.display = '';
    if (typeof clearURLState === 'function') clearURLState();
    if (typeof _setActiveNav === 'function') _setActiveNav('dashboard');
}
function _agUrlParams() { return { view: 'agent', tab: _agTab === 'connect' ? 'connect' : null }; }
// Router hook (init.js syncViewToURL): Back/Forward between the inbox and the connect tab.
function _agSyncToURL() {
    const t = new URLSearchParams(location.search).get('tab') === 'connect' ? 'connect' : 'inbox';
    if (t !== _agTab) agSetTab(t);
}
function agSetTab(t) {
    _agTab = t === 'connect' ? 'connect' : 'inbox';
    document.querySelectorAll('#agentPage .ag-tabs .tech-mkt-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === _agTab));
    if (typeof updateURLState === 'function') updateURLState(_agUrlParams());
    _agRenderTab();
}
const _agBody = () => document.getElementById('agBody');

function _agRenderShell() {
    const page = document.getElementById('agentPage');
    const tab = (t, label) => `<button class="tech-mkt-btn ${_agTab === t ? 'active' : ''}" data-tab="${t}" onclick="agSetTab('${t}')">${label}</button>`;
    page.innerHTML = `
    <div dir="rtl" class="ag-page">
        <div class="macro-page-header"><h1 class="macro-main-title">סוכן AI</h1></div>
        <div class="macro-content">
            <p class="ag-lead">כאן מגיע כל מה שהסוכן האישי שלך כותב על החשבון: תובנות על פוזיציות, רעיונות למניות, אסטרטגיות אופציות ועדכוני שוק. הסוכן לא מבצע שום פעולה בתיק. אתה מחליט מה לאשר, לנעוץ או למחוק.</p>
            <div class="ag-status" id="agStatus"><span class="ag-muted">בודק חיבורים…</span></div>
            <div class="tech-mkt ag-tabs">${tab('inbox', 'תיבת הסוכן')}${tab('connect', 'חיבור הסוכן')}</div>
            <div id="agBody"></div>
        </div>
    </div>`;
}
function _agRenderTab() {
    if (!_agBody()) return;
    if (_agTab === 'connect') _agRenderConnect(); else _agRenderInbox();
}

// Connection strip: is an agent connected, when it last acted, how much is waiting.
function _agPaintStatus() {
    const el = document.getElementById('agStatus');
    if (!el) return;
    const now = new Date();
    const live = (_agTokens || []).filter(t => !t.revoked_at && (t.kind === 'oauth'
        ? (!t.refresh_expires_at || new Date(t.refresh_expires_at) > now)
        : (!t.expires_at || new Date(t.expires_at) > now)));
    const last = live.map(t => t.last_used_at).filter(Boolean).sort().pop();
    const fresh = _agSummary.newCount;
    if (!_agTokens) { el.innerHTML = '<span class="ag-muted">לא ניתן לבדוק חיבורים כרגע.</span>'; return; }
    if (!live.length) {
        el.innerHTML = `<span class="ag-st-dot off"></span><span class="ag-st-main">אין סוכן מחובר</span><button class="ag-link" onclick="agSetTab('connect')">חיבור Claude או Claude Duet</button>`;
        return;
    }
    const names = [...new Set(live.map(t => t.client_name || t.name))].slice(0, 3).map(n => `<bdi>${_agEsc(n)}</bdi>`).join(', ');
    el.innerHTML = `<span class="ag-st-dot"></span><span class="ag-st-main">${live.length === 1 ? 'סוכן אחד מחובר' : live.length + ' חיבורים פעילים'}</span>
        <span class="ag-st-item">${names}</span>
        <span class="ag-st-item">${last ? 'פעילות אחרונה ' + _agAgo(last) : 'עוד לא פעל'}</span>
        ${fresh ? `<span class="ag-st-item ag-st-new">${fresh === 1 ? 'פריט חדש אחד' : fresh + ' פריטים חדשים'}</span>` : ''}
        <span class="ag-live" title="עדכונים בזמן אמת"><i></i>LIVE</span>`;
}

// ═════ Data ═════
async function _agLoadItems(force) {
    if (!force && _agLoadedAt && Date.now() - _agLoadedAt < 60000) return true;
    const s = await _agReady();
    if (!s) return false;
    _agUid = s.user.id;
    const { data, error } = await supabaseClient.from('agent_items').select('*').order('created_at', { ascending: false }).limit(400);
    if (error || !data) return false;
    _agRows.clear();
    data.forEach(r => _agRows.set(r.id, r));
    _agLoadedAt = Date.now();
    _agSummaryFromRows();
    return true;
}
async function _agLoadTokens() {
    const s = await _agReady();
    if (!s) { _agTokens = null; return; }
    try {
        const { data, error } = await supabaseClient.rpc('agent_token_list');
        _agTokens = error ? null : (data || []);
    } catch (e) { _agTokens = null; }
}
async function _agLoadQuotes() {
    if (Date.now() - _agQuotesAt < 5 * 60 * 1000) return;
    const syms = [...new Set([..._agRows.values()].filter(r => r.kind === 'stock_idea' && r.symbol && /^[A-Z][A-Z0-9.\-]{0,11}$/.test(r.symbol)).map(r => r.symbol))].slice(0, 60);
    if (!syms.length) return;
    _agQuotesAt = Date.now();
    for (let i = 0; i < syms.length; i += 30) {
        try {
            const r = await fetch('/api/quote?symbols=' + encodeURIComponent(syms.slice(i, i + 30).join(',')));
            if (r.ok) Object.assign(_agQuotes, await r.json());
        } catch (e) { /* tracking is best-effort */ }
    }
}

// Realtime: new agent items appear without a refresh while the page is open.
async function _agSubscribe() {
    _agUnsubscribe();
    const s = await _agReady();
    if (!s || !document.getElementById('agentPage')?.classList.contains('active')) return;
    try {
        _agChannel = supabaseClient.channel('agent-items-' + Date.now())
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'agent_items', filter: `user_id=eq.${s.user.id}` },
                (p) => { if (p && p.new) _agOnInsert(p.new); })
            .subscribe((st) => { const d = document.querySelector('#agentPage .ag-live'); if (d) d.classList.toggle('off', st !== 'SUBSCRIBED'); });
    } catch (e) { _agChannel = null; }
}
function _agUnsubscribe() {
    if (_agChannel) { try { supabaseClient.removeChannel(_agChannel); } catch (e) { /* ignore */ } _agChannel = null; }
}
function _agOnInsert(row) {
    if (!row || _agRows.has(row.id)) return;
    row._fresh = true;
    _agRows.set(row.id, row);
    _agSummaryFromRows();
    _agPaintStatus();
    if (_agTab === 'inbox' && _agBody()) { _agPaintInbox(); agMarkSeen(); }
    if (row.author === 'agent') _agToast(`הסוכן הוסיף ${AG_KINDS[row.kind] ? AG_KINDS[row.kind].one : 'פריט'}: ${String(row.title).slice(0, 70)}`, 'info');
}

// ═════ Inbox ═════
async function _agRenderInbox() {
    const body = _agBody();
    body.innerHTML = `<div class="ag-loading"><span class="ag-spin"></span>טוען את תיבת הסוכן…</div>`;
    const ok = await _agLoadItems(false);
    if (!_agBody() || _agTab !== 'inbox') return;
    if (!ok) {
        _agBody().innerHTML = `<div class="ag-empty">לא ניתן לטעון את תיבת הסוכן כרגע. בדוק את החיבור ונסה שוב. <button class="ag-link" onclick="_agLoadedAt=0;_agRenderInbox()">נסה שוב</button></div>`;
        return;
    }
    _agBody().innerHTML = `
        <div class="ag-filters">
            <div class="ag-kinds" id="agKinds" role="group" aria-label="סוג פריט"></div>
            <div class="ag-filter-row">
                <label class="ag-field"><span>מצב</span><select id="agStatusSel" onchange="agFilter('status', this.value)">${AG_STATUS.map(([k, l]) => `<option value="${k}" ${_agFilter.status === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
                <label class="ag-field"><span>מקור</span><select onchange="agFilter('source', this.value)">
                    <option value="all" ${_agFilter.source === 'all' ? 'selected' : ''}>הכול</option>
                    <option value="agent" ${_agFilter.source === 'agent' ? 'selected' : ''}>הסוכן</option>
                    <option value="user" ${_agFilter.source === 'user' ? 'selected' : ''}>ההערות שלי</option></select></label>
                <label class="ag-field ag-field-grow"><span>חיפוש</span><input type="search" id="agSearch" value="${_agEsc(_agFilter.q)}" placeholder="סימול או מילה, לדוגמה NVDA" oninput="agFilter('q', this.value)"></label>
            </div>
        </div>
        <div class="ag-list" id="agList"></div>`;
    _agPaintInbox();
    agMarkSeen();
    _agLoadQuotes().then(() => { if (_agTab === 'inbox') _agPaintQuotes(); });
}
function agFilter(k, v) {
    _agFilter[k] = v;
    _agPaintInbox();
}
function _agMatches(r, kindOverride) {
    const f = _agFilter;
    const kind = kindOverride === undefined ? f.kind : kindOverride;
    if (kind !== 'all' && r.kind !== kind) return false;
    if (f.source !== 'all' && r.author !== f.source) return false;
    if (f.status === 'open' && r.status === 'dismissed') return false;
    if (f.status === 'new' && r.status !== 'new') return false;
    if (f.status === 'approved' && r.status !== 'approved') return false;
    if (f.status === 'dismissed' && r.status !== 'dismissed') return false;
    if (f.status === 'pinned' && !r.pinned) return false;
    const q = f.q.trim().toLowerCase();
    if (q) {
        const hay = [r.symbol, r.title, r.body, r.agent_name, (r.data && r.data.strategy_name)].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
    }
    return true;
}
function _agSorted(rows) {
    return rows.sort((a, b) => (b.pinned - a.pinned) || (new Date(b.created_at) - new Date(a.created_at)));
}
function _agPaintInbox() {
    const list = document.getElementById('agList'), kinds = document.getElementById('agKinds');
    if (!list) return;
    const all = [..._agRows.values()];
    if (kinds) {
        const chip = (k, label) => {
            const n = all.filter(r => _agMatches(r, k)).length;
            return `<button class="ag-kind-chip ${_agFilter.kind === k ? 'active' : ''}" aria-pressed="${_agFilter.kind === k}" onclick="agFilter('kind','${k}')">${label}<span>${n}</span></button>`;
        };
        kinds.innerHTML = chip('all', 'הכול') + Object.entries(AG_KINDS).map(([k, v]) => chip(k, v.he)).join('');
    }
    const rows = _agSorted(all.filter(r => _agMatches(r)));
    if (!rows.length) {
        const none = !all.length;
        list.innerHTML = none
            ? `<div class="ag-empty ag-empty-first"><b>התיבה ריקה.</b> אחרי שתחבר את הסוכן, כל תובנה, רעיון או עדכון שהוא כותב יופיעו כאן לאישורך.
                <div><button class="oh-btn" onclick="agSetTab('connect')">חיבור הסוכן</button></div></div>`
            : `<div class="ag-empty">אין פריטים שמתאימים לסינון. <button class="ag-link" onclick="_agFilter={kind:'all',status:'all',source:'all',q:''};_agRenderInbox()">הצג הכול</button></div>`;
        return;
    }
    list.innerHTML = rows.map(r => _agCard(r)).join('');
    _agPaintQuotes();
    rows.forEach(r => { delete r._fresh; });
}

// One card. All agent text is escaped; links are http(s) only and open with noopener.
function _agCard(r, compact) {
    const d = r.data || {};
    const isAgent = r.author === 'agent';
    const kind = AG_KINDS[r.kind] || { one: 'פריט' };
    const prov = isAgent
        ? `<span class="ag-prov"><svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9z"/><path fill="currentColor" d="M19 14l.9 2.6 2.6.9-2.6.9L19 21l-.9-2.6-2.6-.9 2.6-.9z"/></svg>AI Agent</span>${r.agent_name ? `<bdi class="ag-agent-name">${_agEsc(r.agent_name)}</bdi>` : ''}`
        : `<span class="ag-prov ag-prov-me">אני</span>`;
    const status = r.status === 'approved' ? '<span class="ag-stat ag-stat-ok">אושר</span>'
        : r.status === 'dismissed' ? '<span class="ag-stat ag-stat-off">נדחה</span>'
            : isAgent ? '<span class="ag-stat ag-stat-new">חדש</span>' : '';
    const pin = r.pinned ? '<span class="ag-pinned" title="נעוץ"><svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M15 3l6 6-3 1-4 4 1 5-2 2-4-4-5 5-1-1 5-5-4-4 2-2 5 1 4-4z"/></svg></span>' : '';
    const pf = r.portfolio_id ? _agClientName(r.portfolio_id) : '';
    const long = (r.body || '').length > 420;
    const id = Number(r.id);
    let extra = '';
    if (r.kind === 'position_insight') extra = _agInsightBlock(r, d);
    else if (r.kind === 'stock_idea') extra = _agIdeaBlock(r, d);
    else if (r.kind === 'options_strategy') extra = _agOptionsBlock(r, d);
    else if (r.kind === 'news') extra = _agNewsBlock(r, d);
    const sources = Array.isArray(d.sources) && d.sources.length ? `<div class="ag-sources"><span>מקורות:</span>${d.sources.slice(0, 10).map(s => {
        const u = _agSafeUrl(s && s.url);
        const t = _agEsc((s && s.title) || _agHost(u) || 'מקור');
        return u ? `<a href="${_agEsc(u)}" target="_blank" rel="noopener noreferrer nofollow" dir="auto">${t}</a>` : `<span dir="auto">${t}</span>`;
    }).join('')}</div>` : '';
    const delArmed = _agDelArm === id;
    const acts = [];
    if (isAgent && r.status !== 'approved') acts.push(`<button class="ag-act ag-act-ok" onclick="agItemAct(${id},'approve')">אישור</button>`);
    if (isAgent && r.status === 'approved') acts.push(`<button class="ag-act" onclick="agItemAct(${id},'restore')">ביטול האישור</button>`);
    if (isAgent && r.status !== 'dismissed') acts.push(`<button class="ag-act" onclick="agItemAct(${id},'dismiss')">דחייה</button>`);
    else if (r.status === 'dismissed') acts.push(`<button class="ag-act" onclick="agItemAct(${id},'restore')">החזרה לתיבה</button>`);
    acts.push(`<button class="ag-act" onclick="agItemAct(${id},'pin')" aria-pressed="${!!r.pinned}">${r.pinned ? 'ביטול נעיצה' : 'נעיצה'}</button>`);
    acts.push(`<button class="ag-act ag-act-del ${delArmed ? 'armed' : ''}" onclick="agItemAct(${id},'delete')">${delArmed ? 'למחוק? לחץ שוב' : 'מחיקה'}</button>`);
    const tools = [];
    if (r.kind === 'options_strategy' && r.symbol && Array.isArray(d.legs) && d.legs.length) tools.push(`<button class="oh-btn ag-tool" onclick="agOpenInBuilder(${id})">פתח בבונה האסטרטגיות</button>`);
    if ((r.kind === 'stock_idea' || r.kind === 'position_insight') && r.symbol && typeof openReportForTicker === 'function' && !compact) tools.push(`<button class="oh-btn oh-btn-ghost ag-tool" onclick="agOpenReport(${id})">דוח כספי ${_agEsc(r.symbol)}</button>`);
    const newsUrl = r.kind === 'news' ? _agSafeUrl(r.url) : null;
    if (newsUrl) tools.push(`<a class="oh-btn oh-btn-ghost ag-tool" href="${_agEsc(newsUrl)}" target="_blank" rel="noopener noreferrer nofollow">לכתבה המלאה ב-${_agEsc((d.source || _agHost(newsUrl)).slice(0, 40))}</a>`);
    return `<article class="ag-item ${isAgent ? 'ag-agent' : 'ag-mine'} ag-s-${_agEsc(r.status)} ${r._fresh ? 'ag-fresh' : ''} ${compact ? 'ag-compact' : ''}" id="agi-${id}">
        <header class="ag-head">
            ${prov}
            <span class="ag-kind">${kind.one}</span>
            ${r.symbol ? `<bdi class="ag-sym">${_agEsc(r.symbol)}</bdi>` : ''}
            ${pf && !compact ? `<span class="ag-pf-name">תיק <bdi>${_agEsc(pf)}</bdi></span>` : ''}
            <span class="ag-head-end">${pin}${status}<time datetime="${_agEsc(r.created_at)}" title="${_agEsc(_agStamp(r.created_at))}">${_agAgo(r.created_at)}</time></span>
        </header>
        <h3 class="ag-title" dir="auto">${_agEsc(r.title)}</h3>
        ${r.body ? `<div class="ag-text ${long ? 'ag-clamp' : ''}" dir="auto" id="agt-${id}">${_agEsc(r.body)}</div>${long ? `<button class="ag-link ag-more" onclick="agToggleMore(${id}, this)">הצג הכול</button>` : ''}` : ''}
        ${extra}
        ${sources}
        <footer class="ag-foot">
            ${tools.length ? `<div class="ag-tools">${tools.join('')}</div>` : ''}
            <div class="ag-acts">${acts.join('')}</div>
        </footer>
    </article>`;
}
function agToggleMore(id, btn) {
    const t = document.getElementById('agt-' + Number(id));
    if (!t) return;
    const open = t.classList.toggle('ag-open');
    btn.textContent = open ? 'הצג פחות' : 'הצג הכול';
}
function _agFact(label, value, cls) { return value == null || value === '' ? '' : `<span class="ag-fact ${cls || ''}"><span>${label}</span><b>${value}</b></span>`; }

function _agInsightBlock(r, d) {
    const st = AG_STANCE[d.stance];
    const facts = [
        st ? `<span class="ag-stance ag-tone-${st[1]}">${st[0]}</span>` : '',
        _agFact('ביטחון', d.confidence != null ? `${_AG_LRM}${Math.round(d.confidence)}%${_AG_LRM}` : null),
        _agFact('אופק', d.horizon ? `<bdi>${_agEsc(d.horizon)}</bdi>` : null),
    ].join('');
    return facts.trim() ? `<div class="ag-facts">${facts}</div>` : '';
}
function _agIdeaBlock(r, d) {
    const dir = d.direction === 'short' ? '<span class="ag-stance ag-tone-down">שורט</span>' : '<span class="ag-stance ag-tone-up">לונג</span>';
    const p0 = +d.price_at_submission;
    const facts = [
        dir,
        _agFact('אופק', d.horizon ? `<bdi>${_agEsc(d.horizon)}</bdi>` : null),
        _agFact('שכנוע', d.conviction != null ? `${_AG_LRM}${Math.round(d.conviction)}%${_AG_LRM}` : null),
        _agFact('מחיר בהגשה', p0 > 0 ? _agMoney(p0) : null),
        p0 > 0 ? `<span class="ag-fact ag-track" data-agq="${_agEsc(r.symbol)}" data-p0="${p0}" data-dir="${d.direction === 'short' ? -1 : 1}" data-tp="${+d.target_price || ''}"><span>מאז ההגשה</span><b>…</b></span>` : '',
        _agFact('יעד', +d.target_price > 0 ? _agMoney(+d.target_price) : null),
        _agFact('אזור כניסה', d.entry_zone ? `<bdi>${_agEsc(d.entry_zone)}</bdi>` : null),
    ].join('');
    const list = (title, arr, cls) => Array.isArray(arr) && arr.length ? `<div class="ag-list-block ${cls}"><b>${title}</b><ul>${arr.slice(0, 10).map(x => `<li dir="auto">${_agEsc(x)}</li>`).join('')}</ul></div>` : '';
    return `<div class="ag-facts">${facts}</div><div class="ag-two">${list('סיכונים מרכזיים', d.key_risks, 'ag-risks')}${list('קטליזטורים', d.catalysts, 'ag-cats')}</div>`;
}
// Live price vs. the price when the idea was submitted (direction-aware: a falling stock is a win for a short).
function _agPaintQuotes() {
    document.querySelectorAll('.ag-track[data-agq]').forEach(el => {
        const q = _agQuotes[el.dataset.agq];
        const p0 = +el.dataset.p0, dir = +el.dataset.dir || 1;
        const b = el.querySelector('b');
        if (!q || !(q.price > 0) || !(p0 > 0)) { if (b && Date.now() - _agQuotesAt > 15000) b.textContent = '—'; return; }
        const chg = (q.price / p0 - 1) * 100;
        const good = chg * dir;
        b.innerHTML = `${_agMoney(q.price)} <em class="${good > 0.05 ? 'ag-up' : good < -0.05 ? 'ag-down' : ''}">${_agPct(chg)}</em>`;
    });
}
function _agOptionsBlock(r, d) {
    const tplName = (typeof OH_STRATS !== 'undefined' && d.platform_template && OH_STRATS[d.platform_template]) ? OH_STRATS[d.platform_template].he : null;
    const c = d.computed || null;
    const legs = Array.isArray(d.legs) ? d.legs : [];
    const legRows = legs.slice(0, 6).map(l => {
        const side = l.side === 'sell' ? '<span class="ag-down">מכירה</span>' : '<span class="ag-up">קנייה</span>';
        const type = l.type === 'stock' ? 'מניה' : l.type === 'call' ? 'Call' : 'Put';
        return `<tr><td>${side}</td><td>${type}</td><td>${l.type === 'stock' ? '—' : _agEsc(l.strike)}</td><td>${l.type === 'stock' ? '—' : _agEsc(_agDay(l.expiry))}</td><td>${_agEsc(l.quantity)}</td><td>${_agMoney(l.premium)}</td><td>${l.verified ? '<span class="ag-up" title="נמצא בשרשרת החיה">✓</span>' : '<span class="ag-muted" title="לא אומת">?</span>'}</td></tr>`;
    }).join('');
    const facts = [
        _agFact('אסטרטגיה', `<bdi>${_agEsc(d.strategy_name || '')}</bdi>${tplName ? ` <small>(${_agEsc(tplName)})</small>` : ''}`),
        _agFact('פקיעה', d.expiry ? _agEsc(_agDay(d.expiry)) : null),
        _agFact('מחיר הנכס בהגשה', +d.underlying_price > 0 ? _agMoney(+d.underlying_price) : null),
        _agFact('תפיסת שוק', d.market_view ? `<bdi>${_agEsc(d.market_view)}</bdi>` : null),
        _agFact('אופק', d.horizon ? `<bdi>${_agEsc(d.horizon)}</bdi>` : null),
    ].join('');
    const metrics = c ? `<div class="ag-metrics">
        <div><span>${c.premium_type === 'credit' ? 'זיכוי נטו' : 'עלות נטו'}</span><b>${_agMoney(c.net_premium)}</b></div>
        <div><span>רווח מקסימלי</span><b class="ag-up">${_agMoney(c.max_profit)}</b></div>
        <div><span>הפסד מקסימלי</span><b class="ag-down">${_agMoney(c.max_loss)}</b></div>
        <div><span>נקודות איזון</span><b>${(c.breakevens || []).length ? c.breakevens.map(b => _agMoney(b)).join(' / ') : '—'}</b></div>
    </div>` : '';
    const st = d.agent_stated;
    const diff = (a, b) => a != null && b != null && b !== 'unlimited' && isFinite(+b) && Math.abs(+a - +b) > Math.max(1, Math.abs(+b) * 0.05);
    const stated = c && st && (diff(st.max_profit, c.max_profit) || diff(st.max_loss, c.max_loss))
        ? `<div class="ag-warn">הסוכן העריך ${[st.max_profit != null ? 'רווח מקסימלי של ' + _agMoney(st.max_profit) : '', st.max_loss != null ? 'הפסד מקסימלי של ' + _agMoney(st.max_loss) : ''].filter(Boolean).join(' ו')}, אבל החישוב של הפלטפורמה לפי המחירים בשרשרת שונה (למעלה). הסתמך על החישוב.</div>` : '';
    const verify = d.chain_verified
        ? '<div class="ag-ok-line">✓ כל הרגליים אומתו מול שרשרת האופציות החיה בזמן ההגשה. P/L מחושב לפקיעה, למכפיל 100.</div>'
        : `<div class="ag-warn">${_agEsc(d.chain_note || 'האסטרטגיה לא אומתה מול השרשרת. בדוק בבונה לפני כל החלטה.')}</div>`;
    return `<div class="ag-facts">${facts}</div>
        ${legRows ? `<div class="ag-legs-wrap"><table class="ag-legs"><thead><tr><th>פעולה</th><th>סוג</th><th>מימוש</th><th>פקיעה</th><th>כמות</th><th>פרמיה</th><th>אומת</th></tr></thead><tbody>${legRows}</tbody></table></div>` : ''}
        ${metrics}${verify}${stated}`;
}
function _agNewsBlock(r, d) {
    const rel = Math.max(0, Math.min(100, +r.relevance || 0));
    const tick = Array.isArray(d.tickers) ? d.tickers.slice(0, 10) : [];
    const held = new Set();
    try { (typeof clients !== 'undefined' ? clients : []).forEach(c => (c.holdings || []).forEach(h => h.ticker && held.add(_agNormSym(h.ticker)))); } catch (e) { /* ignore */ }
    return `<div class="ag-facts">
            ${_agFact('מקור', d.source ? `<bdi>${_agEsc(d.source)}</bdi>` : null)}
            ${_agFact('פורסם', d.published_at ? _agEsc(_agDay(d.published_at)) : null)}
            ${_agFact('תחום', AG_CATEGORY[d.category] || null)}
            <span class="ag-fact ag-rel-fact"><span>רלוונטיות לתיק</span><span class="ag-rel" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${rel}"><i style="width:${rel}%"></i></span><b>${rel}</b></span>
            ${r.related_held ? '<span class="ag-stance ag-tone-info">קשור לאחזקות שלך</span>' : ''}
        </div>
        ${tick.length ? `<div class="ag-tickers">${tick.map(t => `<bdi class="ag-tk ${held.has(_agNormSym(t)) ? 'held' : ''}">${_agEsc(t)}</bdi>`).join('')}</div>` : ''}`;
}

// ═════ Actions (RLS: the owner may only change status / pinned, or delete) ═════
async function agItemAct(id, act) {
    id = Number(id);
    const it = _agRows.get(id);
    if (!it) return;
    if (act === 'delete' && _agDelArm !== id) {
        _agDelArm = id;
        _agRepaint();
        setTimeout(() => { if (_agDelArm === id) { _agDelArm = 0; _agRepaint(); } }, 4000);
        return;
    }
    if (!(await _agReady())) { _agToast('אין כרגע חיבור לשרת. נסה שוב בעוד רגע.', 'error'); return; }
    try {
        if (act === 'delete') {
            _agDelArm = 0;
            const { error } = await supabaseClient.from('agent_items').delete().eq('id', id);
            if (error) throw error;
            _agRows.delete(id);
            _agToast('הפריט נמחק', 'success');
        } else {
            const patch = act === 'approve' ? { status: 'approved' } : act === 'dismiss' ? { status: 'dismissed' } : act === 'restore' ? { status: 'new' } : act === 'pin' ? { pinned: !it.pinned } : null;
            if (!patch) return;
            patch.updated_at = new Date().toISOString();
            const { error } = await supabaseClient.from('agent_items').update(patch).eq('id', id);
            if (error) throw error;
            Object.assign(it, patch);
            _agToast(act === 'approve' ? 'הפריט אושר' : act === 'dismiss' ? 'הפריט נדחה' : act === 'restore' ? 'הפריט הוחזר לתיבה' : it.pinned ? 'הפריט ננעץ' : 'הנעיצה בוטלה', 'success');
        }
    } catch (e) {
        _agToast('הפעולה לא נשמרה. נסה שוב.', 'error');
        return;
    }
    _agSummaryFromRows();
    _agPaintStatus();
    _agRepaint();
}
function _agRepaint() {
    if (document.getElementById('agList')) _agPaintInbox();
    if (_agPfClient != null && document.getElementById('agPfList')) _agPaintPf();
}
function agOpenInBuilder(id) {
    const it = _agRows.get(Number(id));
    if (!it || it.kind !== 'options_strategy') return;
    if (typeof ohLoadAgentStrategy !== 'function') { _agToast('מודול האופציות עדיין נטען. נסה שוב בעוד רגע.', 'error'); return; }
    const d = it.data || {};
    ohLoadAgentStrategy({ symbol: it.symbol, expiry: d.expiry, legs: d.legs || [], template: d.platform_template || null });
}
function agOpenReport(id) {
    const it = _agRows.get(Number(id));
    if (!it || !it.symbol || typeof openReportForTicker !== 'function') return;
    if (typeof closeModal === 'function' && document.getElementById('modalOverlay')?.classList.contains('active')) closeModal();
    openReportForTicker(it.symbol);
}

// ═════ Connect ═════
function _agCopyBox(id, value, label) {
    return `<div class="ag-copy"><code id="${id}" dir="ltr">${_agEsc(value)}</code><button class="oh-btn" onclick="agCopy('${id}', this)" aria-label="העתקת ${_agEsc(label)}">העתקה</button></div>`;
}
async function agCopy(id, btn) {
    const el = document.getElementById(id);
    if (!el) return;
    const text = el.textContent;
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
        try { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); ok = document.execCommand('copy'); s.removeAllRanges(); } catch (e2) { ok = false; }
    }
    if (btn) { const t = btn.textContent; btn.textContent = ok ? 'הועתק ✓' : 'סמן והעתק ידנית'; setTimeout(() => { btn.textContent = t; }, 1800); }
}
async function _agRenderConnect() {
    const body = _agBody();
    body.innerHTML = `
        <section class="ag-card ag-claude">
            <h2>חיבור Claude ו-Claude Duet</h2>
            <p class="ag-p">Claude Duet עובד עם המחברים (Connectors) של חשבון Claude שלך. מוסיפים את Finextium פעם אחת, והוא זמין ב-Duet, באפליקציית Claude לטלפון ולמחשב ובאתר claude.ai.</p>
            <ol class="ag-steps">
                <li>ב-Claude פותחים <b dir="ltr">Settings → Connectors</b> ולוחצים <b dir="ltr">Add custom connector</b>.</li>
                <li>שם: <b>Finextium</b>. כתובת השרת:${_agCopyBox('agMcpUrl', AG_MCP_URL, 'כתובת השרת')}</li>
                <li>לוחצים <b dir="ltr">Add</b> ואז <b dir="ltr">Connect</b>. נפתח מסך אישור של Finextium: מתחברים, בוחרים הרשאות ומאשרים.</li>
                <li>ב-Duet או בצ׳אט אפשר לבקש, למשל: <q>תעבור על התיקים שלי ב-Finextium ותכתוב תובנות על הפוזיציות החלשות</q>.</li>
            </ol>
            <p class="ag-note">בחשבון Team או Enterprise, מנהל הארגון צריך קודם לאפשר מחברים מותאמים. החיבור מופיע למטה ברשימת החיבורים, ואפשר לנתק אותו בכל רגע.</p>
        </section>
        <section class="ag-card">
            <h2>מפתח אישי</h2>
            <p class="ag-p">ל-Claude Code, ל-Claude Desktop דרך קובץ הגדרות, לסקריפטים ולכל לקוח MCP או REST. המפתח מוצג פעם אחת בלבד.</p>
            <div class="ag-form">
                <label class="ag-field ag-field-grow"><span>שם המפתח</span><input id="agKeyName" maxlength="60" placeholder="לדוגמה: Claude Code במחשב הבית"></label>
                <label class="ag-field"><span>תוקף</span><select id="agKeyExp"><option value="30">30 יום</option><option value="90" selected>90 יום</option><option value="180">חצי שנה</option><option value="365">שנה</option><option value="">ללא תפוגה</option></select></label>
            </div>
            <div class="ag-scope-pick" role="group" aria-label="הרשאות">${Object.entries(AG_SCOPES).map(([k, v]) => `<label class="ag-scope"><input type="checkbox" value="${k}" checked><span><b>${v.he}</b><small>${v.d}</small></span></label>`).join('')}</div>
            <button class="oh-btn ag-create" id="agCreateBtn" onclick="agCreateKey()">יצירת מפתח</button>
        </section>
        <section class="ag-card">
            <h2>חיבורים ומפתחות</h2>
            <div id="agTokens"><div class="ag-loading"><span class="ag-spin"></span>טוען…</div></div>
        </section>
        <section class="ag-card ag-can">
            <div><h2>מה הסוכן יכול לעשות</h2><ul class="ag-yes">
                <li>לקרוא את התיקים, האחזקות, החשיפה הסקטוריאלית, מדדי הסיכון ומצב המאקרו (כולל FedWatch)</li>
                <li>לקרוא שרשראות אופציות חיות ואת תיק האופציות שלך (נייר)</li>
                <li>לכתוב תובנות על פוזיציות, רעיונות למניות ואסטרטגיות אופציות</li>
                <li>לפרסם עדכוני שוק לפיד, עם מקור, תאריך וציון רלוונטיות</li></ul></div>
            <div><h2>מה הסוכן לא יכול לעשות</h2><ul class="ag-no">
                <li>לבצע עסקאות או לשלוח פקודות לברוקר (כולל IBKR)</li>
                <li>להוסיף, למחוק או לשנות אחזקות, מזומן או עסקאות</li>
                <li>לראות חשבונות של משתמשים אחרים</li>
                <li>לאשר בעצמו את מה שכתב. כל פריט מחכה להחלטה שלך</li></ul></div>
        </section>
        <section class="ag-card ag-dev">
            <h2>למפתחים</h2>
            <p class="ag-p">שרת MCP (Streamable HTTP) ו-REST עם אותן יכולות. אימות: OAuth 2.1 עם PKCE, או מפתח אישי בכותרת <code dir="ltr">Authorization: Bearer</code>.</p>
            <div class="ag-dev-grid"><span>MCP</span>${_agCopyBox('agDevMcp', AG_MCP_URL, 'כתובת MCP')}<span>REST</span>${_agCopyBox('agDevRest', AG_REST_URL, 'כתובת REST')}</div>
            <a class="ag-link" href="${AG_DOCS_URL}" target="_blank" rel="noopener">התיעוד המלא: נתיבים, כלים ודוגמאות</a>
        </section>`;
    await _agLoadTokens();
    _agPaintTokens();
    _agPaintStatus();
}
function _agPaintTokens() {
    const box = document.getElementById('agTokens');
    if (!box) return;
    if (_agTokens == null) { box.innerHTML = `<div class="ag-empty">לא ניתן לטעון את החיבורים כרגע. <button class="ag-link" onclick="_agRenderConnect()">נסה שוב</button></div>`; return; }
    if (!_agTokens.length) { box.innerHTML = '<div class="ag-empty">עוד אין חיבורים. חבר את Claude למעלה או צור מפתח אישי.</div>'; return; }
    const isDead = (t) => !!t.revoked_at || (t.kind === 'personal' && t.expires_at && new Date(t.expires_at) < new Date());
    const live = _agTokens.filter(t => !isDead(t)), gone = _agTokens.filter(isDead);
    const rows = (list) => list.map(t => {
        const dead = !!t.revoked_at;
        const expired = !dead && t.kind === 'personal' && t.expires_at && new Date(t.expires_at) < new Date();
        const id = _agEsc(t.id);
        const kind = t.kind === 'oauth' ? `<span class="ag-tok-kind oauth">OAuth</span>` : `<span class="ag-tok-kind">מפתח אישי</span>`;
        const scopes = (t.scopes || []).map(s => `<span class="ag-scope-chip">${AG_SCOPES[s] ? AG_SCOPES[s].he : _agEsc(s)}</span>`).join('');
        const life = dead ? `נותק ${_agAgo(t.revoked_at)}` : expired ? 'פג תוקף' : t.kind === 'oauth'
            ? (t.refresh_expires_at ? `מתחדש אוטומטית עד ${_agDay(t.refresh_expires_at)}` : 'מתחדש אוטומטית')
            : (t.expires_at ? `בתוקף עד ${_agDay(t.expires_at)}` : 'ללא תפוגה');
        return `<div class="ag-tok ${dead || expired ? 'dead' : ''}" id="agtok-${id}">
            <div class="ag-tok-main">
                <div class="ag-tok-name"><bdi>${_agEsc(t.client_name && t.kind === 'oauth' ? t.client_name : t.name)}</bdi>${kind}${t.kind === 'personal' && t.token_prefix ? `<code dir="ltr">${_agEsc(t.token_prefix)}…</code>` : ''}</div>
                <div class="ag-tok-meta">${scopes}<span>נוצר ${_agDay(t.created_at)}</span><span>${t.last_used_at ? 'בשימוש ' + _agAgo(t.last_used_at) : 'עוד לא בשימוש'}</span><span>${life}</span></div>
                <div class="ag-tok-edit" id="agtoke-${id}" hidden></div>
            </div>
            ${dead ? '' : `<div class="ag-tok-acts">
                <button class="ag-act" onclick="agEditScopes('${id}')">הרשאות</button>
                ${t.kind === 'personal' ? `<button class="ag-act" onclick="agRotateKey('${id}')">החלפת מפתח</button>` : ''}
                <button class="ag-act ag-act-del" onclick="agRevokeKey('${id}', this)">ניתוק</button>
            </div>`}
        </div>`;
    }).join('');
    box.innerHTML = (live.length ? `<div class="ag-tok-list">${rows(live)}</div>` : '<div class="ag-empty">אין חיבורים פעילים. חבר את Claude למעלה או צור מפתח אישי.</div>')
        + (gone.length ? `<details class="ag-gone"><summary>${gone.length === 1 ? 'חיבור אחד שנותק או פג תוקפו' : gone.length + ' חיבורים שנותקו או פג תוקפם'} (30 הימים האחרונים)</summary><div class="ag-tok-list">${rows(gone)}</div></details>` : '');
}
function _agRpcMsg(e) {
    const m = String((e && e.message) || '');
    if (/too_many_tokens/.test(m)) return 'הגעת למקסימום של 10 מפתחות פעילים. נתק מפתח ישן קודם.';
    if (/invalid_name/.test(m)) return 'תן למפתח שם (עד 60 תווים).';
    if (/invalid_scopes/.test(m)) return 'בחר לפחות הרשאה אחת.';
    if (/not_authenticated|JWT/i.test(m)) return 'פג תוקף ההתחברות. רענן את הדף.';
    return 'הפעולה לא הושלמה. נסה שוב.';
}
async function agCreateKey() {
    const name = (document.getElementById('agKeyName')?.value || '').trim() || 'מפתח אישי';
    const exp = document.getElementById('agKeyExp')?.value;
    const scopes = [...document.querySelectorAll('#agentPage .ag-scope-pick input:checked')].map(i => i.value);
    if (!scopes.length) { _agToast('בחר לפחות הרשאה אחת.', 'error'); return; }
    if (!(await _agReady())) { _agToast('אין כרגע חיבור לשרת. נסה שוב בעוד רגע.', 'error'); return; }
    const btn = document.getElementById('agCreateBtn'); if (btn) btn.disabled = true;
    try {
        const { data, error } = await supabaseClient.rpc('agent_token_create', { p_name: name.slice(0, 60), p_scopes: scopes, p_expires_days: exp ? +exp : null });
        if (error || !data || !data.token) throw error || new Error('no token');
        const n = document.getElementById('agKeyName'); if (n) n.value = '';
        _agReveal(data.token, name, false);
        await _agLoadTokens(); _agPaintTokens(); _agPaintStatus();
    } catch (e) { _agToast(_agRpcMsg(e), 'error'); }
    finally { if (btn) btn.disabled = false; }
}
async function agRotateKey(id) {
    if (!(await _agReady())) { _agToast('אין כרגע חיבור לשרת.', 'error'); return; }
    const t = (_agTokens || []).find(x => x.id === id);
    try {
        const { data, error } = await supabaseClient.rpc('agent_token_rotate', { p_id: id });
        if (error || !data || !data.token) throw error || new Error('no token');
        _agReveal(data.token, t ? t.name : 'מפתח אישי', true);
        await _agLoadTokens(); _agPaintTokens();
    } catch (e) { _agToast(_agRpcMsg(e), 'error'); }
}
let _agRevokeArm = '';
async function agRevokeKey(id, btn) {
    if (_agRevokeArm !== id) {
        _agRevokeArm = id;
        if (btn) { btn.textContent = 'לנתק? לחץ שוב'; btn.classList.add('armed'); }
        setTimeout(() => { if (_agRevokeArm === id) { _agRevokeArm = ''; if (btn && btn.isConnected) { btn.textContent = 'ניתוק'; btn.classList.remove('armed'); } } }, 4000);
        return;
    }
    _agRevokeArm = '';
    if (!(await _agReady())) { _agToast('אין כרגע חיבור לשרת.', 'error'); return; }
    try {
        const { error } = await supabaseClient.rpc('agent_token_revoke', { p_id: id });
        if (error) throw error;
        _agToast('החיבור נותק. הסוכן כבר לא יכול לגשת לחשבון.', 'success');
        await _agLoadTokens(); _agPaintTokens(); _agPaintStatus();
    } catch (e) { _agToast(_agRpcMsg(e), 'error'); }
}
function agEditScopes(id) {
    const box = document.getElementById('agtoke-' + id);
    const t = (_agTokens || []).find(x => x.id === id);
    if (!box || !t) return;
    if (!box.hidden) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = `<div class="ag-scope-pick">${Object.entries(AG_SCOPES).map(([k, v]) => `<label class="ag-scope"><input type="checkbox" value="${k}" ${(t.scopes || []).includes(k) ? 'checked' : ''}><span><b>${v.he}</b><small>${v.d}</small></span></label>`).join('')}</div>
        <div class="ag-tok-edit-acts"><button class="oh-btn" onclick="agSaveScopes('${_agEsc(id)}')">שמירת הרשאות</button><button class="oh-btn oh-btn-ghost" onclick="agEditScopes('${_agEsc(id)}')">ביטול</button></div>`;
}
async function agSaveScopes(id) {
    const box = document.getElementById('agtoke-' + id);
    if (!box) return;
    const scopes = [...box.querySelectorAll('input:checked')].map(i => i.value);
    if (!scopes.length) { _agToast('בחר לפחות הרשאה אחת. כדי לנתק לגמרי, השתמש ב"ניתוק".', 'error'); return; }
    if (!(await _agReady())) { _agToast('אין כרגע חיבור לשרת.', 'error'); return; }
    try {
        const { error } = await supabaseClient.rpc('agent_token_set_scopes', { p_id: id, p_scopes: scopes });
        if (error) throw error;
        _agToast('ההרשאות עודכנו. השינוי חל מהבקשה הבאה של הסוכן.', 'success');
        await _agLoadTokens(); _agPaintTokens();
    } catch (e) { _agToast(_agRpcMsg(e), 'error'); }
}

// Show-once panel with the new key and ready-made configs for the common clients.
let _agRevealTab = 'code';
function _agReveal(token, name, rotated) {
    let ov = document.getElementById('agRevealOverlay');
    if (!ov) { ov = document.createElement('div'); ov.id = 'agRevealOverlay'; ov.className = 'wl-overlay ag-reveal-ov'; document.body.appendChild(ov); }
    const auth = 'Bearer ' + token;
    const cfg = {
        code: { label: 'Claude Code', hint: 'הרץ בטרמינל:', text: `claude mcp add --transport http finextium ${AG_MCP_URL} --header "Authorization: ${auth}"` },
        desktop: { label: 'Claude Desktop', hint: 'הוסף לקובץ claude_desktop_config.json (נדרש Node.js). דרך פשוטה יותר: Settings → Connectors → Add custom connector עם הכתובת בלבד, והתחברות ב-OAuth.', text: JSON.stringify({ mcpServers: { finextium: { command: 'npx', args: ['-y', 'mcp-remote', AG_MCP_URL, '--header', 'Authorization:${FINEXTIUM_AUTH}'], env: { FINEXTIUM_AUTH: auth } } } }, null, 2) },
        json: { label: 'MCP (JSON)', hint: 'לכל לקוח שתומך ב-MCP מרוחק עם כותרות:', text: JSON.stringify({ mcpServers: { finextium: { type: 'http', url: AG_MCP_URL, headers: { Authorization: auth } } } }, null, 2) },
        curl: { label: 'REST', hint: 'בדיקה מהירה:', text: `curl -H "Authorization: ${auth}" ${AG_REST_URL}/context` },
    };
    const tabs = Object.entries(cfg).map(([k, v]) => `<button class="tech-mkt-btn ${_agRevealTab === k ? 'active' : ''}" onclick="_agRevealTab='${k}'; _agRevealPaint()">${v.label}</button>`).join('');
    ov._cfg = cfg;
    ov.innerHTML = `<div class="wl-box ag-reveal" dir="rtl" role="dialog" aria-modal="true" aria-labelledby="agRevealTitle">
        <div class="wl-head"><span class="wl-title" id="agRevealTitle">${rotated ? 'המפתח הוחלף' : 'המפתח נוצר'}: <bdi>${_agEsc(name)}</bdi></span><button class="wl-close" onclick="agCloseReveal()" aria-label="סגירה">✕</button></div>
        <div class="ag-reveal-body">
            <p class="ag-warn">העתק את המפתח עכשיו ושמור אותו במקום בטוח. הוא לא יוצג שוב. ${rotated ? 'המפתח הקודם הפסיק לעבוד.' : ''} אל תדביק אותו בצ׳אט, באתר ציבורי או בקוד שנשמר ב-git.</p>
            ${_agCopyBox('agNewKey', token, 'המפתח')}
            <div class="tech-mkt ag-reveal-tabs">${tabs}</div>
            <p class="ag-p" id="agRevealHint"></p>
            <div class="ag-copy ag-copy-block"><pre id="agRevealCfg" dir="ltr"></pre><button class="oh-btn" onclick="agCopy('agRevealCfg', this)">העתקה</button></div>
            <div class="ag-reveal-acts"><button class="oh-btn" onclick="agCloseReveal()">שמרתי את המפתח</button></div>
        </div>
    </div>`;
    ov.classList.add('active');
    _agRevealPaint();
    if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
}
function _agRevealPaint() {
    const ov = document.getElementById('agRevealOverlay');
    if (!ov || !ov._cfg) return;
    const c = ov._cfg[_agRevealTab] || ov._cfg.code;
    const pre = document.getElementById('agRevealCfg'), hint = document.getElementById('agRevealHint');
    if (pre) pre.textContent = c.text;
    if (hint) hint.textContent = c.hint;
    ov.querySelectorAll('.ag-reveal-tabs .tech-mkt-btn').forEach(b => b.classList.toggle('active', b.textContent === c.label));
}
function agCloseReveal() {
    const ov = document.getElementById('agRevealOverlay');
    if (ov) { ov.classList.remove('active'); ov.innerHTML = ''; ov._cfg = null; }   // the key leaves the DOM
    if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
}

// ═════ Portfolio window: "תובנות" tab ═════
async function agPortfolioMount(clientId) {
    const box = document.getElementById('tab-insights');
    if (!box) return;
    _agPfClient = clientId;
    const client = (typeof clients !== 'undefined' ? clients : []).find(c => c.id === clientId);
    const held = [...new Set(((client && client.holdings) || []).map(h => String(h.ticker || '').toUpperCase()).filter(t => /^[A-Z0-9][A-Z0-9.^=-]{0,14}$/.test(t)))];
    box.innerHTML = `<div class="ag-pf" dir="rtl">
        <div class="pf-corr-head ag-pf-head"><h4>תובנות על הפוזיציות</h4><span>מה שהסוכן שלך כתב על נכסי התיק, וההערות שלך, במקום אחד</span></div>
        <details class="ag-note-form" ${held.length ? '' : 'hidden'}>
            <summary>הוספת הערה משלי</summary>
            <div class="ag-form">
                <label class="ag-field"><span>נכס</span><select id="agNoteSym">${held.map(t => `<option value="${_agEsc(t)}">${_agEsc(t)}</option>`).join('')}</select></label>
                <label class="ag-field ag-field-grow"><span>כותרת</span><input id="agNoteTitle" maxlength="200" placeholder="לדוגמה: לבדוק שוב אחרי הדוח"></label>
            </div>
            <label class="ag-field"><span>ההערה</span><textarea id="agNoteBody" maxlength="8000" rows="3" placeholder="מה חשוב לזכור על הפוזיציה"></textarea></label>
            <button class="oh-btn" id="agNoteSave" onclick="agSaveNote(${Number(clientId)})">שמירת הערה</button>
        </details>
        <div id="agPfList"><div class="ag-loading"><span class="ag-spin"></span>טוען תובנות…</div></div>
    </div>`;
    const ok = await _agLoadItems(false);
    if (_agPfClient !== clientId || !document.getElementById('agPfList')) return;
    if (!ok) { document.getElementById('agPfList').innerHTML = '<div class="ag-empty">לא ניתן לטעון תובנות כרגע. נסה שוב בעוד רגע.</div>'; return; }
    _agPaintPf();
}
function _agPfRows(clientId) {
    const client = (typeof clients !== 'undefined' ? clients : []).find(c => c.id === clientId);
    const held = new Set(((client && client.holdings) || []).map(h => _agNormSym(h.ticker)));
    return _agSorted([..._agRows.values()].filter(r => r.kind === 'position_insight' && r.status !== 'dismissed'
        && (r.portfolio_id === clientId || (r.portfolio_id == null && held.has(_agNormSym(r.symbol))))));
}
function _agPaintPf() {
    const list = document.getElementById('agPfList');
    if (!list || _agPfClient == null) return;
    const rows = _agPfRows(_agPfClient);
    list.innerHTML = rows.length ? `<div class="ag-list">${rows.map(r => _agCard(r, true)).join('')}</div>`
        : `<div class="ag-empty">עוד אין תובנות על נכסי התיק. כשהסוכן שלך יכתוב תובנה על אחד הנכסים, היא תופיע כאן ובעמוד "סוכן AI". <button class="ag-link" onclick="closeModal(); navigateTo('agent')">לחיבור הסוכן</button></div>`;
}
async function agSaveNote(clientId) {
    const sym = document.getElementById('agNoteSym')?.value;
    const title = (document.getElementById('agNoteTitle')?.value || '').trim();
    const body = (document.getElementById('agNoteBody')?.value || '').trim();
    if (!sym) return;
    if (!title) { _agToast('תן להערה כותרת.', 'error'); return; }
    if (!(await _agReady())) { _agToast('אין כרגע חיבור לשרת. נסה שוב בעוד רגע.', 'error'); return; }
    const btn = document.getElementById('agNoteSave'); if (btn) btn.disabled = true;
    try {
        const { data, error } = await supabaseClient.from('agent_items')
            .insert({ author: 'user', kind: 'position_insight', portfolio_id: clientId, symbol: sym, title: title.slice(0, 200), body: body ? body.slice(0, 8000) : null })
            .select().single();
        if (error || !data) throw error || new Error('insert failed');
        _agRows.set(data.id, data);
        ['agNoteTitle', 'agNoteBody'].forEach(i => { const el = document.getElementById(i); if (el) el.value = ''; });
        _agSummaryFromRows();
        _agPaintPf();
        _agToast('ההערה נשמרה', 'success');
    } catch (e) { _agToast('ההערה לא נשמרה. נסה שוב.', 'error'); }
    finally { if (btn) btn.disabled = false; }
}

// ═════ Boot: summary after login, then every 10 minutes while the tab is visible ═════
let _agSummaryAt = 0;
function _agBoot() {
    setTimeout(agRefreshSummary, 4500);
    // A login after page load (email / Google return) → load the summary for the new user.
    try {
        if (typeof supabaseClient !== 'undefined' && supabaseClient) supabaseClient.auth.onAuthStateChange((ev) => {
            if (ev === 'SIGNED_IN' && Date.now() - _agSummaryAt > 60000) { _agSummaryAt = Date.now(); setTimeout(agRefreshSummary, 3000); }
        });
    } catch (e) { /* summary falls back to the 10-minute timer */ }
    if (!window._agTimer) window._agTimer = setInterval(() => { if (document.visibilityState === 'visible') agRefreshSummary(); }, 10 * 60 * 1000);
}
if (typeof window !== 'undefined') {
    Object.assign(window, {
        openAgentPage, closeAgentPage, agSetTab, agFilter, agItemAct, agToggleMore, agOpenInBuilder, agOpenReport, agCopy,
        agCreateKey, agRotateKey, agRevokeKey, agEditScopes, agSaveScopes, agCloseReveal, agPortfolioMount, agSaveNote,
        agHoldingChip, agRefreshSummary, agMarkSeen, _agSyncToURL, _agReset,
    });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _agBoot); else _agBoot();
}
