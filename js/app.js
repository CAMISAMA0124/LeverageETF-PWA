/**
 * 正二調節系統 V4.0 — Main Application
 * 機構級四維動態槓桿配置系統
 *
 * Fetches data from local Express server (/api/...)
 * Calls LeverageEngine.computeSignals() for signal generation
 */

'use strict';

// ═══════════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════════
const SETTINGS_KEY = 'leverage_etf_settings';
const SYMBOLS_HISTORY = ['0050.TW', '00631L.TW', 'QQQM', 'QLD', '^VIX', '^VIX3M', '^IRX'];
const SYMBOLS_BATCH = ['0050.TW', '00631L.TW', '00685L.TW', 'QQQM', 'QLD', '^VIX', '^VIX3M', '^IRX'];

/** Deviation threshold to trigger rebalance signal (%) */
const DEVIATION_THRESHOLD = 10;

/** Auto-refresh intervals (ms) */
const REFRESH_INTERVAL_MARKET_OPEN = 5 * 60 * 1000;   // 5 min
const REFRESH_INTERVAL_MARKET_CLOSED = 30 * 60 * 1000; // 30 min

// ═══════════════════════════════════════════════════════════════════
// APPLICATION STATE
// ═══════════════════════════════════════════════════════════════════
const state = {
  tw: {
    prices: [],          // historical closes for 0050.TW
    vixHistory: [],      // Taiwan VIX equivalent (use ^VIX as proxy)
    result: null,        // LeverageEngine output
    batch: {}            // { '0050.TW': { price, change, changePct }, '00631L.TW': {...} }
  },
  us: {
    prices: [],          // historical closes for QQQM
    vixHistory: [],      // ^VIX historical
    vix3mHistory: [],    // ^VIX3M historical
    result: null,
    batch: {}            // { QQQM: {...}, QLD: {...} }
  },
  settings: {
    twCurrentW2x: 0,     // user-set current 00631L weight %
    usCurrentW2x: 0,     // user-set current QLD weight %
    rfRate: null,        // US risk-free rate from ^IRX (auto-fetched)
    twRfRate: 1.5,       // Taiwan base rate (editable)
    autoSyncFromPortfolio: true, // auto-fetch matching core holdings from GlobalPortfolio
    syncedFromPortfolioKeys: [], // tracks keys populated from GlobalPortfolio
    lastUpdated: null,
  },
  isLoading: false,
  hasError: false,
  refreshTimer: null,
  countdownTimer: null,
  nextRefreshAt: null,
};
window.state = state;

// ═══════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════

/** Format price to 2 decimal places */
function fmtPrice(v) {
  if (v == null || isNaN(v)) return '--';
  return Number(v).toFixed(2);
}

/** Format percentage to 1 decimal with sign */
function fmtPct(v, sign = true) {
  if (v == null || isNaN(v)) return '--';
  const s = sign && v > 0 ? '+' : '';
  return s + Number(v).toFixed(1) + '%';
}

/** Format multiplier to 2 decimal places */
function fmtMult(v) {
  if (v == null || isNaN(v)) return '--';
  return Number(v).toFixed(2);
}

/** Format datetime */
function fmtDatetime(d) {
  if (!d) return '--:--:--';
  if (typeof d === 'number' || typeof d === 'string') d = new Date(d);
  return d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDatetimeFull(d) {
  if (!d) return '--';
  if (typeof d === 'number' || typeof d === 'string') d = new Date(d);
  return d.toLocaleString('zh-TW');
}

/** Clamp a value between min and max */
function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }

/** Check if TW market is likely open (Mon-Fri 09:00-14:30 TST) */
function isTWMarketOpen() {
  const now = new Date();
  const tst = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  const day = tst.getDay();
  const h = tst.getHours(), m = tst.getMinutes();
  const mins = h * 60 + m;
  return day >= 1 && day <= 5 && mins >= 9 * 60 && mins <= 14 * 60 + 30;
}

/** Check if US market is likely open (Mon-Fri 09:30-16:00 EST = 22:30-05:00 TST+1) */
function isUSMarketOpen() {
  const now = new Date();
  const est = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day = est.getDay();
  const h = est.getHours(), m = est.getMinutes();
  const mins = h * 60 + m;
  return day >= 1 && day <= 5 && mins >= 9 * 60 + 30 && mins <= 16 * 60;
}

/** Determine Z-score color */
function zscoreColor(z) {
  if (z >= 1.5) return 'var(--success)';
  if (z <= -1.5) return 'var(--danger)';
  if (z >= 0.5) return 'var(--accent)';
  if (z <= -0.5) return 'var(--warning)';
  return 'var(--muted)';
}

/** Plain-language Z-score label */
function zscoreLabel(z) {
  if (z >= 2.0) return '極度偏貴';
  if (z >= 1.5) return '明顯偏高';
  if (z >= 0.5) return '略高年線';
  if (z <= -2.0) return '極度超跌';
  if (z <= -1.5) return '明顯超跌';
  if (z <= -0.5) return '低於年線';
  return '貼近年線';
}

/** Drawdown color: green→yellow→orange→red */
function drawdownColor(dd) {
  const v = Math.abs(dd);
  if (v < 10) return 'var(--success)';
  if (v < 20) return 'var(--warning)';
  if (v < 28) return '#f97316'; // orange
  return 'var(--danger)';
}

/** Gauge fill color based on W2x level */
function gaugeColor(w2x) {
  if (w2x >= 60) return 'var(--sniper)';
  if (w2x >= 35) return 'var(--accent)';
  if (w2x >= 15) return 'var(--success)';
  return 'var(--muted)';
}

// ═══════════════════════════════════════════════════════════════════
// SETTINGS — LOAD / SAVE
// ═══════════════════════════════════════════════════════════════════

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      Object.assign(state.settings, saved);
    }
  } catch (e) {
    console.warn('[App] Failed to load settings:', e);
  }
}

function saveSettings(silent = false) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    if (!silent) showToast('設定已儲存', 'success');
  } catch (e) {
    console.error('[App] Failed to save settings:', e);
    if (!silent) showToast('儲存失敗', 'error');
  }
}

/**
 * 自動從 GlobalPortfolio (全部資產) 抓取與核心策略相同的標的：
 * 台股：0050、00631L (0050正二)、00685L (群益正二)
 * 美股：QQQM、QLD
 */
function updateSettingsSyncBadges(linkedData) {
  const linked = linkedData || window.GlobalPortfolio?.getCoreFromOtherAssets?.();
  const autoOn = state.settings.autoSyncFromPortfolio !== false;

  const chk = document.getElementById('chkAutoSyncPortfolio');
  if (chk) chk.checked = autoOn;

  const badgeMap = {
    'tw:0050': 'syncBadge0050',
    'tw:00631L': 'syncBadge00631L',
    'tw:00685L': 'syncBadge00685L',
    'us:QQQM': 'syncBadgeQQQM',
    'us:QLD': 'syncBadgeQLD',
  };
  const syncedSet = new Set(state.settings.syncedFromPortfolioKeys || []);

  Object.entries(badgeMap).forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const isLinkedNow = autoOn && linked?.matchedKeys?.has(k) && syncedSet.has(k);
    el.classList.toggle('hidden', !isLinkedNow);
  });

  const statusEl = document.getElementById('settingsSyncStatus');
  if (statusEl) {
    if (!autoOn) {
      statusEl.innerHTML = '已關閉自動抓取（可隨時點擊「🔄 立即抓取」手動同步）。';
    } else if (linked?.matchedLabels?.length > 0) {
      statusEl.innerHTML = `✅ 已自動從「全資產」帶入：<strong>${linked.matchedLabels.join('、')}</strong>（全資產總額不重複計算）`;
    } else {
      statusEl.textContent = '目前「全資產」內尚無 0050 / 00631L / 00685L / QQQM / QLD。';
    }
  }
}

function recalculateDashboardAfterSync() {
  runEngine();
  renderPrices('TW');
  renderPrices('US');
  renderMarketResult('TW');
  renderMarketResult('US');
  renderTradeRecommendation('TW');
  renderTradeRecommendation('US');
  renderCrossMarket();
  if (window.AuditSystem) AuditSystem.render();
}

function syncCoreHoldingsFromPortfolio({ force = false, silent = false } = {}) {
  const linked = window.GlobalPortfolio?.getCoreFromOtherAssets?.();
  if (!linked) return false;

  const autoOn = state.settings.autoSyncFromPortfolio !== false;
  if (!force && !autoOn) {
    updateSettingsSyncBadges(linked);
    return false;
  }

  if (!state.settings.holdings) state.settings.holdings = { tw: {}, us: {} };
  if (!state.settings.holdings.tw) state.settings.holdings.tw = {};
  if (!state.settings.holdings.us) state.settings.holdings.us = {};

  const prevSynced = new Set(state.settings.syncedFromPortfolioKeys || []);
  const nextSynced = [];
  let changed = false;

  const coreKeys = [
    ['tw', '0050'],
    ['tw', '00631L'],
    ['tw', '00685L'],
    ['us', 'QQQM'],
    ['us', 'QLD'],
  ];

  coreKeys.forEach(([mkt, key]) => {
    const fullKey = `${mkt}:${key}`;
    const incoming = linked[mkt]?.[key];
    const current = state.settings.holdings[mkt][key] || { shares: 0, avgPrice: 0 };

    if (incoming && incoming.shares > 0) {
      if (current.shares !== incoming.shares || current.avgPrice !== incoming.avgPrice || !prevSynced.has(fullKey)) {
        state.settings.holdings[mkt][key] = {
          shares: incoming.shares,
          avgPrice: incoming.avgPrice,
        };
        changed = true;
      }
      nextSynced.push(fullKey);
    } else if (prevSynced.has(fullKey)) {
      // 原本是由「全資產」帶入的，使用者從「全資產」刪除後一併歸零
      state.settings.holdings[mkt][key] = { shares: 0, avgPrice: 0 };
      changed = true;
    }
  });

  state.settings.syncedFromPortfolioKeys = nextSynced;

  const twStats = calcPortfolioStats('TW');
  if (twStats.totalMktVal > 0) {
    const nextTwW2x = Math.round(twStats.w2xActual * 10) / 10;
    if (state.settings.twCurrentW2x !== nextTwW2x) {
      state.settings.twCurrentW2x = nextTwW2x;
      changed = true;
    }
  } else if (changed && prevSynced.size > 0 && !linked.matchedKeys.has('tw:0050') && !linked.matchedKeys.has('tw:00631L') && !linked.matchedKeys.has('tw:00685L')) {
    state.settings.twCurrentW2x = 0;
  }

  const usStats = calcPortfolioStats('US');
  if (usStats.totalMktVal > 0) {
    const nextUsW2x = Math.round(usStats.w2xActual * 10) / 10;
    if (state.settings.usCurrentW2x !== nextUsW2x) {
      state.settings.usCurrentW2x = nextUsW2x;
      changed = true;
    }
  } else if (changed && prevSynced.size > 0 && !linked.matchedKeys.has('us:QQQM') && !linked.matchedKeys.has('us:QLD')) {
    state.settings.usCurrentW2x = 0;
  }

  if (changed) {
    saveSettings(true);
    if (document.getElementById('settingsPanel')?.classList.contains('open')) {
      applySettingsToUI();
    } else {
      updateHoldingsUI();
    }
    if (state.tw.prices.length > 0 || state.us.prices.length > 0) {
      recalculateDashboardAfterSync();
    }
  }
  updateSettingsSyncBadges(linked);

  if (!silent && typeof showToast === 'function') {
    if (linked.matchedLabels.length > 0) {
      showToast(`🔗 已從全資產自動抓取：${linked.matchedLabels.join('、')}`, 'success');
    } else {
      showToast('目前全資產中沒有 0050 / 00631L / 00685L / QQQM / QLD', 'info');
    }
  }
  return changed;
}
window.syncCoreHoldingsFromPortfolio = syncCoreHoldingsFromPortfolio;

