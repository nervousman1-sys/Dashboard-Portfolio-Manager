// ========== SUPABASE CONFIG - Client Initialization ==========

// Environment variables (injected by build.js on Vercel, fallback to defaults for local dev)
const _env = (typeof __ENV !== 'undefined') ? __ENV : {};

// Supabase credentials — Found at: https://supabase.com/dashboard → Project Settings → API
const SUPABASE_URL = _env.SUPABASE_URL || 'https://jdebxhxaiwbtgweruznd.supabase.co';
const SUPABASE_ANON_KEY = _env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImpkZWJ4aHhhaXdidGd3ZXJ1em5kIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzMyMTU2NjEsImV4cCI6MjA4ODc5MTY2MX0.4TPj2h_ftWi-2fIGM1y6vrcwzk3_vheBmbat3PrgjQc';

// ── Third-party API keys are intentionally NOT held in the client anymore ──
// They are never injected into the browser (see build.js) and no longer carry a hardcoded value.
// The client reaches these providers ONLY through the same-origin /api/* proxies, which read the
// keys from server-side env vars. These consts stay defined (empty) so the old key-guarded code
// paths simply skip straight to the keyless proxies — nothing breaks.
const FMP_API_KEY = _env.FMP_API_KEY || '';

// ── GLOBAL FMP RATE-LIMIT GUARD ──
// When FMP returns 429 (Too Many Requests), ALL further FMP calls are blocked
// for the cooldown period. This prevents cascade failures where 20+ calls
// all get 429'd and burn through retry budgets.
let _fmpRateLimited = false;
let _fmpRateLimitUntil = 0;

function isFmpRateLimited() {
    if (!_fmpRateLimited) return false;
    if (Date.now() > _fmpRateLimitUntil) {
        _fmpRateLimited = false;
        console.log('[FMP] Rate-limit cooldown expired — resuming API calls');
        return false;
    }
    return true;
}

function setFmpRateLimited() {
    _fmpRateLimited = true;
    _fmpRateLimitUntil = Date.now() + (10 * 60 * 1000); // 10 minute cooldown
    console.warn('[FMP] 429 detected — blocking ALL FMP calls for 10 minutes');
}

// Twelve Data API key (free: https://twelvedata.com/pricing)
const TWELVE_DATA_API_KEY = _env.TWELVE_DATA_API_KEY || '';

// ── GLOBAL TWELVE DATA EXHAUSTION GUARD ──
// When Twelve Data returns 401 or 429, or body contains "credits exhausted",
// block all further calls for the session (credits won't reset mid-session).
let _twelveDataExhausted = false;

function isTwelveDataExhausted() { return _twelveDataExhausted; }

function setTwelveDataExhausted() {
    if (_twelveDataExhausted) return;
    _twelveDataExhausted = true;
    console.warn('[TwelveData] Credits exhausted — blocking ALL Twelve Data calls for this session');
}

// Finnhub API key (free: https://finnhub.io/register — 60 calls/min, all US stocks)
const FINNHUB_API_KEY = _env.FINNHUB_API_KEY || '';

// FRED API key — free registration at https://fred.stlouisfed.org/docs/api/api_key.html
// Used for US macro indicators: CPI, Core CPI, Fed Funds Rate, GDP, Unemployment
const FRED_API_KEY = _env.FRED_API_KEY || '';

// Initialize Supabase client (uses the CDN global: supabase)
//
// WHY implicit flow:
//   The default PKCE flow requires a server-side code-exchange request back to Supabase
//   after Google redirects the user to the app. If the redirectTo URL doesn't pass
//   Supabase's server-side allowlist validation (exact-match, case-sensitive), Supabase
//   silently falls back to the Site URL. With implicit flow, tokens are placed directly
//   in the URL hash (#access_token=...) — no server round-trip, no allowlist validation
//   for the final redirect step. The SDK reads the hash automatically on page load.
let supabaseClient;
try {
    supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
            flowType:         'implicit',
            detectSessionInUrl: true,
            persistSession:   true,
            autoRefreshToken: true,
        }
    });
    console.log('[Supabase] init | origin:', window.location.origin, '| flow: implicit');
} catch (e) {
    console.error('[Supabase] createClient failed:', e.message);
}

