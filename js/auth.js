// ========== AUTH - Login/Register & Token Management ==========

// ========== TOKEN MANAGEMENT (backward compat) ==========

function getToken() {
    return localStorage.getItem('authToken');
}

function saveToken(token) {
    localStorage.setItem('authToken', token);
}

function clearToken() {
    localStorage.removeItem('authToken');
    localStorage.removeItem('authUser');
}

function saveUser(user) {
    localStorage.setItem('authUser', JSON.stringify(user));
}

function getUser() {
    try {
        return JSON.parse(localStorage.getItem('authUser'));
    } catch (e) {
        return null;
    }
}

function isLoggedIn() {
    return !!getToken();
}

// ========== LOGIN FORM ==========

function showLoginForm() {
    // SECURITY: wipe any portfolio data/DOM that Phase-0 may have rendered, so the login
    // screen never sits on top of (or briefly flashes) the previous session's portfolio.
    if (typeof clearAllAppData === 'function') clearAllAppData();
    document.getElementById('loadingOverlay').classList.add('hidden');
    const overlay = document.getElementById('authOverlay');
    overlay.classList.remove('hidden');
    renderAuthForm('login');
}

function renderAuthForm(mode) {
    const overlay = document.getElementById('authOverlay');
    const isLogin = mode === 'login';

    overlay.innerHTML = `
        <div class="auth-box">
            <div class="auth-header">
                <h2>${isLogin ? 'התחברות למערכת' : 'הרשמה למערכת'}</h2>
                <p>Finextium · ניהול תיקים וניתוח שוק</p>
            </div>
            <div class="auth-error" id="authError"></div>
            <div class="auth-field">
                <label>אימייל</label>
                <input type="email" id="authEmail" placeholder="הזן אימייל..." autocomplete="email" style="direction:ltr;text-align:left" />
            </div>
            <div class="auth-field">
                <label>סיסמה</label>
                <input type="password" id="authPassword" placeholder="${isLogin ? 'הזן סיסמה...' : 'לפחות 6 תווים...'}" autocomplete="${isLogin ? 'current-password' : 'new-password'}" />
            </div>
            ${!isLogin ? `
            <div class="auth-field">
                <label>שם משתמש</label>
                <input type="text" id="authUsername" placeholder="הזן שם משתמש..." autocomplete="username" />
            </div>` : ''}
            <button class="auth-btn" id="authSubmitBtn" onclick="${isLogin ? 'handleLogin()' : 'handleRegister()'}">
                ${isLogin ? 'התחבר' : 'הירשם'}
            </button>
            <div class="auth-divider"><span>או</span></div>
            <button class="auth-btn google-btn" onclick="handleGoogleLogin()">
                <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
                התחבר עם Google
            </button>
            <div class="auth-toggle">
                ${isLogin
                    ? 'אין לך חשבון? <a onclick="renderAuthForm(\'register\')">הירשם כאן</a>'
                    : 'כבר יש לך חשבון? <a onclick="renderAuthForm(\'login\')">התחבר כאן</a>'
                }
            </div>
        </div>
    `;

    // Enter key handling
    const passwordField = document.getElementById('authPassword');
    const emailField = document.getElementById('authEmail');
    const submitFn = isLogin ? handleLogin : handleRegister;

    passwordField.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            if (!isLogin) {
                const usernameField = document.getElementById('authUsername');
                if (usernameField) { usernameField.focus(); return; }
            }
            submitFn();
        }
    });
    emailField.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') passwordField.focus();
    });
    if (!isLogin) {
        const usernameField = document.getElementById('authUsername');
        if (usernameField) {
            usernameField.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') submitFn();
            });
        }
    }

    setTimeout(() => emailField.focus(), 100);
    // Server down? Say so on the form itself (and when it's back) — see _watchAuthServer.
    if (isLogin) { _authStatusShown = false; setTimeout(_watchAuthServer, 300); }
}

function showAuthError(message) {
    const el = document.getElementById('authError');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('info');
    el.classList.add('visible');
}

// Neutral progress line in the same slot as the error (e.g. "the server is slow, still trying").
function showAuthNotice(message) {
    const el = document.getElementById('authError');
    if (!el) return;
    el.textContent = message;
    el.classList.add('visible', 'info');
}

function hideAuthError() {
    const el = document.getElementById('authError');
    if (el) el.classList.remove('visible', 'info');
}

