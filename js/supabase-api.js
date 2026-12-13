// ========== SUPABASE API - CRUD Operations via Supabase ==========

// Risk profile mappings
const RISK_LABELS_MAP = { high: 'גבוה', medium: 'בינוני', low: 'נמוך' };
const RISK_STOCK_PCT_MAP = { high: 80, medium: 50, low: 15 };
const RISK_BOND_PCT_MAP = { high: 20, medium: 50, low: 85 };

// ========== HELPER: map DB row (snake_case) to frontend object (camelCase) ==========

function _inferAssetClass(type) {
    if (type === 'bond') return 'Gov Bond';
    if (type === 'fund') return 'Money Market';
    return 'Stock';
}

function mapPortfolio(p) {
    // Legacy fallback: ?? only handles null/undefined, NOT 0.
    // If DB migration added cash_usd column with DEFAULT 0, existing rows have cash_usd=0
    // even though cash_balance has the real value. Detect this and migrate in-memory.
    let cashUsd = p.cash_usd ?? 0;
    let cashIls = p.cash_ils ?? 0;
    if (cashUsd === 0 && cashIls === 0 && (p.cash_balance || 0) > 0) {
        cashUsd = p.cash_balance;  // Legacy data: treat all cash_balance as USD
    }
    return {
        id: p.id,
        name: p.name,
        createdAt: p.created_at || null,
        risk: p.risk,
        riskLabel: p.risk_label,
        stockPct: p.stock_pct,
        bondPct: p.bond_pct,
        portfolioValue: p.portfolio_value,
        initialInvestment: p.initial_investment,
        cash: { usd: cashUsd, ils: cashIls },
        cashBalance: cashUsd + cashIls,  // backward compat — total across currencies
        performanceHistory: p.performance_history || [],
        holdings: (p.holdings || []).map(mapHolding)
    };
}

function mapHolding(h) {
    // Detect if the price stored in DB is just the purchase price (no live API data).
    // This happens when supaAddHolding couldn't fetch a live price and used the purchase price as placeholder.
    const purchasePrice = (h.cost_basis && h.shares > 0) ? h.cost_basis / h.shares : 0;
    const priceMatchesPurchase = purchasePrice > 0 && Math.abs(h.price - purchasePrice) < 0.01;

    return {
        id: h.id,
        ticker: h.ticker,
        name: h.name,
        type: h.type,
        typeLabel: h.type_label,
        sector: h.sector,
        allocationPct: h.allocation_pct,
        value: h.value,
        costBasis: h.cost_basis,
        shares: h.shares,
        price: h.price,
        previousClose: h.previous_close,
        _dbPrice: h.price,                 // what the DB row holds — lets price persistence skip no-op writes
        _dbPrev: h.previous_close,
        currency: h.currency,
        assetClass: h.asset_class || _inferAssetClass(h.type),
        bondType: h.bond_type || null,
        buyDate: h.buy_date || null,   // real purchase date ('YYYY-MM-DD') when known
        createdAt: h.created_at ? String(h.created_at).slice(0, 10) : null, // when the row was added (daily-P/L fallback)
        _livePriceResolved: (h.type !== 'stock') || !priceMatchesPurchase
    };
}

// ========== FETCH ALL CLIENTS ==========

// Concurrent callers (login submit + auth-state listener both boot the dashboard) share ONE
// in-flight request instead of each paying the full DB round-trip.
let _supaFetchClientsPending = null;
function supaFetchClients() {
    if (!_supaFetchClientsPending) _supaFetchClientsPending = _supaFetchClientsOnce().finally(() => { _supaFetchClientsPending = null; });
    return _supaFetchClientsPending;
}
async function _supaFetchClientsOnce() {
    // Use cached user ID from auth flow to avoid extra network call
    let userId = _cachedUserId || getCachedUserId();

    // Fallback: fetch from Supabase only if no cached ID
    if (!userId) {
        const { data: { user } } = await supabaseClient.auth.getUser();
        // No resolved session yet → return null (NOT []), so the caller keeps the cached
        // portfolios instead of wiping the UI on a transient auth race.
        if (!user) return null;
        userId = user.id;
        _cachedUserId = userId;
    }

    const { data, error } = await supabaseClient
        .from('portfolios')
        .select('*, holdings(*)')
        .eq('user_id', userId)
        .order('id', { ascending: true });

    // A QUERY ERROR (network/timeout) must NOT look like "0 portfolios" — return null so
    // the caller preserves the existing list. Only a successful empty result clears the UI.
    if (error) { console.error('supaFetchClients:', error.message); return null; }
    return Array.isArray(data) ? data.map(mapPortfolio) : null;
}

// ========== FETCH SINGLE CLIENT ==========

async function supaFetchClient(clientId) {
    const { data, error } = await supabaseClient
        .from('portfolios')
        .select('*, holdings(*)')
        .eq('id', clientId)
        .single();

    if (error) { console.error('supaFetchClient:', error.message); return null; }
    return mapPortfolio(data);
}

// ========== CLIENT CRUD ==========

async function supaAddClient(name, cashUsd = 0, cashIls = 0) {
    console.log('supaAddClient: starting, name=', name, 'cashUsd=', cashUsd, 'cashIls=', cashIls);

    const { data: { user }, error: authErr } = await supabaseClient.auth.getUser();
    if (authErr) { console.error('supaAddClient: auth error:', authErr.message); return null; }
    if (!user) { console.error('supaAddClient: no user session'); return null; }

    // FX-convert ILS cash to USD for portfolio_value and initial_investment
    const ilsFx = (typeof getFxRate === 'function') ? getFxRate('ILS', 'USD') : (1 / 3.7);
    const totalCashUsd = cashUsd + cashIls * ilsFx;
    const totalCashRaw = cashUsd + cashIls; // backward compat for cash_balance column

    // New portfolio starts with only cash → 0% stocks → risk = low
    // Seed performance_history with an initial snapshot so charts have a starting point
    const now = new Date();
    const initialSnapshot = totalCashUsd > 0 ? [{
        date: now.toLocaleDateString('he-IL'),
        value: totalCashUsd,
        returnPct: 0,
        year: now.getFullYear(),
        month: now.getMonth(),
        yearLabel: now.getFullYear().toString(),
        monthLabel: now.toLocaleDateString('he-IL', { month: 'short', year: 'numeric' })
    }] : [];

    const insertPayload = {
        user_id: user.id,
        name,
        risk: 'low',
        risk_label: 'נמוך',
        stock_pct: 0,
        bond_pct: 0,
        portfolio_value: totalCashUsd,
        initial_investment: totalCashUsd,
        cash_balance: totalCashRaw,
        cash_usd: cashUsd,
        cash_ils: cashIls,
        performance_history: initialSnapshot
    };
    console.table(insertPayload);

    const { data, error } = await supabaseClient
        .from('portfolios')
        .insert(insertPayload)
        .select('*, holdings(*)')
        .single();

    if (error) {
        console.error('supaAddClient INSERT failed:', error.message, '| code:', error.code, '| details:', error.details);
        // If cash_usd/cash_ils columns don't exist yet, retry without them
        if (error.message && error.message.includes('cash_usd')) {
            console.warn('supaAddClient: cash_usd column missing — retrying without currency columns');
            delete insertPayload.cash_usd;
            delete insertPayload.cash_ils;
            insertPayload.cash_balance = totalCashRaw;
            const retry = await supabaseClient
                .from('portfolios')
                .insert(insertPayload)
                .select('*, holdings(*)')
                .single();
            if (retry.error) { console.error('supaAddClient retry failed:', retry.error.message); return null; }
            console.log('supaAddClient: retry succeeded (without currency columns)');
            return mapPortfolio(retry.data);
        }
        return null;
    }
    console.log('supaAddClient: success, id=', data.id);
    return mapPortfolio(data);
}

