// Options math — pure, dependency-free (UMD: browser global `FinxOptMath` + CommonJS).
// Black-Scholes-Merton (continuous dividend yield q), greeks, implied volatility from a
// market mid, historical volatility, and multi-leg strategy analytics at expiry
// (payoff curve, breakevens, max profit / max loss incl. unbounded, probability of profit
// under a lognormal with the chosen volatility).
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.FinxOptMath = api;
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';
    const SQRT2PI = Math.sqrt(2 * Math.PI);
    const npdf = (x) => Math.exp(-0.5 * x * x) / SQRT2PI;
    // Φ(x) via erf (Abramowitz–Stegun 7.1.26, |ε| < 1.5e-7)
    function ncdf(x) {
        const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
        const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
        return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
    }

    // type: 'call' | 'put'; T in years; r, q, sigma as decimals.
    function bs(type, S, K, T, r, q, sigma) {
        if (!(S > 0) || !(K > 0)) return { price: NaN };
        if (!(T > 0) || !(sigma > 0)) {
            const intrinsic = type === 'call' ? Math.max(0, S - K) : Math.max(0, K - S);
            return { price: intrinsic, delta: type === 'call' ? (S > K ? 1 : 0) : (S < K ? -1 : 0), gamma: 0, theta: 0, vega: 0 };
        }
        const sT = sigma * Math.sqrt(T);
        const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / sT;
        const d2 = d1 - sT;
        const dq = Math.exp(-q * T), dr = Math.exp(-r * T);
        let price, delta, theta;
        if (type === 'call') {
            price = S * dq * ncdf(d1) - K * dr * ncdf(d2);
            delta = dq * ncdf(d1);
            theta = -S * dq * npdf(d1) * sigma / (2 * Math.sqrt(T)) - r * K * dr * ncdf(d2) + q * S * dq * ncdf(d1);
        } else {
            price = K * dr * ncdf(-d2) - S * dq * ncdf(-d1);
            delta = -dq * ncdf(-d1);
            theta = -S * dq * npdf(d1) * sigma / (2 * Math.sqrt(T)) + r * K * dr * ncdf(-d2) - q * S * dq * ncdf(-d1);
        }
        const gamma = dq * npdf(d1) / (S * sT);
        const vega = S * dq * npdf(d1) * Math.sqrt(T);
        // theta per calendar day, vega per 1 vol point
        return { price, delta, gamma, theta: theta / 365, vega: vega / 100, d1, d2 };
    }

    // Every Black-Scholes-Merton sensitivity, in the units a trader reads (per share; ×100 per contract):
    //   1st order  delta  $ per $1 in the stock      vega   $ per 1 vol point     theta $ per calendar day
    //              rho    $ per 1% in rates          lambda % change per 1% in the stock (elasticity)
    //   2nd order  gamma  delta per $1               vanna  delta per vol point   charm delta per day
    //              vomma  vega per vol point         veta   vega per day
    //   3rd order  speed  gamma per $1               zomma  gamma per vol point   color gamma per day
    //              ultima vomma per vol point
    // "Per day" = the change as one calendar day passes (verified against finite differences).
    function greeksFull(type, S, K, T, r, q, sigma) {
        const base = bs(type, S, K, T, r, q, sigma);
        if (!(T > 0) || !(sigma > 0) || !(S > 0) || !(K > 0)) return Object.assign({ rho: 0, lambda: null, vanna: 0, charm: 0, vomma: 0, veta: 0, speed: 0, zomma: 0, color: 0, ultima: 0 }, base);
        const sqT = Math.sqrt(T), sT = sigma * sqT;
        const d1 = base.d1, d2 = base.d2, nd1 = npdf(d1);
        const dq = Math.exp(-q * T), dr = Math.exp(-r * T);
        const call = type === 'call';
        const gammaRaw = dq * nd1 / (S * sT);
        const vegaRaw = S * dq * nd1 * sqT;                    // per 1.00 of vol
        const rho = (call ? K * T * dr * ncdf(d2) : -K * T * dr * ncdf(-d2)) / 100;
        const vanna = -dq * nd1 * d2 / sigma / 100;
        // charm = ∂Δ/∂t (calendar time passing)
        const charmCore = dq * nd1 * (2 * (r - q) * T - d2 * sT) / (2 * T * sT);
        const charm = (call ? q * dq * ncdf(d1) - charmCore : -q * dq * ncdf(-d1) - charmCore) / 365;
        const vommaRaw = vegaRaw * d1 * d2 / sigma;
        const veta = S * dq * nd1 * sqT * (q + ((r - q) * d1) / sT - (1 + d1 * d2) / (2 * T)) / 100 / 365;
        const speed = -gammaRaw / S * (d1 / sT + 1);
        const zomma = gammaRaw * (d1 * d2 - 1) / sigma / 100;
        // textbook colour is ∂Γ/∂τ (time-to-expiry); sign flipped to ∂Γ/∂t like charm/veta/theta
        const color = dq * nd1 / (2 * S * T * sT) * (2 * q * T + 1 + (2 * (r - q) * T - d2 * sT) * d1 / sT) / 365;
        const ultima = -vegaRaw / (sigma * sigma) * (d1 * d2 * (1 - d1 * d2) + d1 * d1 + d2 * d2) / 1e6;
        return Object.assign({}, base, {
            gamma: gammaRaw, rho, vanna, charm, vomma: vommaRaw / 1e4, veta, speed, zomma, color, ultima,
            lambda: base.price > 1e-9 ? base.delta * S / base.price : null,
        });
    }

    // Implied volatility from a market price (bisection — robust, no derivative blow-ups).
    function impliedVol(type, price, S, K, T, r, q) {
        if (!(price > 0) || !(T > 0)) return null;
        const intrinsic = type === 'call' ? Math.max(0, S * Math.exp(-q * T) - K * Math.exp(-r * T)) : Math.max(0, K * Math.exp(-r * T) - S * Math.exp(-q * T));
        if (price < intrinsic - 1e-9) return null;   // below arbitrage bound → stale/bad quote
        let lo = 0.005, hi = 5;
        if (bs(type, S, K, T, r, q, hi).price < price) return null;
        for (let i = 0; i < 80; i++) {
            const mid = (lo + hi) / 2;
            if (bs(type, S, K, T, r, q, mid).price > price) hi = mid; else lo = mid;
            if (hi - lo < 1e-5) break;
        }
        return (lo + hi) / 2;
    }

    // Annualized close-to-close historical volatility over the last `n` returns.
    function histVol(closes, n) {
        const c = (closes || []).filter(x => x > 0);
        if (c.length < 3) return null;
        const start = Math.max(1, c.length - n);
        const rets = [];
        for (let i = start; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
        if (rets.length < 2) return null;
        const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
        const v = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
        return Math.sqrt(v * 252);
    }

    // legs: [{ kind:'call'|'put'|'stock', side: +1 long / −1 short, qty (contracts or shares), strike, premium (per share), iv }]
    // Option legs use multiplier 100; stock legs use multiplier 1 and `premium` = entry price.
    const MULT = (leg) => leg.kind === 'stock' ? 1 : 100;
    function legPayoffAtExpiry(leg, ST) {
        const m = MULT(leg) * leg.qty * leg.side;
        if (leg.kind === 'stock') return m * (ST - leg.premium);
        const intrinsic = leg.kind === 'call' ? Math.max(0, ST - leg.strike) : Math.max(0, leg.strike - ST);
        return m * (intrinsic - leg.premium);
    }
    function payoffAtExpiry(legs, ST) { return legs.reduce((s, l) => s + legPayoffAtExpiry(l, ST), 0); }

    // Net debit (>0) / credit (<0) to open, in dollars.
    function netPremium(legs) {
        return legs.reduce((s, l) => s + MULT(l) * l.qty * l.side * l.premium, 0);
    }

    function analyze(legs, opts) {
        const S = opts.spot, sigma = opts.sigma, T = opts.T, r = opts.r || 0;
        const strikes = legs.filter(l => l.kind !== 'stock').map(l => l.strike);
        const lo = Math.max(0.01, Math.min(S, ...strikes) * 0.5), hi = Math.max(S, ...strikes) * 1.6;
        const N = 600, grid = [];
        for (let i = 0; i <= N; i++) { const x = lo + (hi - lo) * i / N; grid.push([x, payoffAtExpiry(legs, x)]); }
        // Unbounded detection from the slope beyond the outermost strike.
        const slopeHi = payoffAtExpiry(legs, hi * 2) - payoffAtExpiry(legs, hi);
        const slopeLo = payoffAtExpiry(legs, 0.0001) - payoffAtExpiry(legs, lo);   // as price → 0 (bounded below by 0)
        let maxP = -Infinity, minP = Infinity;
        for (const [, p] of grid) { if (p > maxP) maxP = p; if (p < minP) minP = p; }
        const atZero = payoffAtExpiry(legs, 0);
        maxP = Math.max(maxP, atZero); minP = Math.min(minP, atZero);
        const maxProfit = slopeHi > 1e-6 ? Infinity : maxP;
        const maxLoss = slopeHi < -1e-6 ? -Infinity : minP;
        const breakevens = [];
        for (let i = 1; i < grid.length; i++) {
            const [x0, p0] = grid[i - 1], [x1, p1] = grid[i];
            if ((p0 <= 0 && p1 > 0) || (p0 >= 0 && p1 < 0)) breakevens.push(+(x0 + (x1 - x0) * (-p0) / ((p1 - p0) || 1)).toFixed(2));
        }
        // Probability of profit at expiry: lognormal, drift r − σ²/2.
        let pop = null;
        if (sigma > 0 && T > 0) {
            const mu = Math.log(S) + (r - 0.5 * sigma * sigma) * T, sd = sigma * Math.sqrt(T);
            let acc = 0;
            const M = 2000, zLo = -6, zHi = 6;
            for (let i = 0; i < M; i++) {
                const z = zLo + (zHi - zLo) * (i + 0.5) / M;
                const ST = Math.exp(mu + sd * z);
                if (payoffAtExpiry(legs, ST) > 0) acc += npdf(z) * (zHi - zLo) / M;
            }
            pop = Math.min(1, Math.max(0, acc));
        }
        return { grid, maxProfit, maxLoss, breakevens, pop, netPremium: netPremium(legs), slopeLo };
    }

    // Position greeks (per strategy): Σ side·qty·mult·greek, for every sensitivity in greeksFull
    // (lambda is per contract only — a spread's net value can be ~0, making elasticity meaningless).
    const GREEK_KEYS = ['delta', 'gamma', 'theta', 'vega', 'rho', 'vanna', 'charm', 'vomma', 'veta', 'speed', 'zomma', 'color', 'ultima'];
    function strategyGreeks(legs, S, T, r, q) {
        const g = {};
        GREEK_KEYS.forEach(k => { g[k] = 0; });
        for (const l of legs) {
            const m = MULT(l) * l.qty * l.side;
            if (l.kind === 'stock') { g.delta += m; continue; }
            const b = greeksFull(l.kind, S, l.strike, T, r, q || 0, l.iv || 0.3);
            for (const k of GREEK_KEYS) g[k] += m * (b[k] || 0);
        }
        return g;
    }

    return { ncdf, npdf, bs, greeksFull, GREEK_KEYS, impliedVol, histVol, payoffAtExpiry, netPremium, analyze, strategyGreeks };
}));