function resetSettings() {
  state.settings.twCurrentW2x = 0;
  state.settings.usCurrentW2x = 0;
  state.settings.twRfRate = 1.5;
  applySettingsToUI();
  showToast('已重置為預設值', 'info');
}

// ═══════════════════════════════════════════════════════════════════
// TOAST NOTIFICATIONS
// ═══════════════════════════════════════════════════════════════════

function showToast(msg, type = 'info', duration = 2800) {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = msg;
  container.appendChild(toast);

  requestAnimationFrame(() => {
    requestAnimationFrame(() => toast.classList.add('show'));
  });

  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 400);
  }, duration);
}
window.showToast = showToast;

// ═══════════════════════════════════════════════════════════════════
// DATA FETCHING
// ═══════════════════════════════════════════════════════════════════

async function fetchHistory(symbol) {
  const res = await fetch(`/api/history/${encodeURIComponent(symbol)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${symbol}`);
  const data = await res.json();
  if (Array.isArray(data)) {
    return {
      history: data,
      closes: data.map(q => typeof q === 'number' ? q : (q.c ?? q.close ?? 0))
    };
  }
  const history = data.history || data.quotes || [];
  const closes = data.closes || history.map(q => typeof q === 'number' ? q : (q.c ?? q.close ?? 0));
  return { history, closes };
}

async function fetchBatch(symbols) {
  const params = symbols.map(encodeURIComponent).join(',');
  const res = await fetch(`/api/batch?symbols=${params}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} for batch`);
  const raw = await res.json();
  const map = {};
  const list = Array.isArray(raw) ? raw : (raw.quotes || Object.values(raw));
  for (const q of list) {
    if (!q || !q.symbol) continue;
    const price = q.regularMarketPrice ?? q.price ?? 0;
    const prevClose = q.regularMarketPreviousClose ?? q.previousClose ?? price;
    const change = q.regularMarketChange ?? (price - prevClose);
    const changePct = q.regularMarketChangePercent ?? (prevClose ? (change / prevClose) * 100 : 0);
    map[q.symbol] = {
      symbol: q.symbol,
      price,
      prevClose,
      change,
      changePct,
      ...q
    };
  }
  return map;
}

/**
 * Fetch all required data:
 * - History for TW & US pricing/VIX
 * - Batch for current prices & changes
 */

function saveSnapshot() {
  try {
    const snap = {
      twResult: state.tw.result,
      usResult: state.us.result,
      twBatch: state.tw.batch,
      usBatch: state.us.batch,
      lastUpdated: state.settings.lastUpdated,
    };
    localStorage.setItem('leverage_etf_snapshot', JSON.stringify(snap));
  } catch (e) {}
}

function restoreSnapshot() {
  try {
    const raw = localStorage.getItem('leverage_etf_snapshot');
    if (!raw) return false;
    const snap = JSON.parse(raw);
    if (!snap || !snap.twResult || !snap.usResult) return false;

    state.tw.result = snap.twResult;
    state.us.result = snap.usResult;
    if (snap.twBatch) state.tw.batch = snap.twBatch;
    if (snap.usBatch) state.us.batch = snap.usBatch;
    if (snap.lastUpdated) state.settings.lastUpdated = snap.lastUpdated;

    renderPrices('TW');
    renderPrices('US');
    renderMarketStatus();
    renderMarketResult('TW');
    renderMarketResult('US');
    renderTradeRecommendation('TW');
    renderTradeRecommendation('US');
    updateHoldingsUI();
    renderCrossMarket();
    renderLastUpdated();
    if (window.AuditSystem) AuditSystem.render();
    if (window.PerformanceTracker) PerformanceTracker.render();
    saveSnapshot();
    setStatus('live', '快取數據 (背景更新中...)');
    return true;
  } catch (e) {
    return false;
  }
}

async function fetchAllData() {
  // Ultra-fast path: single bundle fetch
  try {
    const res = await fetch('/api/bundle');
    if (res.ok) {
      const bundle = await res.json();
      state.tw.prices = bundle.tw.prices || [];
      state.tw.vixHistory = bundle.tw.vixHistory || [];
      state.tw.batch = {
        '0050.TW': bundle.batch['0050.TW'] || null,
        '00631L.TW': bundle.batch['00631L.TW'] || null,
        '00685L.TW': bundle.batch['00685L.TW'] || null,
      };

      state.us.prices = bundle.us.prices || [];
      state.us.vixHistory = bundle.us.vixHistory || [];
      state.us.vix3mHistory = bundle.us.vix3mHistory || [];
      state.us.batch = {
        QQQM: bundle.batch['QQQM'] || null,
        QLD: bundle.batch['QLD'] || null,
        '^VIX': bundle.batch['^VIX'] || null,
        '^VIX3M': bundle.batch['^VIX3M'] || null,
        '^IRX': bundle.batch['^IRX'] || null,
      };

      if (bundle.rfRate) state.settings.rfRate = bundle.rfRate;
      state.settings.lastUpdated = bundle.timestamp || Date.now();
      return;
    }
  } catch (e) {
    console.warn('[App] /api/bundle failed, falling back to multi-fetch:', e.message);
  }

  // Fallback path
  const [hist0050, histQQQM, histVIX, histVIX3M, batch] = await Promise.all([
    fetchHistory('0050.TW').catch(() => null),
    fetchHistory('QQQM').catch(() => null),
    fetchHistory('^VIX').catch(() => null),
    fetchHistory('^VIX3M').catch(() => null),
    fetchBatch(SYMBOLS_BATCH).catch(() => ({})),
  ]);

  state.tw.prices = hist0050?.closes ?? [];
  state.tw.vixHistory = histVIX?.closes ?? [];
  state.tw.batch = {
    '0050.TW': batch['0050.TW'] ?? null,
    '00631L.TW': batch['00631L.TW'] ?? null,
  };

  state.us.prices = histQQQM?.closes ?? [];
  state.us.vixHistory = histVIX?.closes ?? [];
  state.us.vix3mHistory = histVIX3M?.closes ?? [];
  state.us.batch = {
    QQQM: batch['QQQM'] ?? null,
    QLD: batch['QLD'] ?? null,
    '^VIX': batch['^VIX'] ?? null,
    '^VIX3M': batch['^VIX3M'] ?? null,
    '^IRX': batch['^IRX'] ?? null,
  };

  if (batch['^IRX']?.price) state.settings.rfRate = batch['^IRX'].price;
  state.settings.lastUpdated = Date.now();
}

// ═══════════════════════════════════════════════════════════════════
// ENGINE DISPATCH
// ═══════════════════════════════════════════════════════════════════

function runEngine() {
  if (typeof LeverageEngine === 'undefined') {
    console.error('[App] LeverageEngine not loaded!');
    return;
  }

  try {
    const twPort = calcPortfolioStats('TW');
    const twActualW2x = twPort.totalMktVal > 0 ? twPort.w2xActual : state.settings.twCurrentW2x;
    if (twPort.totalMktVal > 0) {
      state.settings.twCurrentW2x = Math.round(twPort.w2xActual * 10) / 10;
    }

    const globalVixQuote = state.us.batch['^VIX']?.price ?? state.us.batch['^VIX']?.regularMarketPrice ?? null;
    const twVixHist = (state.tw.vixHistory && state.tw.vixHistory.length > 0)
      ? state.tw.vixHistory
      : (state.us.vixHistory || []);

    // TW computation
    state.tw.result = LeverageEngine.computeSignals({
      market: 'TW',
      prices: state.tw.prices,
      prices2x: state.tw.prices2x,
      vixHistory: twVixHist,
      vix: globalVixQuote,
      currentW2x: twActualW2x,
      rfRate: state.settings.twRfRate,
      vix3mHistory: null,
    });

    const usPort = calcPortfolioStats('US');
    const usActualW2x = usPort.totalMktVal > 0 ? usPort.w2xActual : state.settings.usCurrentW2x;
    if (usPort.totalMktVal > 0) {
      state.settings.usCurrentW2x = Math.round(usPort.w2xActual * 10) / 10;
    }

    // US computation
    const usVixQuote = state.us.batch['^VIX']?.price ?? state.us.batch['^VIX']?.regularMarketPrice ?? 20;
    const usVix3mQuote = state.us.batch['^VIX3M']?.price ?? state.us.batch['^VIX3M']?.regularMarketPrice ?? 22;
    state.us.result = LeverageEngine.computeSignals({
      market: 'US',
      prices: state.us.prices,
      prices2x: state.us.prices2x,
      vixHistory: state.us.vixHistory,
      currentW2x: usActualW2x,
      rfRate: state.settings.rfRate ?? 4.15,
      vix3mHistory: state.us.vix3mHistory,
      vix: usVixQuote,
      vix3m: usVix3mQuote,
    });
  } catch (e) {
    console.error('[App] Engine error:', e);
  }
}

// ═══════════════════════════════════════════════════════════════════
// RENDER
// ═══════════════════════════════════════════════════════════════════

/** Remove skeleton class from price cells after first successful load */
function clearSkeletons(market) {
  const prefix = market === 'TW' ? 'tw' : 'us';
  document.querySelectorAll(`.price-value.skeleton, .price-change.skeleton`).forEach(el => {
    el.classList.remove('skeleton');
  });
  ['Lstar', 'W2xDisplay', 'QuadrantLabel', 'Zscore'].forEach(id => {
    const p685 = document.getElementById('tw-val-00685L'); if (p685) p685.classList.remove('skeleton');
    const c685 = document.getElementById('tw-chg-00685L'); if (c685) c685.classList.remove('skeleton');
    const el = document.getElementById(`${prefix}${id}`);
    if (el) el.classList.remove('skeleton');
  });
}

/** Render price cells with flash animation */
function renderPrices(market) {
  const data = market === 'TW' ? state.tw.batch : state.us.batch;
  const tickers = market === 'TW'
    ? [['0050.TW', 'tw-val-0050', 'tw-chg-0050', 'tw-price-0050'],
       ['00631L.TW', 'tw-val-00631L', 'tw-chg-00631L', 'tw-price-00631L'],
       ['00685L.TW', 'tw-val-00685L', 'tw-chg-00685L', 'tw-price-00685L']]
    : [['QQQM', 'us-val-QQQM', 'us-chg-QQQM', 'us-price-QQQM'],
       ['QLD', 'us-val-QLD', 'us-chg-QLD', 'us-price-QLD']];

  for (const [sym, valId, chgId, cellId] of tickers) {
    const q = data[sym];
    const valEl = document.getElementById(valId);
    const chgEl = document.getElementById(chgId);
    const cellEl = document.getElementById(cellId);
    if (!valEl || !q) continue;

    const prevPrice = parseFloat(valEl.dataset.price || '0');
    const newPrice = q.price ?? q.close;
    const changePct = q.changePct ?? q.change_pct ?? 0;
    const changeAbs = q.change ?? 0;

    valEl.textContent = fmtPrice(newPrice);
    valEl.dataset.price = newPrice;

    if (chgEl) {
      const up = changePct >= 0;
      const cls = changePct > 0 ? 'up' : (changePct < 0 ? 'down' : 'flat');
      chgEl.className = `price-change ${cls}`;
      chgEl.textContent = `${up ? '▲' : '▼'} ${fmtPct(Math.abs(changePct), false)} (${changeAbs >= 0 ? '+' : ''}${fmtPrice(changeAbs)})`;
    }

    // Flash animation
    if (cellEl && prevPrice !== 0 && newPrice !== prevPrice) {
      cellEl.classList.remove('flash-up', 'flash-down');
      void cellEl.offsetWidth; // reflow
      cellEl.classList.add(newPrice > prevPrice ? 'flash-up' : 'flash-down');
    }
  }
}

/** Render market open/closed badge */
function renderMarketStatus() {
  const twEl = document.getElementById('twMarketStatus');
  const usEl = document.getElementById('usMarketStatus');
  if (twEl) {
    const open = isTWMarketOpen();
    twEl.textContent = open ? '開盤中' : '休市';
    twEl.className = `market-status-badge ${open ? 'open' : 'closed'}`;
  }
  if (usEl) {
    const open = isUSMarketOpen();
    usEl.textContent = open ? '開盤中' : '休市';
    usEl.className = `market-status-badge ${open ? 'open' : 'closed'}`;
  }
}