// Create portfolio with initial holdings in one go (BATCH optimized)
// ZERO external API calls during creation — uses purchase price as placeholder.
// Live prices are fetched AFTER creation by the normal updatePricesFromAPI cycle.
// Total: 1 portfolio insert + 1 bulk holdings insert + 1 recalc + 1 fetch = ~5 Supabase calls
async function supaAddClientWithHoldings(name, cashUsd, cashIls, holdings, onProgress, brokerTxs) {
    const TYPE_LABELS = { stock: 'מניה', bond: 'אג"ח', fund: 'קרן נאמנות', mmf: 'כספית' };

    // --- Step 1: Create the empty portfolio shell (1 Supabase call) ---
    if (onProgress) onProgress('יוצר תיק...');
    const portfolio = await supaAddClient(name, cashUsd, cashIls);
    if (!portfolio) return null;

    // Broker import: record the REAL ILS→USD conversions so the FX-adjusted return
    // uses this portfolio's true average dollar purchase rate (no placeholder).
    if (brokerTxs && brokerTxs.length && typeof addClientFxBasis === 'function') {
        for (const t of brokerTxs) {
            if (t.kind === 'fx' && t.usd > 0 && t.fxRate > 0) addClientFxBasis(portfolio.id, t.usd, t.fxRate);
        }
    }

    const _ilsFxBatch = (typeof getFxRate === 'function') ? getFxRate('ILS', 'USD') : (1 / 3.7);
    const totalCashUsdBatch = cashUsd + cashIls * _ilsFxBatch;

    // --- Step 2: Build all holding rows in memory (NO API calls) ---
    if (onProgress) onProgress(`מכין ${holdings.length} נכסים...`);

    // Use only the in-memory priceCache (already populated from dashboard).
    // If a ticker isn't cached, use purchase price as placeholder.
    // The post-creation price refresh will update them within seconds.
    const aggregated = new Map();
    let totalHoldingsCost = 0;
    const buyDates = {}; // ticker → earliest 'YYYY-MM-DD' purchase date (from file/manual input)

    for (const h of holdings) {
        const type = h.type || 'stock';
        const isStock = type === 'stock' || type === 'fund';
        const rawTicker = (h.ticker || '').toUpperCase().trim();
        const ticker = isStock
            ? rawTicker
            : (rawTicker || ('BOND_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4)));
        const isIsraeli = h.currency === 'ILS' || h.currency === 'ILA'
            || rawTicker.endsWith('.TA') || /^\d{7,9}$/.test(rawTicker);
        const currency = isIsraeli ? 'ILS' : (h.currency || (isStock ? 'USD' : 'ILS'));

        // Check in-memory cache only (instant, no network)
        const cached = (typeof priceCache !== 'undefined') ? priceCache[ticker] : null;
        const currentPrice = (cached && cached.price) ? cached.price : h.price;
        const previousClose = (cached && cached.previousClose) ? cached.previousClose : h.price;
        const costBasis = h.price * h.quantity;
        totalHoldingsCost += costBasis;

        if (h.buyDate && (!buyDates[ticker] || h.buyDate < buyDates[ticker])) buyDates[ticker] = h.buyDate;

        if (aggregated.has(ticker)) {
            const existing = aggregated.get(ticker);
            existing.shares += h.quantity;
            existing.cost_basis += costBasis;
            existing.value = currentPrice * existing.shares;
        } else {
            aggregated.set(ticker, {
                portfolio_id: portfolio.id,
                ticker,
                name: isStock ? (h.stockName || ticker) : ((h.bondName || '').trim()),
                type,
                type_label: TYPE_LABELS[type] || type,
                sector: (type === 'stock') ? (SECTOR_MAP[ticker] || SECTOR_MAP[ticker.replace('.TA', '')] || 'Other') : null,
                allocation_pct: 0,
                value: currentPrice * h.quantity,
                cost_basis: costBasis,
                shares: h.quantity,
                price: currentPrice,
                previous_close: previousClose,
                currency,
                asset_class: h.assetClass || _inferAssetClass(type)
            });
            // Only add bond_type if present (column may not exist in older schemas)
            if (h.bondType) aggregated.get(ticker).bond_type = h.bondType;
        }
    }

    const holdingRows = Array.from(aggregated.values());

    // Persist each holding's real purchase date (drives true chart history)
    holdingRows.forEach(r => { if (buyDates[r.ticker]) r.buy_date = buyDates[r.ticker]; });

    // --- Step 3: SINGLE bulk insert for all holdings (1 Supabase call) ---
    if (onProgress) onProgress('שומר נכסים...');
    let { error: bulkErr } = await supabaseClient
        .from('holdings')
        .insert(holdingRows);

    // Retry without buy_date if column doesn't exist
    if (bulkErr && bulkErr.message && bulkErr.message.includes('buy_date')) {
        console.warn('[supaAddClientWithHoldings] buy_date column missing — retrying without it');
        holdingRows.forEach(r => delete r.buy_date);
        const retry = await supabaseClient.from('holdings').insert(holdingRows);
        bulkErr = retry.error;
    }

    // Retry without bond_type if column doesn't exist. Strip ONLY bond_type — deleting
    // buy_date here too silently erased every purchase date in the batch, which made the
    // cards' "bought today" daily-baseline heuristic treat historical imports as
    // opened-today positions (the daily % then showed the TOTAL return).
    if (bulkErr && bulkErr.message && bulkErr.message.includes('bond_type')) {
        console.warn('[supaAddClientWithHoldings] bond_type column missing — retrying without it');
        holdingRows.forEach(r => { delete r.bond_type; });
        const retry = await supabaseClient.from('holdings').insert(holdingRows);
        bulkErr = retry.error;
    }

    if (bulkErr) {
        console.error('supaAddClientWithHoldings bulk insert failed:', bulkErr.message);
        await supabaseClient.from('portfolios').delete().eq('id', portfolio.id);
        return null;
    }

    // --- Step 4: Bulk-log transactions ---
    // Broker import → the FULL real history (every trade, FX conversion, deposit,
    // tax op and bonus, each at its true date) replaces the synthesized aggregate.
    const _buyDateIso = (t) => buyDates[t] ? new Date(buyDates[t] + 'T12:00:00').toISOString() : null;
    let txRows;
    if (brokerTxs && brokerTxs.length) {
        txRows = brokerTxs.map(t => {
            const created = new Date(t.date + 'T12:00:00').toISOString();
            const base = { portfolio_id: portfolio.id, created_at: created, currency: t.currency || 'ILS' };
            switch (t.kind) {
                case 'buy':
                case 'secdeposit':
                    return { ...base, type: 'buy', ticker: t.ticker, name: t.stockName || t.ticker, asset_type: 'stock', shares: t.shares, price: t.unitCost || t.price, total: t.shares * (t.unitCost || t.price), description: t.kind === 'secdeposit' ? 'העברת נייר ערך לתיק' : (t.fee ? `כולל עמלה ${t.fee}` : null) };
                case 'sell':
                    return { ...base, type: 'sell', ticker: t.ticker, name: t.stockName || t.ticker, asset_type: 'stock', shares: t.shares, price: t.price, total: t.shares * t.price, description: t.fee ? `כולל עמלה ${t.fee}` : null };
                case 'fx':
                    return { ...base, type: 'fx', ticker: '-', name: `המרת מט"ח: $${t.usd} בשער ${(t.fxRate || 0).toFixed(3)}`, asset_type: 'cash', shares: 0, price: t.fxRate || 0, total: t.ils || 0, description: 'המרה משקלים לדולרים' };
                case 'deposit':
                    return { ...base, type: 'deposit', ticker: '-', name: t.name || 'הפקדה', asset_type: 'cash', shares: 0, price: 0, total: Math.abs(t.amount || 0), description: null };
                case 'withdraw':
                    return { ...base, type: 'withdraw', ticker: '-', name: t.name || 'משיכה', asset_type: 'cash', shares: 0, price: 0, total: Math.abs(t.amount || 0), description: null };
                case 'tax':
                    return { ...base, type: 'tax', ticker: '-', name: `${t.name} (${t.dirOut ? 'חיוב' : 'זיכוי'})`, asset_type: 'cash', shares: 0, price: 0, total: Math.abs(t.amount || 0), description: 'פעולת מס מדוח הברוקר' };
                case 'bonus':
                    return { ...base, type: 'bonus', ticker: '-', name: t.name || 'הטבה', asset_type: 'cash', shares: 0, price: 0, total: Math.abs(t.amount || 0), description: 'הטבה — ' + (t.name || '') };
                default:
                    return null;
            }
        }).filter(Boolean);
    } else {
        txRows = holdingRows.map(row => {
            const tx = {
                portfolio_id: portfolio.id,
                type: 'buy',
                ticker: row.ticker,
                name: row.name,
                asset_type: row.type,
                currency: row.currency || 'USD',
                shares: row.shares,
                price: row.cost_basis / row.shares,
                total: row.cost_basis
            };
            const iso = _buyDateIso(row.ticker);
            if (iso) tx.created_at = iso; // backdate to the actual purchase
            return tx;
        });
    }

    // Supabase transaction log (awaited — must persist before proceeding).
    // NOTE: the old _saveTransactionLocal localStorage mirror was removed in the
    // Supabase-first migration — calling it here crashed portfolio creation.
    if (_supaTransactionsAvailable) {
        try {
            const { error } = await supabaseClient.from('transactions').insert(txRows);
            if (error) {
                if (error.message && error.message.includes('transactions')) {
                    _supaTransactionsAvailable = false;
                    console.warn('[supaAddClientWithHoldings] Transactions table unavailable:', error.message);
                } else {
                    console.error('[supaAddClientWithHoldings] Batch tx insert failed:', error.message);
                }
            } else {
                console.log(`[supaAddClientWithHoldings] ✓ ${txRows.length} transactions persisted to Supabase`);
            }
        } catch (e) {
            console.error('[supaAddClientWithHoldings] Batch tx insert exception:', e.message);
        }
    }

    // --- Step 5: Finalize — update totals + recalc + snapshot (3 Supabase calls) ---
    if (onProgress) onProgress('מחשב תיק...');
    // FX-convert holdings cost to USD before summing with cash
    const totalHoldingsCostUsd = [...aggregated.values()].reduce((s, h) => {
        const fx = (typeof getFxRate === 'function') ? getFxRate(h.currency || 'USD', 'USD') : 1;
        return s + (h.cost_basis || 0) * fx;
    }, 0);
    const totalInvestment = totalCashUsdBatch + totalHoldingsCostUsd;
    const finalUpdate = { initial_investment: totalInvestment };

    // Earliest purchase date = the portfolio's real opening date:
    // backdate created_at and seed performance_history there, so returns and
    // charts start from the day the first stock was actually bought.
    const allBuyDates = Object.values(buyDates).sort();
    if (allBuyDates.length) {
        const od = new Date(allBuyDates[0] + 'T12:00:00');
        finalUpdate.created_at = od.toISOString();
        finalUpdate.performance_history = [{
            date: od.toLocaleDateString('he-IL'),
            value: totalInvestment,
            returnPct: 0,
            year: od.getFullYear(),
            month: od.getMonth(),
            yearLabel: od.getFullYear().toString(),
            monthLabel: od.toLocaleDateString('he-IL', { month: 'short', year: 'numeric' })
        }];
    }

    let { error: finalErr } = await supabaseClient
        .from('portfolios')
        .update(finalUpdate)
        .eq('id', portfolio.id);
    if (finalErr && finalUpdate.created_at) {
        // created_at may be protected in some schemas — never lose initial_investment over it
        console.warn('[supaAddClientWithHoldings] created_at backdate rejected:', finalErr.message);
        delete finalUpdate.created_at;
        await supabaseClient.from('portfolios').update(finalUpdate).eq('id', portfolio.id);
    }

    await supaRecalcClient(portfolio.id);
    await supaRecordPerformanceSnapshot(portfolio.id);
    return await supaFetchClient(portfolio.id);
}

async function supaEditClient(clientId, name) {
    // Fetch current data for logging the change
    const { data: current } = await supabaseClient
        .from('portfolios')
        .select('name')
        .eq('id', clientId)
        .single();

    const updateData = {};
    if (name) updateData.name = name;

    const { data, error } = await supabaseClient
        .from('portfolios')
        .update(updateData)
        .eq('id', clientId)
        .select('*, holdings(*)')
        .single();

    if (error) { console.error('supaEditClient:', error.message); return null; }

    // Log settings change (best-effort)
    try {
        const changes = [];
        if (current && name && name !== current.name) changes.push(`שם: ${current.name} → ${name}`);
        if (changes.length > 0) {
            await supaLogTransaction(clientId, {
                type: 'edit_settings',
                ticker: '-',
                name: name || current?.name || '',
                asset_type: 'cash',
                shares: 0,
                price: 0,
                total: 0,
                description: changes.join(', ')
            });
        }
    } catch (e) { console.warn('Edit settings log failed:', e.message); }

    return mapPortfolio(data);
}

async function supaDeleteClient(clientId) {
    const { error } = await supabaseClient
        .from('portfolios')
        .delete()
        .eq('id', clientId);

    if (error) { console.error('supaDeleteClient:', error.message); return null; }
    return { success: true };
}

// ========== HOLDING CRUD ==========

async function supaAddHolding(clientId, holdingData) {
    const { type, ticker: rawTicker, bondName, price, quantity } = holdingData;

    let holdingTicker, name, sector, currency, currentPrice, previousClose;

    const TYPE_LABELS = { stock: 'מניה', bond: 'אג"ח', fund: 'קרן נאמנות', mmf: 'כספית' };

    // --- Detect Israeli security (7-9 digit numeric, .TA suffix, or ILS currency) ---
    const tickerUpper = (rawTicker || '').toUpperCase().trim();
    const isIsraeliNumeric = /^\d{7,9}$/.test(tickerUpper);
    const isIsraeli = holdingData.currency === 'ILS' || holdingData.currency === 'ILA'
        || tickerUpper.endsWith('.TA') || tickerUpper.endsWith('.TASE')
        || isIsraeliNumeric;

    if (type === 'stock' || type === 'fund') {
        holdingTicker = tickerUpper;
        name = holdingData.stockName || holdingTicker;
        sector = type === 'stock' ? (SECTOR_MAP[holdingTicker] || (SECTOR_MAP[holdingTicker.replace('.TA', '')] || 'Other')) : null;
        currency = isIsraeli ? 'ILS' : (holdingData.currency || 'USD');

        // Use real market price from priceCache if available, otherwise fetch live
        let cached = (typeof priceCache !== 'undefined') ? priceCache[holdingTicker] : null;

        // If priceCache is empty for this ticker (e.g. brand-new user), fetch live
        // Pass currency so fetchSingleTickerPrice can detect Israeli assets correctly
        if ((!cached || !cached.price) && typeof fetchSingleTickerPrice === 'function') {
            try {
                cached = await fetchSingleTickerPrice(holdingTicker, currency);
            } catch (e) {
                console.warn('[supaAddHolding] Live price fetch failed for', holdingTicker, e.message);
            }
        }

        if (cached && cached.price) {
            currentPrice = cached.price;
            previousClose = cached.previousClose || cached.price;
        } else {
            currentPrice = price;
            previousClose = price;
            console.warn(`[supaAddHolding] No live price for ${holdingTicker} — using purchase price as placeholder`);
        }
    } else {
        // --- BOND: use the actual rawTicker (not BOND_timestamp) so we can match for aggregation ---
        holdingTicker = tickerUpper || ('BOND_' + Date.now());
        name = (bondName || '').trim() || holdingData.stockName || holdingTicker;
        sector = null;
        currency = isIsraeli ? 'ILS' : (holdingData.currency || 'ILS');

        // Try to fetch a live bond price via Yahoo Finance
        let cached = (typeof priceCache !== 'undefined') ? priceCache[holdingTicker] : null;
        if ((!cached || !cached.price) && typeof fetchSingleTickerPrice === 'function') {
            try {
                cached = await fetchSingleTickerPrice(holdingTicker, currency, price);
            } catch (e) {
                console.warn('[supaAddHolding] Bond price fetch failed for', holdingTicker, e.message);
            }
        }

        if (cached && cached.price && !cached.unavailable) {
            currentPrice = cached.price;
            previousClose = cached.previousClose || cached.price;
        } else {
            currentPrice = price;
            previousClose = price;
        }
    }

    // Bond sub-type (government / corporate) — auto-detected by classifyAsset
    const bondType = holdingData.bondType || null;

    const costBasis = price * quantity;

    // --- Aggregation: check if same ticker already exists in portfolio ---
    const { data: existing } = await supabaseClient
        .from('holdings')
        .select('*')
        .eq('portfolio_id', clientId)
        .eq('ticker', holdingTicker)
        .single();

    if (existing) {
        const newShares = existing.shares + quantity;
        const newCostBasis = existing.cost_basis + costBasis;
        const newValue = currentPrice * newShares;

        const { error } = await supabaseClient
            .from('holdings')
            .update({
                shares: newShares,
                cost_basis: newCostBasis,
                price: currentPrice,
                previous_close: previousClose,
                value: newValue
            })
            .eq('id', existing.id);

        if (error) { console.error('supaAddHolding (aggregate):', error.message); return null; }

        await supaLogTransaction(clientId, {
            type: 'buy', ticker: holdingTicker, name, asset_type: type,
            currency, shares: quantity, price, total: costBasis
        });

        await supaRecalcClient(clientId);
        return await supaFetchClient(clientId);
    }

    // --- New holding — insert fresh row ---
    const value = currentPrice * quantity;

    const assetClass = holdingData.assetClass || _inferAssetClass(type);

    const insertPayload = {
        portfolio_id: clientId,
        ticker: holdingTicker,
        name,
        type,
        type_label: TYPE_LABELS[type] || type,
        sector,
        allocation_pct: 0,
        value,
        cost_basis: costBasis,
        shares: quantity,
        price: currentPrice,
        previous_close: previousClose,
        currency,
        asset_class: assetClass
    };
    // Only include bond_type if it has a value (column may not exist in older schemas)
    if (bondType) insertPayload.bond_type = bondType;

    let { error } = await supabaseClient
        .from('holdings')
        .insert(insertPayload);

    // Retry without bond_type if column doesn't exist
    if (error && error.message && error.message.includes('bond_type')) {
        console.warn('[supaAddHolding] bond_type column missing — retrying without it');
        delete insertPayload.bond_type;
        const retry = await supabaseClient.from('holdings').insert(insertPayload);
        error = retry.error;
    }

    if (error) { console.error('supaAddHolding:', error.message); return null; }

    await supaLogTransaction(clientId, {
        type: 'buy', ticker: holdingTicker, name, asset_type: type,
        currency, shares: quantity, price, total: costBasis
    });

    await supaRecalcClient(clientId);
    return await supaFetchClient(clientId);
}

async function supaEditHolding(clientId, holdingId, data) {
    const { name: newName, price: newPrice, quantity: newQty } = data;

    // Get current holding to check type and detect quantity reduction
    const { data: h, error: fetchErr } = await supabaseClient
        .from('holdings')
        .select('*')
        .eq('id', holdingId)
        .single();

    if (fetchErr || !h) { console.error('supaEditHolding fetch:', fetchErr?.message); return null; }

    // If quantity decreased, transfer sale proceeds to correct currency cash bucket
    if (newQty < h.shares) {
        const soldShares = h.shares - newQty;
        const saleProceeds = soldShares * h.price;
        const cashCol = (h.currency === 'ILS') ? 'cash_ils' : 'cash_usd';

        const { data: portfolio } = await supabaseClient
            .from('portfolios')
            .select('cash_usd, cash_ils')
            .eq('id', clientId)
            .single();

        if (portfolio) {
            const newCashInBucket = (portfolio[cashCol] || 0) + saleProceeds;
            const totalCash = (portfolio.cash_usd || 0) + (portfolio.cash_ils || 0) + saleProceeds;
            await supabaseClient
                .from('portfolios')
                .update({ [cashCol]: newCashInBucket, cash_balance: totalCash })
                .eq('id', clientId);
        }
    }

    const updateData = {
        cost_basis: newPrice * newQty,
        shares: newQty,
        value: h.price * newQty
    };

    if (h.type === 'stock') {
        updateData.ticker = newName.toUpperCase();
        updateData.name = updateData.ticker;
        updateData.sector = SECTOR_MAP[updateData.ticker] || 'Other';
    } else {
        updateData.name = newName;
    }

    const { error } = await supabaseClient
        .from('holdings')
        .update(updateData)
        .eq('id', holdingId);

    if (error) { console.error('supaEditHolding:', error.message); return null; }

    // Log edit action (best-effort, don't break if DB constraints reject it)
    try {
        const editChanges = [];
        if (newQty !== h.shares) editChanges.push(`כמות: ${h.shares} → ${newQty}`);
        if (Math.abs(newPrice - (h.cost_basis / h.shares)) > 0.01) editChanges.push(`מחיר: ${(h.cost_basis / h.shares).toFixed(2)} → ${newPrice.toFixed(2)}`);
        await supaLogTransaction(clientId, {
            type: 'edit_holding',
            ticker: h.ticker,
            name: h.name,
            asset_type: h.type,
            currency: h.currency || 'USD',
            shares: newQty,
            price: newPrice,
            total: newPrice * newQty,
            description: editChanges.join(', ')
        });
    } catch (e) { console.warn('Edit holding log failed:', e.message); }

    await supaRecalcClient(clientId);
    return await supaFetchClient(clientId);
}

async function supaRemoveHolding(clientId, holdingId) {
    // Fetch the holding to calculate sale proceeds
    const { data: holding, error: hErr } = await supabaseClient
        .from('holdings')
        .select('*')
        .eq('id', holdingId)
        .single();

    if (hErr || !holding) { console.error('supaRemoveHolding fetch:', hErr?.message); return null; }

    const saleProceeds = holding.shares * holding.price;
    const cashCol = (holding.currency === 'ILS') ? 'cash_ils' : 'cash_usd';

    // Get current cash balances and add sale proceeds to correct currency bucket
    const { data: portfolio, error: pErr } = await supabaseClient
        .from('portfolios')
        .select('cash_usd, cash_ils')
        .eq('id', clientId)
        .single();

    if (!pErr && portfolio) {
        const newCashInBucket = (portfolio[cashCol] || 0) + saleProceeds;
        const totalCash = (portfolio.cash_usd || 0) + (portfolio.cash_ils || 0) + saleProceeds;
        await supabaseClient
            .from('portfolios')
            .update({ [cashCol]: newCashInBucket, cash_balance: totalCash })
            .eq('id', clientId);
    }

    // Log sell transaction
    await supaLogTransaction(clientId, {
        type: 'sell',
        ticker: holding.ticker,
        name: holding.name,
        asset_type: holding.type,
        currency: holding.currency || 'USD',
        shares: holding.shares,
        price: holding.price,
        total: saleProceeds
    });

    // Delete the holding
    const { error } = await supabaseClient
        .from('holdings')
        .delete()
        .eq('id', holdingId);

    if (error) { console.error('supaRemoveHolding:', error.message); return null; }

    await supaRecalcClient(clientId);
    return await supaFetchClient(clientId);
}

// ========== RECALCULATE CLIENT TOTALS ==========

async function supaRecalcClient(clientId) {
    // A recalc cycle still running when the user logs out must stop here — as an anonymous
    // client the reads come back empty (406) and the totals would be computed from nothing.
    if (!supabaseConnected) return;
    // Fetch holdings + portfolio cash in parallel (2 queries instead of sequential)
    const [holdingsRes, portfolioRes] = await Promise.all([
        supabaseClient.from('holdings').select('*').eq('portfolio_id', clientId),
        supabaseClient.from('portfolios').select('cash_usd, cash_ils').eq('id', clientId).single()
    ]);

    if (holdingsRes.error) return;
    const holdings = holdingsRes.data;
    const cashUsd = portfolioRes.data?.cash_usd ?? 0;
    const cashIls = portfolioRes.data?.cash_ils ?? 0;

    // FX-aware valuation: convert all holdings + cash to display currency (USD)
    const displayCurrency = 'USD';
    let holdingsValue = 0;
    holdings.forEach(h => {
        const currency = h.currency || 'USD';
        const nativeValue = h.shares * h.price;
        const fxRate = (typeof getFxRate === 'function') ? getFxRate(currency, displayCurrency) : 1;
        holdingsValue += nativeValue * fxRate;
    });

    // Convert cash buckets to display currency
    const cashUsdConverted = (typeof convertToDisplayCurrency === 'function')
        ? convertToDisplayCurrency(cashUsd, 'USD', displayCurrency) : cashUsd;
    const cashIlsConverted = (typeof convertToDisplayCurrency === 'function')
        ? convertToDisplayCurrency(cashIls, 'ILS', displayCurrency) : cashIls;
    const totalCashConverted = cashUsdConverted + cashIlsConverted;

    const totalValue = holdingsValue + totalCashConverted;

    // Update all holdings in parallel (not one-by-one)
    // Store native-currency value in DB (value column), allocation uses FX-converted total
    await Promise.all(holdings.map(h => {
        const nativeValue = h.shares * h.price;
        const currency = h.currency || 'USD';
        const fxRate = (typeof getFxRate === 'function') ? getFxRate(currency, displayCurrency) : 1;
        const convertedValue = nativeValue * fxRate;
        const allocationPct = totalValue > 0 ? (convertedValue / totalValue * 100) : 0;
        return supabaseClient
            .from('holdings')
            .update({ value: nativeValue, allocation_pct: allocationPct })
            .eq('id', h.id);
    }));

    // Calculate portfolio totals
    let stockPct = 0, bondPct = 0;
    if (totalValue > 0) {
        holdings.forEach(h => {
            const nativeValue = h.shares * h.price;
            const currency = h.currency || 'USD';
            const fxRate = (typeof getFxRate === 'function') ? getFxRate(currency, displayCurrency) : 1;
            const pct = (nativeValue * fxRate) / totalValue * 100;
            if (h.type === 'stock') stockPct += pct;
            else bondPct += pct;
        });
    }

    const totalCash = cashUsd + cashIls; // Raw sum for cash_balance column (backward compat)
    // FX-convert cost_basis to display currency (USD) — must match portfolio_value conversion
    const initialInvestment = holdings.reduce((s, h) => {
        const currency = h.currency || 'USD';
        const fxRate = (typeof getFxRate === 'function') ? getFxRate(currency, displayCurrency) : 1;
        return s + (h.cost_basis || 0) * fxRate;
    }, 0) + totalCashConverted;

    // Dynamic risk level based on actual stock allocation
    let risk, riskLabel;
    if (stockPct > 70) { risk = 'high'; riskLabel = 'גבוה'; }
    else if (stockPct >= 40) { risk = 'medium'; riskLabel = 'בינוני'; }
    else { risk = 'low'; riskLabel = 'נמוך'; }

    await supabaseClient
        .from('portfolios')
        .update({
            portfolio_value: totalValue,
            initial_investment: initialInvestment,
            cash_balance: totalCash,
            stock_pct: stockPct,
            bond_pct: bondPct,
            risk,
            risk_label: riskLabel
        })
        .eq('id', clientId);
}

// ========== PERFORMANCE HISTORY SNAPSHOT ==========

// Records a daily snapshot of portfolio value for chart display.
// Called after price refresh — max 1 snapshot per day per portfolio.
async function supaRecordPerformanceSnapshot(clientId) {
    // One snapshot per portfolio per day — once today's is confirmed, skip the DB read entirely.
    const _snapDay = new Date().toLocaleDateString('he-IL');
    const _snapKey = 'snap_done_' + clientId;
    try { if (localStorage.getItem(_snapKey) === _snapDay) return; } catch (e) { }
    const _markDone = () => { try { localStorage.setItem(_snapKey, _snapDay); } catch (e) { } };
    try {
        const { data: portfolio } = await supabaseClient
            .from('portfolios')
            .select('portfolio_value, initial_investment, performance_history')
            .eq('id', clientId)
            .single();

        if (!portfolio || !portfolio.portfolio_value) return;

        const history = portfolio.performance_history || [];
        const now = new Date();
        const dateStr = now.toLocaleDateString('he-IL'); // DD.MM.YYYY format

        // Skip if we already have a snapshot for today
        if (history.length > 0 && history[history.length - 1].date === dateStr) { _markDone(); return; }

        // Anomaly guard: a value that jumps >18% off the last snapshot is usually a
        // mid-load artifact (prices not applied yet) and would paint a permanent fake
        // cliff on the chart. Skip it ONCE — if the deviation is real (deposit, crash)
        // the next snapshot attempt records it normally.
        const prevSnap = history[history.length - 1];
        if (prevSnap && prevSnap.value > 0) {
            const dev = Math.abs(portfolio.portfolio_value - prevSnap.value) / prevSnap.value;
            const skipKey = `${clientId}_${dateStr}`;
            window._snapSkippedOnce = window._snapSkippedOnce || {};
            if (dev > 0.18 && !window._snapSkippedOnce[skipKey]) {
                window._snapSkippedOnce[skipKey] = true;
                console.warn(`[Snapshot] ${clientId}: value ${portfolio.portfolio_value.toFixed(0)} deviates ${(dev * 100).toFixed(1)}% from last snapshot ${prevSnap.value.toFixed(0)} — skipping once (mid-load artifact guard)`);
                return;
            }
        }

        const costBasis = portfolio.initial_investment || 1;
        const returnPct = ((portfolio.portfolio_value - costBasis) / costBasis) * 100;

        const snapshot = {
            date: dateStr,
            value: portfolio.portfolio_value,
            returnPct: parseFloat(returnPct.toFixed(2)),
            year: now.getFullYear(),
            month: now.getMonth(),
            yearLabel: now.getFullYear().toString(),
            monthLabel: now.toLocaleDateString('he-IL', { month: 'short', year: 'numeric' })
        };

        history.push(snapshot);

        // Keep max 1825 points (~5 years of daily data)
        if (history.length > 1825) history.splice(0, history.length - 1825);

        const { error: snapErr } = await supabaseClient
            .from('portfolios')
            .update({ performance_history: history })
            .eq('id', clientId);
        if (!snapErr) _markDone();
    } catch (e) {
        console.warn('supaRecordPerformanceSnapshot error:', e.message);
    }
}

// ========== TRANSACTION LOG (Supabase primary, localStorage backup) ==========

// Optimistic: assume table exists. _probeTransactionsTable() will disable if not found.
let _supaTransactionsAvailable = true;
let _supaTransactionsProbed = false;
let _lastProbeTime = 0;

const _TRANSACTIONS_CREATE_SQL =
    'CREATE TABLE IF NOT EXISTS transactions (\n' +
    '  id BIGSERIAL PRIMARY KEY,\n' +
    '  portfolio_id BIGINT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,\n' +
    '  created_at TIMESTAMPTZ DEFAULT NOW(),\n' +
    '  type TEXT NOT NULL,\n' +
    '  ticker TEXT DEFAULT \'-\',\n' +
    '  name TEXT DEFAULT \'\',\n' +
    '  asset_type TEXT DEFAULT \'stock\',\n' +
    '  currency TEXT DEFAULT \'USD\',\n' +
    '  shares NUMERIC DEFAULT 0,\n' +
    '  price NUMERIC DEFAULT 0,\n' +
    '  total NUMERIC DEFAULT 0,\n' +
    '  realized_pnl NUMERIC DEFAULT NULL,\n' +
    '  description TEXT DEFAULT NULL\n' +
    ');\n\n' +
    'ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;\n\n' +
    'CREATE POLICY "Users can manage their portfolio transactions"\n' +
    '  ON transactions FOR ALL\n' +
    '  USING (portfolio_id IN (SELECT id FROM portfolios WHERE user_id = auth.uid()))\n' +
    '  WITH CHECK (portfolio_id IN (SELECT id FROM portfolios WHERE user_id = auth.uid()));';

// Probe the transactions table. Can be called multiple times — re-probes if table was unavailable
// and at least 10 seconds have passed since the last probe attempt.
async function _probeTransactionsTable(forceReprobe = false) {
    const now = Date.now();

    // Skip re-probe if already available and probed
    if (_supaTransactionsProbed && _supaTransactionsAvailable && !forceReprobe) {
        return true;
    }

    // Throttle re-probes to every 10 seconds to avoid hammering the DB
    if (_supaTransactionsProbed && !forceReprobe && (now - _lastProbeTime) < 10000) {
        return _supaTransactionsAvailable;
    }

    _supaTransactionsProbed = true;
    _lastProbeTime = now;

    try {
        const { error } = await supabaseClient
            .from('transactions')
            .select('id')
            .limit(1);

        if (error) {
            _supaTransactionsAvailable = false;
            console.warn('[Transactions] Supabase table not available:', error.message);
            console.info('[Transactions] To create the table, run this SQL in Supabase SQL Editor:\n\n' + _TRANSACTIONS_CREATE_SQL);
        } else {
            _supaTransactionsAvailable = true;
            console.log('[Transactions] Supabase table available — persistent history enabled');
            // Migrate any orphaned localStorage transactions to Supabase in background
            _migrateLocalTransactions();
        }
    } catch (e) {
        _supaTransactionsAvailable = false;
    }

    return _supaTransactionsAvailable;
}

// Migrate localStorage transactions to Supabase, then DELETE from localStorage.
// Called once per session when the transactions table is confirmed available.
async function _migrateLocalTransactions() {
    try {
        const keysToMigrate = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith('portfolio_transactions_')) {
                keysToMigrate.push(key);
            }
        }

        if (keysToMigrate.length === 0) return;

        for (const key of keysToMigrate) {
            const portfolioId = parseInt(key.replace('portfolio_transactions_', ''));
            if (!portfolioId || isNaN(portfolioId)) {
                localStorage.removeItem(key); // corrupt key — delete
                continue;
            }

            const localTx = JSON.parse(localStorage.getItem(key) || '[]');
            if (localTx.length === 0) {
                localStorage.removeItem(key);
                continue;
            }

            // Check if Supabase already has transactions for this portfolio
            const { count } = await supabaseClient
                .from('transactions')
                .select('id', { count: 'exact', head: true })
                .eq('portfolio_id', portfolioId);

            if (count && count > 0) {
                // DB already has data — localStorage is stale, delete it
                console.log(`[Migration] Portfolio ${portfolioId}: DB has ${count} records — deleting localStorage copy`);
                localStorage.removeItem(key);
                continue;
            }

            // DB is empty — push local data, then delete
            const rows = [...localTx].reverse().map(t => ({
                portfolio_id: portfolioId,
                created_at: t.created_at || new Date().toISOString(),
                type: t.type,
                ticker: t.ticker || '-',
                name: t.name || '',
                asset_type: t.asset_type || 'stock',
                currency: t.currency || 'USD',
                shares: t.shares ?? 0,
                price: t.price ?? 0,
                total: t.total ?? 0,
                realized_pnl: t.realized_pnl ?? null,
                description: t.description || null
            }));

            const { error } = await supabaseClient
                .from('transactions')
                .insert(rows);

            if (!error) {
                console.log(`[Migration] ✓ Pushed ${rows.length} transactions for portfolio ${portfolioId} to Supabase`);
            } else {
                console.warn(`[Migration] Insert failed for portfolio ${portfolioId}:`, error.message);
            }

            // Always delete localStorage — DB is now the single source of truth
            localStorage.removeItem(key);
        }
    } catch (e) {
        console.warn('[Migration] Error:', e.message);
    }
}

