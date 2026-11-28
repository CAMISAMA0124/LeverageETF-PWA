/**
 * js/portfolio.js — 全資產總覽與整體績效引擎 (GlobalPortfolio)
 * 參考 記帳PRO 資產/負債/多幣別與績效計算架構：
 *  1. 自動整合「台美股正二核心策略 + 防禦現金」實盤部位
 *  2. 自由管理「其他持股」（台/美個股、ETF、債券、非上市現金/資產）並即時抓取報價與匯率
 *  3. 統一換算台幣計算：未實現損益、累計配息/已實現含息總報酬、今日損益、資產配置與有效槓桿
 *  4. 每日快照追蹤與 SVG 資產走勢圖 + JSON 匯出/匯入備份
 */

'use strict';

window.GlobalPortfolio = (() => {
  const STORAGE_KEY = 'leverage_etf_portfolio_v1';

  const US_2X = new Set(['SSO', 'QLD', 'DDM', 'MVV', 'UWM', 'ROM', 'UGL', 'AGQ', 'USD', 'ERX']);
  const US_3X = new Set(['TQQQ', 'UPRO', 'SPXL', 'SOXL', 'TECL', 'FNGU', 'NAIL', 'LABU', 'FAS', 'TNA', 'UDOW']);
  const US_INV = new Set(['SH', 'PSQ', 'DOG', 'SDS', 'QID', 'SPXU', 'SQQQ', 'SRTY', 'SPXS', 'FAZ', 'TZA']);
  const US_BONDS = new Set(['SGOV', 'BIL', 'SHY', 'IEF', 'TLT', 'TMF', 'BND', 'AGG', 'LQD', 'HYG', 'SHV', 'EDV', 'ZROZ']);
  const US_ETFS = new Set([
    'SPY', 'QQQ', 'QQQM', 'VTI', 'VOO', 'VT', 'VXUS', 'VEA', 'VWO', 'IWM', 'DIA',
    'SCHD', 'VYM', 'VIG', 'DGRO', 'JEPI', 'JEPQ', 'SMH', 'SOXX', 'XLK', 'XLF',
    'XLV', 'XLE', 'XLI', 'GLD', 'IAU', 'IBIT', 'FBTC', 'VNQ',
  ]);

  const ASSET_TYPES = {
    tw_stock: { label: '台股個股', icon: '📈', badgeBg: 'linear-gradient(135deg,#0a84ff,#5856d6)', group: 'TW' },
    tw_etf:   { label: '台股指數基金', icon: '📊', badgeBg: 'linear-gradient(135deg,#06b6d4,#3b82f6)', group: 'TW' },
    us_stock: { label: '美股個股', icon: '🇺🇸', badgeBg: 'linear-gradient(135deg,#6366f1,#a855f7)', group: 'US' },
    us_etf:   { label: '美股 ETF', icon: '🌐', badgeBg: 'linear-gradient(135deg,#3b82f6,#8b5cf6)', group: 'US' },
    bond:     { label: '債券/美債', icon: '📄', badgeBg: 'linear-gradient(135deg,#eab308,#f59e0b)', group: 'OTHER' },
    twd_cash: { label: '台幣現金/定存', icon: '💵', badgeBg: 'linear-gradient(135deg,#10b981,#059669)', group: 'CASH' },
    usd_cash: { label: '美元現金/定存', icon: '💰', badgeBg: 'linear-gradient(135deg,#14b8a6,#0d9488)', group: 'CASH' },
    other:    { label: '其他資產', icon: '💼', badgeBg: 'linear-gradient(135deg,#64748b,#475569)', group: 'OTHER' },
  };

  const CASH_ASSET_TYPES = new Set(['twd_cash', 'usd_cash']);
  const STOCK_ASSET_TYPES = new Set(['tw_stock', 'tw_etf', 'us_stock', 'us_etf', 'bond']);

  // 核心策略對應標的（可自動從「全資產」同步至「設定」）
  const CORE_TICKER_MAP = {
    '0050':   { market: 'tw', key: '0050',   label: '0050' },
    '00631L': { market: 'tw', key: '00631L', label: '00631L' },
    '00685L': { market: 'tw', key: '00685L', label: '00685L' },
    'QQQM':   { market: 'us', key: 'QQQM',   label: 'QQQM' },
    'QLD':    { market: 'us', key: 'QLD',    label: 'QLD' },
  };

  function matchCoreTicker(symbol, name = '') {
    const clean = String(symbol || '').trim().toUpperCase().replace(/\.(TW|TWO)$/i, '');
    if (CORE_TICKER_MAP[clean]) return CORE_TICKER_MAP[clean];
    const n = String(name || '').trim().toUpperCase();
    if (!n) return null;
    if (n.includes('00631L') || n.includes('台灣50正2') || n.includes('0050正2')) return CORE_TICKER_MAP['00631L'];
    if (n.includes('00685L') || n.includes('加權正2')) return CORE_TICKER_MAP['00685L'];
    if ((n.includes('0050') || n.includes('元大台灣50')) && !n.includes('正2') && !n.includes('反1')) return CORE_TICKER_MAP['0050'];
    if (/\bQQQM\b/.test(n)) return CORE_TICKER_MAP['QQQM'];
    if (/\bQLD\b/.test(n)) return CORE_TICKER_MAP['QLD'];
    return null;
  }

  function getCoreFromOtherAssets(data) {
    const d = data || load();
    const res = {
      tw: {},
      us: {},
      matchedKeys: new Set(),
      matchedLabels: [],
    };
    const buckets = {};
    (d.otherAssets || []).forEach(a => {
      const m = matchCoreTicker(a.symbol, a.name);
      const shares = Number(a.shares) || 0;
      if (!m || shares <= 0) return;
      const bucketId = `${m.market}:${m.key}`;
      if (!buckets[bucketId]) {
        buckets[bucketId] = { ...m, shares: 0, totalCost: 0, weightedFallbackCost: 0, count: 0 };
      }
      const b = buckets[bucketId];
      const costOrig = Number(a.totalCost) > 0
        ? Number(a.totalCost)
        : (Number(a.avgCost) > 0 ? shares * Number(a.avgCost) : 0);
      b.shares += shares;
      b.totalCost += costOrig;
      b.count += 1;
    });

    Object.entries(buckets).forEach(([bucketId, b]) => {
      const avgPrice = (b.shares > 0 && b.totalCost > 0)
        ? Math.round((b.totalCost / b.shares) * 10000) / 10000
        : 0;
      res[b.market][b.key] = {
        shares: Math.round(b.shares * 10000) / 10000,
        avgPrice,
        totalCost: b.totalCost,
        count: b.count,
      };
      res.matchedKeys.add(bucketId);
      res.matchedLabels.push(b.label);
    });

    return res;
  }

  // Built-in core fallback TW Chinese names (updated dynamically from /api/tw-names)
  let _twNameMap = {
    '0050':   { name: '元大台灣50',       market: 'TW' },
    '00631L': { name: '元大台灣50正2',    market: 'TW' },
    '00685L': { name: '群益臺灣加權正2',  market: 'TW' },
    '0056':   { name: '元大高股息',       market: 'TW' },
    '00878':  { name: '國泰永續高股息',   market: 'TW' },
    '00919':  { name: '群益台灣精選高息', market: 'TW' },
    '00929':  { name: '復華台灣科技優息', market: 'TW' },
    '006208': { name: '富邦台50',         market: 'TW' },
    '00679B': { name: '元大美債20年',     market: 'TWO' },
    '2330':   { name: '台積電',           market: 'TW' },
    '2317':   { name: '鴻海',             market: 'TW' },
    '2454':   { name: '聯發科',           market: 'TW' },
    '2881':   { name: '富邦金',           market: 'TW' },
    '2882':   { name: '國泰金',           market: 'TW' },
  };
  let _twNamesLoaded = false;

  let _filter = 'all';       // all | tw | us | cash
  let _sortBy = 'value';     // value | roi | pnl
  let _chartMode = 'value';  // value | roi
  let _isRefreshing = false;

  // ── Persistence ──────────────────────────────────────────────────
  function defaultData() {
    return {
      rates: { TWD: 1, USD: 32.2, JPY: 0.215 },
      ratesManualOverride: null,
      liabilities: 0,
      coreExtras: {
        twDividends: 0,
        twRealized: 0,
        usDividends: 0,
        usRealized: 0,
      },
      otherAssets: [],
      snapshots: [],
    };
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultData();
      const parsed = JSON.parse(raw);
      const d = defaultData();
      if (parsed.rates) Object.assign(d.rates, parsed.rates);
      if (parsed.ratesManualOverride > 0) d.ratesManualOverride = parsed.ratesManualOverride;
      if (typeof parsed.liabilities === 'number') d.liabilities = Math.max(0, parsed.liabilities);
      if (parsed.coreExtras) Object.assign(d.coreExtras, parsed.coreExtras);
      if (Array.isArray(parsed.otherAssets)) d.otherAssets = parsed.otherAssets;
      if (Array.isArray(parsed.snapshots)) d.snapshots = parsed.snapshots;
      return d;
    } catch (e) {
      return defaultData();
    }
  }

  function save(data) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      console.warn('[Portfolio] Save failed:', e);
    }
  }

  // ── Formatting & Utilities ───────────────────────────────────────
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function genId() {
    return 'asset_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function fmtTWD(v, showSign = false) {
    if (!isFinite(v)) return '--';
    const abs = Math.round(Math.abs(v));
    const sign = v < 0 ? '-' : (showSign && v > 0 ? '+' : '');
    return `${sign}${abs.toLocaleString()} 元`;
  }

  function fmtOrig(v, currency = 'TWD') {
    if (!isFinite(v)) return '--';
    if (currency === 'USD') {
      return '$ ' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    if (currency === 'JPY') {
      return '¥ ' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    }
    return Number(v).toLocaleString('zh-TW', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' 元';
  }

  function formatTwDisplayCode(symbol) {
    const raw = String(symbol || '').trim().toUpperCase();
    const m = raw.match(/^(\d{4,6}[A-Z]*)\.(TW|TWO)$/);
    if (!m) return raw;
    return `${m[1]} (${m[2] === 'TWO' ? '上櫃' : '上市'})`;
  }

  function isAsciiOnlyName(str) {
    return /^[\x00-\x7F]+$/.test(String(str || '').trim());
  }

  function localizeStoredTwAssets() {
    const data = load();
    let changed = false;
    data.otherAssets = data.otherAssets.map(a => {
      const m = String(a.symbol || '').trim().toUpperCase().match(/^(\d{4,6}[A-Z]*)(?:\.(TW|TWO))?$/);
      if (!m) return a;
      const code = m[1];
      const entry = _twNameMap[code];
      if (!entry) return a;
      const canonicalSym = `${code}.${entry.market || 'TW'}`;
      const needsName = !a.name || isAsciiOnlyName(a.name) || a.name === '未命名資產';
      const nextName = needsName ? entry.name : a.name;
      if (nextName !== a.name || canonicalSym !== a.symbol) {
        changed = true;
        return { ...a, symbol: canonicalSym, name: nextName };
      }
      return a;
    });
    if (changed) save(data);
    return changed;
  }

  async function fetchTwNames(force = false) {
    if (_twNamesLoaded && !force) return _twNameMap;
    try {
      const res = await fetch('/api/tw-names');
      if (!res.ok) return _twNameMap;
      const payload = await res.json();
      if (payload?.names) {
        _twNameMap = { ..._twNameMap, ...payload.names };
        _twNamesLoaded = true;
        localizeStoredTwAssets();
      }
    } catch (e) {
      console.warn('[Portfolio] TW names fetch failed:', e.message);
    }
    return _twNameMap;
  }

  function fmtPct(v) {
    if (!isFinite(v)) return '--';
    const clean = Math.abs(v) < 0.005 ? 0 : v;
    return `${clean > 0 ? '+' : ''}${clean.toFixed(2)}%`;
  }

  function getActiveUsdTwd(data) {
    const d = data || load();
    return d.ratesManualOverride > 0 ? d.ratesManualOverride : (d.rates?.USD || 32.2);
  }

  function getFxRate(currency, data) {
    if (!currency || currency === 'TWD') return 1;
    const d = data || load();
    if (currency === 'USD') return getActiveUsdTwd(d);
    if (currency === 'JPY') return d.rates?.JPY || (getActiveUsdTwd(d) / 150);
    return 1;
  }

  /**
   * 參照 記帳PRO 自動識別股票代碼類型與槓桿倍數
   */
  function detectSymbolMeta(rawSym) {
    const cleaned = String(rawSym || '').trim().toUpperCase();
    if (!cleaned) return null;

    const noSuffix = cleaned.replace(/\.(TW|TWO)$/i, '');
    const twMatch = noSuffix.match(/^(\d{4,6})([A-Z]*)$/);
    if (twMatch) {
      const digits = twMatch[1];
      const suffix = twMatch[2];
      let type = 'tw_stock';
      let lev = 1;
      const dirEntry = _twNameMap[noSuffix];
      const mktSuffix = dirEntry?.market || (cleaned.endsWith('.TWO') ? 'TWO' : 'TW');
      const mktText = mktSuffix === 'TWO' ? '上櫃' : '上市';
      let label = `🇹🇼 台股${mktText}`;

      if (suffix === 'B') {
        type = 'bond';
        label = `📄 台股債券(${mktText})`;
      } else if (suffix === 'L' || suffix === '3L') {
        type = 'tw_etf';
        lev = suffix === '3L' ? 3 : 2;
        label = `⚡ 台股${lev}倍槓桿`;
      } else if (suffix === 'R') {
        type = 'tw_etf';
        lev = -1;
        label = '↩️ 台股反向指數基金';
      } else if (digits.startsWith('00')) {
        type = 'tw_etf';
        label = `📊 台股指數基金(${mktText})`;
      }

      const normalized = (cleaned.endsWith('.TW') || cleaned.endsWith('.TWO'))
        ? (dirEntry ? `${noSuffix}.${dirEntry.market}` : cleaned)
        : `${noSuffix}.${mktSuffix}`;

      return {
        normalized,
        type,
        currency: 'TWD',
        leverageMult: lev,
        label: dirEntry?.name ? `${label} · ${dirEntry.name}` : label,
        zhName: dirEntry?.name || null,
      };
    }

    if (/^[A-Z]{1,5}([.-][A-Z])?$/.test(cleaned)) {
      let type = 'us_stock';
      let lev = 1;
      let label = '🇺🇸 美股個股';

      if (US_3X.has(cleaned)) {
        type = 'us_etf'; lev = 3; label = '⚡ 美股3X槓桿ETF';
      } else if (US_2X.has(cleaned)) {
        type = 'us_etf'; lev = 2; label = '⚡ 美股2X槓桿ETF';
      } else if (US_INV.has(cleaned)) {
        type = 'us_etf'; lev = -1; label = '↩️ 美股反向ETF';
      } else if (US_BONDS.has(cleaned)) {
        type = 'bond'; lev = 1; label = '📄 美債ETF';
      } else if (US_ETFS.has(cleaned)) {
        type = 'us_etf'; lev = 1; label = '🌐 美股ETF';
      }

      return { normalized: cleaned, type, currency: 'USD', leverageMult: lev, label };
    }

    return null;
  }

  // ── Network Refresh ──────────────────────────────────────────────
  async function fetchRates() {
    try {
      const res = await fetch('/api/rates');
      if (!res.ok) return null;
      const payload = await res.json();
      if (payload?.success && payload?.rates) {
        const data = load();
        data.rates = payload.rates;
        save(data);
        return payload.rates;
      }
    } catch (e) {
      console.warn('[Portfolio] Rate fetch failed:', e.message);
    }
    return null;
  }

  async function refreshQuotes(silent = false) {
    if (_isRefreshing) return;
    _isRefreshing = true;

    const btn = document.getElementById('btnPortfolioRefresh');
    if (btn) btn.disabled = true;

    try {
      await Promise.all([fetchRates(), fetchTwNames()]);
      const data = load();
      const tradables = data.otherAssets.filter(a => a.symbol && STOCK_ASSET_TYPES.has(a.type));
      const symbols = [...new Set(tradables.map(a => a.symbol))];

      if (symbols.length > 0) {
        const res = await fetch(`/api/batch?symbols=${encodeURIComponent(symbols.join(','))}`);
        if (res.ok) {
          const list = await res.json();
          const quoteMap = {};
          (Array.isArray(list) ? list : []).forEach(q => {
            if (q && q.symbol && !q.error && (q.price > 0 || q.regularMarketPrice > 0)) {
              quoteMap[q.symbol] = q;
              if (q.requestedSymbol) quoteMap[q.requestedSymbol] = q;
            }
          });

          data.otherAssets = data.otherAssets.map(a => {
            const q = quoteMap[a.symbol];
            if (!q) return a;
            const nextSym = q.resolvedSymbol || q.symbol || a.symbol;
            const nextName = (q.zhName && (!a.name || isAsciiOnlyName(a.name))) ? q.zhName : a.name;
            return {
              ...a,
              symbol: nextSym,
              name: nextName,
              livePrice: q.price ?? q.regularMarketPrice ?? a.livePrice,
              prevClose: q.prevClose ?? q.regularMarketPreviousClose ?? a.prevClose,
              changePct: q.changePct ?? q.regularMarketChangePercent ?? a.changePct,
              updatedAt: Date.now(),
            };
          });
          save(data);
        }
      }

      // Auto record snapshot for today when refreshing quotes (if totalGrossAssets > 0)
      autoCaptureTodaySnapshot();
      render();
      if (!silent && typeof window.showToast === 'function') {
        window.showToast('全資產即時報價與匯率已更新', 'success', 2500);
      }
    } catch (e) {
      console.warn('[Portfolio] Refresh error:', e);
      if (!silent && typeof window.showToast === 'function') {
        window.showToast('部分報價更新失敗，已保留最後快取', 'error', 3000);
      }
    } finally {
      _isRefreshing = false;
      if (btn) btn.disabled = false;
    }
  }

  // ── Core Strategy Reader & Unified Calculator ────────────────────
  function calcCoreHoldingsStats(data) {
    const _state = window.state || {};
    const _calc = window.calcPortfolioStats;
    const usdTwd = getActiveUsdTwd(data);
    const missingCostLabels = [];
    const linked = getCoreFromOtherAssets(data);
    const autoSyncOn = _state.settings?.autoSyncFromPortfolio !== false;
    const linkedFromOtherLabels = [];

    const empty = {
      twEqVal: 0, twEqCost: 0, twEqPnl: 0, twCash: 0, twTodayPnl: 0, twExposure: 0,
      usEqValTWD: 0, usEqCostTWD: 0, usEqPnlTWD: 0, usCashTWD: 0, usTodayPnlTWD: 0, usExposureTWD: 0,
      usEqValUSD: 0, usCashUSD: 0,
      items: [],
      missingCostLabels,
      linkedFromOtherLabels,
    };
    if (typeof _calc !== 'function') return empty;

    const tw = _calc('TW');
    const us = _calc('US');

    const twBatch = _state.tw?.batch || {};
    const usBatch = _state.us?.batch || {};

    const twSpecs = [
      { key: '0050',   batchSym: '0050.TW',   name: '0050 元大台灣50', lev: 1 },
      { key: '00631L', batchSym: '00631L.TW', name: '00631L 元大台灣50正2', lev: 2 },
      { key: '00685L', batchSym: '00685L.TW', name: '00685L 群益臺灣加權正2', lev: 2 },
    ];

    let twEqVal = 0, twEqCost = 0, twEqPnl = 0, twTodayPnl = 0, twExposure = 0;
    const items = [];

    twSpecs.forEach(sp => {
      if (autoSyncOn && linked.matchedKeys.has(`tw:${sp.key}`)) {
        linkedFromOtherLabels.push(sp.key);
        return; // 已在 otherAssets 計算，避免重複計入總資產
      }
      const it = tw.items?.[sp.key] || {};
      const sh = Number(it.shares) || 0;
      const val = Number(it.val) || 0;
      if (sh <= 0 && val <= 0) return;
      const hasCost = (Number(it.avgPrice) || 0) > 0;
      if (!hasCost) missingCostLabels.push(sp.key);
      const effectiveCost = hasCost ? (Number(it.cost) || 0) : val;
      const pnl = hasCost ? (val - effectiveCost) : 0;
      const q = twBatch[sp.batchSym] || {};
      const todayChg = (Number(q.change) || 0) * sh;

      twEqVal += val;
      twEqCost += effectiveCost;
      twEqPnl += pnl;
      twTodayPnl += todayChg;
      twExposure += val * sp.lev;

      items.push({
        market: 'TW',
        symbol: sp.key,
        name: sp.name,
        currency: 'TWD',
        shares: sh,
        price: Number(q.price) || (sh > 0 ? val / sh : 0),
        avgCost: Number(it.avgPrice) || 0,
        valTWD: val,
        costTWD: effectiveCost,
        pnlTWD: pnl,
        roiPct: effectiveCost > 0 ? (pnl / effectiveCost) * 100 : 0,
        todayPnlTWD: todayChg,
        lev: sp.lev,
        hasCost,
      });
    });

    const usSpecs = [
      { key: 'QQQM', batchSym: 'QQQM', name: 'QQQM 那斯達克原型', lev: 1 },
      { key: 'QLD',  batchSym: 'QLD',  name: 'QLD 那斯達克正二',  lev: 2 },
    ];

    let usEqValUSD = 0, usEqCostUSD = 0, usEqPnlUSD = 0, usTodayPnlUSD = 0, usExposureUSD = 0;
    usSpecs.forEach(sp => {
      if (autoSyncOn && linked.matchedKeys.has(`us:${sp.key}`)) {
        linkedFromOtherLabels.push(sp.key);
        return; // 已在 otherAssets 計算，避免重複計入總資產
      }
      const it = us.items?.[sp.key] || {};
      const sh = Number(it.shares) || 0;
      const val = Number(it.val) || 0;
      if (sh <= 0 && val <= 0) return;
      const hasCost = (Number(it.avgPrice) || 0) > 0;
      if (!hasCost) missingCostLabels.push(sp.key);
      const effectiveCost = hasCost ? (Number(it.cost) || 0) : val;
      const pnl = hasCost ? (val - effectiveCost) : 0;
      const q = usBatch[sp.batchSym] || {};
      const todayChg = (Number(q.change) || 0) * sh;

      usEqValUSD += val;
      usEqCostUSD += effectiveCost;
      usEqPnlUSD += pnl;
      usTodayPnlUSD += todayChg;
      usExposureUSD += val * sp.lev;

      items.push({
        market: 'US',
        symbol: sp.key,
        name: sp.name,
        currency: 'USD',
        shares: sh,
        price: Number(q.price) || (sh > 0 ? val / sh : 0),
        avgCost: Number(it.avgPrice) || 0,
        valTWD: val * usdTwd,
        costTWD: effectiveCost * usdTwd,
        pnlTWD: pnl * usdTwd,
        roiPct: effectiveCost > 0 ? (pnl / effectiveCost) * 100 : 0,
        todayPnlTWD: todayChg * usdTwd,
        lev: sp.lev,
        hasCost,
      });
    });

    return {
      twEqVal,
      twEqCost,
      twEqPnl,
      twCash: Number(tw.cash) || 0,
      twTodayPnl,
      twExposure,
      usEqValTWD: usEqValUSD * usdTwd,
      usEqCostTWD: usEqCostUSD * usdTwd,
      usEqPnlTWD: usEqPnlUSD * usdTwd,
      usCashTWD: (Number(us.cash) || 0) * usdTwd,
      usTodayPnlTWD: usTodayPnlUSD * usdTwd,
      usExposureTWD: usExposureUSD * usdTwd,
      usEqValUSD,
      usCashUSD: Number(us.cash) || 0,
      items,
      missingCostLabels,
      linkedFromOtherLabels,
    };
  }

  function computeSummary() {
    const data = load();
    const usdTwd = getActiveUsdTwd(data);
    const core = calcCoreHoldingsStats(data);
    const ce = data.coreExtras || {};
    const autoSyncOn = window.state?.settings?.autoSyncFromPortfolio !== false;

    let coreDividendsTWD = (Number(ce.twDividends) || 0) + (Number(ce.usDividends) || 0) * usdTwd;
    let coreRealizedTWD  = (Number(ce.twRealized) || 0)  + (Number(ce.usRealized) || 0)  * usdTwd;

    let coreEqValTWD  = core.twEqVal + core.usEqValTWD;
    let coreEqCostTWD = core.twEqCost + core.usEqCostTWD;
    let coreEqPnlTWD  = core.twEqPnl + core.usEqPnlTWD;
    const coreCashTWD = core.twCash + core.usCashTWD;

    // Enrich other holdings
    let otherEqValTWD = 0, otherEqCostTWD = 0, otherEqPnlTWD = 0;
    let otherCashTWD = 0, otherDividendsTWD = 0, otherRealizedTWD = 0;
    let otherTodayPnlTWD = 0, otherExposureTWD = 0;
    let otherTwBucketTWD = 0, otherUsBucketTWD = 0;
    let twdTotalAssets = core.twEqVal + core.twCash;
    let usdTotalTWD = core.usEqValTWD + core.usCashTWD;

    const twBatch = window.state?.tw?.batch || {};
    const usBatch = window.state?.us?.batch || {};

    const enrichedOther = data.otherAssets.map(a => {
      const fx = getFxRate(a.currency, data);
      const shares = Number(a.shares) || 0;
      const hasManual = a.manualPrice != null && a.manualPrice > 0;
      const isCash = CASH_ASSET_TYPES.has(a.type);
      const coreMatch = (!isCash && autoSyncOn) ? matchCoreTicker(a.symbol, a.name) : null;

      let batchQuote = null;
      if (coreMatch && !hasManual) {
        batchQuote = coreMatch.market === 'tw'
          ? twBatch[`${coreMatch.key}.TW`]
          : usBatch[coreMatch.key];
      }

      const curPrice = hasManual
        ? Number(a.manualPrice)
        : (Number(a.livePrice) || Number(batchQuote?.price) || Number(a.avgCost) || 0);
      const valOrig = shares * curPrice;
      const hasCost = (Number(a.totalCost) > 0 || Number(a.avgCost) > 0);
      const costOrig = Number(a.totalCost) > 0
        ? Number(a.totalCost)
        : (Number(a.avgCost) > 0 ? shares * Number(a.avgCost) : valOrig);

      const valTWD = valOrig * fx;
      const costTWD = costOrig * fx;
      const unrealizedTWD = (isCash || !hasCost) ? 0 : (valTWD - costTWD);
      const divTWD = (Number(a.dividendReceived) || 0) * fx;
      const realTWD = (Number(a.realizedPnl) || 0) * fx;
      const compPnlTWD = unrealizedTWD + divTWD + realTWD;
      const compRoiPct = costTWD > 0 ? (compPnlTWD / costTWD) * 100 : 0;
      const unrealRoiPct = costTWD > 0 ? (unrealizedTWD / costTWD) * 100 : 0;

      const livePx = Number(a.livePrice) || Number(batchQuote?.price) || 0;
      const prevPx = Number(a.prevClose) || Number(batchQuote?.prevClose) || 0;
      const todayPnlTWD = (!isCash && !hasManual && prevPx > 0 && livePx > 0)
        ? (livePx - prevPx) * shares * fx
        : 0;

      const defaultLev = (coreMatch && (coreMatch.key === '00631L' || coreMatch.key === '00685L' || coreMatch.key === 'QLD')) ? 2 : 1;
      const lev = isCash ? 0 : (Number(a.leverageMult) || defaultLev);
      const exposureTWD = valTWD * lev;

      if (coreMatch) {
        // 核心策略標的：歸入「正二策略核心」，不重複計入「其他持股」
        if (coreMatch.market === 'tw') {
          core.twEqVal += valTWD;
          core.twEqCost += costTWD;
          core.twEqPnl += unrealizedTWD;
          core.twTodayPnl += todayPnlTWD;
          core.twExposure += exposureTWD;
        } else {
          core.usEqValTWD += valTWD;
          core.usEqCostTWD += costTWD;
          core.usEqPnlTWD += unrealizedTWD;
          core.usTodayPnlTWD += todayPnlTWD;
          core.usExposureTWD += exposureTWD;
        }
        coreEqValTWD += valTWD;
        coreEqCostTWD += costTWD;
        coreEqPnlTWD += unrealizedTWD;
        coreDividendsTWD += divTWD;
        coreRealizedTWD += realTWD;
        core.items.push({
          market: coreMatch.market.toUpperCase(),
          symbol: coreMatch.key,
          name: a.name || coreMatch.label,
          currency: a.currency || (coreMatch.market === 'tw' ? 'TWD' : 'USD'),
          shares,
          price: curPrice,
          avgCost: Number(a.avgCost) || (shares > 0 && costOrig > 0 ? costOrig / shares : 0),
          valTWD,
          costTWD,
          pnlTWD: unrealizedTWD,
          roiPct: costTWD > 0 ? (unrealizedTWD / costTWD) * 100 : 0,
          todayPnlTWD,
          lev,
          hasCost,
          fromOtherAssets: true,
        });
      } else if (isCash) {
        otherCashTWD += valTWD;
        otherDividendsTWD += divTWD;
        otherRealizedTWD += realTWD;
        otherTodayPnlTWD += todayPnlTWD;
        otherExposureTWD += exposureTWD;
      } else {
        otherEqValTWD += valTWD;
        otherEqCostTWD += costTWD;
        otherEqPnlTWD += unrealizedTWD;
        if (a.currency === 'USD') otherUsBucketTWD += valTWD;
        else otherTwBucketTWD += valTWD;
        otherDividendsTWD += divTWD;
        otherRealizedTWD += realTWD;
        otherTodayPnlTWD += todayPnlTWD;
        otherExposureTWD += exposureTWD;
      }

      if (a.currency === 'USD') usdTotalTWD += valTWD;
      else twdTotalAssets += valTWD;

      return {
        ...a,
        curPrice,
        isCash,
        isCoreLinked: Boolean(coreMatch),
        hasCost,
        valOrig,
        costOrig,
        valTWD,
        costTWD,
        unrealizedTWD,
        divTWD,
        realTWD,
        compPnlTWD,
        unrealRoiPct,
        compRoiPct,
        todayPnlTWD,
        lev,
        exposureTWD,
      };
    });

    const coreCompPnlTWD = coreEqPnlTWD + coreDividendsTWD + coreRealizedTWD;

    const totalInvestedVal = coreEqValTWD + otherEqValTWD;
    const totalInvestedCost = coreEqCostTWD + otherEqCostTWD;
    const totalCashVal = coreCashTWD + otherCashTWD;
    const totalGrossAssets = totalInvestedVal + totalCashVal;
    const liabilities = Number(data.liabilities) || 0;
    const netWorth = totalGrossAssets - liabilities;

    const unrealizedPnl = coreEqPnlTWD + otherEqPnlTWD;
    const totalDividends = coreDividendsTWD + otherDividendsTWD;
    const totalRealized = coreRealizedTWD + otherRealizedTWD;
    const comprehensivePnl = unrealizedPnl + totalDividends + totalRealized;

    const todayPnl = core.twTodayPnl + core.usTodayPnlTWD + otherTodayPnlTWD;
    const prevBase = totalGrossAssets - todayPnl;
    const todayPct = prevBase > 0 ? (todayPnl / prevBase) * 100 : 0;

    const investedUnrealizedRoi = totalInvestedCost > 0 ? (unrealizedPnl / totalInvestedCost) * 100 : 0;
    const investedCompRoi = totalInvestedCost > 0 ? (comprehensivePnl / totalInvestedCost) * 100 : 0;
    const totalBasisWithCash = totalInvestedCost + totalCashVal;
    const totalAssetCompRoi = totalBasisWithCash > 0 ? (comprehensivePnl / totalBasisWithCash) * 100 : 0;

    const totalExposure = core.twExposure + core.usExposureTWD + otherExposureTWD;
    const effectiveLeverage = netWorth > 0 ? (totalExposure / netWorth) : 0;

    return {
      data,
      usdTwd,
      core,
      coreDividendsTWD,
      coreRealizedTWD,
      coreEqValTWD,
      coreEqCostTWD,
      coreEqPnlTWD,
      coreCompPnlTWD,
      coreCashTWD,
      otherEqValTWD,
      otherEqCostTWD,
      otherEqPnlTWD,
      otherDividendsTWD,
      otherRealizedTWD,
      otherCompPnlTWD: otherEqPnlTWD + otherDividendsTWD + otherRealizedTWD,
      otherCashTWD,
      enrichedOther,
      totalInvestedVal,
      totalInvestedCost,
      totalCashVal,
      totalGrossAssets,
      liabilities,
      netWorth,
      unrealizedPnl,
      totalDividends,
      totalRealized,
      comprehensivePnl,
      todayPnl,
      todayPct,
      investedUnrealizedRoi,
      investedCompRoi,
      totalAssetCompRoi,
      totalExposure,
      effectiveLeverage,
      buckets: {
        coreTw: core.twEqVal,
        coreUs: core.usEqValTWD,
        otherTw: otherTwBucketTWD,
        otherUs: otherUsBucketTWD,
        cashAll: totalCashVal,
      },
      currencySplit: {
        twd: twdTotalAssets,
        usdTWD: usdTotalTWD,
      },
    };
  }

  // ── Snapshot History ─────────────────────────────────────────────
  function autoCaptureTodaySnapshot() {
    const sum = computeSummary();
    if (sum.totalGrossAssets <= 0) return;
    const data = load();
    const date = todayStr();
    const entry = {
      date,
      netWorth: Math.round(sum.netWorth),
      totalAssets: Math.round(sum.totalGrossAssets),
      investedCost: Math.round(sum.totalInvestedCost),
      compPnl: Math.round(sum.comprehensivePnl),
      roiPct: parseFloat(sum.investedCompRoi.toFixed(2)),
      effLeverage: parseFloat(sum.effectiveLeverage.toFixed(2)),
    };
    const filtered = (data.snapshots || []).filter(s => s.date !== date);
    filtered.push(entry);
    filtered.sort((a, b) => a.date.localeCompare(b.date));
    data.snapshots = filtered.slice(-730);
    save(data);
  }

  function takeManualSnapshot() {
    const sum = computeSummary();
    if (sum.totalGrossAssets <= 0) {
      if (typeof window.showToast === 'function') window.showToast('目前尚無任何資產或持股數據可記錄快照', 'error');
      return;
    }
    autoCaptureTodaySnapshot();
    render();
    if (typeof window.showToast === 'function') window.showToast('📸 已記錄今日全資產績效快照', 'success');
  }

  // ── SVG Trend Chart ──────────────────────────────────────────────
  function renderTrendSVG(snapshots) {
    if (!snapshots || snapshots.length < 2) {
      return `
        <div class="pf-chart-empty">
          <div style="font-size:22px;margin-bottom:4px;">📈</div>
          <div>累積 2 日以上全資產快照後，將顯示淨值與總報酬曲線</div>
          <div style="font-size:11px;color:var(--muted);margin-top:4px;">每次開啟或按下「📸 記錄快照」會自動累積歷史曲線</div>
        </div>
      `;
    }

    const sorted = [...snapshots].sort((a, b) => a.date.localeCompare(b.date));
    const vals = sorted.map(s => (_chartMode === 'roi' ? (s.roiPct ?? 0) : (s.netWorth ?? 0)));
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = maxV - minV || 1;
    const padY = span * 0.12;
    const lo = minV - padY;
    const hi = maxV + padY;

    const W = 640;
    const H = 150;
    const padL = 8;
    const padR = 8;
    const padT = 14;
    const padB = 22;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;

    const points = sorted.map((s, idx) => {
      const x = padL + (sorted.length === 1 ? innerW / 2 : (idx / (sorted.length - 1)) * innerW);
      const v = vals[idx];
      const y = padT + innerH - ((v - lo) / (hi - lo)) * innerH;
      return { x: parseFloat(x.toFixed(1)), y: parseFloat(y.toFixed(1)), v, date: s.date };
    });

    const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ');
    const areaPath = `${linePath} L${points[points.length - 1].x},${padT + innerH} L${points[0].x},${padT + innerH} Z`;
    const isUp = vals[vals.length - 1] >= vals[0];
    const strokeCol = isUp ? '#10b981' : '#f87171';

    const firstLbl = sorted[0].date.slice(5).replace('-', '/');
    const lastLbl = sorted[sorted.length - 1].date.slice(5).replace('-', '/');
    const fmtBound = (v) => _chartMode === 'roi'
      ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`
      : (Math.abs(v) >= 10000 ? `${(v / 10000).toFixed(1)}萬` : Math.round(v).toLocaleString());

    return `
      <div class="pf-svg-wrap">
        <div class="pf-svg-bounds">
          <span>高點 ${fmtBound(maxV)}</span>
          <span>低點 ${fmtBound(minV)}</span>
        </div>
        <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="pf-svg-chart">
          <defs>
            <linearGradient id="pfAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.32"/>
              <stop offset="100%" stop-color="${strokeCol}" stop-opacity="0.0"/>
            </linearGradient>
          </defs>
          <path d="${areaPath}" fill="url(#pfAreaGrad)" />
          <path d="${linePath}" fill="none" stroke="${strokeCol}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />
          ${points.length <= 24 ? points.map(p => `<circle cx="${p.x}" cy="${p.y}" r="3" fill="${strokeCol}" />`).join('') : ''}
        </svg>
        <div class="pf-svg-dates">
          <span>${firstLbl}</span>
          <span>${sorted.length} 筆快照</span>
          <span>${lastLbl} (最新)</span>
        </div>
      </div>
    `;
  }

  // ── Render Main View ─────────────────────────────────────────────
  function render() {
    const container = document.getElementById('portfolioContainer');
    if (!container) return;

    const s = computeSummary();
    const totalG = s.totalGrossAssets;
    const pctOfTotal = (part) => (totalG > 0 ? (part / totalG) * 100 : 0);

    const b = s.buckets;
    const barSegs = [
      { label: '台股正二核心', val: b.coreTw, color: '#3b82f6' },
      { label: '美股正二核心', val: b.coreUs, color: '#8b5cf6' },
      { label: '其他台股／指數基金', val: b.otherTw, color: '#10b981' },
      { label: '其他美股／債券', val: b.otherUs, color: '#f59e0b' },
      { label: '防禦保留現金', val: b.cashAll, color: '#06b6d4' },
    ];

    const twdPct = totalG > 0 ? (s.currencySplit.twd / totalG) * 100 : 100;
    const usdPct = totalG > 0 ? (s.currencySplit.usdTWD / totalG) * 100 : 0;

    // Filter & sort other holdings
    let filteredOther = s.enrichedOther.filter(item => {
      if (_filter === 'all') return true;
      if (_filter === 'tw') return item.type === 'tw_stock' || item.type === 'tw_etf' || (item.type === 'bond' && item.currency === 'TWD');
      if (_filter === 'us') return item.type === 'us_stock' || item.type === 'us_etf' || (item.type === 'bond' && item.currency === 'USD');
      if (_filter === 'cash') return item.isCash || item.type === 'other';
      return true;
    });

    filteredOther.sort((a, bItem) => {
      if (_sortBy === 'roi') return bItem.compRoiPct - a.compRoiPct;
      if (_sortBy === 'pnl') return bItem.compPnlTWD - a.compPnlTWD;
      return bItem.valTWD - a.valTWD;
    });

    const missingNotice = s.core.missingCostLabels.length > 0
      ? `<div class="pf-notice-banner">
           <span>💡</span>
           <span>核心持股 <strong>${s.core.missingCostLabels.join('、')}</strong> 尚未設定買進均價，目前暫以現價視為成本以免報酬率失真；可點擊</span>
           <button type="button" class="pf-inline-link" onclick="openSettings()">⚙️ 持股設定補齊成本</button>
         </div>`
      : '';

    const fxLabel = s.data.ratesManualOverride > 0
      ? `💱 美元／台幣匯率 ${s.usdTwd.toFixed(2)} (自訂)`
      : `💱 美元／台幣匯率 ${s.usdTwd.toFixed(2)}`;

    container.innerHTML = `
      <!-- Top Action Toolbar -->
      <div class="pf-toolbar">
        <div class="pf-toolbar-title-wrap">
          <h2 class="pf-page-title">💼 全資產與整體績效總覽</h2>
          <button type="button" class="pf-fx-pill" onclick="GlobalPortfolio.openExtrasModal()" title="點擊微調匯率、負債或核心配息">${fxLabel} ✎</button>
        </div>
        <div class="pf-toolbar-actions">
          <button type="button" class="pf-btn pf-btn-primary" onclick="GlobalPortfolio.openAddModal()">＋ 新增持股/資產</button>
          <button type="button" class="pf-btn" id="btnPortfolioRefresh" onclick="GlobalPortfolio.refreshQuotes()">🔄 更新報價</button>
          <button type="button" class="pf-btn" onclick="GlobalPortfolio.takeManualSnapshot()">📸 記錄快照</button>
          <button type="button" class="pf-btn" onclick="GlobalPortfolio.openExtrasModal()">⚙️ 負債/配息/備份</button>
        </div>
      </div>

      ${missingNotice}

      <!-- 1. Grand Overview Card (記帳PRO Hero Style) -->
      <section class="pf-hero-card">
        <div class="pf-hero-top">
          <div>
            <div class="pf-hero-label">${s.liabilities > 0 ? '投資淨資產 (總資產 − 質押負債)' : '合併投資總資產 (全資產折合台幣)'}</div>
            <div class="pf-hero-amount">${fmtTWD(s.netWorth)}</div>
            <div class="pf-hero-sub">
              股票與投資 <strong>${fmtTWD(s.totalInvestedVal)}</strong> · 保留現金 <strong>${fmtTWD(s.totalCashVal)}</strong>
              ${s.liabilities > 0 ? ` · 負債 <strong style="color:#f87171;">${fmtTWD(s.liabilities)}</strong>` : ''}
              · 總有效槓桿 <strong style="color:${s.effectiveLeverage > 1.85 ? '#f87171' : '#60a5fa'};">${s.effectiveLeverage.toFixed(2)}倍</strong>
            </div>
          </div>
          <div class="pf-hero-roi-pill ${s.comprehensivePnl >= 0 ? 'pos' : 'neg'}">
            <div class="pf-roi-pill-lbl">含息總投資報酬率</div>
            <div class="pf-roi-pill-val">${fmtPct(s.investedCompRoi)}</div>
            <div class="pf-roi-pill-sub">含現金總報酬 ${fmtPct(s.totalAssetCompRoi)}</div>
          </div>
        </div>

        <div class="pf-kpi-grid">
          <div class="pf-kpi-cell">
            <div class="pf-kpi-lbl">投資總投入成本</div>
            <div class="pf-kpi-val">${fmtTWD(s.totalInvestedCost)}</div>
            <div class="pf-kpi-hint">不含防禦現金部位</div>
          </div>
          <div class="pf-kpi-cell">
            <div class="pf-kpi-lbl">未實現帳面損益</div>
            <div class="pf-kpi-val ${s.unrealizedPnl >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(s.unrealizedPnl, true)}</div>
            <div class="pf-kpi-hint ${s.unrealizedPnl >= 0 ? 'text-pos' : 'text-neg'}">${fmtPct(s.investedUnrealizedRoi)}</div>
          </div>
          <div class="pf-kpi-cell">
            <div class="pf-kpi-lbl">含息 + 已實現總獲利</div>
            <div class="pf-kpi-val ${s.comprehensivePnl >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(s.comprehensivePnl, true)}</div>
            <div class="pf-kpi-hint">配息 ${fmtTWD(s.totalDividends)} · 已實現 ${fmtTWD(s.totalRealized, true)}</div>
          </div>
          <div class="pf-kpi-cell">
            <div class="pf-kpi-lbl">今日預估波動損益</div>
            <div class="pf-kpi-val ${s.todayPnl >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(s.todayPnl, true)}</div>
            <div class="pf-kpi-hint ${s.todayPnl >= 0 ? 'text-pos' : 'text-neg'}">${fmtPct(s.todayPct)}</div>
          </div>
        </div>
      </section>

      <!-- 2. Allocation & Dual-Track Comparison -->
      <div class="pf-two-col">
        <section class="pf-card">
          <div class="pf-card-header">
            <h3>📊 全資產配置分佈 & 匯率結構</h3>
            <span class="pf-badge">${totalG > 0 ? '100% 配置' : '尚無資產'}</span>
          </div>
          <div class="pf-alloc-bar">
            ${totalG > 0
              ? barSegs.filter(x => x.val > 0).map(x => `<div class="pf-alloc-seg" style="width:${pctOfTotal(x.val).toFixed(2)}%;background:${x.color};" title="${x.label}: ${pctOfTotal(x.val).toFixed(1)}%"></div>`).join('')
              : '<div class="pf-alloc-empty"></div>'}
          </div>
          <div class="pf-alloc-legend">
            ${barSegs.map(x => `
              <div class="pf-legend-row">
                <span class="pf-legend-dot" style="background:${x.color};"></span>
                <span class="pf-legend-name">${x.label}</span>
                <span class="pf-legend-val">${fmtTWD(x.val)}</span>
                <span class="pf-legend-pct">${pctOfTotal(x.val).toFixed(1)}%</span>
              </div>
            `).join('')}
          </div>
          <div class="pf-currency-bar-wrap">
            <span>幣別曝險：<strong>台幣資產 ${twdPct.toFixed(1)}%</strong> (${fmtTWD(s.currencySplit.twd)})</span>
            <span><strong>美元資產 ${usdPct.toFixed(1)}%</strong> (${fmtTWD(s.currencySplit.usdTWD)})</span>
          </div>
        </section>

        <section class="pf-card">
          <div class="pf-card-header">
            <h3>⚖️ 核心策略 vs 其他持股績效對比</h3>
            <button type="button" class="pf-mini-btn" onclick="GlobalPortfolio.openExtrasModal()">✏️ 核心配息/負債</button>
          </div>
          <div class="pf-compare-grid">
            <div class="pf-compare-box core-box">
              <div class="pf-cmp-title">🛡️ 正二策略核心 (台+美)</div>
              <div class="pf-cmp-val">${fmtTWD(s.coreEqValTWD)}</div>
              <div class="pf-cmp-row"><span>成本</span><span>${fmtTWD(s.coreEqCostTWD)}</span></div>
              <div class="pf-cmp-row"><span>未實現</span><span class="${s.coreEqPnlTWD >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(s.coreEqPnlTWD, true)}</span></div>
              <div class="pf-cmp-row"><span>含息總報酬</span><span class="${s.coreCompPnlTWD >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(s.coreCompPnlTWD, true)} (${fmtPct(s.coreEqCostTWD > 0 ? (s.coreCompPnlTWD / s.coreEqCostTWD) * 100 : 0)})</span></div>
              <div class="pf-cmp-row"><span>策略現金</span><span>${fmtTWD(s.coreCashTWD)}</span></div>
            </div>
            <div class="pf-compare-box other-box">
              <div class="pf-cmp-title">📌 其他自選持股與資產</div>
              <div class="pf-cmp-val">${fmtTWD(s.otherEqValTWD + s.otherCashTWD)}</div>
              <div class="pf-cmp-row"><span>投資成本</span><span>${fmtTWD(s.otherEqCostTWD)}</span></div>
              <div class="pf-cmp-row"><span>未實現</span><span class="${s.otherEqPnlTWD >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(s.otherEqPnlTWD, true)}</span></div>
              <div class="pf-cmp-row"><span>含息總報酬</span><span class="${s.otherCompPnlTWD >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(s.otherCompPnlTWD, true)} (${fmtPct(s.otherEqCostTWD > 0 ? (s.otherCompPnlTWD / s.otherEqCostTWD) * 100 : 0)})</span></div>
              <div class="pf-cmp-row"><span>現金資產</span><span>${fmtTWD(s.otherCashTWD)}</span></div>
            </div>
          </div>
        </section>
      </div>

      <!-- 3. Historical Chart & Snapshots -->
      <section class="pf-card" style="margin-bottom: 16px;">
        <div class="pf-card-header">
          <h3>📈 總資產與總報酬率走勢曲線</h3>
          <div class="pf-seg-group">
            <button type="button" class="pf-seg-btn ${_chartMode === 'value' ? 'active' : ''}" onclick="GlobalPortfolio.setChartMode('value')">台幣淨值</button>
            <button type="button" class="pf-seg-btn ${_chartMode === 'roi' ? 'active' : ''}" onclick="GlobalPortfolio.setChartMode('roi')">報酬率 %</button>
          </div>
        </div>
        ${renderTrendSVG(s.data.snapshots)}
      </section>

      <!-- 4. Other Holdings Interactive List -->
      <section class="pf-card" style="margin-bottom: 16px;">
        <div class="pf-list-toolbar">
          <div class="pf-list-title-row">
            <h3>📌 其他持股與自訂資產明細 (${s.enrichedOther.length})</h3>
            <button type="button" class="pf-btn pf-btn-primary pf-btn-sm" onclick="GlobalPortfolio.openAddModal()">＋ 新增一筆</button>
          </div>
          <div class="pf-filter-sort-row">
            <div class="pf-seg-group">
              <button type="button" class="pf-seg-btn ${_filter === 'all' ? 'active' : ''}" onclick="GlobalPortfolio.setFilter('all')">全部</button>
              <button type="button" class="pf-seg-btn ${_filter === 'tw' ? 'active' : ''}" onclick="GlobalPortfolio.setFilter('tw')">🇹🇼 台股</button>
              <button type="button" class="pf-seg-btn ${_filter === 'us' ? 'active' : ''}" onclick="GlobalPortfolio.setFilter('us')">🇺🇸 美股</button>
              <button type="button" class="pf-seg-btn ${_filter === 'cash' ? 'active' : ''}" onclick="GlobalPortfolio.setFilter('cash')">💵 現金/其他</button>
            </div>
            <select class="pf-sort-select" onchange="GlobalPortfolio.setSort(this.value)" aria-label="排序方式">
              <option value="value" ${_sortBy === 'value' ? 'selected' : ''}>依市值高到低</option>
              <option value="pnl" ${_sortBy === 'pnl' ? 'selected' : ''}>依總獲利金額</option>
              <option value="roi" ${_sortBy === 'roi' ? 'selected' : ''}>依報酬率 %</option>
            </select>
          </div>
        </div>

        <div class="pf-holdings-list">
          ${filteredOther.length === 0
            ? `<div class="pf-empty-list">
                 <div style="font-size:28px;margin-bottom:8px;">💼</div>
                 <div style="font-weight:700;margin-bottom:4px;">${s.enrichedOther.length === 0 ? '尚未新增其他持股或資產' : '此分類目前無資料'}</div>
                 <div style="font-size:12px;color:var(--muted);margin-bottom:12px;">支援台積電 (2330)、高股息 (00878)、美股 (NVDA / VOO / TLT)、定存與房產等，自動抓取最新報價並納入整體總報酬試算！</div>
                 <button type="button" class="pf-btn pf-btn-primary" onclick="GlobalPortfolio.openAddModal()">＋ 新增第一筆其他持股</button>
               </div>`
            : filteredOther.map(item => renderHoldingRow(item, totalG)).join('')
          }
        </div>
      </section>

      <!-- 5. Synced Core Strategy Holdings Table -->
      <section class="pf-card">
        <div class="pf-card-header">
          <h3>🛡️ 已連動之正二核心部位明細（自動同步系統設定）</h3>
          <button type="button" class="pf-mini-btn" onclick="openSettings()">⚙️ 前往編輯核心持股</button>
        </div>
        ${s.core.linkedFromOtherLabels?.length > 0
          ? `<div style="font-size:11px;color:#93c5fd;background:rgba(59,130,246,0.09);border:1px solid rgba(59,130,246,0.28);border-radius:8px;padding:7px 10px;margin-bottom:10px;">
               🔗 <strong>${escapeHtml(s.core.linkedFromOtherLabels.join('、'))}</strong> 已自動從「全部資產明細」連動納入正二核心部位與「⚙️ 設定」（僅計算一次，不重複加總）。
             </div>`
          : ''}
        <div class="pf-core-table-wrap">
          <table class="pf-core-table">
            <thead>
              <tr>
                <th>標的</th>
                <th>股數 / 現價</th>
                <th>投入成本 (台幣)</th>
                <th>當前市值 (台幣)</th>
                <th>未實現損益 (報酬率)</th>
              </tr>
            </thead>
            <tbody>
              ${s.core.items.length === 0 && s.coreCashTWD === 0
                ? `<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:14px;">尚未於「⚙️ 設定」或「全部資產」填入核心持股或現金</td></tr>`
                : s.core.items.map(it => `
                    <tr>
                      <td><strong>${escapeHtml(it.name || it.symbol)}</strong> <span class="pf-tag-mini">${it.market === 'TW' ? '台股' : '美股'}${it.lev > 1 ? ` · ${it.lev}倍` : ''}</span>${it.fromOtherAssets ? ' <span class="pf-tag-sync">🔗 全資產同步</span>' : ''}</td>
                      <td>${it.shares.toLocaleString()} 股 / ${fmtOrig(it.price, it.currency)}</td>
                      <td>${fmtTWD(it.costTWD)}${!it.hasCost ? ' <span class="pf-tag-warn">未填均價</span>' : ''}</td>
                      <td><strong>${fmtTWD(it.valTWD)}</strong></td>
                      <td class="${it.pnlTWD >= 0 ? 'text-pos' : 'text-neg'}">${fmtTWD(it.pnlTWD, true)} (${fmtPct(it.roiPct)})</td>
                    </tr>
                  `).join('')
              }
              ${s.coreCashTWD > 0 ? `
                <tr>
                  <td><strong>策略防禦現金</strong> <span class="pf-tag-mini">台+美</span></td>
                  <td>台幣 ${fmtTWD(s.core.twCash)} · 美元 $${Math.round(s.core.usCashUSD).toLocaleString()}</td>
                  <td>${fmtTWD(s.coreCashTWD)}</td>
                  <td><strong>${fmtTWD(s.coreCashTWD)}</strong></td>
                  <td style="color:var(--muted);">現金避險儲備 (${pctOfTotal(s.coreCashTWD).toFixed(1)}%)</td>
                </tr>
              ` : ''}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderHoldingRow(item, totalAssetsTWD) {
    const tInfo = ASSET_TYPES[item.type] || ASSET_TYPES.other;
    const weightPct = totalAssetsTWD > 0 ? (item.valTWD / totalAssetsTWD) * 100 : 0;
    const pnlCls = item.compPnlTWD > 0 ? 'text-pos' : (item.compPnlTWD < 0 ? 'text-neg' : '');
    const chgCls = item.changePct > 0 ? 'text-pos' : (item.changePct < 0 ? 'text-neg' : '');
    const levTag = !item.isCash && item.lev !== 1 ? `<span class="pf-tag-lev">${item.lev > 0 ? item.lev + '倍' : '反向'}</span>` : '';
    const extraBadge = (item.divTWD > 0 || item.realTWD !== 0)
      ? `<span class="pf-tag-div">含息/已實現</span>`
      : '';
    const syncTag = (matchCoreTicker(item.symbol, item.name) && window.state?.settings?.autoSyncFromPortfolio !== false)
      ? `<span class="pf-tag-sync">🔗 已連動正二核心</span>`
      : '';

    const currText = item.currency === 'TWD' ? '新台幣' : (item.currency === 'USD' ? '美元' : item.currency);
    const displaySym = (item.currency === 'TWD' && /\.(TW|TWO)$/i.test(item.symbol || ''))
      ? formatTwDisplayCode(item.symbol)
      : escapeHtml(item.symbol || tInfo.label);

    const subText = item.isCash
      ? `${tInfo.label} · ${currText}`
      : `${displaySym} · ${item.shares.toLocaleString()} 股 · 均價 ${fmtOrig(item.avgCost, item.currency)} · 權重 ${weightPct.toFixed(1)}%`;

    const quoteBadge = (!item.isCash && item.curPrice > 0)
      ? `<span class="pf-row-quote">現價 ${fmtOrig(item.curPrice, item.currency)} ${item.changePct ? `<span class="${chgCls}">(${item.changePct > 0 ? '+' : ''}${Number(item.changePct).toFixed(2)}%)</span>` : ''}</span>`
      : '';

    return `
      <div class="pf-holding-row" onclick="GlobalPortfolio.openEditModal('${escapeHtml(item.id)}')" role="button" tabindex="0">
        <div class="pf-row-left">
          <div class="pf-row-icon" style="background:${tInfo.badgeBg};">${tInfo.icon}</div>
          <div class="pf-row-meta">
            <div class="pf-row-title">
              <strong>${escapeHtml(item.name || item.symbol || '未命名資產')}</strong>
              ${levTag}${extraBadge}${syncTag}
            </div>
            <div class="pf-row-sub">${subText}</div>
            ${quoteBadge}
          </div>
        </div>
        <div class="pf-row-right">
          <div class="pf-row-twd">${fmtTWD(item.valTWD)}</div>
          <div class="pf-row-pnl ${pnlCls}">
            ${item.isCash ? '現金部位' : (item.hasCost || item.divTWD > 0 || item.realTWD !== 0 ? `${fmtTWD(item.compPnlTWD, true)} (${fmtPct(item.compRoiPct)})` : '未設成本')}
          </div>
        </div>
      </div>
    `;
  }

  // ── Add / Edit Modal ─────────────────────────────────────────────
  let _lookupTimer = null;

  function openHoldingModal(existingId = null) {
    const data = load();
    const item = existingId ? data.otherAssets.find(a => a.id === existingId) : null;

    const modal = document.getElementById('pfModalContent');
    const overlay = document.getElementById('pfModalOverlay');
    if (!modal || !overlay) return;

    const isEdit = Boolean(item);
    const typeVal = item?.type || 'tw_stock';
    const currVal = item?.currency || 'TWD';
    const shVal = item?.shares ?? '';
    const avgVal = item?.avgCost ?? '';
    const totCostVal = item?.totalCost ?? '';
    const manPriceVal = item?.manualPrice ?? '';
    const divVal = item?.dividendReceived ?? 0;
    const realVal = item?.realizedPnl ?? 0;
    const levVal = item?.leverageMult ?? 1;

    modal.innerHTML = `
      <div class="pf-modal-header">
        <h3>${isEdit ? '✏️ 編輯持股 / 資產' : '＋ 新增其他持股 / 資產'}</h3>
        <button type="button" class="btn-close-settings" onclick="GlobalPortfolio.closeModal()" aria-label="關閉">✕</button>
      </div>
      <div class="pf-modal-body">
        <div class="pf-form-grid">
          <div class="pf-field">
            <label>股票代號 <span id="pfDetectBadge" class="pf-detect-badge"></span></label>
            <input type="text" id="pfInpSymbol" class="input-mini" placeholder="例: 2330, 00878, 00679B, NVDA" value="${escapeHtml(item?.symbol || '')}">
            <small class="form-hint">台股輸入 4~6 碼將自動辨識上市／上櫃並帶入中文名稱與即時報價</small>
          </div>
          <div class="pf-field">
            <label>資產名稱 *</label>
            <input type="text" id="pfInpName" class="input-mini" placeholder="例: 台積電 或 銀行積蓄" value="${escapeHtml(item?.name || '')}">
          </div>
          <div class="pf-field">
            <label>資產類別</label>
            <select id="pfInpType" class="input-mini">
              <option value="tw_stock" ${typeVal === 'tw_stock' ? 'selected' : ''}>📈 台股個股</option>
              <option value="tw_etf" ${typeVal === 'tw_etf' ? 'selected' : ''}>📊 台股指數基金</option>
              <option value="us_stock" ${typeVal === 'us_stock' ? 'selected' : ''}>🇺🇸 美股個股</option>
              <option value="us_etf" ${typeVal === 'us_etf' ? 'selected' : ''}>🌐 美股 ETF</option>
              <option value="bond" ${typeVal === 'bond' ? 'selected' : ''}>📄 債券 / 美債</option>
              <option value="twd_cash" ${typeVal === 'twd_cash' ? 'selected' : ''}>💵 台幣現金 / 定存</option>
              <option value="usd_cash" ${typeVal === 'usd_cash' ? 'selected' : ''}>💰 美元現金 / 定存</option>
              <option value="other" ${typeVal === 'other' ? 'selected' : ''}>💼 其他資產 (房產/保單)</option>
            </select>
          </div>
          <div class="pf-field">
            <label>計價幣別</label>
            <select id="pfInpCurrency" class="input-mini">
              <option value="TWD" ${currVal === 'TWD' ? 'selected' : ''}>🇹🇼 新台幣</option>
              <option value="USD" ${currVal === 'USD' ? 'selected' : ''}>🇺🇸 美元 (USD)</option>
            </select>
          </div>
          <div class="pf-field">
            <label id="pfLblShares">持有股數 / 數量</label>
            <input type="number" id="pfInpShares" class="input-mini" step="any" min="0" placeholder="例: 1000" value="${shVal}">
          </div>
          <div class="pf-field">
            <label>買入均價 (每股成本)</label>
            <input type="number" id="pfInpAvgCost" class="input-mini" step="any" min="0" placeholder="與總成本自動連動" value="${avgVal}">
          </div>
          <div class="pf-field">
            <label>總投入成本 (該幣別)</label>
            <input type="number" id="pfInpTotalCost" class="input-mini" step="any" min="0" placeholder="可直填含手續費總本金" value="${totCostVal}">
          </div>
          <div class="pf-field">
            <label>手動現價 (選填，空白=抓即時)</label>
            <input type="number" id="pfInpManualPrice" class="input-mini" step="any" min="0" placeholder="${item?.livePrice ? `即時市價 ${item.livePrice}` : '非掛牌資產必填現值'}" value="${manPriceVal}">
          </div>
          <div class="pf-field">
            <label>累計已領股息 / 利息</label>
            <input type="number" id="pfInpDividend" class="input-mini" step="any" min="0" placeholder="0" value="${divVal || ''}">
          </div>
          <div class="pf-field">
            <label>已實現損益 (部分獲利了結/停損)</label>
            <input type="number" id="pfInpRealized" class="input-mini" step="any" placeholder="0 (虧損可填負數)" value="${realVal || ''}">
          </div>
          <div class="pf-field">
            <label>槓桿曝險倍數 (算總槓桿用)</label>
            <select id="pfInpLev" class="input-mini">
              <option value="1" ${levVal === 1 ? 'selected' : ''}>1倍 (原型 / 個股)</option>
              <option value="2" ${levVal === 2 ? 'selected' : ''}>2倍 (兩倍正二指數基金)</option>
              <option value="3" ${levVal === 3 ? 'selected' : ''}>3倍 (三倍槓桿)</option>
              <option value="-1" ${levVal === -1 ? 'selected' : ''}>-1倍 (反向避險)</option>
            </select>
          </div>
        </div>
      </div>
      <div class="pf-modal-footer">
        ${isEdit ? `<button type="button" class="pf-btn pf-btn-danger" onclick="GlobalPortfolio.deleteHolding('${escapeHtml(item.id)}')">🗑️ 刪除</button>` : ''}
        <button type="button" class="pf-btn" onclick="GlobalPortfolio.closeModal()">取消</button>
        <button type="button" class="pf-btn pf-btn-primary" id="btnPfSaveHolding">${isEdit ? '💾 儲存修改' : '✅ 確認新增'}</button>
      </div>
    `;

    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');

    // Bind bidirectional cost inputs + auto-detection
    const symEl = document.getElementById('pfInpSymbol');
    const nameEl = document.getElementById('pfInpName');
    const typeEl = document.getElementById('pfInpType');
    const currEl = document.getElementById('pfInpCurrency');
    const shEl = document.getElementById('pfInpShares');
    const avgEl = document.getElementById('pfInpAvgCost');
    const totEl = document.getElementById('pfInpTotalCost');
    const levEl = document.getElementById('pfInpLev');
    const badgeEl = document.getElementById('pfDetectBadge');

    let fetchedLivePrice = item?.livePrice || null;
    let fetchedPrevClose = item?.prevClose || null;
    let fetchedChangePct = item?.changePct || 0;

    shEl.addEventListener('input', () => {
      const sh = parseFloat(shEl.value) || 0;
      const avg = parseFloat(avgEl.value) || 0;
      if (sh > 0 && avg > 0) totEl.value = Math.round(sh * avg * 100) / 100;
    });
    avgEl.addEventListener('input', () => {
      const sh = parseFloat(shEl.value) || 0;
      const avg = parseFloat(avgEl.value) || 0;
      if (sh > 0 && avg > 0) totEl.value = Math.round(sh * avg * 100) / 100;
    });
    totEl.addEventListener('input', () => {
      const sh = parseFloat(shEl.value) || 0;
      const tot = parseFloat(totEl.value) || 0;
      if (sh > 0 && tot > 0) avgEl.value = Math.round((tot / sh) * 1000) / 1000;
    });

    typeEl.addEventListener('change', () => {
      const t = typeEl.value;
      if (t === 'us_stock' || t === 'us_etf' || t === 'usd_cash') currEl.value = 'USD';
      else if (t === 'tw_stock' || t === 'tw_etf' || t === 'twd_cash') currEl.value = 'TWD';
      if (CASH_ASSET_TYPES.has(t)) levEl.value = '1';
    });

    const runLookup = async (raw) => {
      await fetchTwNames().catch(() => {});
      const meta = detectSymbolMeta(raw);
      if (meta) {
        typeEl.value = meta.type;
        currEl.value = meta.currency;
        levEl.value = String(meta.leverageMult);
        if (badgeEl) badgeEl.textContent = meta.label;
        if (meta.zhName && (!nameEl.value.trim() || isAsciiOnlyName(nameEl.value))) {
          nameEl.value = meta.zhName;
        }
      }
      const querySym = meta ? meta.normalized : raw.trim().toUpperCase();
      if (!querySym) return;
      try {
        const res = await fetch(`/api/quote/${encodeURIComponent(querySym)}`);
        if (!res.ok) return;
        const json = await res.json();
        const m = json?.meta;
        if (m) {
          if (m.resolvedSymbol) symEl.value = m.resolvedSymbol;
          const localizedName = m.zhName || m.shortName || m.longName;
          if (localizedName && (!nameEl.value.trim() || (meta?.currency === 'TWD' && isAsciiOnlyName(nameEl.value)))) {
            nameEl.value = localizedName;
          }
          if (m.price > 0) {
            fetchedLivePrice = m.price;
            fetchedPrevClose = m.prevClose ?? null;
            fetchedChangePct = m.changePct ?? 0;
            const manEl = document.getElementById('pfInpManualPrice');
            if (manEl) manEl.placeholder = `即時市價 ${m.price}`;
          }
        }
      } catch (e) {}
    };

    symEl.addEventListener('input', () => {
      const raw = symEl.value.trim().toUpperCase();
      const meta = detectSymbolMeta(raw);
      if (meta && badgeEl) badgeEl.textContent = meta.label;
      if (meta?.zhName && (!nameEl.value.trim() || isAsciiOnlyName(nameEl.value))) {
        nameEl.value = meta.zhName;
      }
      clearTimeout(_lookupTimer);
      if (raw.length >= 2) {
        _lookupTimer = setTimeout(() => runLookup(raw), 500);
      }
    });
    symEl.addEventListener('blur', () => {
      const meta = detectSymbolMeta(symEl.value);
      if (meta) symEl.value = meta.normalized;
    });

    document.getElementById('btnPfSaveHolding').addEventListener('click', () => {
      const rawSym = symEl.value.trim().toUpperCase();
      const meta = detectSymbolMeta(rawSym);
      const symbol = meta ? meta.normalized : rawSym;
      const type = typeEl.value;
      const name = nameEl.value.trim() || symbol || ASSET_TYPES[type]?.label || '其他資產';
      const currency = currEl.value;
      const shares = parseFloat(shEl.value) || 0;
      const avgCostInput = parseFloat(avgEl.value) || 0;
      const totCostInput = parseFloat(totEl.value) || 0;
      const manualPriceRaw = parseFloat(document.getElementById('pfInpManualPrice').value);
      const manualPrice = (!isNaN(manualPriceRaw) && manualPriceRaw > 0) ? manualPriceRaw : null;
      const dividendReceived = parseFloat(document.getElementById('pfInpDividend').value) || 0;
      const realizedPnl = parseFloat(document.getElementById('pfInpRealized').value) || 0;
      const leverageMult = parseFloat(levEl.value) || 1;

      if (shares <= 0) {
        if (typeof window.showToast === 'function') window.showToast('請輸入大於 0 的持有數量／股數', 'error');
        return;
      }
      if (!STOCK_ASSET_TYPES.has(type) && !manualPrice && avgCostInput <= 0 && totCostInput <= 0) {
        if (typeof window.showToast === 'function') window.showToast('現金／其他資產請至少輸入單價、現值或成本', 'error');
        return;
      }

      const finalTotalCost = totCostInput > 0 ? totCostInput : (avgCostInput > 0 ? shares * avgCostInput : 0);
      const finalAvgCost = avgCostInput > 0 ? avgCostInput : (finalTotalCost > 0 ? finalTotalCost / shares : 0);

      const newObj = {
        id: item?.id || genId(),
        symbol,
        name,
        type,
        currency,
        shares,
        avgCost: finalAvgCost,
        totalCost: finalTotalCost,
        manualPrice,
        livePrice: fetchedLivePrice,
        prevClose: fetchedPrevClose,
        changePct: fetchedChangePct,
        dividendReceived,
        realizedPnl,
        leverageMult,
        updatedAt: Date.now(),
      };

      const d = load();
      if (isEdit) {
        d.otherAssets = d.otherAssets.map(a => a.id === item.id ? newObj : a);
      } else {
        d.otherAssets.push(newObj);
      }
      save(d);
      if (typeof window.syncCoreHoldingsFromPortfolio === 'function') {
        window.syncCoreHoldingsFromPortfolio({ silent: true });
      }
      closeModal();
      render();
      if (symbol && STOCK_ASSET_TYPES.has(type) && !fetchedLivePrice) {
        refreshQuotes(true);
      }
      if (typeof window.showToast === 'function') {
        window.showToast(isEdit ? '✅ 持股已更新' : '✅ 已新增至其他持股', 'success');
      }
    });
  }

  // ── Core Extras, Liabilities, FX & Backup Modal ──────────────────
  function openExtrasModal() {
    const data = load();
    const ce = data.coreExtras || {};
    const modal = document.getElementById('pfModalContent');
    const overlay = document.getElementById('pfModalOverlay');
    if (!modal || !overlay) return;

    modal.innerHTML = `
      <div class="pf-modal-header">
        <h3>⚙️ 全資產進階參數與備份</h3>
        <button type="button" class="btn-close-settings" onclick="GlobalPortfolio.closeModal()" aria-label="關閉">✕</button>
      </div>
      <div class="pf-modal-body">
        <div class="pf-form-grid">
          <div class="pf-field">
            <label>台股核心已領配息總額 (新台幣)</label>
            <input type="number" id="pfExtTwDiv" class="input-mini" step="1" min="0" value="${ce.twDividends || 0}">
          </div>
          <div class="pf-field">
            <label>台股核心已實現損益 (新台幣)</label>
            <input type="number" id="pfExtTwReal" class="input-mini" step="1" value="${ce.twRealized || 0}">
          </div>
          <div class="pf-field">
            <label>美股核心已領配息總額 (美元)</label>
            <input type="number" id="pfExtUsDiv" class="input-mini" step="any" min="0" value="${ce.usDividends || 0}">
          </div>
          <div class="pf-field">
            <label>美股核心已實現損益 (美元)</label>
            <input type="number" id="pfExtUsReal" class="input-mini" step="any" value="${ce.usRealized || 0}">
          </div>
          <div class="pf-field">
            <label>質押 / 投資貸款負債總額 (新台幣，選填)</label>
            <input type="number" id="pfExtLiab" class="input-mini" step="1000" min="0" value="${data.liabilities || 0}">
            <small class="form-hint">若無借款維持 0；填寫後會自動扣減淨資產並推升總有效槓桿</small>
          </div>
          <div class="pf-field">
            <label>手動指定 美元／台幣 匯率 (空白=自動抓取)</label>
            <input type="number" id="pfExtFx" class="input-mini" step="0.01" min="1" placeholder="目前自動匯率 ${(data.rates?.USD || 32.2).toFixed(2)}" value="${data.ratesManualOverride || ''}">
          </div>
        </div>

        <div class="pf-backup-box">
          <div style="font-size:12px;font-weight:700;margin-bottom:8px;">💾 其他持股與快照備份還原 (JSON)</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="pf-btn" onclick="GlobalPortfolio.exportJSON()">⬇️ 匯出備份檔</button>
            <label class="pf-btn" style="cursor:pointer;">
              ⬆️ 匯入還原檔
              <input type="file" accept=".json" style="display:none;" onchange="GlobalPortfolio.importJSON(this)">
            </label>
          </div>
        </div>

        <!-- ☁️ 伺服器暫存金庫 (6位數代碼) -->
        <div class="pf-backup-box pf-vault-box" style="margin-top:14px;border-color:#6366f1;">
          <div style="font-size:12px;font-weight:700;margin-bottom:4px;color:#6366f1;">☁️ 伺服器暫存版本（6位數代碼）</div>
          <div style="font-size:11px;color:#8b8fa8;margin-bottom:10px;">將目前設定暫存於伺服器，取得 6 位數代碼，於任何裝置輸入代碼即可還原。<br>⏰ 有效期限：<strong>24 小時</strong></div>

          <!-- 儲存區 -->
          <div style="margin-bottom:10px;">
            <div style="font-size:11px;font-weight:600;color:#a5b4fc;margin-bottom:6px;">📤 上傳暫存</div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <input type="text" id="pfVaultLabel" placeholder="備註名稱（選填）" maxlength="20"
                style="flex:1;min-width:120px;padding:6px 10px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;font-size:12px;">
              <button type="button" class="pf-btn" id="btnVaultSave" style="background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;border:none;"
                onclick="GlobalPortfolio.vaultSave()">☁️ 上傳取碼</button>
            </div>
            <div id="pfVaultSaveResult" style="margin-top:8px;display:none;"></div>
          </div>

          <div style="border-top:1px solid #1e293b;margin:10px 0;"></div>

          <!-- 還原區 -->
          <div>
            <div style="font-size:11px;font-weight:600;color:#a5b4fc;margin-bottom:6px;">📥 輸入代碼還原</div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <input type="text" id="pfVaultCode" placeholder="輸入 6 位數代碼" maxlength="6" inputmode="numeric" pattern="[0-9]*"
                style="width:130px;padding:6px 10px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;font-size:16px;letter-spacing:4px;text-align:center;font-weight:700;">
              <button type="button" class="pf-btn" id="btnVaultLoad" style="background:linear-gradient(135deg,#0ea5e9,#6366f1);color:#fff;border:none;"
                onclick="GlobalPortfolio.vaultLoad()">📥 還原設定</button>
            </div>
            <div id="pfVaultLoadResult" style="margin-top:8px;display:none;"></div>
          </div>
        </div>
      </div>
      <div class="pf-modal-footer">
        <button type="button" class="pf-btn" onclick="GlobalPortfolio.closeModal()">取消</button>
        <button type="button" class="pf-btn pf-btn-primary" id="btnPfSaveExtras">💾 儲存設定</button>
      </div>
    `;

    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');

    document.getElementById('btnPfSaveExtras').addEventListener('click', () => {
      const d = load();
      d.coreExtras = {
        twDividends: parseFloat(document.getElementById('pfExtTwDiv').value) || 0,
        twRealized: parseFloat(document.getElementById('pfExtTwReal').value) || 0,
        usDividends: parseFloat(document.getElementById('pfExtUsDiv').value) || 0,
        usRealized: parseFloat(document.getElementById('pfExtUsReal').value) || 0,
      };
      d.liabilities = Math.max(0, parseFloat(document.getElementById('pfExtLiab').value) || 0);
      const fxRaw = parseFloat(document.getElementById('pfExtFx').value);
      d.ratesManualOverride = (!isNaN(fxRaw) && fxRaw > 0) ? fxRaw : null;
      save(d);
      closeModal();
      render();
      if (typeof window.showToast === 'function') window.showToast('✅ 全資產參數已更新', 'success');
    });
  }

  function deleteHolding(id) {
    if (!confirm('確定要刪除此筆持股／資產紀錄嗎？')) return;
    const d = load();
    d.otherAssets = d.otherAssets.filter(a => a.id !== id);
    save(d);
    if (typeof window.syncCoreHoldingsFromPortfolio === 'function') {
      window.syncCoreHoldingsFromPortfolio({ silent: true });
    }
    closeModal();
    render();
    if (typeof window.showToast === 'function') window.showToast('已刪除該筆資產', 'info');
  }

  function closeModal() {
    document.getElementById('pfModalOverlay')?.classList.remove('open');
    document.getElementById('pfModalOverlay')?.setAttribute('aria-hidden', 'true');
  }

  function exportJSON() {
    const payload = {
      __app: 'leverage_etf_portfolio',
      __exportedAt: new Date().toISOString(),
      data: load(),
      settings: window.state?.settings || null,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `全資產績效備份_${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function restoreSettingsFromPayload(rawPayload) {
    if (!rawPayload?.settings || typeof rawPayload.settings !== 'object') return;
    try {
      localStorage.setItem('leverage_etf_settings', JSON.stringify(rawPayload.settings));
      if (window.state?.settings) {
        Object.assign(window.state.settings, rawPayload.settings);
      }
    } catch (e) {}
  }

  function importJSON(inputEl) {
    const file = inputEl?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        const imported = parsed.__app === 'leverage_etf_portfolio' ? parsed.data : parsed;
        if (!imported || !Array.isArray(imported.otherAssets)) {
          throw new Error('格式不相容');
        }
        const merged = Object.assign(defaultData(), imported);
        save(merged);
        restoreSettingsFromPayload(parsed);
        if (typeof window.syncCoreHoldingsFromPortfolio === 'function') {
          window.syncCoreHoldingsFromPortfolio({ silent: true });
        }
        closeModal();
        render();
        refreshQuotes(true);
        if (typeof window.showToast === 'function') window.showToast('✅ 備份已成功匯入還原', 'success');
      } catch (e) {
        if (typeof window.showToast === 'function') window.showToast('匯入失敗：' + e.message, 'error');
      }
    };
    reader.readAsText(file);
  }

  // ── 伺服器暫存金庫 (6位數代碼) ───────────────────────────────────
  async function vaultSave() {
    const btn = document.getElementById('btnVaultSave');
    const resultEl = document.getElementById('pfVaultSaveResult');
    const label = document.getElementById('pfVaultLabel')?.value?.trim() || '';

    if (btn) { btn.disabled = true; btn.textContent = '上傳中...'; }
    if (resultEl) { resultEl.style.display = 'none'; resultEl.innerHTML = ''; }

    try {
      const payload = {
        __app: 'leverage_etf_portfolio',
        __savedAt: new Date().toISOString(),
        data: load(),
        settings: window.state?.settings || null,
      };

      const res = await fetch('/api/vault/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload, label }),
      });
      const json = await res.json();

      if (!res.ok || !json.code) throw new Error(json.error || '上傳失敗');

      const expiresAt = new Date(json.expiresAt);
      const expiresStr = expiresAt.toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

      if (resultEl) {
        resultEl.style.display = 'block';
        const ephemeralWarn = json.ephemeral
          ? `<div style="margin-top:8px;padding:7px 9px;border-radius:7px;background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.45);color:#fcd34d;font-size:11px;line-height:1.45;">
               ⚠️ 目前 Vercel 尚未掛載 Redis／Runtime Cache，6 位數代碼為單機暫存、跨請求可能失效；建議同步點擊上方「⬇️ 匯出備份檔」保存，或在 Vercel 連結免費 Upstash Redis。
             </div>`
          : '';
        resultEl.innerHTML = `
          <div style="background:#0f2a1a;border:1px solid #22c55e;border-radius:10px;padding:12px 14px;">
            <div style="font-size:11px;color:#86efac;margin-bottom:6px;">✅ 上傳成功！請記住以下代碼：</div>
            <div style="font-size:36px;font-weight:900;letter-spacing:8px;color:#4ade80;text-align:center;
                        font-family:monospace;background:#052e16;border-radius:8px;padding:10px 0;margin:6px 0;">${escapeHtml(json.code)}</div>
            <div style="font-size:11px;color:#6ee7b7;text-align:center;">有效至：${expiresStr}（24小時）</div>
            ${label ? `<div style="font-size:11px;color:#86efac;text-align:center;margin-top:4px;">備註：${escapeHtml(label)}</div>` : ''}
            ${ephemeralWarn}
            <button type="button" onclick="navigator.clipboard?.writeText('${escapeHtml(json.code)}').then(()=>window.showToast&&window.showToast('代碼已複製','success'))"
              style="display:block;width:100%;margin-top:8px;padding:6px;background:#166534;border:none;border-radius:8px;color:#bbf7d0;font-size:12px;cursor:pointer;">
              📋 複製代碼
            </button>
          </div>`;
      }
    } catch (e) {
      if (resultEl) {
        resultEl.style.display = 'block';
        resultEl.innerHTML = `<div style="color:#f87171;font-size:12px;">❌ 上傳失敗：${escapeHtml(e.message)}</div>`;
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '☁️ 上傳取碼'; }
    }
  }

  async function vaultLoad() {
    const btn = document.getElementById('btnVaultLoad');
    const codeEl = document.getElementById('pfVaultCode');
    const resultEl = document.getElementById('pfVaultLoadResult');
    const code = (codeEl?.value || '').replace(/\D/g, '').trim();

    if (!/^\d{6}$/.test(code)) {
      if (resultEl) {
        resultEl.style.display = 'block';
        resultEl.innerHTML = `<div style="color:#fbbf24;font-size:12px;">⚠️ 請輸入正確的 6 位數字代碼</div>`;
      }
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = '還原中...'; }
    if (resultEl) { resultEl.style.display = 'none'; resultEl.innerHTML = ''; }

    try {
      const res = await fetch(`/api/vault/load/${encodeURIComponent(code)}`);
      const json = await res.json();

      if (!res.ok || !json.payload) throw new Error(json.error || '還原失敗');

      const rawPayload = json.payload;
      const imported = rawPayload.__app === 'leverage_etf_portfolio' ? rawPayload.data : rawPayload;
      if (!imported || !Array.isArray(imported.otherAssets)) throw new Error('暫存資料格式不相容');

      const merged = Object.assign(defaultData(), imported);
      save(merged);
      restoreSettingsFromPayload(rawPayload);
      if (typeof window.syncCoreHoldingsFromPortfolio === 'function') {
        window.syncCoreHoldingsFromPortfolio({ silent: true });
      }
      closeModal();
      render();
      refreshQuotes(true);

      const savedAt = rawPayload.__savedAt ? new Date(rawPayload.__savedAt).toLocaleString('zh-TW') : '未知時間';
      if (typeof window.showToast === 'function') {
        window.showToast(`✅ 代碼 ${code} 還原成功！（備份時間：${savedAt}）`, 'success');
      }
    } catch (e) {
      if (resultEl) {
        resultEl.style.display = 'block';
        resultEl.innerHTML = `<div style="color:#f87171;font-size:12px;">❌ 還原失敗：${escapeHtml(e.message)}</div>`;
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '📥 還原設定'; }
    }
  }

  return {
    init: () => {
      localizeStoredTwAssets();
      if (typeof window.syncCoreHoldingsFromPortfolio === 'function') {
        window.syncCoreHoldingsFromPortfolio({ silent: true });
      }
      Promise.all([fetchRates(), fetchTwNames()]).then(() => render());
      render();
    },
    render,
    computeSummary,
    refreshQuotes,
    takeManualSnapshot,
    autoCaptureTodaySnapshot,
    setFilter: (f) => { _filter = f; render(); },
    setSort: (s) => { _sortBy = s; render(); },
    setChartMode: (m) => { _chartMode = m; render(); },
    openAddModal: () => openHoldingModal(null),
    openEditModal: (id) => openHoldingModal(id),
    openExtrasModal,
    deleteHolding,
    closeModal,
    exportJSON,
    importJSON,
    vaultSave,
    vaultLoad,
    detectSymbolMeta,
    matchCoreTicker,
    getCoreFromOtherAssets,
  };
})();