// Race an auth call against a hard timeout so a saturated backend (e.g. the Postgres
// connection pool exhausted by the 24/7 agents) can never leave the login button stuck
// on "מתחבר..." forever. On timeout the user gets a clear, actionable error and the form
// is re-enabled. If the call resolves LATE (after the timeout), onAuthStateChange(SIGNED_IN)
// still bootstraps the dashboard — so a late success is never lost.
function _authWithTimeout(promise, ms = AUTH_GIVE_UP_MS) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('AUTH_TIMEOUT')), ms))
    ]);
}

// Supabase Auth intermittently takes 10–25s to answer while the shared database is saturated
// (measured Dec 2026: 11s / 23s logins next to a normal ~0.45s). The old hard 15s limit turned
// those slow-but-successful logins into a "server busy" error — and re-enabled the button, so
// users fired a second login into the already-busy server. Now: a calm progress line after a
// few seconds, a single sign-in in flight, one retry on a server-side failure, and a failure
// is only reported after AUTH_GIVE_UP_MS.
const AUTH_SLOW_HINT_MS = 6000;
const AUTH_GIVE_UP_MS = 45000;
let _authInFlight = false;
// The server-side revoke still running from logout(). A new sign-in waits for it (briefly), so
// the old session's revoke can never complete after — and interfere with — the new sign-in.
let _pendingSignOut = null;

// 5xx / network failures are worth one more try; 4xx (wrong password, unconfirmed email) never are.
function _isRetryableAuthError(err) {
    if (!err) return false;
    if (err.name === 'AuthRetryableFetchError') return true;
    const s = Number(err.status);
    return s === 0 || s >= 500;
}

// User-facing text for an error returned by Supabase Auth (never internal details).
function _authResultErrorText(error) {
    if (!error) return '';
    if (error.message === 'Invalid login credentials') return 'אימייל או סיסמה שגויים';
    if (error.code === 'email_not_confirmed' || /not confirmed/i.test(error.message || '')) return 'האימייל עדיין לא אומת — בדוק את תיבת הדואר שלך';
    if (Number(error.status) === 429 || error.code === 'over_request_rate_limit') return 'יותר מדי ניסיונות התחברות — המתן כמה דקות ונסה שוב.';
    if (_isRetryableAuthError(error)) return 'השרת עמוס כרגע — נסה שוב בעוד רגע.';
    return error.message || 'ההתחברות נכשלה — נסה שוב.';
}

// ── Sign-in that outlasts a server outage ─────────────────────────────────────
// Signing in needs Supabase Auth, and Auth needs the database. When that backend is down or frozen
// (Dec 2026: the free-tier instance hung for hours), every attempt failed and the user had to keep
// retrying by hand — "after logging out I can't get back in". Now a SERVER-side failure (no answer,
// network, 5xx) is retried automatically with backoff for up to AUTH_AUTO_RETRY_MAX_MS, and the user
// is signed in the moment the server answers. A definite answer (wrong password, unconfirmed e-mail,
// rate limit) is NEVER retried — this is not a guessing loop. The password lives only in handleLogin's
// local variables for the duration of the attempt (never stored) and is dropped on success, cancel or
// a definite answer. The backend itself is restarted by the watchdog (.github/workflows/supabase-watchdog.yml).
const AUTH_AUTO_RETRY_MAX_MS = 15 * 60 * 1000;
const AUTH_RETRY_DELAYS = [4000, 8000, 15000, 25000, 40000, 60000];
const AUTH_ATTEMPT_CAP_MS = 60000;    // one attempt never blocks the loop longer than this (a hung request keeps running in the background; its late answer still signs in)
let _authRetryCtl = null;             // { cancelled, wake } of the sign-in currently retrying

function _setAuthFormBusy(busy, label) {
    const btn = document.getElementById('authSubmitBtn');
    if (btn) { btn.disabled = busy; if (label) btn.textContent = label; }
    ['authEmail', 'authPassword'].forEach(id => { const el = document.getElementById(id); if (el) el.readOnly = busy; });
}