// ========== SYNC TOAST (visual confirmation) ==========

let _syncToastEl = null;
let _syncToastTimer = null;

function _showSyncToast(message, type = 'success') {
    if (!_syncToastEl) {
        _syncToastEl = document.createElement('div');
        _syncToastEl.className = 'sync-toast';
        document.body.appendChild(_syncToastEl);
    }
    clearTimeout(_syncToastTimer);
    _syncToastEl.textContent = message;
    _syncToastEl.className = `sync-toast ${type}`;
    // Trigger reflow for animation restart
    void _syncToastEl.offsetWidth;
    _syncToastEl.classList.add('visible');
    _syncToastTimer = setTimeout(() => {
        _syncToastEl.classList.remove('visible');
    }, type === 'info' ? 3600 : 2500);
}

// App-wide toast. Many modules call showToast(msg, type) guarded by `typeof showToast` — it was
// never defined, so those messages (chart limits, "no candles for this portfolio", correlation
// basket notices) were silently dropped and the buttons looked dead.
if (typeof window.showToast !== 'function') {
    window.showToast = function (message, type) {
        _showSyncToast(String(message || ''), type === 'error' ? 'error' : type === 'success' ? 'success' : 'info');
    };
}

// ── localStorage helpers (kept ONLY for one-time migration to Supabase) ──