// ========== AUTH STATE CHANGE LISTENER ==========
// Handles three cases:
//   INITIAL_SESSION  — existing localStorage session on a normal page load
//   SIGNED_IN        — OAuth return (implicit flow puts tokens in hash; SDK fires this
//                      automatically when detectSessionInUrl:true reads #access_token)
//   TOKEN_REFRESHED  — silent token refresh
//   SIGNED_OUT       — explicit logout
//
// The _dashboardBooted flag prevents double-init when email/password login calls
// onAuthSuccess() directly and the SDK also fires SIGNED_IN simultaneously.
if (supabaseClient) {
    supabaseClient.auth.onAuthStateChange((event, session) => {
        console.log('[Auth] onAuthStateChange:', event, '| user:', session?.user?.email ?? 'none');

        if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') {
            if (!session?.user) return;

            const username = session.user.user_metadata?.full_name
                || session.user.user_metadata?.username
                || session.user.email;

            localStorage.setItem('authToken', session.access_token);
            localStorage.setItem('authUser', JSON.stringify({ id: session.user.id, username }));

            // SIGNED_IN fires for OAuth return-from-Google AND for email/password login.
            // Only bootstrap the dashboard here for the OAuth path (where _dashboardBooted
            // is still false). Email/password calls onAuthSuccess() itself, which sets the flag.
            if (event === 'SIGNED_IN' && !window._dashboardBooted) {
                window._dashboardBooted = true;
                console.log('[Auth] OAuth sign-in complete — bootstrapping dashboard');
                setTimeout(() => {
                    if (typeof onAuthSuccess === 'function') onAuthSuccess();
                }, 0);
            } else if (typeof updateUserDisplay === 'function') {
                updateUserDisplay();
            } else {
                const ua = document.getElementById('userArea');
                if (ua) ua.style.cssText = 'display: flex !important;';
            }

        } else if (event === 'SIGNED_OUT') {
            localStorage.removeItem('authToken');
            localStorage.removeItem('authUser');
            window._dashboardBooted = false;
            // No user any more → stop talking to the DB. The background pollers (prices, alerts,
            // strategies, macro) gate on supabaseConnected; without this they kept querying as an
            // anonymous client after logout (401/406s) — load on the same database that makes
            // logins slow. Realtime channels would otherwise keep retrying too.
            supabaseConnected = false;
            try { supabaseClient.removeAllChannels(); } catch (e) { /* no channels */ }
            if (typeof clearAllAppData === 'function') clearAllAppData();
            // A sign-out the user did NOT start (session revoked/expired mid-use, e.g. after a
            // password change) used to leave an empty dashboard with no way to sign in again.
            if (typeof showLoginForm === 'function' && !(typeof _loggingOut !== 'undefined' && _loggingOut)) showLoginForm();
            if (typeof updateUserDisplay === 'function') updateUserDisplay();
            else {
                const ua = document.getElementById('userArea');
                if (ua) ua.style.cssText = 'display: none !important;';
            }
        }
    });
}

// Connection status flag
let supabaseConnected = false;

// Does THIS device hold a Supabase session? Reads supabase-js's own storage key (the source of
// truth — the legacy 'authToken' copy can be missing, e.g. after a full-storage write failure).
// Synchronous and network-free. If storage itself is unavailable, don't block anything.
const _SB_STORAGE_KEY = 'sb-' + new URL(SUPABASE_URL).hostname.split('.')[0] + '-auth-token';
function _hasStoredSession() {
    try { return !!localStorage.getItem(_SB_STORAGE_KEY); } catch (e) { return true; }
}
if (typeof window !== 'undefined') window._hasStoredSession = _hasStoredSession;

// Test Supabase connection
async function checkSupabaseConnection() {
    try {
        // Fast path: if URL is clearly not configured, skip network call
        if (SUPABASE_URL.includes('YOUR_PROJECT_ID') || SUPABASE_ANON_KEY.includes('YOUR_ANON')) {
            console.warn('Supabase not configured — using backend API.');
            supabaseConnected = false;
            return false;
        }

        // Skip the old profiles health-check query — it added 1-2s latency.
        // Instead, trust that if we have a valid session/token, Supabase is reachable.
        // The actual supaFetchClients() call will fail gracefully if DB is down.
        if (!supabaseClient) {
            supabaseConnected = false;
            return false;
        }
        // Signed out on this device → nothing to read or write (RLS would reject it anyway).
        if (!_hasStoredSession()) {
            supabaseConnected = false;
            return false;
        }

        console.log('Supabase configured — connection assumed OK.');
        supabaseConnected = true;
        return true;
    } catch (err) {
        console.warn('Supabase check error:', err.message);
        supabaseConnected = false;
        return false;
    }
}

// Robust gate for WRITE actions (create/edit/delete portfolio, buy/sell, deposit).
// The app is Supabase-only; the legacy /api/* fallback is dead and a 401 there calls logout()
// — which threw new users out to the login screen mid-action ("נזרק למסך הבית"). On a fresh
// session the cached UI can render and accept clicks BEFORE init sets supabaseConnected, so the
// flag may still be false here. Re-verify it (local, no network) and NEVER fall through to the
// legacy backend. Returns true only when a real Supabase client is available.
async function ensureSupabaseReady() {
    if (supabaseConnected && supabaseClient) return true;
    if (typeof checkSupabaseConnection === 'function') {
        try { const ok = await checkSupabaseConnection(); if (ok && supabaseClient) return true; } catch (e) { /* fall through */ }
    }
    return false;
}
if (typeof window !== 'undefined') window.ensureSupabaseReady = ensureSupabaseReady;
