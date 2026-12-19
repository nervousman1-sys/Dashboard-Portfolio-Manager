// ========== SERVICE WORKER - Stale-While-Revalidate Cache Strategy ==========

const CACHE_NAME = 'portfolio-dashboard-v490';

// Static assets to cache on install
const STATIC_ASSETS = [
    './',
    './index.html',
    './css/main.css',
    './css/auth.css',
    './js/env-config.js',
    './js/supabase-config.js',
    './js/supabase-api.js',
    './js/data.js',
    './js/app.js',
    './js/api.js',
    './js/fx-service.js',
    './js/price-service.js',
    './js/sentiment-service.js',
    './js/auth.js',
    './js/clients.js',
    './js/charts.js',
    './js/synthetic-history.js',
    './js/risk-models.js',
    './js/risk-analysis-view.js',
    './js/bulk-actions.js',
    './js/discord-news.js',
    './js/technical-view.js',
    './lib/report-sanity.js',
    './js/reports-engine.js',
    './js/reports-view.js',
    './js/stress-test.js',
    './js/scanner-agent.js',
    './js/render.js',
    './js/filters.js',
    './js/file-parser.js',
    './js/modals.js',
    './js/portfolio.js',
    './js/macro.js',
    './js/init.js',
    './manifest.json'
];

// Hosts that should never be cached (APIs, auth, realtime)
const API_HOSTS = ['supabase.co', 'supabase.io', 'twelvedata.com', 'financialmodelingprep.com', 'finnhub.io', 'yahoo', 'tradingeconomics', 'stlouisfed.org', 'boi.gov.il', 'allorigins.win', 'corsproxy.io'];

// Install - pre-cache static assets
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            return cache.addAll(STATIC_ASSETS);
        })
    );
    self.skipWaiting();
});

// Activate - clean up old caches
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames
                    .filter((name) => name !== CACHE_NAME)
                    .map((name) => caches.delete(name))
            );
        })
    );
    self.clients.claim();
});

// Critical files that MUST use network-first strategy.
// These contain auth logic, price protection, and state management — a stale
// cached version could cause the price overwrite loop or auth UI disappearance.
const NETWORK_FIRST_FILES = [
    'index.html',
    'main.css',   // design/CSS updates must apply on the first reload (no stale-while-revalidate lag)
    'auth.css',
    'auth.js',
    'init.js',
    'price-service.js',
    'sentiment-service.js',
    'supabase-config.js',
    'supabase-api.js',
    'portfolio.js',
    'charts.js',
    'render.js',
    'synthetic-history.js',
    'risk-models.js',
    'risk-analysis-view.js',
    'bulk-actions.js',
    'discord-news.js',
    'technical-view.js',
    'reports-view.js',
    'reports-engine.js',
    'report-print.js',
    'report-print.css',
    'report-sanity.js',
    'stress-test.js',
    'scanner-agent.js',
    'filters.js',
    'modals.js',
    'macro.js',
    // Newer routed views were never listed here → their updates could be served stale
    // (e.g. the AI-agent card not showing a freshly-added button). Keep them network-first too.
    'trading-agent.js',
    'correlation.js',
    'stock-alerts.js',
    'sidebar.js',
    'lhe-view.js',
    'press-alerts.js',
    'options-hub.js',
    'agent-hub.js',
    'agent-hub.css',
    'agent-connect.html'   // OAuth consent for the user's AI agent: never serve a stale copy
];

// Check if a URL matches a network-first file
function _isNetworkFirst(pathname) {
    return NETWORK_FIRST_FILES.some(f => pathname.endsWith(f) || pathname === '/' || pathname === './');
}

// Fetch - network-first for critical files, stale-while-revalidate for rest
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // Skip non-GET requests
    if (event.request.method !== 'GET') return;

    // API calls - network only, never cache
    if (url.pathname.startsWith('/api/') || API_HOSTS.some(h => url.hostname.includes(h))) {
        event.respondWith(
            fetch(event.request).catch(() => {
                return new Response(JSON.stringify({ error: 'offline' }), {
                    headers: { 'Content-Type': 'application/json' }
                });
            })
        );
        return;
    }

    // CDN assets - cache-first (immutable versioned URLs)
    if (url.hostname.includes('cdn.jsdelivr.net') || url.hostname.includes('cdnjs.cloudflare.com')) {
        event.respondWith(
            caches.match(event.request).then((cached) => {
                if (cached) return cached;
                return fetch(event.request).then((response) => {
                    if (response.ok) {
                        const clone = response.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
                    }
                    return response;
                });
            })
        );
        return;
    }

    // CRITICAL FILES — NETWORK-FIRST with cache fallback
    // Always try to fetch the latest version from the server first.
    // Only fall back to cache if the network is unavailable.
    if (_isNetworkFirst(url.pathname)) {
        event.respondWith(
            fetch(event.request).then((response) => {
                if (response && response.ok) {
                    const clone = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
                }
                return response;
            }).catch(() => {
                return caches.match(event.request).then((cached) => {
                    // If cache miss, return a basic HTML response instead of undefined
                    if (!cached) {
                        return new Response('<!DOCTYPE html><html><body><h1>Offline</h1></body></html>', {
                            headers: { 'Content-Type': 'text/html' }
                        });
                    }
                    return cached;
                });
            })
        );
        return;
    }

    // Other static assets - STALE-WHILE-REVALIDATE
    // Serve from cache immediately, fetch fresh version in background
    event.respondWith(
        caches.match(event.request).then((cached) => {
            const fetchPromise = fetch(event.request).then((response) => {
                if (response.ok) {
                    const clone = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
                }
                return response;
            }).catch(() => cached);

            // Return cached immediately if available, otherwise wait for network
            return cached || fetchPromise;
        })
    );
});