function _localTxKey(portfolioId) {
    return `portfolio_transactions_${portfolioId}`;
}

function _getLocalTransactions(portfolioId) {
    try {
        return JSON.parse(localStorage.getItem(_localTxKey(portfolioId)) || '[]');
    } catch (e) {
        return [];
    }
}

function _clearLocalTransactions(portfolioId) {
    try { localStorage.removeItem(_localTxKey(portfolioId)); } catch (e) { /* ignore */ }
}

// ── DATABASE-FIRST: Log transaction to Supabase ──
// Returns { persisted: true } on success, { persisted: false, error } on failure.
// The caller MUST check the result — if persisted is false, the UI should roll back.

async function supaLogTransaction(portfolioId, txData) {
    // Re-probe if table was previously unavailable — it may have been created since
    if (!_supaTransactionsAvailable) {
        await _probeTransactionsTable(true);
    }
    if (!_supaTransactionsAvailable) {
        if (typeof _showSyncToast === 'function') _showSyncToast('טבלת פעולות לא זמינה — ראה קונסול להוראות יצירה', 'error');
        return { persisted: false, error: 'table_unavailable' };
    }

    const supaRecord = {
        portfolio_id: portfolioId,
        type: txData.type,
        ticker: txData.ticker || '-',
        name: txData.name || '',
        asset_type: txData.asset_type || 'stock',
        currency: txData.currency || 'USD',
        shares: txData.shares ?? 0,
        price: txData.price ?? 0,
        total: txData.total ?? 0,
        realized_pnl: txData.realized_pnl ?? null,
        description: txData.description || null
    };

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            let { error } = await supabaseClient
                .from('transactions')
                .insert(supaRecord);

            // Retry without currency if column doesn't exist yet
            if (error && error.message && error.message.includes('currency')) {
                delete supaRecord.currency;
                const retry = await supabaseClient.from('transactions').insert(supaRecord);
                error = retry.error;
            }

            if (!error) {
                console.log(`[supaLogTransaction] ✓ ${txData.type} ${txData.ticker} persisted`);
                return { persisted: true };
            }

            if (error.message && (error.message.includes('relation') || error.message.includes('transactions'))) {
                _supaTransactionsAvailable = false;
                break;
            }

            console.error(`[supaLogTransaction] Attempt ${attempt} failed:`, error.message);
            if (attempt < 2) await new Promise(r => setTimeout(r, 500));
        } catch (e) {
            console.error(`[supaLogTransaction] Attempt ${attempt} exception:`, e.message);
            if (attempt < 2) await new Promise(r => setTimeout(r, 500));
        }
    }

    if (typeof _showSyncToast === 'function') _showSyncToast('שגיאה בשמירת פעולה', 'error');
    return { persisted: false, error: 'insert_failed' };
}