// ═══════════════════════════════════════════════════════════════════
// PORTFOLIO HOLDINGS & TRADE RECOMMENDATION ENGINE
// ═══════════════════════════════════════════════════════════════════

function calcPortfolioStats(market) {
  if (market === 'TW') {
    const p0050 = state.tw.batch?.['0050.TW']?.price || 0;
    const p631  = state.tw.batch?.['00631L.TW']?.price || 0;
    const p685  = state.tw.batch?.['00685L.TW']?.price || 0;

    const h0050 = state.settings.holdings?.tw?.['0050'] || { shares: 0, avgPrice: 0 };
    const h631  = state.settings.holdings?.tw?.['00631L'] || { shares: 0, avgPrice: 0 };
    const h685  = state.settings.holdings?.tw?.['00685L'] || { shares: 0, avgPrice: 0 };
    const cash  = Number(state.settings.holdings?.tw?.cash) || 0;

    const val0050 = (h0050.shares || 0) * p0050;
    const cost0050 = (h0050.shares || 0) * (h0050.avgPrice || 0);
    const pl0050 = val0050 - cost0050;
    const roi0050 = cost0050 > 0 ? (pl0050 / cost0050) * 100 : 0;

    const val631 = (h631.shares || 0) * p631;
    const cost631 = (h631.shares || 0) * (h631.avgPrice || 0);
    const pl631 = val631 - cost631;
    const roi631 = cost631 > 0 ? (pl631 / cost631) * 100 : 0;

    const val685 = (h685.shares || 0) * p685;
    const cost685 = (h685.shares || 0) * (h685.avgPrice || 0);
    const pl685 = val685 - cost685;
    const roi685 = cost685 > 0 ? (pl685 / cost685) * 100 : 0;

    const total1x = val0050;
    const total2x = val631 + val685;
    const totalMktVal = total1x + total2x;
    const totalAssets = totalMktVal + cash;
    const totalCost = cost0050 + cost631 + cost685;
    const totalProfit = totalMktVal - totalCost;
    const totalProfitPct = totalCost > 0 ? (totalProfit / totalCost) * 100 : 0;
    const actualCashPct = totalAssets > 0 ? (cash / totalAssets) * 100 : 0;
    const w2xActual = totalMktVal > 0 ? (total2x / totalMktVal) * 100 : state.settings.twCurrentW2x;

    return {
      total1x, total2x, totalMktVal, cash, totalAssets, actualCashPct,
      totalCost, totalProfit, totalProfitPct, w2xActual,
      p0050, p631, p685,
      items: {
        '0050': { val: val0050, cost: cost0050, pl: pl0050, roi: roi0050, shares: h0050.shares, avgPrice: h0050.avgPrice },
        '00631L': { val: val631, cost: cost631, pl: pl631, roi: roi631, shares: h631.shares, avgPrice: h631.avgPrice },
        '00685L': { val: val685, cost: cost685, pl: pl685, roi: roi685, shares: h685.shares, avgPrice: h685.avgPrice },
      }
    };
  } else {
    const pQQQM = state.us.batch?.['QQQM']?.price || 0;
    const pQLD  = state.us.batch?.['QLD']?.price || 0;

    const hQQQM = state.settings.holdings?.us?.['QQQM'] || state.settings.holdings?.us?.['QQQ'] || { shares: 0, avgPrice: 0 };
    const hQLD  = state.settings.holdings?.us?.['QLD'] || { shares: 0, avgPrice: 0 };
    const cash  = Number(state.settings.holdings?.us?.cash) || 0;

    const valQQQM = (hQQQM.shares || 0) * pQQQM;
    const costQQQM = (hQQQM.shares || 0) * (hQQQM.avgPrice || 0);
    const plQQQM = valQQQM - costQQQM;
    const roiQQQM = costQQQM > 0 ? (plQQQM / costQQQM) * 100 : 0;

    const valQLD = (hQLD.shares || 0) * pQLD;
    const costQLD = (hQLD.shares || 0) * (hQLD.avgPrice || 0);
    const plQLD = valQLD - costQLD;
    const roiQLD = costQLD > 0 ? (plQLD / costQLD) * 100 : 0;

    const total1x = valQQQM;
    const total2x = valQLD;
    const totalMktVal = total1x + total2x;
    const totalAssets = totalMktVal + cash;
    const totalCost = costQQQM + costQLD;
    const totalProfit = totalMktVal - totalCost;
    const totalProfitPct = totalCost > 0 ? (totalProfit / totalCost) * 100 : 0;
    const actualCashPct = totalAssets > 0 ? (cash / totalAssets) * 100 : 0;
    const w2xActual = totalMktVal > 0 ? (total2x / totalMktVal) * 100 : state.settings.usCurrentW2x;

    return {
      total1x, total2x, totalMktVal, cash, totalAssets, actualCashPct,
      totalCost, totalProfit, totalProfitPct, w2xActual,
      pQQQM, pQLD,
      items: {
        'QQQM': { val: valQQQM, cost: costQQQM, pl: plQQQM, roi: roiQQQM, shares: hQQQM.shares, avgPrice: hQQQM.avgPrice },
        'QLD': { val: valQLD, cost: costQLD, pl: plQLD, roi: roiQLD, shares: hQLD.shares, avgPrice: hQLD.avgPrice },
      }
    };
  }
}
window.calcPortfolioStats = calcPortfolioStats;

// ═══════════════════════════════════════════════════════════════════
// 現金存放工具推薦模型 (CASH VEHICLE RECOMMENDATIONS)
// ═══════════════════════════════════════════════════════════════════

const CASH_VEHICLE_CONFIG = {
  tw: {
    mmf: {
      name: '貨幣市場基金 (元大/群益)',
      rate: 1.55,
      hint: '🏛️ <strong>貨幣市場基金 (元大/群益)</strong>：大額無上限、免補充保費，次一營業日快速贖回入帳。',
      recTag: '💡 推薦: 貨幣市場基金 (~1.5%)',
    },
    savings: {
      name: '數位高利活存',
      rate: 2.0,
      hint: '📱 <strong>數位高利活存 (大戶/台新/遠銀)</strong>：隨存隨領、網銀即時轉帳至交割戶，適合 10~50 萬部位。',
      recTag: '💡 推薦: 數位高利活存 (~2.0%)',
    },
    cd: {
      name: '拆單一個月定存',
      rate: 1.7,
      hint: '🏦 <strong>拆單大額定存</strong>：本金完全保證，提前解約僅損失部分利息，本金 100% 歸還。',
      recTag: '💡 推薦: 拆單定存 (~1.7%)',
    },
  },
  us: {
    sgov: {
      name: 'SGOV (0-3M美債 ETF)',
      rate: 4.8,
      hint: '🏆 <strong>SGOV (超短天期美債 ETF)</strong>：按月配息、淨值極穩，平時享 ~4.8% 利息，狙擊手開火時 1 秒市價變現換 QLD！',
      recTag: '💡 推薦: SGOV 0-3M美債 (~4.8%)',
    },
    bil: {
      name: 'BIL (1-3M美債 ETF)',
      rate: 4.7,
      hint: '🛡️ <strong>BIL (SPDR 1-3月 T-Bill ETF)</strong>：流動性巨大、利差低，華爾街經典避險現金代用券。',
      recTag: '💡 推薦: BIL 1-3M美債 (~4.7%)',
    },
    sweep: {
      name: '券商閒置現金活存 (Sweep)',
      rate: 4.5,
      hint: '💵 <strong>券商活存 (如 IBKR / Schwab Sweep)</strong>：自動計息無手續費，可直接掛單買股票。',
      recTag: '💡 推薦: 券商活存/Sweep (~4.5%)',
    },
  },
};

function selectCashVehicle(market, type) {
  const m = market.toLowerCase();
  const cfg = CASH_VEHICLE_CONFIG[m]?.[type];
  if (!cfg) return;

  if (!state.settings.holdings) state.settings.holdings = { tw: {}, us: {} };
  if (!state.settings.holdings[m]) state.settings.holdings[m] = {};
  state.settings.holdings[m].cashType = type;

  // Update pills active state
  const pills = document.querySelectorAll(`[id^="${m}CashPill_"]`);
  pills.forEach(p => p.classList.remove('active'));
  const activeBtn = document.getElementById(`${m}CashPill_${type}`);
  if (activeBtn) activeBtn.classList.add('active');

  // Update hint text
  const hintEl = document.getElementById(`${m}CashVehicleHint`);
  if (hintEl) hintEl.innerHTML = cfg.hint;

  // Update yield preview
  updateCashYieldPreview(m);

  // Update dashboard tag
  const tagEl = document.getElementById(`${m}CashRecTag`);
  if (tagEl) tagEl.textContent = cfg.recTag;
}
window.selectCashVehicle = selectCashVehicle;

function updateCashYieldPreview(market) {
  const m = market.toLowerCase();
  const type = state.settings.holdings?.[m]?.cashType || (m === 'tw' ? 'mmf' : 'sgov');
  const cfg = CASH_VEHICLE_CONFIG[m]?.[type];
  if (!cfg) return;

  const cash = Number(state.settings.holdings?.[m]?.cash) || 0;
  const previewEl = document.getElementById(`${m}CashYieldPreview`);
  if (!previewEl) return;

  if (cash > 0) {
    const annualEst = Math.round(cash * (cfg.rate / 100));
    const estText = m === 'tw' ? `${annualEst.toLocaleString()} 元` : `$ ${annualEst.toLocaleString()}`;
    previewEl.style.display = 'block';
    previewEl.innerHTML = `💰 存放於 <strong>${cfg.name}</strong> 預估年息: <strong>${estText} / 年</strong> (年化約 ${cfg.rate}%)`;
  } else {
    previewEl.style.display = 'none';
  }
}

