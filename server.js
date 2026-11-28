'use strict';

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const yf = require('yahoo-finance2');

const YahooFinance = yf.default;
const yahooFinance = new YahooFinance({
  suppressNotices: ['yahooSurvey', 'ripHistorical'],
});

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// In-Memory High-Speed Cache
// ---------------------------------------------------------------------------
const memoryCache = {
  bundle: null,
  bundleTime: 0,
  quotes: new Map(),      // symbol -> { data, time }
  histories: new Map(),   // symbol -> { data, time }
  rates: null,
  ratesTime: 0,
  twDirectory: null,      // Map<code, { code, name, market: 'TW'|'TWO', fullSymbol }>
  twDirectoryTime: 0,
};

// ---------------------------------------------------------------------------
// 伺服器暫存金庫 (6位數代碼，TTL 24h)
// 儲存層級（自動偵測）：
//  1. Upstash / Vercel KV REST API (KV_REST_API_URL / UPSTASH_REDIS_REST_URL)
//  2. Vercel Runtime Cache (@vercel/functions getCache) — 跨 Serverless 實例共用
//  3. 本機模式 (!VERCEL)：.vault_local.json 磁碟持久化 + 記憶體
// ---------------------------------------------------------------------------
const vaultStore = new Map(); // code -> { payload, label, createdAt, expiresAt }
const VAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 小時
const VAULT_TTL_SEC = Math.floor(VAULT_TTL_MS / 1000);
const VAULT_MAX_SLOTS = 500;
const VAULT_MAX_BYTES = 512 * 1024; // 每份 512 KB 上限
const LOCAL_VAULT_FILE = !process.env.VERCEL ? path.join(__dirname, '.vault_local.json') : null;

let vercelGetCache = null;
try {
  const vf = require('@vercel/functions');
  if (typeof vf.getCache === 'function') vercelGetCache = vf.getCache;
} catch (e) {
  // @vercel/functions optional fallback
}

function getVercelRequestContext() {
  try {
    return globalThis[Symbol.for('@vercel/request-context')]?.get?.() ?? {};
  } catch (e) {
    return {};
  }
}

function getRedisRestConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return (url && token) ? { url: url.replace(/\/+$/, ''), token } : null;
}

function hasSharedRuntimeCache() {
  if (!vercelGetCache) return false;
  if (getVercelRequestContext()?.cache) return true;
  return Boolean(
    process.env.RUNTIME_CACHE_ENDPOINT &&
    process.env.RUNTIME_CACHE_HEADERS &&
    process.env.RUNTIME_CACHE_DISABLE_BUILD_CACHE !== 'true'
  );
}

function getRuntimeVaultCache() {
  if (!vercelGetCache) return null;
  return vercelGetCache({
    namespace: 'le_vault_v1',
    keyHashFunction: (k) => String(k),
  });
}