// The retry notice: live text + "try now" / "cancel". Built once per wait, then only the text changes
// (rebuilding every second would steal focus from the buttons).
function _authRetryNotice(text, ctl) {
    const el = document.getElementById('authError');
    if (!el) return;
    let msg = el.querySelector('.auth-retry-msg');
    if (!msg) {
        el.textContent = '';
        msg = document.createElement('span');
        msg.className = 'auth-retry-msg';
        const row = document.createElement('span');
        row.className = 'auth-retry-actions';
        const now = document.createElement('button');
        now.type = 'button'; now.textContent = 'נסה עכשיו';
        now.onclick = () => { if (ctl.wake) ctl.wake(); };
        const cancel = document.createElement('button');
        cancel.type = 'button'; cancel.textContent = 'ביטול';
        cancel.onclick = cancelAuthRetry;
        row.append(now, cancel);
        el.append(msg, row);
    }
    msg.textContent = text;
    el.classList.add('visible', 'info');
}

function _authRetryWait(ctl, ms, attempt) {
    return new Promise((resolve) => {
        const end = Date.now() + ms;
        const paint = () => {
            if (ctl.cancelled) return;
            const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
            const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
            _authRetryNotice(offline
                ? 'אין חיבור לאינטרנט — ההתחברות תמשיך אוטומטית כשהחיבור יחזור.'
                : `שרת ההתחברות לא זמין כרגע (תקלה זמנית אצל ספק השרת). ניסיון ${attempt + 1} בעוד ${left} שניות — ההתחברות תושלם אוטומטית כשהשרת יחזור, אין צורך ללחוץ שוב.`, ctl);
        };
        const onOnline = () => finish();
        const finish = () => { clearInterval(tick); clearTimeout(timer); window.removeEventListener('online', onOnline); ctl.wake = null; resolve(); };
        const tick = setInterval(paint, 1000);
        const timer = setTimeout(finish, ms);
        window.addEventListener('online', onOnline);
        ctl.wake = finish;
        paint();
    });
}

function cancelAuthRetry() {
    const ctl = _authRetryCtl;
    if (!ctl) return;
    ctl.cancelled = true;
    if (ctl.wake) ctl.wake();
    hideAuthError();
}

// Is the Auth server answering at all? (GET /auth/v1/health — no credentials, no database work.)
async function _authServerUp(timeoutMs = 8000) {
    if (typeof SUPABASE_URL === 'undefined' || typeof SUPABASE_ANON_KEY === 'undefined') return true;
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
        const r = await fetch(`${SUPABASE_URL}/auth/v1/health`, { headers: { apikey: SUPABASE_ANON_KEY }, cache: 'no-store', signal: ac ? ac.signal : undefined });
        return r.ok;
    } catch (e) {
        return false;
    } finally { if (t) clearTimeout(t); }
}

// While the login form is on screen, tell the user up front when the server is down — and when it's
// back — instead of letting them discover it through a failed attempt. One tiny request per 20s, and
// only while the form is visible and no sign-in is running.
let _authStatusTimer = null, _authStatusShown = false;
function _watchAuthServer() {
    clearTimeout(_authStatusTimer);
    const overlay = document.getElementById('authOverlay');
    if (!overlay || overlay.classList.contains('hidden') || !document.getElementById('authSubmitBtn')) { _authStatusShown = false; return; }
    if (_authInFlight) { _authStatusTimer = setTimeout(_watchAuthServer, 20000); return; }
    _authServerUp().then((up) => {
        if (_authInFlight) { /* a sign-in took over the notice slot */ }
        else if (!up) {
            showAuthNotice('שרת ההתחברות לא זמין כרגע (תקלה זמנית אצל ספק השרת). אפשר להזין פרטים וללחוץ "התחבר" — ההתחברות תושלם אוטומטית כשהשרת יחזור.');
            _authStatusShown = true;
        } else if (_authStatusShown) {
            showAuthNotice('שרת ההתחברות זמין שוב — אפשר להתחבר.');
            _authStatusShown = false;
        }
        _authStatusTimer = setTimeout(_watchAuthServer, up ? 60000 : 20000);
    });
}

// Human-readable error for a thrown exception. AUTH_TIMEOUT → "the server didn't answer";
// anything else → a generic connection message (the raw text goes to the console only).
function _authErrorText(e) {
    if (e && e.message === 'AUTH_TIMEOUT') return 'השרת לא הגיב בזמן — נסה שוב בעוד רגע. אם ההתחברות תושלם ברקע, המערכת תיכנס אוטומטית.';
    return 'אין חיבור לשרת ההזדהות — בדוק את החיבור לאינטרנט ונסה שוב.';
}

// ========== GOOGLE LOGIN (Supabase OAuth) ==========