function updateHoldingsUI() {
  const tw = calcPortfolioStats('TW');
  const us = calcPortfolioStats('US');
  updateCashYieldPreview('tw');
  updateCashYieldPreview('us');

  // TW Holdings UI
  const setEl = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  setEl('holdTwCur0050', `市價: ${fmtPrice(tw.p0050)}`);
  setEl('holdTwCur00631L', `市價: ${fmtPrice(tw.p631)}`);
  setEl('holdTwCur00685L', `市價: ${fmtPrice(tw.p685)}`);

  const fmtPl = (pl, roi) => {
    const cls = pl > 0 ? 'profit-pos' : (pl < 0 ? 'profit-neg' : 'profit-zero');
    const sign = pl > 0 ? '+' : '';
    return `<span class="profit-badge ${cls}">損益: ${sign}${Math.round(pl).toLocaleString()} 元 (${sign}${roi.toFixed(1)}%)</span>`;
  };

  const setSummary = (id, val, pl, roi) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = `<span style="color:var(--muted)">市值: ${Math.round(val).toLocaleString()} 元</span>${fmtPl(pl, roi)}`;
  };

  setSummary('holdTwSummary0050', tw.items['0050'].val, tw.items['0050'].pl, tw.items['0050'].roi);
  setSummary('holdTwSummary00631L', tw.items['00631L'].val, tw.items['00631L'].pl, tw.items['00631L'].roi);
  setSummary('holdTwSummary00685L', tw.items['00685L'].val, tw.items['00685L'].pl, tw.items['00685L'].roi);

  setEl('twTotalMktVal', `${Math.round(tw.totalMktVal).toLocaleString()} 元`);
  setEl('twTotalCashVal', `${Math.round(tw.cash).toLocaleString()} 元`);
  setEl('twTotalAssets', `${Math.round(tw.totalAssets).toLocaleString()} 元`);
  setEl('twActualCashPct', `${tw.actualCashPct.toFixed(1)}%`);
  setEl('holdTwCashMkt', `金額: ${Math.round(tw.cash).toLocaleString()} 元`);
  setEl('holdTwCashBadge', `佔總資產: ${tw.actualCashPct.toFixed(1)}%`);

  const twTotProfitEl = document.getElementById('twTotalProfit');
  if (twTotProfitEl) {
    const cls = tw.totalProfit > 0 ? 'profit-pos' : (tw.totalProfit < 0 ? 'profit-neg' : 'profit-zero');
    const sign = tw.totalProfit > 0 ? '+' : '';
    twTotProfitEl.className = `profit-badge ${cls}`;
    twTotProfitEl.textContent = `${sign}${Math.round(tw.totalProfit).toLocaleString()} 元 (${sign}${tw.totalProfitPct.toFixed(1)}%)`;
  }
  setEl('twCalculatedW2x', `${tw.w2xActual.toFixed(1)}%`);

  // US Holdings UI
  setEl('holdUsCurQQQM', `市價: ${fmtPrice(us.pQQQM)}`);
  setEl('holdUsCurQLD', `市價: ${fmtPrice(us.pQLD)}`);

  const fmtPlUS = (pl, roi) => {
    const cls = pl > 0 ? 'profit-pos' : (pl < 0 ? 'profit-neg' : 'profit-zero');
    const sign = pl > 0 ? '+' : '';
    return `<span class="profit-badge ${cls}">損益: ${sign}$ ${Math.round(pl).toLocaleString()} (${sign}${roi.toFixed(1)}%)</span>`;
  };

  const setSummaryUS = (id, val, pl, roi) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = `<span style="color:var(--muted)">市值: $ ${Math.round(val).toLocaleString()}</span>${fmtPlUS(pl, roi)}`;
  };

  setSummaryUS('holdUsSummaryQQQM', us.items['QQQM'].val, us.items['QQQM'].pl, us.items['QQQM'].roi);
  setSummaryUS('holdUsSummaryQLD', us.items['QLD'].val, us.items['QLD'].pl, us.items['QLD'].roi);

  setEl('usTotalMktVal', `$ ${Math.round(us.totalMktVal).toLocaleString()}`);
  setEl('usTotalCashVal', `$ ${Math.round(us.cash).toLocaleString()}`);
  setEl('usTotalAssets', `$ ${Math.round(us.totalAssets).toLocaleString()}`);
  setEl('usActualCashPct', `${us.actualCashPct.toFixed(1)}%`);
  setEl('holdUsCashMkt', `金額: $ ${Math.round(us.cash).toLocaleString()}`);
  setEl('holdUsCashBadge', `佔總資產: ${us.actualCashPct.toFixed(1)}%`);

  const usTotProfitEl = document.getElementById('usTotalProfit');
  if (usTotProfitEl) {
    const cls = us.totalProfit > 0 ? 'profit-pos' : (us.totalProfit < 0 ? 'profit-neg' : 'profit-zero');
    const sign = us.totalProfit > 0 ? '+' : '';
    usTotProfitEl.className = `profit-badge ${cls}`;
    usTotProfitEl.textContent = `${sign}$ ${Math.round(us.totalProfit).toLocaleString()} (${sign}${us.totalProfitPct.toFixed(1)}%)`;
  }
  setEl('usCalculatedW2x', `${us.w2xActual.toFixed(1)}%`);
}

function renderTradeRecommendation(market) {
  const prefix = market === 'TW' ? 'tw' : 'us';
  const result = market === 'TW' ? state.tw.result : state.us.result;
  const port = calcPortfolioStats(market);

  const boxEl     = document.getElementById(`${prefix}TradeRecBox`);
  const iconEl    = document.getElementById(`${prefix}TradeRecIcon`);
  const badgeEl   = document.getElementById(`${prefix}TradeRecBadge`);
  const headEl    = document.getElementById(`${prefix}TradeRecHeadline`);
  const detailEl  = document.getElementById(`${prefix}TradeRecDetails`);

  if (!boxEl || !result) return;

  const currentW2x = market === 'TW' ? state.settings.twCurrentW2x : state.settings.usCurrentW2x;
  const targetW2x  = result.w2x ?? 0;
  const deltaW     = targetW2x - currentW2x;
  const signal     = result.signal || 'HOLD';
  const currency   = market === 'TW' ? '' : '$';
  const fmtMoney   = (v, signed = false) => {
    const n = Math.round(v);
    const sign = signed && n >= 0 ? '+' : '';
    return market === 'TW'
      ? `${sign}${n.toLocaleString()} 元`
      : `${sign}$ ${n.toLocaleString()}`;
  };

  boxEl.className = 'trade-rec-box';

  if (signal === 'REDUCE') {
    boxEl.classList.add('action-reduce');
    if (iconEl)  iconEl.textContent = '⚠️';
    if (badgeEl) { badgeEl.textContent = '避險減碼'; badgeEl.className = 'trade-rec-badge badge-reduce'; }
    if (headEl)  { headEl.textContent = '賣出正二部位 → 買回原型防禦'; headEl.className = 'trade-rec-headline text-reduce'; }

    const epw = result.earlyPeakWarning;
    const isClimax = epw?.level === 'climax';
    const isPeakWarn = epw?.level === 'warning';

    let msg = '';
    if (port.totalMktVal > 0) {
      const trimVal = port.totalMktVal * (Math.abs(deltaW) / 100);
      if (market === 'TW') {
        const p0050 = port.p0050 || 90;
        const buy0050Shares = Math.floor(trimVal / p0050);
        
        let sellSteps = '';
        if (port.total2x > 0) {
          const ratio631 = port.total2x > 0 ? (port.items['00631L'].val / port.total2x) : 0.5;
          const ratio685 = port.total2x > 0 ? (port.items['00685L'].val / port.total2x) : 0.5;
          const trim631 = trimVal * (ratio631 || 0.5);
          const trim685 = trimVal * (ratio685 || 0.5);
          const sell631Shares = port.p631 > 0 ? Math.floor(trim631 / port.p631) : 0;
          const sell685Shares = port.p685 > 0 ? Math.floor(trim685 / port.p685) : 0;
          
          sellSteps = '<li>建議賣出 <strong>00631L 約 ' + sell631Shares.toLocaleString() + ' 股</strong> (約 ' + Math.round(trim631).toLocaleString() + ' 元)'
            + (sell685Shares > 0 ? ' 與 <strong>00685L 約 ' + sell685Shares.toLocaleString() + ' 股</strong> (約 ' + Math.round(trim685).toLocaleString() + ' 元)' : '')
            + '，共釋出約 ' + Math.round(trimVal).toLocaleString() + ' 元。</li>';
        } else {
          sellSteps = '<li>目前未登記正二持股，請將正二比重調降 <strong>' + Math.abs(deltaW).toFixed(1) + '%</strong> (約 ' + Math.round(trimVal).toLocaleString() + ' 元)。</li>';
        }

        const cashTarget = result.cashTarget || 20;
        const cashAdvice = (port.actualCashPct < cashTarget)
          ? '<li>💵 <strong>法人避險首選</strong>：目前市場風險升溫（防禦現金目標 ' + cashTarget + '%），建議將減碼釋出之 ' + Math.round(trimVal).toLocaleString() + ' 元部分直接<strong>保留為現金/定存（鎖定本金防禦）</strong>，而非全數買入 0050。</li>'
          : '<li>同步買入 <strong>0050 原型約 ' + buy0050Shares.toLocaleString() + ' 股</strong> 建立黑天鵝安全墊，避開下行波動耗損。</li>';

        const reduceLeadTW = isClimax
          ? '偵測到高檔正乖離過熱極值，觸發主動停利減碼正二 <strong>' + Math.abs(deltaW).toFixed(1) + '%</strong>（落袋為安）：'
          : isPeakWarn
            ? '高點回落早期警戒啟動，提早調降正二 <strong>' + Math.abs(deltaW).toFixed(1) + '%</strong> 鎖住獲利：'
            : '檢測到空頭防禦或震盪風險，觸發避險調降正二 <strong>' + Math.abs(deltaW).toFixed(1) + '%</strong>：';

        msg = reduceLeadTW
          + '<ul class="trade-rec-steps">'
          + sellSteps
          + cashAdvice
          + '</ul>';
      } else {
        const pQQQM = port.pQQQM || 270;
        const buyQQQMShares = Math.floor(trimVal / pQQQM);
        const sellQLDShares = port.pQLD > 0 ? Math.floor(trimVal / port.pQLD) : 0;
        const cashTarget = result.cashTarget || 20;
        const usCashAdvice = (port.actualCashPct < cashTarget)
          ? '<li>💵 <strong>法人避險首選</strong>：目前美股防禦現金目標為 <strong>' + cashTarget + '%</strong>，建議將部分款項留存為<strong>美元高利活存/定存</strong>，規避大盤系統性風險。</li>'
          : '<li>買回 <strong>QQQM 原型約 ' + buyQQQMShares.toLocaleString() + ' 股</strong> 避開波動侵蝕。</li>';

        const reduceLeadUS = isClimax
          ? '美股正乖離過熱極值，觸發主動停利減碼正二 <strong>' + Math.abs(deltaW).toFixed(1) + '%</strong>：'
          : isPeakWarn
            ? '美股高點回落早期警戒，提早調降正二 <strong>' + Math.abs(deltaW).toFixed(1) + '%</strong> 保護利潤：'
            : '觸發美股避險減碼正二 <strong>' + Math.abs(deltaW).toFixed(1) + '%</strong>：';

        msg = reduceLeadUS
          + '<ul class="trade-rec-steps">'
          + '<li>賣出 <strong>QLD 約 ' + sellQLDShares.toLocaleString() + ' 股</strong> (約 $ ' + Math.round(trimVal).toLocaleString() + ')。</li>'
          + usCashAdvice
          + '</ul>';
      }
    } else {
      const noHoldPrefix = isClimax
        ? '偵測到高檔正乖離過熱極值（' + (result.signalReason || '') + '），且'
        : isPeakWarn
          ? '觸發高點初跌早期警戒，且'
          : '目前';
      msg = noHoldPrefix + '偏離度 <strong>' + deltaW.toFixed(1) + '%</strong> 已達減碼門檻（≤ -5%），建議立即將現有正二部位分批減碼落袋轉回原型或現金防禦。';
    }
    if (isClimax && headEl) {
      headEl.textContent = '高檔正乖離過熱 → 主動分批停利落袋';
    } else if (isPeakWarn && headEl) {
      headEl.textContent = '高點初跌警戒 → 預先減碼鎖住獲利';
    }
    if (detailEl) detailEl.innerHTML = msg;

  } else if (signal === 'ADD') {
    boxEl.classList.add('action-add');
    if (iconEl)  iconEl.textContent = '🎯';
    if (badgeEl) { badgeEl.textContent = '抄底加碼'; badgeEl.className = 'trade-rec-badge badge-add'; }
    if (headEl)  { headEl.textContent = '買入正二（賣原型轉正二 或 新資金加碼）'; headEl.className = 'trade-rec-headline text-add'; }

    let msg = '';
    if (port.totalMktVal > 0) {
      const addVal = port.totalMktVal * (deltaW / 100);
      if (market === 'TW') {
        const p0050 = port.p0050 || 90;
        const sell0050Shares = Math.floor(addVal / p0050);
        const buy631Shares = port.p631 > 0 ? Math.floor(addVal / port.p631) : 0;
        const buy685Shares = port.p685 > 0 ? Math.floor(addVal / port.p685) : 0;

        msg = '觸發進攻加碼正二 <strong>+' + deltaW.toFixed(1) + '%</strong> (目標 ' + targetW2x.toFixed(1) + '%)：'
          + '<ul class="trade-rec-steps">'
          + '<li><strong>方案 A (持股再平衡)</strong>：賣出 <strong>0050 原型約 ' + sell0050Shares.toLocaleString() + ' 股</strong> (釋出 ' + Math.round(addVal).toLocaleString() + ' 元)，轉買入 <strong>00631L 約 ' + buy631Shares.toLocaleString() + ' 股</strong> (或 <strong>00685L 約 ' + buy685Shares.toLocaleString() + ' 股</strong>)。</li>'
          + '<li><strong>方案 B (新資金定投，最佳)</strong>：若本月有定期定額或新增現金，建議優先提撥約 <strong>' + Math.round(addVal).toLocaleString() + ' 元</strong> 直購正二，免換股手續費與價差！</li>'
          + '</ul>';
      } else {
        const pQQQM = port.pQQQM || 270;
        const sellQQQMShares = Math.floor(addVal / pQQQM);
        const buyQLDShares = port.pQLD > 0 ? Math.floor(addVal / port.pQLD) : 0;

        msg = '美股觸發狙擊/順風加碼 <strong>+' + deltaW.toFixed(1) + '%</strong>：'
          + '<ul class="trade-rec-steps">'
          + '<li><strong>方案 A (持股再平衡)</strong>：賣出 <strong>QQQM 約 ' + sellQQQMShares.toLocaleString() + ' 股</strong>，轉買入 <strong>QLD 約 ' + buyQLDShares.toLocaleString() + ' 股</strong>。</li>'
          + '<li><strong>方案 B (現金流注入)</strong>：以當月新增資金約 <strong>$ ' + Math.round(addVal).toLocaleString() + '</strong> 逢低佈局 QLD。</li>'
          + '</ul>';
      }
    } else {
      msg = '加碼訊號已觸發（目標正二 <strong>' + targetW2x.toFixed(1) + '%</strong>，需加碼 +' + deltaW.toFixed(1) + '%）。建議分批賣出原型轉買正二，或將新增現金流注入正二部位。';
    }
    if (detailEl) detailEl.innerHTML = msg;

  } else {
    // HOLD
    boxEl.classList.add('action-hold');
    if (iconEl)  iconEl.textContent = '✅';
    if (badgeEl) { badgeEl.textContent = '維持現狀'; badgeEl.className = 'trade-rec-badge badge-hold'; }
    if (headEl)  { headEl.textContent = '處於無交易靜音區間，維持現有持股'; headEl.className = 'trade-rec-headline text-hold'; }

    const epwHoldNote = (result.earlyPeakWarning?.level === 'warning')
      ? '<br><span style="color:#fbbf24;">⚡ <strong>高點警戒生效中</strong>：已自動凍結追高加碼，請勿於高檔追買正二，保留新增現金待機。</span>'
      : (result.earlyPeakWarning?.level === 'climax')
        ? '<br><span style="color:#f87171;">🔥 <strong>高檔過熱提示</strong>：系統已將目標正二上限封頂至 ' + result.earlyPeakWarning.climaxCap + '%，若部位超標將觸發停利。</span>'
        : '';

    const msg = '目前正二實際佔比 <strong>' + currentW2x.toFixed(1) + '%</strong>（目標 ' + targetW2x.toFixed(1) + '%），處於 <strong>[-5%, +10%] 智能無交易靜音帶</strong>。'
      + '<br>無須進行任何換股操作，零磨損手續費。'
      + epwHoldNote
      + (port.totalMktVal > 0 ? '<br>目前部位市值合計 <strong>' + fmtMoney(port.totalMktVal) + '</strong>，未實現損益 <strong>' + fmtMoney(port.totalProfit, true) + ' (' + fmtPct(port.totalProfitPct) + ')</strong>。' : '');
    if (detailEl) detailEl.innerHTML = msg;
  }
}