// ── DATABASE-FIRST: Fetch transactions from Supabase (single source of truth) ──

async function supaFetchTransactions(portfolioId) {
    // Re-probe if table was previously unavailable
    if (!_supaTransactionsAvailable) {
        await _probeTransactionsTable(true);
    }
    if (!_supaTransactionsAvailable) {
        const empty = [];
        empty.unavailable = true;
        return empty;
    }

    try {
        const { data, error } = await supabaseClient
            .from('transactions')
            .select('*')
            .eq('portfolio_id', portfolioId)
            .order('created_at', { ascending: false });

        if (error) {
            if (error.message && error.message.includes('transactions')) {
                _supaTransactionsAvailable = false;
            }
            console.error('[supaFetchTransactions] Error:', error.message);
            return [];
        }

        return (data || []).map(mapTransaction);
    } catch (e) {
        console.error('[supaFetchTransactions] Exception:', e.message);
        return [];
    }
}

function mapTransaction(t) {
    return {
        id: t.id,
        portfolioId: t.portfolio_id,
        date: new Date(t.created_at),
        type: t.type,
        ticker: t.ticker || '-',
        name: t.name || '',
        assetType: t.asset_type || '',
        currency: t.currency || 'USD',
        shares: t.shares || 0,
        price: t.price || 0,
        total: t.total || 0,
        realizedPnl: t.realized_pnl || null,
        description: t.description || null
    };
}