async function handleGoogleLogin() {
    // Reset boot flag so onAuthStateChange(SIGNED_IN) can bootstrap the dashboard
    // after Google redirects the user back here with #access_token in the URL hash.
    window._dashboardBooted = false;

    const redirectTo = window.location.origin;
    console.log('[Auth] Google OAuth start | redirectTo:', redirectTo);

    if (!supabaseClient) {
        showAuthError('שירות ההזדהות לא נטען. רענן את הדף (Ctrl+Shift+R) ונסה שוב.');
        return;
    }

    try {
        const { error } = await _authWithTimeout(supabaseClient.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo,
                queryParams: { prompt: 'select_account' }
            }
        }));
        if (error) {
            showAuthError('שגיאה בהתחברות עם Google');
            console.error('[Auth] OAuth error:', error.message);
        }
    } catch (e) {
        console.error('[Auth] Google login exception:', e);
        showAuthError(_authErrorText(e));
    }
}

// ========== LOGIN (Supabase Auth) ==========

async function handleLogin() {
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    const btn = document.getElementById('authSubmitBtn');

    if (_authInFlight) return;   // a sign-in is already on its way — never stack a second one
    hideAuthError();
    if (!email || !password) { showAuthError('נא למלא את כל השדות'); return; }
    if (!supabaseClient) { showAuthError('שירות ההזדהות לא נטען. רענן את הדף (Ctrl+Shift+R) ונסה שוב.'); return; }
    if (!btn) return;

    _authInFlight = true;
    _authStatusShown = false;
    const ctl = _authRetryCtl = { cancelled: false, wake: null };
    _setAuthFormBusy(true, 'מתחבר...');
    const started = Date.now();
    let attempt = 0, signedIn = false;

    try {
        if (_pendingSignOut) await Promise.race([_pendingSignOut, new Promise(r => setTimeout(r, 8000))]);
        while (!ctl.cancelled) {
            attempt++;
            const slowHint = setTimeout(() => { if (!ctl.cancelled) showAuthNotice(attempt === 1 ? 'השרת איטי כרגע — ממשיכים לנסות להתחבר, אין צורך ללחוץ שוב.' : `מתחבר… (ניסיון ${attempt})`); }, AUTH_SLOW_HINT_MS);
            const longHint = setTimeout(() => { if (!ctl.cancelled) showAuthNotice('השרת לא עונה כרגע — ממתינים לתשובה, ההתחברות תושלם אוטומטית.'); }, AUTH_GIVE_UP_MS);
            let res = null, thrown = null;
            try { res = await _authWithTimeout(supabaseClient.auth.signInWithPassword({ email, password }), AUTH_ATTEMPT_CAP_MS); }
            catch (e) { thrown = e; }
            clearTimeout(slowHint); clearTimeout(longHint);

            // A late answer to an earlier attempt can already have signed in (SIGNED_IN boots the app).
            if (window._dashboardBooted) { signedIn = true; return; }
            if (ctl.cancelled) return;

            if (res && !res.error && res.data && res.data.session) {
                saveToken(res.data.session.access_token);
                saveUser({ id: res.data.user.id, username: res.data.user.user_metadata?.username || res.data.user.email });
                signedIn = true;
                // signInWithPassword already fired SIGNED_IN, and its listener (supabase-config.js) has
                // scheduled the dashboard boot. Booting here as well ran init() twice on every login.
                if (!window._dashboardBooted) onAuthSuccess();
                return;
            }

            const err = res ? res.error : null;
            if (!thrown && !_isRetryableAuthError(err)) {      // a definite answer — show it, never retry
                console.warn('[Auth] sign-in failed:', err && err.status, err && err.message);
                showAuthError(_authResultErrorText(err) || 'ההתחברות נכשלה — נסה שוב.');
                return;
            }
            console.warn(`[Auth] sign-in attempt ${attempt}: server unavailable —`, thrown ? thrown.message : `${err.status} ${err.message}`);
            if (Date.now() - started > AUTH_AUTO_RETRY_MAX_MS) {
                showAuthError('שרת ההתחברות לא זמין כבר זמן רב (תקלה זמנית אצל ספק השרת). נסה שוב מאוחר יותר.');
                return;
            }
            await _authRetryWait(ctl, AUTH_RETRY_DELAYS[Math.min(attempt - 1, AUTH_RETRY_DELAYS.length - 1)], attempt);
        }
    } catch (e) {
        console.error('Login error:', e);
        showAuthError(_authErrorText(e));
    } finally {
        if (_authRetryCtl === ctl) _authRetryCtl = null;
        _authInFlight = false;
        if (!signedIn) _setAuthFormBusy(false, 'התחבר');
    }
}