function renderMarketResult(market) {
  const result = market === 'TW' ? state.tw.result : state.us.result;
  const prefix = market === 'TW' ? 'tw' : 'us';
  const ticker2x = market === 'TW' ? '00631L' : 'QLD';
  const currentW2x = market === 'TW' ? state.settings.twCurrentW2x : state.settings.usCurrentW2x;

  if (!result) return;

  clearSkeletons(market);

  // ── Quadrant ──────────────────────────────────────────────────
  const quadrantEl = document.getElementById(`${prefix}QuadrantLabel`);
  const quadrantIcon = document.getElementById(`${prefix}QuadrantIcon`);
  if (quadrantEl) {
    quadrantEl.textContent = result.quadrant ?? '--';
    quadrantEl.className = `quadrant-label ${result.quadrantClass ?? 'neutral'}`;
    if (quadrantIcon) quadrantIcon.textContent = result.quadrantIcon ?? '🎯';
  }

  // ── Gauge (L* and W2x Comparison) ───────────────────────────
  const lstarEl  = document.getElementById(`${prefix}Lstar`);
  const w2xEl    = document.getElementById(`${prefix}W2xDisplay`);
  const curLEl   = document.getElementById(`${prefix}CurL`);
  const curW2xEl = document.getElementById(`${prefix}CurW2xDisplay`);
  const fillEl        = document.getElementById(`${prefix}GaugeFill`);
  const curMarkerEl   = document.getElementById(`${prefix}GaugeCurrentMarker`);
  const gaugeHintEl   = document.getElementById(`${prefix}GaugeHint`);
  const w2x = result.w2x ?? 0;

  if (lstarEl) {
    animateNumber(lstarEl, result.lstar ?? 0, v => fmtMult(v));
  }
  if (w2xEl) {
    animateNumber(w2xEl, w2x, v => `目標正二 ${fmtPct(v, false)}`);
  }

  const curLeverage = 1.00 + (currentW2x / 100);
  if (curLEl) {
    curLEl.textContent = fmtMult(curLeverage);
  }
  if (curW2xEl) {
    curW2xEl.textContent = `現持正二 ${fmtPct(currentW2x, false)}`;
  }

  if (fillEl) {
    const pct = clamp((w2x / 85) * 100, 0, 100);
    fillEl.style.width = pct + '%';
    fillEl.style.background = gaugeColor(w2x);
    fillEl.closest('[role="progressbar"]').setAttribute('aria-valuenow', w2x.toFixed(1));
  }

  if (curMarkerEl) {
    const curPct = clamp((currentW2x / 85) * 100, 0, 100);
    curMarkerEl.style.left = curPct + '%';
    curMarkerEl.title = `你目前實際持有正二 ${currentW2x.toFixed(1)}%（目標 ${w2x.toFixed(1)}%）`;
  }

  if (gaugeHintEl) {
    const target1x = Math.max(0, 100 - w2x);
    if (w2x <= 0.05) {
      gaugeHintEl.textContent = '建議 0% 正二（全抱原型避險）';
    } else {
      gaugeHintEl.textContent = `建議配置：正二 ${w2x.toFixed(0)}% / 原型 ${target1x.toFixed(0)}%`;
    }
  }

  // ── Signal Row ────────────────────────────────────────────────
  const signal = result.signal ?? 'HOLD'; // HOLD | ADD | REDUCE
  const signalRow    = document.getElementById(`${prefix}SignalRow`);
  const signalBadge  = document.getElementById(`${prefix}SignalBadge`);
  const signalEmoji  = document.getElementById(`${prefix}SignalEmoji`);
  const signalText   = document.getElementById(`${prefix}SignalText`);
  const signalMeta   = document.getElementById(`${prefix}SignalMeta`);
  const targetLine   = document.getElementById(`${prefix}TargetLine`);
  const currentLine  = document.getElementById(`${prefix}CurrentLine`);
  const devVal       = document.getElementById(`${prefix}DeviationVal`);
  const devTrigger   = document.getElementById(`${prefix}DeviationTrigger`);

  const sigMap = market === 'TW'
    ? {
        HOLD:   { emoji: '✅', text: '觀望維持', cls: 'hold' },
        ADD:    { emoji: '🎯', text: '建議加碼', cls: 'add' },
        REDUCE: { emoji: '⚠️', text: '避險減碼', cls: 'reduce' },
      }
    : {
        HOLD:   { emoji: '✅', text: 'HOLD',   cls: 'hold' },
        ADD:    { emoji: '🎯', text: 'ADD',    cls: 'add' },
        REDUCE: { emoji: '⚠️', text: 'REDUCE', cls: 'reduce' },
      };
  const sig = sigMap[signal] ?? sigMap.HOLD;

  if (signalRow)   { signalRow.className   = `signal-row ${sig.cls}`; }
  if (signalBadge) { signalBadge.className = `signal-badge ${sig.cls}`; }
  if (signalEmoji) signalEmoji.textContent = sig.emoji;
  if (signalText)  signalText.textContent  = sig.text;
  if (signalMeta)  signalMeta.textContent  = result.signalReason ?? '';

  if (targetLine)  targetLine.textContent  = `${fmtPct(w2x, false)} ${ticker2x}`;
  if (currentLine) currentLine.textContent = `${fmtPct(currentW2x, false)} ${ticker2x}`;

  const deviation = w2x - currentW2x;
  const isReduceTriggered = deviation <= -5;
  const isAddTriggered = deviation >= 10 && (result.modules?.sniperState !== 'locked');
  const triggered = isReduceTriggered || isAddTriggered;

  if (devVal) {
    devVal.textContent = (deviation >= 0 ? '+' : '') + fmtPct(deviation, false);
    devVal.className = `deviation-val ${triggered ? 'over-threshold' : (Math.abs(deviation) >= 5 ? 'near-threshold' : 'ok')}`;
  }
  if (devTrigger) {
    let triggerText = '靜音';
    if (isReduceTriggered) triggerText = '觸發減碼';
    else if (isAddTriggered) triggerText = '觸發加碼';
    devTrigger.textContent = triggerText;
    devTrigger.className = `deviation-trigger ${triggered ? 'triggered' : 'muted'}`;
  }

  // ── Module Details ────────────────────────────────────────────
  const mods = result.modules ?? {};
  setModuleVal(`${prefix}ModTrend`,    fmtMult(mods.trend));
  setModuleVal(`${prefix}ModVol`,      fmtMult(mods.volScale));
  setModuleVal(`${prefix}ModRate`,     fmtMult(mods.rateMultiplier));
  setModuleVal(`${prefix}ModDrawdown`, fmtPct(mods.drawdown, false));

  if (market === 'TW') {
    setModuleVal(`${prefix}ModVratio`, fmtMult(mods.vRatio));
  } else {
    setModuleVal(`${prefix}ModVix3m`, fmtMult(mods.vix3mRatio));
  }

  // KAMA 200 & SMA 200 (Moving Average Benchmarks)
  setModuleVal(`${prefix}ModKama`, mods.kama ? `${fmtPrice(mods.kama)} (${mods.kamaSlope >= 0 ? '+' : ''}${fmtPrice(mods.kamaSlope)})` : '--');
  setModuleVal(`${prefix}ModSma`,  mods.sma200 ? `${fmtPrice(mods.sma200)} (${mods.sma200Bias >= 0 ? '+' : ''}${mods.sma200Bias}%)` : '--');

  // Early Peak Warning Module Detail (always visible inside Module Details)
  const epwData = result.earlyPeakWarning;
  const pbVal = epwData?.pullback20 ?? mods.peakPullback20;
  setModuleVal(`${prefix}ModPullback`, pbVal != null ? `${pbVal.toFixed(2)}%` : '--');
  const radarEl = document.getElementById(`${prefix}ModPeakRadar`);
  if (radarEl) {
    const lv = epwData?.level || 'normal';
    const sc = epwData?.score ?? 0;
    const lvLabel = lv === 'climax' ? '🔥 過熱停利' : lv === 'warning' ? '⚡ 初跌警戒' : lv === 'caution' ? '⚠️ 輕微回檔' : '🟢 正常監測';
    radarEl.textContent = `${lvLabel} (${sc}分)`;
    radarEl.style.color = lv === 'climax' ? '#f87171' : lv === 'warning' ? '#fbbf24' : lv === 'caution' ? '#60a5fa' : 'var(--success)';
  }

  const maPill = document.getElementById(`${prefix}MaPill`);
  const kamaPill = document.getElementById(`${prefix}KamaPill`);
  const maLabel = market === 'TW' ? '200日年線' : '200MA 年線';
  const kamaLabel = market === 'TW' ? '200日自適線' : 'KAMA 200';
  if (maPill) {
    if (mods.sma200) {
      const isBull = mods.sma200Bias >= 0;
      maPill.className = `ma-pill ${isBull ? 'ma-bull' : 'ma-bear'}`;
      maPill.textContent = `${maLabel}: ${fmtPrice(mods.sma200)} (${isBull ? '▲ 年線上' : '▼ 年線下'} ${fmtPct(mods.sma200Bias)})`;
    } else {
      maPill.textContent = `${maLabel}: 數據累積中`;
    }
  }
  if (kamaPill) {
    if (mods.kama) {
      const isAbove = mods.kamaBias >= 0;
      kamaPill.className = `ma-pill ${isAbove ? 'ma-bull' : 'ma-bear'}`;
      kamaPill.textContent = `${kamaLabel}: ${fmtPrice(mods.kama)} (${isAbove ? '▲ 自適線上' : '▼ 自適線下'})`;
    } else {
      kamaPill.textContent = `${kamaLabel}: 數據累積中`;
    }
  }

  // Sniper status
  const sniperEl = document.getElementById(`${prefix}ModSniper`);
  if (sniperEl) {
    const sp = mods.sniperState ?? 'locked';
    const sniperMap = {
      standby: { text: '📡 待命', cls: 'sniper-standby' },
      locked:  { text: '🔒 鎖定', cls: 'sniper-locked' },
      shot1:   { text: '🎯 第一槍', cls: 'sniper-shot1' },
      shot2:   { text: '🎯 第二槍', cls: 'sniper-shot2' },
    };
    const sn = sniperMap[sp] ?? sniperMap.standby;
    sniperEl.textContent = sn.text;
    sniperEl.className = `module-val ${sn.cls}`;
  }

  // ── VIX Quick Bar ─────────────────────────────────────────────
  if (market === 'TW') {
    // TW: show global VIX as proxy + V-Ratio (σ10/σ60)
    const vixVal  = state.us.batch?.['^VIX']?.price ?? state.us.batch?.['^VIX']?.regularMarketPrice ?? null;
    const vRatio  = mods.vRatio ?? 1.0;
    const sp      = mods.sniperState ?? 'standby';

    const vixChip    = document.getElementById('twVixChip');
    const vratioChip = document.getElementById('twVratioChip');
    const vixDot     = document.getElementById('twVixDot');
    const vixStatus  = document.getElementById('twVixStatus');

    if (vixChip)    vixChip.textContent    = vixVal != null ? `恐慌指數 ${vixVal.toFixed(1)}` : '恐慌指數 --';
    if (vratioChip) vratioChip.textContent = `波動比值 ${vRatio.toFixed(2)}`;

    // Determine panic level
    let dotCls = 'dot-calm', statusTxt = '恐慌正常';
    if (vRatio >= 1.80) {
      dotCls = 'dot-panic'; statusTxt = '🔒 恐慌擴散';
    } else if (vRatio >= 1.40) {
      dotCls = 'dot-warn'; statusTxt = '⚡ 恐慌升溫';
    } else if (sp === 'shot1' || sp === 'shot2') {
      dotCls = 'dot-sniper'; statusTxt = '🎯 退潮可加碼';
    }
    if (vixChip && vixVal != null) {
      if (vixVal >= 30) { dotCls = 'dot-panic'; statusTxt = '🔒 高恐慌 ≥30'; }
      else if (vixVal >= 20 && dotCls === 'dot-calm') { dotCls = 'dot-warn'; statusTxt = '⚡ 恐慌中等偏高'; }
    }
    if (vixDot)    vixDot.className    = `vix-status-dot ${dotCls}`;
    if (vixStatus) vixStatus.textContent = statusTxt;
    if (vixStatus) vixStatus.style.color  = dotCls === 'dot-panic' ? 'var(--danger)' : dotCls === 'dot-warn' ? '#fbbf24' : dotCls === 'dot-sniper' ? 'var(--sniper)' : 'var(--success)';

  } else {
    // US: show VIX, VIX3M, ratio
    const vixVal  = state.us.batch?.['^VIX']?.price  ?? state.us.batch?.['^VIX']?.regularMarketPrice  ?? null;
    const vix3mVal= state.us.batch?.['^VIX3M']?.price ?? state.us.batch?.['^VIX3M']?.regularMarketPrice ?? null;
    const vRatio  = mods.vix3mRatio ?? mods.vRatio ?? 1.0;
    const sp      = mods.sniperState ?? 'standby';

    const vixChip    = document.getElementById('usVixChip');
    const vix3mChip  = document.getElementById('usVix3mChip');
    const ratioChip  = document.getElementById('usVixRatioChip');
    const vixDot     = document.getElementById('usVixDot');
    const vixStatus  = document.getElementById('usVixStatus');

    if (vixChip)   vixChip.textContent  = vixVal  != null ? `VIX ${vixVal.toFixed(1)}`   : 'VIX --';
    if (vix3mChip) vix3mChip.textContent= vix3mVal != null ? `3M ${vix3mVal.toFixed(1)}` : '3M --';
    if (ratioChip) {
      ratioChip.textContent = `比值 ${vRatio.toFixed(2)}`;
      ratioChip.className = `vix-chip vix-ratio-chip ${vRatio >= 1.05 ? 'ratio-danger' : vRatio >= 0.95 ? 'ratio-warn' : 'ratio-ok'}`;
    }

    // Determine panic level using VIX/VIX3M ratio
    let dotCls = 'dot-calm', statusTxt = '恐慌結構正常';
    if (vRatio >= 1.10) {
      dotCls = 'dot-panic'; statusTxt = '🔒 極端恐慌 (期限倒掛)';
    } else if (vRatio >= 1.05) {
      dotCls = 'dot-panic'; statusTxt = '🔒 加碼禁令中';
    } else if (vRatio >= 0.98) {
      dotCls = 'dot-warn'; statusTxt = '⚡ 恐慌邊緣';
    } else if (sp === 'shot1') {
      dotCls = 'dot-sniper'; statusTxt = '🎯 第一槍可加碼';
    } else if (sp === 'shot2') {
      dotCls = 'dot-sniper'; statusTxt = '🎯 第二槍極值加碼';
    }
    if (vixDot)    vixDot.className    = `vix-status-dot ${dotCls}`;
    if (vixStatus) vixStatus.textContent = statusTxt;
    if (vixStatus) vixStatus.style.color  = dotCls === 'dot-panic' ? 'var(--danger)' : dotCls === 'dot-warn' ? '#fbbf24' : dotCls === 'dot-sniper' ? 'var(--sniper)' : 'var(--success)';
  }

  // ── Cash Allocation Bar ────────────────────────────────────────
  const port = calcPortfolioStats(market);
  const cashTarget = result.cashTarget ?? 20;
  const cashReason = result.cashReason ?? '維持現金彈性';
  const cashLevel  = result.cashLevel ?? 'medium';

  const cashTargetChip = document.getElementById(`${prefix}CashTargetChip`);
  const cashActualChip = document.getElementById(`${prefix}CashActualChip`);
  const cashStatusText = document.getElementById(`${prefix}CashStatusText`);

  if (cashTargetChip) {
    cashTargetChip.textContent = `建議: ${cashTarget}%`;
    cashTargetChip.className = `cash-chip ${cashLevel === 'critical' ? 'cash-critical' : cashLevel === 'high' ? 'cash-high' : ''}`;
  }
  if (cashActualChip) {
    cashActualChip.textContent = `實盤: ${port.actualCashPct.toFixed(1)}%`;
    if (port.actualCashPct < cashTarget - 5) {
      cashActualChip.style.color = '#fbbf24';
    } else {
      cashActualChip.style.color = 'var(--text-sec)';
    }
  }
  if (cashStatusText) {
    cashStatusText.textContent = cashReason;
  }
  const cashRecTag = document.getElementById(`${prefix}CashRecTag`);
  if (cashRecTag) {
    const m = market.toLowerCase();
    const type = state.settings.holdings?.[m]?.cashType || (m === 'tw' ? 'mmf' : 'sgov');
    const cfg = CASH_VEHICLE_CONFIG[m]?.[type];
    if (cfg) cashRecTag.textContent = cfg.recTag;
  }

  // ── Early Peak Warning Bar ──────────────────────────────────────
  const epw = result.earlyPeakWarning;
  const peakBar = document.getElementById(`${prefix}PeakWarnBar`);
  const peakIcon = document.getElementById(`${prefix}PeakWarnIcon`);
  const peakLevel = document.getElementById(`${prefix}PeakWarnLevel`);
  const peakScoreChip = document.getElementById(`${prefix}PeakWarnScoreChip`);
  const peakDetail = document.getElementById(`${prefix}PeakWarnDetail`);

  if (peakBar && epw) {
    if (epw.level !== 'normal') {
      peakBar.style.display = 'flex';
      if (epw.level === 'climax') {
        if (peakIcon) peakIcon.textContent = '🔥';
        if (peakLevel) peakLevel.textContent = '噴出過熱停利';
        peakBar.className = 'peak-warn-bar peak-climax';
      } else if (epw.level === 'warning') {
        if (peakIcon) peakIcon.textContent = '⚡';
        if (peakLevel) peakLevel.textContent = '高點初跌警戒';
        peakBar.className = 'peak-warn-bar peak-warning';
      } else {
        if (peakIcon) peakIcon.textContent = '⚠️';
        if (peakLevel) peakLevel.textContent = '輕度回檔注意';
        peakBar.className = 'peak-warn-bar peak-caution';
      }
      if (peakScoreChip) {
        peakScoreChip.textContent = `20日高 ${epw.pullback20 >= 0 ? '0.0' : epw.pullback20.toFixed(1)}% · ${epw.score}分`;
      }
      if (peakDetail) peakDetail.textContent = epw.message;
    } else {
      peakBar.style.display = 'none';
    }
  }

  // Drawdown gauge
  const ddPct  = document.getElementById(`${prefix}DrawdownPct`);
  const ddFill = document.getElementById(`${prefix}DrawdownFill`);
  const dd = mods.drawdown ?? 0;
  if (ddPct)  ddPct.textContent  = fmtPct(dd, false);
  if (ddFill) {
    const pct = clamp((Math.abs(dd) / 28) * 100, 0, 100);
    ddFill.style.width = pct + '%';
    ddFill.style.background = drawdownColor(dd);
  }

  // ── Z-Score ───────────────────────────────────────────────────
  const z = result.zScore ?? 0;
  const zEl    = document.getElementById(`${prefix}Zscore`);
  const zFill  = document.getElementById(`${prefix}ZscoreFill`);
  const zTag   = document.getElementById(`${prefix}ZscoreTag`);
  const zCol   = zscoreColor(z);
  if (zEl) {
    zEl.textContent = (z >= 0 ? '+' : '') + z.toFixed(1);
    zEl.style.color = zCol;
  }
  if (zFill) {
    // Map z from [-3, +3] to [0%, 50%] width from center
    const halfPct = clamp((Math.abs(z) / 3) * 50, 0, 50);
    zFill.style.width = halfPct + '%';
    zFill.style.left  = z >= 0 ? '50%' : `${50 - halfPct}%`;
    zFill.style.background = zCol;
  }
  if (zTag) {
    zTag.textContent = zscoreLabel(z);
    zTag.style.color = zCol;
  }
}