// ========== SELL HOLDING (partial or full) ==========

async function supaSellHolding(clientId, holdingId, sellQty, sellPrice) {
    // Fetch the holding
    const { data: h, error: hErr } = await supabaseClient
        .from('holdings')
        .select('*')
        .eq('id', holdingId)
        .single();

    if (hErr || !h) { console.error('supaSellHolding fetch:', hErr?.message); return null; }

    if (sellQty > h.shares) { console.error('Cannot sell more than owned'); return null; }

    // Use user-entered sell price, fallback to current market price
    const actualSellPrice = sellPrice || h.price;
    const saleProceeds = sellQty * actualSellPrice;

    // Calculate realized P&L based on weighted average cost
    const avgCostPerShare = h.cost_basis / h.shares;
    const realizedPnL = (actualSellPrice - avgCostPerShare) * sellQty;

    // Add sale proceeds to correct currency cash bucket
    const cashCol = (h.currency === 'ILS') ? 'cash_ils' : 'cash_usd';
    const { data: portfolio } = await supabaseClient
        .from('portfolios')
        .select('cash_usd, cash_ils')
        .eq('id', clientId)
        .single();

    if (portfolio) {
        const newCashInBucket = (portfolio[cashCol] || 0) + saleProceeds;
        const totalCash = (portfolio.cash_usd || 0) + (portfolio.cash_ils || 0) + saleProceeds;
        await supabaseClient
            .from('portfolios')
            .update({ [cashCol]: newCashInBucket, cash_balance: totalCash })
            .eq('id', clientId);
    }

    // Log sell transaction (includes realized P&L)
    await supaLogTransaction(clientId, {
        type: 'sell', ticker: h.ticker, name: h.name, asset_type: h.type,
        currency: h.currency || 'USD',
        shares: sellQty, price: actualSellPrice, total: saleProceeds,
        realized_pnl: realizedPnL
    });

    if (sellQty === h.shares) {
        // Full sell — delete the holding
        await supabaseClient.from('holdings').delete().eq('id', holdingId);
    } else {
        // Partial sell — reduce shares, keep weighted avg cost
        const remainingShares = h.shares - sellQty;
        await supabaseClient
            .from('holdings')
            .update({
                shares: remainingShares,
                cost_basis: avgCostPerShare * remainingShares,
                value: h.price * remainingShares
            })
            .eq('id', holdingId);
    }

    await supaRecalcClient(clientId);
    return await supaFetchClient(clientId);
}