// ========== REGISTER (Supabase Auth) ==========

async function handleRegister() {
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    const usernameField = document.getElementById('authUsername');
    const username = usernameField ? usernameField.value.trim() : email;
    const btn = document.getElementById('authSubmitBtn');

    hideAuthError();
    if (!email || !password) { showAuthError('נא למלא את כל השדות'); return; }
    if (password.length < 6) { showAuthError('סיסמה חייבת להכיל לפחות 6 תווים'); return; }
    if (!supabaseClient) { showAuthError('שירות ההזדהות לא נטען. רענן את הדף (Ctrl+Shift+R) ונסה שוב.'); return; }

    btn.disabled = true;
    btn.textContent = 'נרשם...';

    try {
        const { data, error } = await _authWithTimeout(supabaseClient.auth.signUp({
            email,
            password,
            options: { data: { username } }
        }));

        if (error) {
            showAuthError(error.message === 'User already registered'
                ? 'אימייל כבר קיים במערכת' : error.message);
            btn.disabled = false;
            btn.textContent = 'הירשם';
            return;
        }

        if (data.user && !data.session) {
            // Email confirmation required
            showAuthError('נשלח אימייל אימות — בדוק את תיבת הדואר שלך');
            btn.disabled = false;
            btn.textContent = 'הירשם';
            return;
        }

        saveToken(data.session.access_token);
        saveUser({ id: data.user.id, username });

        if (!window._dashboardBooted) onAuthSuccess();   // SIGNED_IN's listener may already have booted
    } catch (e) {
        showAuthError(_authErrorText(e));
        btn.disabled = false;
        btn.textContent = 'הירשם';
    }
}

// ========== AUTH SUCCESS ==========

// AI-agent connect: agent-connect.html sent a signed-out user here to log in first. Once signed in,
// go straight back to that consent screen (fresh requests only — they expire server-side after 15 min).
function _agentConnectResume() {
    try {
        const raw = localStorage.getItem('fx_agent_connect_req');
        if (!raw) return false;
        localStorage.removeItem('fx_agent_connect_req');
        const o = JSON.parse(raw);
        const id = String((o && o.req) || '');
        if (!/^[A-Za-z0-9_-]{16,64}$/.test(id) || !(Date.now() - Number(o.ts) < 15 * 60 * 1000)) return false;
        location.replace('/agent-connect.html?req=' + encodeURIComponent(id));
        return true;
    } catch (e) { return false; }
}

function onAuthSuccess() {
    // Mark booted so onAuthStateChange(SIGNED_IN) doesn't double-call init()
    window._dashboardBooted = true;
    if (_agentConnectResume()) return;   // leaving for the consent screen — don't boot the dashboard
    // Security: clear any stale data from a previous user session before loading new data
    clearAllAppData();
    document.getElementById('authOverlay').classList.add('hidden');
    // Show loading overlay while fetching new user data
    const overlay = document.getElementById('loadingOverlay');
    if (overlay) overlay.classList.remove('hidden');
    updateUserDisplay();
    init();
}

// ========== CLEAR ALL APP DATA (security: prevent data leakage between sessions) ==========