function setModuleVal(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text ?? '--';
}

/** Smooth number animation */
function animateNumber(el, targetVal, formatter) {
  const startVal = parseFloat(el.dataset.animVal || '0');
  const diff = targetVal - startVal;
  const duration = 500;
  const start = performance.now();

  el.dataset.animVal = targetVal;
  el.classList.add('number-updated');
  setTimeout(() => el.classList.remove('number-updated'), 400);

  function step(now) {
    const elapsed = now - start;
    const t = Math.min(elapsed / duration, 1);
    const eased = 1 - Math.pow(1 - t, 3); // ease-out cubic
    el.textContent = formatter(startVal + diff * eased);
    if (t < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

/** Render cross-market panel if conditions are met */
function renderCrossMarket() {
  const panel = document.getElementById('crossMarketPanel');
  const body  = document.getElementById('crossMarketBody');
  if (!panel || !body) return;

  const twResult = state.tw.result;
  const usResult = state.us.result;
  if (!twResult || !usResult) { panel.classList.add('hidden'); return; }

  const twZ = twResult.zScore ?? 0;
  const usZ = usResult.zScore ?? 0;
  const usSniper = usResult.modules?.sniperState ?? 'locked';
  const twSniper = twResult.modules?.sniperState ?? 'locked';

  const messages = [];

  // Cross-market rule 1: US oversold + sniper triggered
  if (usZ <= -2 && usSniper !== 'locked' && usSniper !== 'standby') {
    messages.push(`<strong>美股超賣</strong> (Z=${usZ.toFixed(1)}) 且狙擊手觸發 (${usSniper === 'shot1' ? '第一槍' : usSniper === 'shot2' ? '第二槍' : '第三槍'})，建議將本月定投現金集中挹注 <strong>QLD</strong>。`);
  }

  // Cross-market rule 2: TW overbought while US dipping
  if (twZ >= 2 && usZ <= -1) {
    messages.push(`<strong>台股高估</strong> (Z=+${twZ.toFixed(1)}) 且美股相對偏低 (Z=${usZ.toFixed(1)})，可考慮減少 00631L 配置，轉挹注美股。`);
  }

  // Cross-market rule 3: Both oversold
  if (twZ <= -1.5 && usZ <= -1.5) {
    messages.push(`<strong>雙市場同步超賣</strong>：台股 Z=${twZ.toFixed(1)}，美股 Z=${usZ.toFixed(1)}，系統性風險升高，建議維持防禦性配置。`);
  }

  // Cross-market rule 4: Both bull
  if (twZ >= 1.5 && usZ >= 1.5) {
    messages.push(`<strong>雙市場強勢</strong>：台股 Z=+${twZ.toFixed(1)}，美股 Z=+${usZ.toFixed(1)}，動能延續，依計劃執行正二配置。`);
  }

  if (messages.length === 0) {
    panel.classList.add('hidden');
    return;
  }

  panel.classList.remove('hidden');
  body.innerHTML = messages.map(m => `<p style="margin-bottom:6px;">${m}</p>`).join('') +
    `<div class="cross-actions">
      <button class="cross-action-btn" onclick="closeToast(this)">知道了</button>
    </div>`;
}

/** Render last updated time */
function renderLastUpdated() {
  const el = document.getElementById('lastUpdatedTime');
  if (el && state.settings.lastUpdated) {
    el.textContent = fmtDatetime(state.settings.lastUpdated);
  }
}

/** Update status indicator */
function setStatus(type, text) {
  const dot  = document.getElementById('statusDot');
  const textEl = document.getElementById('statusText');
  const badge = document.getElementById('errorBadge');

  if (dot)    dot.className   = `status-dot ${type}`;
  if (textEl) textEl.textContent = text;
  if (badge) {
    badge.classList.toggle('visible', type === 'error');
    badge.setAttribute('aria-hidden', type !== 'error');
  }
}

// ═══════════════════════════════════════════════════════════════════
// REFRESH LOGIC
// ═══════════════════════════════════════════════════════════════════

async function refresh() {
  if (state.isLoading) return;
  state.isLoading = true;

  const btn = document.getElementById('btnRefresh');
  if (btn) btn.classList.add('spinning');
  setStatus('loading', '資料更新中…');

  try {
    await fetchAllData();
    runEngine();

    // Render all UI
    renderPrices('TW');
    renderPrices('US');
    renderMarketStatus();
    renderMarketResult('TW');
    renderMarketResult('US');
    renderTradeRecommendation('TW');
    renderTradeRecommendation('US');
    updateHoldingsUI();
    renderCrossMarket();
    renderLastUpdated();
    if (window.AuditSystem) AuditSystem.render();
    if (window.PerformanceTracker) {
      const twP = calcPortfolioStats('TW');
      const usP = calcPortfolioStats('US');
      const p0050 = state.tw.batch?.['0050.TW']?.price || 0;
      const pQQQM = state.us.batch?.['QQQM']?.price || 0;
      if (twP && p0050) PerformanceTracker.autoSnap('TW', twP.totalMktVal, p0050);
      if (usP && pQQQM) PerformanceTracker.autoSnap('US', usP.totalMktVal, pQQQM);
      PerformanceTracker.render();
    }
    if (window.GlobalPortfolio) {
      GlobalPortfolio.autoCaptureTodaySnapshot();
      if (!document.getElementById('portfolioView')?.classList.contains('hidden')) {
        GlobalPortfolio.render();
      }
    }

    state.hasError = false;
    setStatus('live', '資料正常');
    scheduleNextRefresh();
  } catch (err) {
    console.error('[App] Refresh error:', err);
    state.hasError = true;
    setStatus('error', '更新失敗，使用快取資料');
    showToast('資料更新失敗，請稍後重試', 'error');
    scheduleNextRefresh();
  } finally {
    state.isLoading = false;
    if (btn) btn.classList.remove('spinning');
  }
}

function scheduleNextRefresh() {
  if (state.refreshTimer) clearTimeout(state.refreshTimer);
  if (state.countdownTimer) clearInterval(state.countdownTimer);

  const twOpen = isTWMarketOpen();
  const usOpen = isUSMarketOpen();
  const interval = (twOpen || usOpen) ? REFRESH_INTERVAL_MARKET_OPEN : REFRESH_INTERVAL_MARKET_CLOSED;

  state.nextRefreshAt = Date.now() + interval;
  state.refreshTimer = setTimeout(refresh, interval);

  // Countdown display
  state.countdownTimer = setInterval(() => {
    const remaining = Math.max(0, state.nextRefreshAt - Date.now());
    const mins  = Math.floor(remaining / 60000);
    const secs  = Math.floor((remaining % 60000) / 1000);
    const countEl = document.getElementById('countdownText');
    if (countEl) {
      countEl.textContent = remaining > 0
        ? `下次更新：${mins}:${String(secs).padStart(2, '0')}`
        : '更新中…';
    }
    if (remaining <= 0) clearInterval(state.countdownTimer);
  }, 1000);
}

// ═══════════════════════════════════════════════════════════════════
// HELP & GUIDE UI
// ═══════════════════════════════════════════════════════════════════

function restorePrimaryNav() {
  const isPortfolioOpen = !document.getElementById('portfolioView')?.classList.contains('hidden');
  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.remove('active');
    el.removeAttribute('aria-current');
  });
  const activeId = isPortfolioOpen ? 'navPortfolio' : 'navDashboard';
  document.getElementById(activeId)?.classList.add('active');
  document.getElementById(activeId)?.setAttribute('aria-current', 'page');
}
window.restorePrimaryNav = restorePrimaryNav;

function showDashboardView() {
  document.getElementById('portfolioView')?.classList.add('hidden');
  document.getElementById('dashboardView')?.classList.remove('hidden');
  closeSettings();
  closeHelp();
  if (window.AuditSystem) AuditSystem.closeAudit();
  restorePrimaryNav();
}

function showPortfolioView() {
  document.getElementById('dashboardView')?.classList.add('hidden');
  document.getElementById('portfolioView')?.classList.remove('hidden');
  closeSettings();
  closeHelp();
  if (window.AuditSystem) AuditSystem.closeAudit();
  restorePrimaryNav();
  if (window.GlobalPortfolio) GlobalPortfolio.init();
}

function openHelp(section) {
  closeSettings();
  if (window.AuditSystem) AuditSystem.closeAudit();
  const overlay = document.getElementById('helpOverlay');
  const panel = document.getElementById('helpPanel');
  if (overlay) { overlay.classList.add('open'); overlay.setAttribute('aria-hidden', 'false'); }
  if (panel) panel.classList.add('open');

  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.remove('active');
    el.removeAttribute('aria-current');
  });
  document.getElementById('navHelp')?.classList.add('active');
  document.getElementById('navHelp')?.setAttribute('aria-current', 'page');

  if (section) {
    setTimeout(() => {
      const el = document.getElementById('help-' + section);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
  }
}

function closeHelp() {
  const overlay = document.getElementById('helpOverlay');
  const panel = document.getElementById('helpPanel');
  if (overlay) { overlay.classList.remove('open'); overlay.setAttribute('aria-hidden', 'true'); }
  if (panel) panel.classList.remove('open');

  document.getElementById('navHelp')?.classList.remove('active');
  document.getElementById('navHelp')?.removeAttribute('aria-current');
  restorePrimaryNav();
}

window.openHelp = openHelp;
window.closeHelp = closeHelp;

// ═══════════════════════════════════════════════════════════════════
// SETTINGS UI
// ═══════════════════════════════════════════════════════════════════

function openSettings() {
  closeHelp();
  if (window.AuditSystem) AuditSystem.closeAudit();
  if (state.settings.autoSyncFromPortfolio !== false) {
    syncCoreHoldingsFromPortfolio({ silent: true });
  }
  document.getElementById('settingsOverlay').classList.add('open');
  document.getElementById('settingsPanel').classList.add('open');
  document.getElementById('settingsOverlay').setAttribute('aria-hidden', 'false');
  applySettingsToUI();

  // Switch nav active state
  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.remove('active');
    el.removeAttribute('aria-current');
  });
  document.getElementById('navSettings').classList.add('active');
  document.getElementById('navSettings').setAttribute('aria-current', 'page');
}