function loadLocalVaultFromDisk() {
  if (!LOCAL_VAULT_FILE) return;
  try {
    if (!fs.existsSync(LOCAL_VAULT_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(LOCAL_VAULT_FILE, 'utf8'));
    const now = Date.now();
    Object.entries(raw || {}).forEach(([code, entry]) => {
      if (entry && entry.expiresAt > now) vaultStore.set(code, entry);
    });
  } catch (e) {
    console.warn('[Vault] Local load notice:', e.message);
  }
}

function saveLocalVaultToDisk() {
  if (!LOCAL_VAULT_FILE) return;
  try {
    const obj = {};
    for (const [code, entry] of vaultStore) obj[code] = entry;
    fs.writeFileSync(LOCAL_VAULT_FILE, JSON.stringify(obj), 'utf8');
  } catch (e) {
    console.warn('[Vault] Local save notice:', e.message);
  }
}

loadLocalVaultFromDisk();

function vaultCleanup() {
  const now = Date.now();
  let removed = false;
  for (const [code, entry] of vaultStore) {
    if (entry.expiresAt <= now) {
      vaultStore.delete(code);
      removed = true;
    }
  }
  if (removed) saveLocalVaultToDisk();
}

async function vaultGetEntry(code) {
  const redis = getRedisRestConfig();
  if (redis) {
    try {
      const r = await fetch(`${redis.url}/get/${encodeURIComponent(`vault:${code}`)}`, {
        headers: { Authorization: `Bearer ${redis.token}` },
      });
      if (r.ok) {
        const json = await r.json();
        if (json?.result) {
          return typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
        }
      }
    } catch (e) {
      console.warn('[Vault Redis GET]', e.message);
    }
  }

  if (hasSharedRuntimeCache()) {
    try {
      const cache = getRuntimeVaultCache();
      const entry = await cache.get(`vault:${code}`);
      if (entry) return entry;
    } catch (e) {
      console.warn('[Vault RuntimeCache GET]', e.message);
    }
  }

  vaultCleanup();
  return vaultStore.get(code) || null;
}

async function vaultSetEntry(code, entry) {
  const redis = getRedisRestConfig();
  if (redis) {
    const r = await fetch(`${redis.url}/set/${encodeURIComponent(`vault:${code}`)}?EX=${VAULT_TTL_SEC}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redis.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(entry),
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      throw new Error(`Redis 寫入失敗 (${r.status}): ${txt}`);
    }
    vaultStore.set(code, entry);
    return { backend: 'redis', ephemeral: false };
  }

  if (hasSharedRuntimeCache()) {
    const cache = getRuntimeVaultCache();
    await cache.set(`vault:${code}`, entry, {
      ttl: VAULT_TTL_SEC,
      name: `vault-${code}`,
    });
    vaultStore.set(code, entry);
    return { backend: 'runtime-cache', ephemeral: false };
  }

  // Local disk or Vercel ephemeral fallback
  if (vaultStore.size >= VAULT_MAX_SLOTS) {
    let oldest = null, oldestTime = Infinity;
    for (const [k, v] of vaultStore) {
      if (v.createdAt < oldestTime) { oldestTime = v.createdAt; oldest = k; }
    }
    if (oldest) vaultStore.delete(oldest);
  }
  vaultStore.set(code, entry);
  saveLocalVaultToDisk();
  return {
    backend: process.env.VERCEL ? 'memory-ephemeral' : 'local-disk',
    ephemeral: Boolean(process.env.VERCEL),
  };
}

async function vaultDeleteEntry(code) {
  vaultStore.delete(code);
  saveLocalVaultToDisk();
  if (hasSharedRuntimeCache()) {
    try { await getRuntimeVaultCache().delete(`vault:${code}`); } catch (_) {}
  }
}

async function vaultGenCode() {
  for (let attempts = 0; attempts < 50; attempts++) {
    const code = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
    const existing = await vaultGetEntry(code);
    if (!existing) return code;
  }
  return null;
}

const TTL_QUOTE = 20 * 1000;            // 20s for real-time quotes
const TTL_HISTORY = 30 * 60 * 1000;     // 30min for historical bars
const TTL_BUNDLE = 20 * 1000;           // 20s for unified bundle
const TTL_RATES = 5 * 60 * 1000;        // 5min for FX rates
const TTL_TW_DIR = 12 * 60 * 60 * 1000; // 12h for TWSE/TPEx Chinese name directory

// Static fallback dictionary for common TW stocks & ETFs (used before or if API fails)
const FALLBACK_TW_NAMES = {
  '0050':   { name: '元大台灣50',       market: 'TW' },
  '00631L': { name: '元大台灣50正2',    market: 'TW' },
  '00685L': { name: '群益臺灣加權正2',  market: 'TW' },
  '00663L': { name: '國泰臺灣加權正2',  market: 'TW' },
  '00675L': { name: '富邦臺灣加權正2',  market: 'TW' },
  '00632R': { name: '元大台灣50反1',    market: 'TW' },
  '0056':   { name: '元大高股息',       market: 'TW' },
  '00878':  { name: '國泰永續高股息',   market: 'TW' },
  '00919':  { name: '群益台灣精選高息', market: 'TW' },
  '00929':  { name: '復華台灣科技優息', market: 'TW' },
  '006208': { name: '富邦台50',         market: 'TW' },
  '00713':  { name: '元大台灣高息低波', market: 'TW' },
  '00757':  { name: '統一FANG+',        market: 'TW' },
  '00662':  { name: '富邦NASDAQ',       market: 'TW' },
  '00670L': { name: '富邦NASDAQ正2',    market: 'TW' },
  '00646':  { name: '元大S&P500',       market: 'TW' },
  '00647L': { name: '元大S&P500正2',    market: 'TW' },
  '00679B': { name: '元大美債20年',     market: 'TWO' },
  '00687B': { name: '國泰20年美債',     market: 'TWO' },
  '00937B': { name: '群益ESG投等債20+', market: 'TWO' },
  '2330':   { name: '台積電',           market: 'TW' },
  '2317':   { name: '鴻海',             market: 'TW' },
  '2454':   { name: '聯發科',           market: 'TW' },
  '2308':   { name: '台達電',           market: 'TW' },
  '2382':   { name: '廣達',             market: 'TW' },
  '2881':   { name: '富邦金',           market: 'TW' },
  '2882':   { name: '國泰金',           market: 'TW' },
  '2891':   { name: '中信金',           market: 'TW' },
  '2412':   { name: '中華電',           market: 'TW' },
  '5274':   { name: '信驊',             market: 'TWO' },
};

function buildBaseTwDirectory() {
  const map = new Map();
  Object.entries(FALLBACK_TW_NAMES).forEach(([code, info]) => {
    map.set(code, {
      code,
      name: info.name,
      market: info.market,
      fullSymbol: `${code}.${info.market}`,
    });
  });
  return map;
}

async function getTwDirectoryCached() {
  const now = Date.now();
  if (memoryCache.twDirectory && (now - memoryCache.twDirectoryTime < TTL_TW_DIR)) {
    return memoryCache.twDirectory;
  }

  const dir = memoryCache.twDirectory ? new Map(memoryCache.twDirectory) : buildBaseTwDirectory();
  const [twseRes, tpexRes] = await Promise.allSettled([
    fetch('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL', {
      signal: AbortSignal.timeout(4000),
    }).then(r => (r.ok ? r.json() : [])),
    fetch('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes', {
      signal: AbortSignal.timeout(4000),
    }).then(r => (r.ok ? r.json() : [])),
  ]);

  let updated = false;
  if (twseRes.status === 'fulfilled' && Array.isArray(twseRes.value)) {
    twseRes.value.forEach(row => {
      const code = String(row.Code || '').trim().toUpperCase();
      const name = String(row.Name || '').trim();
      if (code && name) {
        dir.set(code, { code, name, market: 'TW', fullSymbol: `${code}.TW` });
        updated = true;
      }
    });
  }
  if (tpexRes.status === 'fulfilled' && Array.isArray(tpexRes.value)) {
    tpexRes.value.forEach(row => {
      const code = String(row.SecuritiesCompanyCode || '').trim().toUpperCase();
      const name = String(row.CompanyName || '').trim();
      if (code && name) {
        dir.set(code, { code, name, market: 'TWO', fullSymbol: `${code}.TWO` });
        updated = true;
      }
    });
  }

  // Re-apply friendly core names so e.g. 00631L displays nicely
  Object.entries(FALLBACK_TW_NAMES).forEach(([code, info]) => {
    const existing = dir.get(code);
    if (!existing) {
      dir.set(code, { code, name: info.name, market: info.market, fullSymbol: `${code}.${info.market}` });
    }
  });

  memoryCache.twDirectory = dir;
  if (updated || !memoryCache.twDirectoryTime) {
    memoryCache.twDirectoryTime = now;
  }
  return dir;
}

function extractTwCode(symbol) {
  const m = String(symbol || '').trim().toUpperCase().match(/^(\d{4,6}[A-Z]*)\.(TW|TWO)$/);
  return m ? { code: m[1], suffix: m[2] } : null;
}

function localizeTwQuote(item, twDir) {
  if (!item || !item.symbol) return item;
  const parsed = extractTwCode(item.symbol);
  if (!parsed || !twDir) return item;
  const entry = twDir.get(parsed.code);
  if (entry && entry.name) {
    return {
      ...item,
      zhName: entry.name,
      shortName: entry.name,
      longName: entry.name,
      twMarket: entry.market === 'TWO' ? '上櫃' : '上市',
    };
  }
  return item;
}

function daysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d;
}

/**
 * Fetch history with cache
 */
async function fetchHistoryCached(symbol, daysBack = 400) {
  const now = Date.now();
  const cached = memoryCache.histories.get(symbol);
  if (cached && (now - cached.time < TTL_HISTORY)) {
    return cached.data;
  }

  const period1 = daysAgo(daysBack);
  try {
    const result = await yahooFinance.chart(symbol, {
      period1,
      interval: '1d',
    });

    const quotes = (result && result.quotes) ? result.quotes : [];
    const history = quotes
      .filter((q) => q.close != null)
      .map((q) => ({
        t: new Date(q.date).getTime(),
        c: q.adjClose || q.close,
      }));

    memoryCache.histories.set(symbol, { data: history, time: now });
    return history;
  } catch (err) {
    if (cached) return cached.data; // fallback to stale cache on network error
    throw err;
  }
}

/**
 * Fetch quotes with cache
 */
async function fetchQuotesCached(symbols) {
  const now = Date.now();
  const hasTw = symbols.some(s => /\.(TW|TWO)$/i.test(s) || /^\d{4,6}[A-Z]*$/i.test(s));
  const twDir = hasTw ? await getTwDirectoryCached().catch(() => buildBaseTwDirectory()) : null;

  // Map requested symbol -> canonical Yahoo symbol (handles OTC stocks queried as .TW or bare code)
  const reqToCanonical = new Map();
  const canonicalSymbols = [];
  symbols.forEach(rawSym => {
    let canonical = rawSym;
    const bareMatch = String(rawSym).trim().toUpperCase().match(/^(\d{4,6}[A-Z]*)$/);
    const twParsed = extractTwCode(rawSym);
    if (bareMatch && twDir) {
      const entry = twDir.get(bareMatch[1]);
      canonical = entry ? entry.fullSymbol : `${bareMatch[1]}.TW`;
    } else if (twParsed && twDir) {
      const entry = twDir.get(twParsed.code);
      if (entry) canonical = entry.fullSymbol;
    }
    reqToCanonical.set(rawSym, canonical);
    if (!canonicalSymbols.includes(canonical)) canonicalSymbols.push(canonical);
  });

  const toFetch = [];
  const canonicalResults = {};

  canonicalSymbols.forEach(sym => {
    const cached = memoryCache.quotes.get(sym);
    if (cached && (now - cached.time < TTL_QUOTE)) {
      canonicalResults[sym] = localizeTwQuote(cached.data, twDir);
    } else {
      toFetch.push(sym);
    }
  });

  if (toFetch.length > 0) {
    let list = [];
    try {
      const liveQuotes = await yahooFinance.quote(toFetch);
      list = Array.isArray(liveQuotes) ? liveQuotes : [liveQuotes];
    } catch (err) {
      console.warn('[Cache] Batch quote fallback to per-symbol:', err.message);
      const settled = await Promise.allSettled(toFetch.map(sym => yahooFinance.quote(sym)));
      list = settled
        .filter(r => r.status === 'fulfilled' && r.value)
        .map(r => r.value);
    }

    list.forEach(q => {
      if (q && q.symbol) {
        const p = q.regularMarketPrice ?? 0;
        const pc = q.regularMarketPreviousClose ?? p;
        const chg = q.regularMarketChange ?? (p - pc);
        const chgPct = q.regularMarketChangePercent ?? (pc ? (chg / pc) * 100 : 0);
        const item = localizeTwQuote({
          symbol: q.symbol,
          price: p,
          prevClose: pc,
          change: chg,
          changePct: chgPct,
          ...q
        }, twDir);
        memoryCache.quotes.set(q.symbol, { data: item, time: now });
        canonicalResults[q.symbol] = item;
      }
    });
  }

  const results = {};
  symbols.forEach(rawSym => {
    const canonical = reqToCanonical.get(rawSym);
    const data = canonicalResults[canonical];
    if (data) {
      results[rawSym] = canonical !== rawSym
        ? { ...data, requestedSymbol: rawSym, resolvedSymbol: canonical }
        : data;
    }
  });
  return results;
}

/**
 * Build Unified Fast Bundle
 */
async function getUnifiedBundle() {
  const now = Date.now();
  if (memoryCache.bundle && (now - memoryCache.bundleTime < TTL_BUNDLE)) {
    return memoryCache.bundle;
  }

  const allSymbols = ['0050.TW', '00631L.TW', '00685L.TW', 'QQQM', 'QLD', '^VIX', '^VIX3M', '^IRX'];

  // Parallel fetch: quotes + only necessary histories
  const [
    quotesMap,
    hist0050,
    histQQQM,
    histVix,
    histVix3m,
  ] = await Promise.all([
    fetchQuotesCached(allSymbols),
    fetchHistoryCached('0050.TW', 400).catch(() => []),
    fetchHistoryCached('QQQM', 400).catch(() => []),
    fetchHistoryCached('^VIX', 15).catch(() => []),
    fetchHistoryCached('^VIX3M', 15).catch(() => []),
  ]);

  const bundle = {
    batch: quotesMap,
    tw: {
      prices: hist0050.map(q => q.c),
      history: hist0050,
    },
    us: {
      prices: histQQQM.map(q => q.c),
      history: histQQQM,
      vixHistory: histVix.map(q => q.c),
      vix3mHistory: histVix3m.map(q => q.c),
    },
    rfRate: quotesMap['^IRX']?.price ?? 4.15,
    timestamp: now,
  };

  memoryCache.bundle = bundle;
  memoryCache.bundleTime = now;
  return bundle;
}

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------

// 1. Unified Fast Bundle (Instant Load)
app.get('/api/bundle', async (req, res) => {
  try {
    const bundle = await getUnifiedBundle();
    res.json(bundle);
  } catch (err) {
    console.error('[/api/bundle]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// 2. Batch quotes
app.get('/api/batch', async (req, res) => {
  let raw = req.query.symbols || req.query.s || '';
  let symbols = [];
  if (Array.isArray(raw)) {
    symbols = raw.map(s => String(s).trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    symbols = raw.split(',').map(s => s.trim()).filter(Boolean);
  }

  if (symbols.length === 0) {
    return res.status(400).json({ error: 'No symbols provided. Use ?symbols=A,B,C' });
  }

  try {
    const quotesMap = await fetchQuotesCached(symbols);
    const list = symbols.map(s => quotesMap[s] || { symbol: s, error: 'Not found' });
    return res.json(list);
  } catch (err) {
    console.error('[/api/batch]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// 3. Historical Data
app.get('/api/history/:symbol', async (req, res) => {
  const { symbol } = req.params;
  const days = parseInt(req.query.days, 10) || 400;

  try {
    const history = await fetchHistoryCached(symbol, days);
    return res.json({
      symbol,
      history,
      closes: history.map((q) => q.c),
    });
  } catch (err) {
    console.error(`[/api/history/${symbol}]`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

// 4. Single Quote
app.get('/api/quote/:symbol', async (req, res) => {
  const { symbol } = req.params;
  try {
    const [quotesMap, history] = await Promise.all([
      fetchQuotesCached([symbol]),
      fetchHistoryCached(symbol, 400).catch(() => []),
    ]);

    const meta = quotesMap[symbol] || null;
    return res.json({ meta, history, closes: history.map(q => q.c) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 5. Taiwan Stocks Chinese Name Directory (TWSE + TPEx)
app.get('/api/tw-names', async (req, res) => {
  try {
    const dir = await getTwDirectoryCached();
    const names = {};
    dir.forEach((v, k) => { names[k] = v; });
    return res.json({ success: true, count: dir.size, names });
  } catch (err) {
    const dir = buildBaseTwDirectory();
    const names = {};
    dir.forEach((v, k) => { names[k] = v; });
    return res.json({ success: true, fallback: true, count: dir.size, names });
  }
});

// 6. Exchange Rates (all -> TWD)
app.get('/api/rates', async (req, res) => {
  const now = Date.now();
  if (memoryCache.rates && (now - memoryCache.ratesTime < TTL_RATES)) {
    return res.json(memoryCache.rates);
  }
  try {
    const quotesMap = await fetchQuotesCached(['TWD=X', 'JPYTWD=X']);
    const usdTwd = quotesMap['TWD=X']?.price || 32.2;
    const jpyTwd = quotesMap['JPYTWD=X']?.price || (usdTwd / 150);
    const payload = {
      success: true,
      rates: {
        TWD: 1,
        USD: parseFloat(usdTwd.toFixed(3)),
        JPY: parseFloat(jpyTwd.toFixed(4)),
      },
      updatedAt: now,
    };
    memoryCache.rates = payload;
    memoryCache.ratesTime = now;
    return res.json(payload);
  } catch (err) {
    console.warn('[/api/rates]', err.message);
    return res.json({
      success: true,
      fallback: true,
      rates: { TWD: 1, USD: 32.2, JPY: 0.215 },
      updatedAt: now,
    });
  }
});

// 7. Vault — Save (POST /api/vault/save)
// Body: { payload: <any JSON>, label?: string }
// Returns: { code: "XXXXXX", expiresAt: <ISO string>, backend, ephemeral }
app.post('/api/vault/save', async (req, res) => {
  try {
    const bodyStr = JSON.stringify(req.body?.payload);
    if (!bodyStr || bodyStr.length > VAULT_MAX_BYTES) {
      return res.status(400).json({ error: '資料格式錯誤或超過 512 KB 上限' });
    }

    const code = await vaultGenCode();
    if (!code) return res.status(503).json({ error: '暫存空間已滿，請稍後再試' });

    const now = Date.now();
    const expiresAt = now + VAULT_TTL_MS;
    const entry = {
      payload: req.body.payload,
      label: String(req.body?.label || '').slice(0, 64),
      createdAt: now,
      expiresAt,
    };

    const meta = await vaultSetEntry(code, entry);

    return res.json({
      success: true,
      code,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresSec: VAULT_TTL_SEC,
      backend: meta.backend,
      ephemeral: meta.ephemeral,
    });
  } catch (err) {
    console.error('[/api/vault/save]', err.message);
    return res.status(500).json({ error: '暫存寫入失敗：' + err.message });
  }
});

// 7b. Vault — Load (GET /api/vault/load/:code)
// Returns: { code, payload, label, createdAt, expiresAt }
app.get('/api/vault/load/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: '代碼格式錯誤（需為 6 位數字）' });
    }
    const entry = await vaultGetEntry(code);
    if (!entry) {
      return res.status(404).json({ error: '找不到此代碼，可能已過期或不存在' });
    }
    if (entry.expiresAt <= Date.now()) {
      await vaultDeleteEntry(code);
      return res.status(410).json({ error: '此暫存代碼已過期（24 小時有效）' });
    }
    return res.json({
      success: true,
      code,
      label: entry.label,
      payload: entry.payload,
      createdAt: new Date(entry.createdAt).toISOString(),
      expiresAt: new Date(entry.expiresAt).toISOString(),
    });
  } catch (err) {
    console.error('[/api/vault/load]', err.message);
    return res.status(500).json({ error: '讀取失敗：' + err.message });
  }
});

// 7c. Vault — Info (GET /api/vault/info/:code) — 只確認代碼是否存在，不回傳資料
app.get('/api/vault/info/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: '代碼格式錯誤（需為 6 位數字）' });
    }
    const entry = await vaultGetEntry(code);
    if (!entry || entry.expiresAt <= Date.now()) {
      return res.status(404).json({ exists: false });
    }
    return res.json({
      exists: true,
      code,
      label: entry.label,
      createdAt: new Date(entry.createdAt).toISOString(),
      expiresAt: new Date(entry.expiresAt).toISOString(),
      remainingSec: Math.max(0, Math.floor((entry.expiresAt - Date.now()) / 1000)),
    });
  } catch (err) {
    return res.status(500).json({ exists: false, error: err.message });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: `Unknown API route: ${req.path}` });
});

// Start Server locally (Vercel serverless imports module.exports = app directly)
if (!process.env.VERCEL && require.main === module) {
  app.listen(PORT, () => {
    console.log(`LeverageETF server running on port ${PORT}`);
    console.log(`  Local URL: http://localhost:${PORT}`);
    console.log('  Pre-warming cache in background...');
    getUnifiedBundle()
      .then(() => console.log('  Cache pre-warmed! First page load will be INSTANT.'))
      .catch(err => console.warn('  Pre-warm notice:', err.message));
  });
}

module.exports = app;