function clearAllAppData() {
    // 1. Clear all app-specific localStorage keys (including transactions — DB is the source of truth)
    const keysToRemove = ['portfolio_clients_cache', 'portfolio_cache_ts', 'portfolio_cache_uid', 'readMacroAlerts'];
    const dynamicPrefixes = ['ticker_hist_', 'benchmark_', 'portfolio_transactions_'];
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (keysToRemove.includes(key) || dynamicPrefixes.some(p => key.startsWith(p))) {
            localStorage.removeItem(key);
        }
    }

    // 2. Reset all global state variables
    clients = [];
    priceCache = {};
    activeFilters = { risk: 'all', asset: 'all', search: '', sector: 'all', returnMin: null, returnMax: null, sizeMin: null, sizeMax: null, sort: 'none' };
    currentModalClientId = null;
    alerts = [];
    readAlertIds = [];
    _cachedUserId = null;
    _cacheRendered = false;

    // Reset transactions probe so it re-checks on next login
    if (typeof _supaTransactionsProbed !== 'undefined') _supaTransactionsProbed = false;
    // AI-agent inbox cache / realtime channel belong to the previous user
    if (typeof _agReset === 'function') _agReset();

    // 3. Destroy all Chart.js instances
    if (typeof charts !== 'undefined') {
        Object.keys(charts).forEach(key => {
            try { if (charts[key]) charts[key].destroy(); } catch (e) { /* silent */ }
        });
        charts = {};
    }
    if (fullscreenChartInstance) {
        try { fullscreenChartInstance.destroy(); } catch (e) { /* silent */ }
        fullscreenChartInstance = null;
    }

    // 4. Clear in-memory caches (charts.js, synthetic-history.js)
    if (typeof _benchmarkCache !== 'undefined') {
        Object.keys(_benchmarkCache).forEach(k => delete _benchmarkCache[k]);
    }
    if (typeof _intradayCache !== 'undefined') {
        Object.keys(_intradayCache).forEach(k => delete _intradayCache[k]);
    }
    if (typeof _syntheticCache !== 'undefined') {
        Object.keys(_syntheticCache).forEach(k => delete _syntheticCache[k]);
    }
    if (typeof priceCacheTimestamp !== 'undefined') {
        priceCacheTimestamp = 0;
    }

    // 5. Clear DOM sections
    const summaryBar = document.getElementById('summaryBar');
    const exposureSection = document.getElementById('exposureSection');
    const clientsGrid = document.getElementById('clientsGrid');
    if (summaryBar) summaryBar.innerHTML = '';
    if (exposureSection) exposureSection.innerHTML = '';
    if (clientsGrid) clientsGrid.innerHTML = '';
    const modalOverlay = document.getElementById('modalOverlay');
    if (modalOverlay) modalOverlay.classList.remove('active');
}

// ========== LOGOUT ==========

// Signs out THIS device. scope 'local': supabase-js removes the session from storage BEFORE it
// calls the server (which then only revokes this device's refresh token), so logging out is
// instant even while Auth is slow. The previous 'global' scope (1) waited on the server first —
// ~10s during load spikes, (2) when that call failed it left the session in storage, so the
// login screen showed but a refresh logged the user straight back in, and (3) revoked the
// user's sessions on every OTHER device, so logging out of the website also kicked the app out.
let _loggingOut = false;
async function logout() {
    if (_loggingOut) return;
    _loggingOut = true;
    try {
        if (supabaseClient) {
            const req = supabaseClient.auth.signOut({ scope: 'local' })
                .catch(e => console.warn('[Auth] sign-out request failed (local session already cleared):', e && e.message));
            _pendingSignOut = req.finally(() => { _pendingSignOut = null; });
            // The local removal is immediate; don't hold the UI for the server round-trip.
            await Promise.race([req, new Promise(r => setTimeout(r, 1500))]);
        }
    } finally {
        clearToken();
        clearAllAppData();
        showLoginForm();
        updateUserDisplay();
        _loggingOut = false;
    }
}

// ========== USER DISPLAY ==========

function updateUserDisplay() {
    const userArea = document.getElementById('userArea');
    const user = getUser();

    // Populate the new header user name / avatar initials
    const nameEl = document.getElementById('headerUserName');
    const avatarEl = document.getElementById('headerAvatar');
    if (nameEl && user?.username) {
        // Show "First L." format (first word + first letter of second word)
        const parts = user.username.split(/[\s@]/);
        const display = parts.length > 1
            ? `${parts[0]} ${parts[1].charAt(0)}.`
            : parts[0];
        nameEl.textContent = display;
    }
    if (avatarEl && user?.username) {
        const initials = user.username.split(/[\s@]/).map(p => p.charAt(0).toUpperCase()).slice(0, 2).join('');
        avatarEl.innerHTML = `<span style="font-size:13px;font-weight:900;color:var(--accent-blue)">${initials}</span>`;
    }

    // Populate mobile bottom nav menu label with user name. An email-as-username used to
    // render the FULL address into the 5-button bar ("finextium.qa.tester@gmail.com") and
    // blow its layout — show only a short, human first-name-like token (≤10 chars).
    const mobileMenuLabel = document.getElementById('mobileMenuLabel');
    if (mobileMenuLabel && user?.username) {
        const first = String(user.username).split(/[\s@]/)[0].split(/[._-]/)[0];
        mobileMenuLabel.textContent = (first && first.length <= 10) ? first : 'תפריט';
    } else if (mobileMenuLabel) {
        mobileMenuLabel.textContent = 'תפריט';
    }

    if (!userArea) return;
    if (user) {
        const uInitials = String(user.username || '?').split(/[\s@._-]/).filter(Boolean).map(p => p.charAt(0).toUpperCase()).slice(0, 2).join('') || '?';
        const uShort = String(user.username || '').split(/[\s@]/)[0];
        const spn = document.getElementById('sidebarProfileName'); if (spn) spn.textContent = uShort || 'הפרופיל שלי';
        userArea.innerHTML = `
            <div class="user-display">
                <button class="user-chip" onclick="openProfileModal()" title="הפרופיל שלי — פרטים והגדרות">
                    <span class="user-chip-av">${uInitials}</span>
                    <span class="username">${uShort}</span>
                </button>
                <button class="logout-btn" onclick="logout()">התנתק</button>
            </div>
        `;
        userArea.style.cssText = 'display: flex !important;';
    } else {
        userArea.innerHTML = '';
        userArea.style.cssText = 'display: none !important;';
    }
}