function closeSettings() {
  document.getElementById('settingsOverlay').classList.remove('open');
  document.getElementById('settingsPanel').classList.remove('open');
  document.getElementById('settingsOverlay').setAttribute('aria-hidden', 'true');

  document.getElementById('navSettings').classList.remove('active');
  document.getElementById('navSettings').removeAttribute('aria-current');
  restorePrimaryNav();
}

window.openSettings = openSettings;
window.closeSettings = closeSettings;

function applySettingsToUI() {
  const { twCurrentW2x, usCurrentW2x, twRfRate, holdings } = state.settings;

  document.getElementById('sliderTwW2x').value = twCurrentW2x;
  document.getElementById('inputTwW2x').value  = twCurrentW2x;
  document.getElementById('labelTwW2x').textContent = twCurrentW2x + '%';

  document.getElementById('sliderUsW2x').value = usCurrentW2x;
  document.getElementById('inputUsW2x').value  = usCurrentW2x;
  document.getElementById('labelUsW2x').textContent = usCurrentW2x + '%';

  document.getElementById('sliderTwRate').value = twRfRate;
  document.getElementById('inputTwRate').value  = twRfRate;
  document.getElementById('labelTwRate').textContent = twRfRate + '%';

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = (val != null && val !== 0) ? val : '';
  };

  const hTW = holdings?.tw || {};
  setVal('inputTwShares0050', hTW['0050']?.shares);
  setVal('inputTwAvg0050', hTW['0050']?.avgPrice);
  setVal('inputTwShares00631L', hTW['00631L']?.shares);
  setVal('inputTwAvg00631L', hTW['00631L']?.avgPrice);
  setVal('inputTwShares00685L', hTW['00685L']?.shares);
  setVal('inputTwAvg00685L', hTW['00685L']?.avgPrice);
  setVal('inputTwCash', hTW.cash);
  const twCashType = hTW.cashType || 'mmf';
  selectCashVehicle('tw', twCashType);

  const hUS = holdings?.us || {};
  setVal('inputUsSharesQQQM', hUS['QQQM']?.shares ?? hUS['QQQ']?.shares);
  setVal('inputUsAvgQQQM', hUS['QQQM']?.avgPrice ?? hUS['QQQ']?.avgPrice);
  setVal('inputUsSharesQLD', hUS['QLD']?.shares);
  setVal('inputUsAvgQLD', hUS['QLD']?.avgPrice);
  setVal('inputUsCash', hUS.cash);
  const usCashType = hUS.cashType || 'sgov';
  selectCashVehicle('us', usCashType);

  updateSettingsSyncBadges();
  updateHoldingsUI();
}