// ── BATCH SELL — many holdings of ONE portfolio in a handful of round-trips ──
// Same semantics as supaSellHolding (weighted-avg realized P&L, currency cash
// buckets, full-sell deletion, transaction log) but: ONE holdings fetch, parallel
// holding updates, ONE cash update with the summed proceeds, ONE batch transaction
// insert, ONE recalc + ONE re-fetch. ~6 round-trips instead of ~7 PER holding —
// this is what makes the bulk reduce / allocation fix fast.
// sales: [{ holdingId, qty, price? }]
async function supaSellHoldingsBatch(clientId, sales) {
    if (!sales || !sales.length) return null;

    const ids = sales.map(s => s.holdingId);
    const { data: holdings, error: hErr } = await supabaseClient
        .from('holdings').select('*').in('id', ids);
    if (hErr || !holdings || !holdings.length) { console.error('supaSellHoldingsBatch fetch:', hErr?.message); return null; }
    const byId = {}; holdings.forEach(h => { byId[h.id] = h; });

    // Compute everything up-front
    const proceeds = { cash_usd: 0, cash_ils: 0 };
    const holdingOps = [];
    const txRecords = [];
    for (const s of sales) {
        const h = byId[s.holdingId];
        if (!h) continue;
        const qty = Math.min(s.qty, h.shares);
        if (!(qty > 0)) continue;
        const price = s.price || h.price;
        const sale = qty * price;
        const avgCost = h.shares > 0 ? h.cost_basis / h.shares : 0;
        proceeds[(h.currency === 'ILS') ? 'cash_ils' : 'cash_usd'] += sale;
        txRecords.push({
            portfolio_id: clientId, type: 'sell', ticker: h.ticker || '-', name: h.name || '',
            asset_type: h.type || 'stock', currency: h.currency || 'USD',
            shares: qty, price, total: sale, realized_pnl: (price - avgCost) * qty, description: null,
        });
        if (qty >= h.shares) {
            holdingOps.push(supabaseClient.from('holdings').delete().eq('id', h.id));
        } else {
            const rem = h.shares - qty;
            holdingOps.push(supabaseClient.from('holdings')
                .update({ shares: rem, cost_basis: avgCost * rem, value: h.price * rem })
                .eq('id', h.id));
        }
    }
    if (!txRecords.length) return null;

    // ONE cash read + ONE cash write (sum of all proceeds)
    const { data: portfolio } = await supabaseClient
        .from('portfolios').select('cash_usd, cash_ils').eq('id', clientId).single();
    if (portfolio) {
        const newUsd = (portfolio.cash_usd || 0) + proceeds.cash_usd;
        const newIls = (portfolio.cash_ils || 0) + proceeds.cash_ils;
        await supabaseClient.from('portfolios')
            .update({ cash_usd: newUsd, cash_ils: newIls, cash_balance: newUsd + newIls })
            .eq('id', clientId);
    }

    // Holding updates in parallel + one batched transaction insert (best-effort)
    await Promise.all(holdingOps);
    try {
        if (_supaTransactionsAvailable) await supabaseClient.from('transactions').insert(txRecords);
    } catch (e) { console.warn('batch tx log failed:', e.message); }

    await supaRecalcClient(clientId);
    return await supaFetchClient(clientId);
}