// ========== PROFILE — account panel: identity + inline-edit username / email / password ==========
function _pfEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
const _PF_PENCIL = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
let _pfState = {};   // { username, email } current values, for cancel/reset
function closeProfileModal() { const ov = document.getElementById('profileOverlay'); if (ov) { ov.classList.remove('active'); ov.innerHTML = ''; } if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock(); }

// One editable row: label + value + pencil → expands to input + save/cancel (inline).
function _pfRow(field, label, value, opts) {
    opts = opts || {};
    const mask = !!opts.mask;
    const disp = mask ? '••••••••' : (value || '—');
    const inputAttrs = mask
        ? `type="password" placeholder="סיסמה חדשה (6+ תווים)" autocomplete="new-password"`
        : `type="${opts.type || 'text'}" value="${_pfEsc(value || '')}"`;
    return `<div class="pf-row" id="pfRow-${field}">
        <div class="pf-row-main">
            <span class="pf-row-label">${label}</span>
            <span class="pf-row-value" id="pfVal-${field}">${_pfEsc(disp)}</span>
            <button class="pf-edit" onclick="_pfEdit('${field}')" aria-label="עריכת ${label}">${_PF_PENCIL}</button>
        </div>
        <div class="pf-row-form">
            <input class="pf-input" id="pfIn-${field}" ${inputAttrs}>
            <div class="pf-row-act">
                <button class="pf-save" onclick="_pfSave('${field}')">שמירה</button>
                <button class="pf-cancel" onclick="_pfCancel('${field}')">ביטול</button>
            </div>
            <div class="pf-row-msg" id="pfMsg-${field}"></div>
        </div>
    </div>`;
}

async function openProfileModal() {
    let ov = document.getElementById('profileOverlay');
    if (!ov) { ov = document.createElement('div'); ov.id = 'profileOverlay'; ov.className = 'wl-overlay'; ov.addEventListener('click', (e) => { if (e.target === ov) closeProfileModal(); }); document.body.appendChild(ov); }
    const u = (typeof getUser === 'function' && getUser()) || {};
    let email = u.username || '', name = u.username || '', created = '';
    try {
        const { data } = await supabaseClient.auth.getUser();
        if (data && data.user) {
            email = data.user.email || email;
            name = (data.user.user_metadata && data.user.user_metadata.username) || (data.user.email ? data.user.email.split('@')[0] : '') || name;
            if (data.user.created_at) { const d = new Date(data.user.created_at); created = `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()}`; }
        }
    } catch (e) { }
    _pfState = { username: name, email };
    const initials = String(name || email || '?').split(/[\s@._-]/).filter(Boolean).map(p => p.charAt(0).toUpperCase()).slice(0, 2).join('') || '?';
    ov.innerHTML = `<div class="wl-box pf-box" dir="rtl">
        <button class="pf-x" onclick="closeProfileModal()" aria-label="סגירה">✕</button>
        <div class="pf-hero">
            <div class="pf-avatar"><span>${_pfEsc(initials)}</span></div>
            <div class="pf-hero-txt">
                <div class="pf-name" id="pfHeroName">${_pfEsc(name || '—')}</div>
                <div class="pf-email" id="pfHeroEmail">${_pfEsc(email || '—')}</div>
            </div>
        </div>
        <div class="pf-body">
            <div class="pf-sec">חשבון</div>
            ${_pfRow('username', 'שם משתמש', name)}
            ${_pfRow('email', 'אימייל', email, { type: 'email' })}
            ${created ? `<div class="pf-row pf-row--ro"><div class="pf-row-main"><span class="pf-row-label">חבר/ה מאז</span><span class="pf-row-value">${_pfEsc(created)}</span></div></div>` : ''}
            <div class="pf-sec">אבטחה</div>
            ${_pfRow('password', 'סיסמה', '', { mask: true })}
            <button class="pf-logout" onclick="closeProfileModal(); logout()">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
                <span>התנתקות מהחשבון</span>
            </button>
        </div>
    </div>`;
    ov.classList.add('active');
    if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
}