/** Sync slider ↔ number input */
function bindSliderInput(sliderId, inputId, labelId, onUpdate) {
  const slider = document.getElementById(sliderId);
  const input  = document.getElementById(inputId);
  const label  = document.getElementById(labelId);

  function update(val) {
    const v = parseFloat(val);
    if (isNaN(v)) return;
    slider.value = v;
    input.value  = v;
    if (label) label.textContent = v + '%';
    if (onUpdate) onUpdate(v);
  }

  slider.addEventListener('input', () => update(slider.value));
  input.addEventListener('input',  () => update(input.value));
  input.addEventListener('change', () => {
    const v = clamp(parseFloat(input.value) || 0, parseFloat(input.min), parseFloat(input.max));
    update(v);
  });
}

// ═══════════════════════════════════════════════════════════════════
// MODULE COLLAPSE TOGGLE
// ═══════════════════════════════════════════════════════════════════

function bindModuleToggle(toggleId, detailId) {
  const toggle = document.getElementById(toggleId);
  const detail = document.getElementById(detailId);
  if (!toggle || !detail) return;

  toggle.addEventListener('click', () => {
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', !expanded);
    detail.classList.toggle('expanded', !expanded);
  });
}

// ═══════════════════════════════════════════════════════════════════
// SERVICE WORKER REGISTRATION
// ═══════════════════════════════════════════════════════════════════

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .then(reg => {
        console.log('[App] SW registered, scope:', reg.scope);
        reg.addEventListener('updatefound', () => {
          const newWorker = reg.installing;
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              showToast('應用程式已更新，請重新整理', 'info', 5000);
            }
          });
        });
      })
      .catch(err => console.warn('[App] SW registration failed:', err));
  }
}

// ═══════════════════════════════════════════════════════════════════
// GLOBAL HELPERS
// ═══════════════════════════════════════════════════════════════════

/** Used by cross-market panel button */
window.closeToast = function(btn) {
  const panel = btn.closest('.cross-market-panel');
  if (panel) panel.classList.add('hidden');
};

// ═══════════════════════════════════════════════════════════════════
// BOOTSTRAP
// ═══════════════════════════════════════════════════════════════════

function bootstrap() {
  // 1. Load persisted settings & sync matching core holdings from GlobalPortfolio
  loadSettings();
  if (state.settings.autoSyncFromPortfolio !== false) {
    syncCoreHoldingsFromPortfolio({ silent: true });
  }

  // 2. Register service worker
  registerServiceWorker();

  // 3. Bind settings sliders & auto-sync controls
  bindSliderInput('sliderTwW2x', 'inputTwW2x', 'labelTwW2x');
  bindSliderInput('sliderUsW2x', 'inputUsW2x', 'labelUsW2x');
  bindSliderInput('sliderTwRate', 'inputTwRate', 'labelTwRate');

  const chkAutoSync = document.getElementById('chkAutoSyncPortfolio');
  if (chkAutoSync) {
    chkAutoSync.checked = state.settings.autoSyncFromPortfolio !== false;
    chkAutoSync.addEventListener('change', () => {
      state.settings.autoSyncFromPortfolio = chkAutoSync.checked;
      saveSettings(true);
      if (chkAutoSync.checked) {
        syncCoreHoldingsFromPortfolio({ force: true, silent: false });
      } else {
        updateSettingsSyncBadges();
      }
    });
  }
  const btnSyncNow = document.getElementById('btnSyncFromPortfolio');
  if (btnSyncNow) {
    btnSyncNow.addEventListener('click', () => {
      syncCoreHoldingsFromPortfolio({ force: true, silent: false });
    });
  }

  
  // Bind Holdings & Avg Price inputs
  const bindHoldingInput = (sharesId, avgId, market, ticker) => {
    const sEl = document.getElementById(sharesId);
    const aEl = document.getElementById(avgId);
    if (!sEl || !aEl) return;

    // Load initial values from state.settings.holdings
    if (state.settings.holdings?.[market]?.[ticker]) {
      sEl.value = state.settings.holdings[market][ticker].shares || '';
      aEl.value = state.settings.holdings[market][ticker].avgPrice || '';
    }

    const onUpdate = () => {
      if (!state.settings.holdings) state.settings.holdings = { tw: {}, us: {} };
      if (!state.settings.holdings[market]) state.settings.holdings[market] = {};
      state.settings.holdings[market][ticker] = {
        shares: parseFloat(sEl.value) || 0,
        avgPrice: parseFloat(aEl.value) || 0,
      };

      // Recalculate portfolio stats and sync W2x
      const stats = calcPortfolioStats(market.toUpperCase());
      if (stats.totalMktVal > 0) {
        if (market === 'tw') {
          state.settings.twCurrentW2x = Math.round(stats.w2xActual * 10) / 10;
          const sTw = document.getElementById('sliderTwW2x');
          const iTw = document.getElementById('inputTwW2x');
          const lTw = document.getElementById('labelTwW2x');
          if (sTw) sTw.value = state.settings.twCurrentW2x;
          if (iTw) iTw.value = state.settings.twCurrentW2x;
          if (lTw) lTw.textContent = state.settings.twCurrentW2x.toFixed(1) + '%';
        } else {
          state.settings.usCurrentW2x = Math.round(stats.w2xActual * 10) / 10;
          const sUs = document.getElementById('sliderUsW2x');
          const iUs = document.getElementById('inputUsW2x');
          const lUs = document.getElementById('labelUsW2x');
          if (sUs) sUs.value = state.settings.usCurrentW2x;
          if (iUs) iUs.value = state.settings.usCurrentW2x;
          if (lUs) lUs.textContent = state.settings.usCurrentW2x.toFixed(1) + '%';
        }
      }
      updateHoldingsUI();
    };

    sEl.addEventListener('input', onUpdate);
    aEl.addEventListener('input', onUpdate);
  };

  bindHoldingInput('inputTwShares0050', 'inputTwAvg0050', 'tw', '0050');
  bindHoldingInput('inputTwShares00631L', 'inputTwAvg00631L', 'tw', '00631L');
  bindHoldingInput('inputTwShares00685L', 'inputTwAvg00685L', 'tw', '00685L');
  bindHoldingInput('inputUsSharesQQQM', 'inputUsAvgQQQM', 'us', 'QQQM');
  bindHoldingInput('inputUsSharesQLD', 'inputUsAvgQLD', 'us', 'QLD');

  const bindCashInput = (id, market) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => {
      if (!state.settings.holdings) state.settings.holdings = { tw: {}, us: {} };
      if (!state.settings.holdings[market]) state.settings.holdings[market] = {};
      state.settings.holdings[market].cash = parseFloat(el.value) || 0;
      updateHoldingsUI();
    });
  };
  bindCashInput('inputTwCash', 'tw');
  bindCashInput('inputUsCash', 'us');

  // 4. Bind module toggles
  bindModuleToggle('twModuleToggle', 'twModuleDetail');
  bindModuleToggle('usModuleToggle', 'usModuleDetail');

  // 5. Bind nav buttons
  document.getElementById('navDashboard')?.addEventListener('click', showDashboardView);
  document.getElementById('navPortfolio')?.addEventListener('click', showPortfolioView);
  document.getElementById('navAudit')?.addEventListener('click', () => {
    if (window.AuditSystem) AuditSystem.openAudit();
  });
  document.getElementById('navHelp')?.addEventListener('click', () => openHelp());
  document.getElementById('navSettings')?.addEventListener('click', openSettings);
  document.getElementById('btnHeaderHelp')?.addEventListener('click', () => openHelp());

  // 6. Bind settings & help panel controls
  document.getElementById('btnCloseSettings')?.addEventListener('click', closeSettings);
  document.getElementById('settingsOverlay')?.addEventListener('click', closeSettings);
  document.getElementById('btnCloseHelp')?.addEventListener('click', closeHelp);
  document.getElementById('helpOverlay')?.addEventListener('click', closeHelp);
  document.getElementById('btnCloseAudit')?.addEventListener('click', () => {
    if (window.AuditSystem) AuditSystem.closeAudit();
  });
  document.getElementById('auditOverlay')?.addEventListener('click', () => {
    if (window.AuditSystem) AuditSystem.closeAudit();
  });
  document.getElementById('btnSaveSettings').addEventListener('click', () => {
    if (!state.settings.holdings) state.settings.holdings = { tw: {}, us: {} };
    state.settings.holdings.tw = {
      '0050': {
        shares: parseFloat(document.getElementById('inputTwShares0050')?.value) || 0,
        avgPrice: parseFloat(document.getElementById('inputTwAvg0050')?.value) || 0,
      },
      '00631L': {
        shares: parseFloat(document.getElementById('inputTwShares00631L')?.value) || 0,
        avgPrice: parseFloat(document.getElementById('inputTwAvg00631L')?.value) || 0,
      },
      '00685L': {
        shares: parseFloat(document.getElementById('inputTwShares00685L')?.value) || 0,
        avgPrice: parseFloat(document.getElementById('inputTwAvg00685L')?.value) || 0,
      },
      cash: parseFloat(document.getElementById('inputTwCash')?.value) || 0,
      cashType: state.settings.holdings.tw?.cashType || 'mmf',
    };
    state.settings.holdings.us = {
      'QQQM': {
        shares: parseFloat(document.getElementById('inputUsSharesQQQM')?.value) || 0,
        avgPrice: parseFloat(document.getElementById('inputUsAvgQQQM')?.value) || 0,
      },
      'QLD': {
        shares: parseFloat(document.getElementById('inputUsSharesQLD')?.value) || 0,
        avgPrice: parseFloat(document.getElementById('inputUsAvgQLD')?.value) || 0,
      },
      cash: parseFloat(document.getElementById('inputUsCash')?.value) || 0,
      cashType: state.settings.holdings.us?.cashType || 'sgov',
    };

    const twStats = calcPortfolioStats('TW');
    if (twStats.totalMktVal > 0) {
      state.settings.twCurrentW2x = Math.round(twStats.w2xActual * 10) / 10;
    } else {
      state.settings.twCurrentW2x = parseFloat(document.getElementById('inputTwW2x').value) || 0;
    }

    const usStats = calcPortfolioStats('US');
    if (usStats.totalMktVal > 0) {
      state.settings.usCurrentW2x = Math.round(usStats.w2xActual * 10) / 10;
    } else {
      state.settings.usCurrentW2x = parseFloat(document.getElementById('inputUsW2x').value) || 0;
    }

    state.settings.twRfRate = parseFloat(document.getElementById('inputTwRate').value) || 1.5;
    saveSettings();
    closeSettings();

    runEngine();
    renderPrices('TW');
    renderPrices('US');
    renderMarketResult('TW');
    renderMarketResult('US');
    renderTradeRecommendation('TW');
    renderTradeRecommendation('US');
    renderCrossMarket();
    if (window.AuditSystem) AuditSystem.render();
    if (window.GlobalPortfolio && !document.getElementById('portfolioView')?.classList.contains('hidden')) {
      GlobalPortfolio.render();
    }
  });
  document.getElementById('btnResetSettings').addEventListener('click', resetSettings);

  // 7. Bind manual refresh button
  document.getElementById('btnRefresh').addEventListener('click', () => {
    if (!state.isLoading) refresh();
  });

  // 8. Keyboard escape to close modals
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeSettings();
      closeHelp();
      if (window.AuditSystem) AuditSystem.closeAudit();
      if (window.GlobalPortfolio) GlobalPortfolio.closeModal();
    }
  });

  // 9. Initial data fetch & render
  if (window.AuditSystem) {
    AuditSystem.init();
  }
  if (window.PerformanceTracker) {
    PerformanceTracker.init();
  }
  setStatus('loading', '初始化系統…');
  refresh();
}

// Wait for DOM + engine.js to be ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}