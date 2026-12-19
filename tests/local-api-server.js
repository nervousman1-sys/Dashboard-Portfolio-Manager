// Minimal Vercel-style host for the api/*.js handlers, so the reports agent (or a browser test)
// can be pointed at the CURRENT working-tree code instead of production:
//
//   node tests/local-api-server.js 3999
//   SITE_URL=http://localhost:3999 node agent-scanner/reports-agent.js --dry-run --once
//
// Only what those handlers use is emulated: req.query, req.method, res.status/json/setHeader/end.
// GET only. Each request re-requires nothing — restart the server after editing api/ or lib/.
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');

const PORT = parseInt(process.argv[2] || process.env.PORT || '3999', 10);
const API_DIR = path.join(__dirname, '..', 'api');

function wrapRes(res) {
    let code = 200;
    return {
        setHeader: (k, v) => res.setHeader(k, v),
        status(c) { code = c; return this; },
        json(body) { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); },
        send(body) { res.statusCode = code; res.end(typeof body === 'string' ? body : JSON.stringify(body)); },
        end(b) { res.statusCode = code; res.end(b); },
    };
}

http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://localhost:${PORT}`);
    const m = u.pathname.match(/^\/api\/([a-z0-9_-]+)$/i);
    const file = m && path.join(API_DIR, m[1] + '.js');
    if (!file || !fs.existsSync(file)) { res.statusCode = 404; res.end('not found'); return; }
    const query = Object.fromEntries(u.searchParams.entries());
    const t0 = Date.now();
    try {
        await require(file)({ method: req.method, query, headers: req.headers, url: req.url }, wrapRes(res));
    } catch (e) {
        if (!res.headersSent) { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); }
    }
    console.log(`${req.method} ${u.pathname}${u.search} → ${res.statusCode} · ${Date.now() - t0}ms`);
}).listen(PORT, () => console.log(`local api on http://localhost:${PORT} (api dir: ${API_DIR})`));