function _pfEdit(field) {
    const row = document.getElementById('pfRow-' + field); if (!row) return;
    document.querySelectorAll('.pf-row--editing').forEach(r => { if (r !== row) r.classList.remove('editing'); });
    row.classList.add('editing');
    const inp = document.getElementById('pfIn-' + field);
    if (inp) { if (field !== 'password') inp.value = _pfState[field] || ''; setTimeout(() => inp.focus(), 30); }
    const msg = document.getElementById('pfMsg-' + field); if (msg) { msg.textContent = ''; msg.className = 'pf-row-msg'; }
}
function _pfCancel(field) { const row = document.getElementById('pfRow-' + field); if (row) row.classList.remove('editing'); }
function _pfRowMsg(field, text, ok) { const el = document.getElementById('pfMsg-' + field); if (el) { el.textContent = text; el.className = 'pf-row-msg ' + (ok ? 'pf-ok' : 'pf-err'); } }

async function _pfSave(field) {
    const inp = document.getElementById('pfIn-' + field); if (!inp) return;
    const val = String(inp.value || '').trim();
    if (field === 'password') {
        if (val.length < 6) { _pfRowMsg(field, 'סיסמה חייבת להכיל לפחות 6 תווים', false); return; }
    } else if (field === 'email') {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(val)) { _pfRowMsg(field, 'הזן כתובת אימייל תקינה', false); return; }
        if (val === _pfState.email) { _pfCancel(field); return; }
    } else if (field === 'username') {
        if (val.length < 2) { _pfRowMsg(field, 'שם משתמש קצר מדי', false); return; }
        if (val === _pfState.username) { _pfCancel(field); return; }
    }
    _pfRowMsg(field, 'שומר…', true);
    try {
        let payload;
        if (field === 'password') payload = { password: val };
        else if (field === 'email') payload = { email: val };
        else payload = { data: { username: val } };
        const { error } = await supabaseClient.auth.updateUser(payload);
        if (error) { _pfRowMsg(field, 'שגיאה: ' + error.message, false); return; }

        if (field === 'password') {
            inp.value = ''; _pfRowMsg(field, 'הסיסמה עודכנה ✓', true);
            setTimeout(() => _pfCancel(field), 1400);
        } else if (field === 'email') {
            _pfRowMsg(field, 'שלחנו מייל אישור לכתובת החדשה — האימייל יתחלף לאחר האישור.', true);
        } else { // username — takes effect immediately
            _pfState.username = val;
            const vEl = document.getElementById('pfVal-username'); if (vEl) vEl.textContent = val;
            const hn = document.getElementById('pfHeroName'); if (hn) hn.textContent = val;
            // reflect in the header chip + sidebar + local user record
            try { const cur = getUser() || {}; if (typeof saveUser === 'function') saveUser({ ...cur, username: val }); } catch (e) { }
            if (typeof updateUserDisplay === 'function') updateUserDisplay();
            _pfRowMsg(field, 'שם המשתמש עודכן ✓', true);
            setTimeout(() => _pfCancel(field), 1200);
        }
    } catch (e) { _pfRowMsg(field, 'שגיאת חיבור — נסה שוב בעוד רגע.', false); }
}

if (typeof window !== 'undefined') {
    window.openProfileModal = openProfileModal; window.closeProfileModal = closeProfileModal;
    window._pfEdit = _pfEdit; window._pfCancel = _pfCancel; window._pfSave = _pfSave;
}

// Immediately show user area if a session exists in localStorage.
// The onAuthStateChange(INITIAL_SESSION) in supabase-config.js fires BEFORE
// this script loads, so updateUserDisplay() was skipped. Call it now.
updateUserDisplay();
