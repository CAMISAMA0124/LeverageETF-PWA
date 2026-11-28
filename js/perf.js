// ═══════════════════════════════════════════════════════════════════
// perf.js — 累計績效追蹤模組 (PerformanceTracker)
// 1. 庫存未實現總報酬（依買入均價與成本）
// 2. 系統啟用追蹤績效（從使用 APP 開始至當下 vs 基準買入持有）
// 3. 月度績效推演對比
// Storage key: 'leverage_etf_perf_v1'
// ═══════════════════════════════════════════════════════════════════

window.PerformanceTracker = (() => {
  const STORAGE_KEY = 'leverage_etf_perf_v1';

  // ── 預設資料結構 ────────────────────────────────────────────────
  function emptyData() {
    return {
      tw: {
        startDate: null,          // 'YYYY-MM-DD' 開始追蹤日
        startValue: 0,            // 起始總市值 (NTD)
        startBenchPrice: 0,       // 起始日 0050 收盤價
        startBenchUnits: 0,       // 等效持有的 0050 股數
        snapshots: []             // [{ date, value, benchPrice, note }]
      },
      us: {
        startDate: null,
        startValue: 0,            // 起始總市值 (USD)
        startBenchPrice: 0,       // 起始日 QQQM 收盤價
        startBenchUnits: 0,       // 等效持有的 QQQM 股數
        snapshots: []
      }
    };
  }

  // ── 讀取 / 存儲 ────────────────────────────────────────────────
  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return emptyData();
      const parsed = JSON.parse(raw);
      const d = emptyData();
      if (parsed.tw) Object.assign(d.tw, parsed.tw);
      if (parsed.us) Object.assign(d.us, parsed.us);
      return d;
    } catch (e) {
      return emptyData();
    }
  }

  function save(data) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      console.warn('[Perf] 儲存失敗:', e);
    }
  }

  // ── 日期與數字工具 ──────────────────────────────────────────────
  function today() {
    return new Date().toISOString().slice(0, 10);
  }

  function fmtDate(d) {
    if (!d) return '--';
    return d.replace(/-/g, '/');
  }

  function daysDiff(dateStr) {
    if (!dateStr) return 0;
    const start = new Date(dateStr);
    const now = new Date();
    return Math.max(0, Math.floor((now - start) / 86400000));
  }

  function fmtVal(v, isTW) {
    if (!isFinite(v)) return '--';
    if (isTW) return Math.round(v).toLocaleString() + ' 元';
    return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  }

  function fmtPct(v) {
    if (!isFinite(v)) return '--';
    const sign = v >= 0 ? '+' : '';
    return sign + v.toFixed(2) + '%';
  }

  function fmtAlpha(v) {
    if (!isFinite(v)) return '--';
    if (v > 0.05) return '▲ 跑贏 +' + v.toFixed(2) + '%';
    if (v < -0.05) return '▼ 落後 ' + v.toFixed(2) + '%';
    return '= 持平 (0.00%)';
  }

  // ── 取得市場即時資訊 ───────────────────────────────────────────
  function getMarketInfo(market) {
    try {
      const _state = (typeof window.state !== 'undefined') ? window.state : (typeof state !== 'undefined' ? state : null);
      const _calc = (typeof window.calcPortfolioStats === 'function') ? window.calcPortfolioStats : (typeof calcPortfolioStats === 'function' ? calcPortfolioStats : null);
      if (!_calc) return null;

      const port = _calc(market);
      if (!port) return null;

      let benchPrice = 0;
      if (market === 'TW') {
        benchPrice = _state?.tw?.batch?.['0050.TW']?.price || port.p0050 || 0;
      } else {
        benchPrice = _state?.us?.batch?.['QQQM']?.price || port.pQQQM || 0;
      }

      return {
        totalValue: port.totalMktVal || 0,
        totalCost: port.totalCost || 0,
        totalProfit: port.totalProfit || 0,
        totalProfitPct: port.totalProfitPct || 0,
        benchPrice,
        items: port.items || {}
      };
    } catch (e) {
      console.warn('[Perf] getMarketInfo error:', e);
      return null;
    }
  }

  // ── 核心 API ─────────────────────────────────────────────────

  /**
   * 設定起始點（開始使用 APP 追蹤）
   */
  function setStart(market, totalValue, benchPrice) {
    if (totalValue <= 0 || benchPrice <= 0) {
      alert('請先在儀表板填入持股數量與均價，確認市值 > 0 再設定起點。');
      return false;
    }
    const data = load();
    const m = market.toLowerCase();
    const dateStr = today();
    data[m].startDate = dateStr;
    data[m].startValue = totalValue;
    data[m].startBenchPrice = benchPrice;
    data[m].startBenchUnits = totalValue / benchPrice;
    data[m].snapshots = [{
      date: dateStr,
      value: totalValue,
      benchPrice: benchPrice,
      note: '啟用 APP 追蹤起始錨點'
    }];
    save(data);
    return true;
  }

  /**
   * 新增或更新今日快照
   */
  function addSnapshot(market, totalValue, benchPrice, note = '') {
    if (totalValue <= 0 || benchPrice <= 0) return;
    const data = load();
    const m = market.toLowerCase();
    if (!data[m].startDate) return;

    const dateStr = today();
    const snaps = data[m].snapshots;
    const existing = snaps.findIndex(s => s.date === dateStr);
    const snap = { date: dateStr, value: totalValue, benchPrice, note: note || (existing >= 0 ? snaps[existing].note : '') };

    if (existing >= 0) {
      snaps[existing] = snap;
    } else {
      snaps.push(snap);
    }
    if (snaps.length > 365) snaps.splice(0, snaps.length - 365);
    save(data);
  }

  /**
   * 計算累計績效指標
   */
  function calcStats(market) {
    const data = load();
    const m = market.toLowerCase();
    const md = data[m];
    const isTW = market === 'TW';

    // 庫存維度即時數據
    const curInfo = getMarketInfo(market);

    if (!md.startDate || md.startValue <= 0) {
      return {
        hasTracking: false,
        isTW,
        curInfo
      };
    }

    const snaps = md.snapshots;
    const latestValue = curInfo?.totalValue > 0 ? curInfo.totalValue : (snaps.length > 0 ? snaps[snaps.length - 1].value : md.startValue);
    const latestBenchPrice = curInfo?.benchPrice > 0 ? curInfo.benchPrice : (snaps.length > 0 ? snaps[snaps.length - 1].benchPrice : md.startBenchPrice);

    const startValue = md.startValue;
    const curValue = latestValue;
    const totalReturn = startValue > 0 ? ((curValue - startValue) / startValue) * 100 : 0;
    const totalPL = curValue - startValue;

    // 基準買入持有
    const curBenchValue = md.startBenchUnits * latestBenchPrice;
    const benchReturn = startValue > 0 ? ((curBenchValue - startValue) / startValue) * 100 : 0;
    const benchPL = curBenchValue - startValue;

    const alpha = totalReturn - benchReturn;

    const monthly = buildMonthly(snaps, md.startBenchUnits, startValue, curValue, latestBenchPrice);

    return {
      hasTracking: true,
      startDate: md.startDate,
      days: daysDiff(md.startDate),
      startValue,
      curValue,
      totalReturn,
      totalPL,
      curBenchValue,
      benchReturn,
      benchPL,
      alpha,
      snapshotCount: snaps.length,
      monthly,
      isTW,
      curInfo
    };
  }

  function buildMonthly(snaps, benchUnits, startValue, liveCurValue, liveBenchPrice) {
    if (!snaps || snaps.length === 0) return [];
    const byMonth = {};
    snaps.forEach(s => {
      const ym = s.date.slice(0, 7);
      byMonth[ym] = s;
    });

    // 當前月份即時更新
    const curYm = today().slice(0, 7);
    if (liveCurValue > 0 && liveBenchPrice > 0) {
      byMonth[curYm] = {
        date: today(),
        value: liveCurValue,
        benchPrice: liveBenchPrice,
        note: '即時'
      };
    }

    return Object.entries(byMonth)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([ym, s]) => {
        const stratReturn = startValue > 0 ? ((s.value - startValue) / startValue) * 100 : 0;
        const benchVal = benchUnits * s.benchPrice;
        const benchReturn = startValue > 0 ? ((benchVal - startValue) / startValue) * 100 : 0;
        return {
          ym: ym.replace('-', '/'),
          value: s.value,
          stratReturn,
          benchReturn,
          alpha: stratReturn - benchReturn,
          note: s.note || ''
        };
      });
  }

  // ── 重置 ────────────────────────────────────────────────────
  function reset(market) {
    if (!confirm(`確定要重置 ${market === 'TW' ? '台股' : '美股'} 追蹤起點嗎？\n歷史快照將被清空。`)) return;
    const data = load();
    const m = market.toLowerCase();
    data[m] = emptyData()[m];
    save(data);
    render();
    showToastLocal(`已重置 ${market === 'TW' ? '台股' : '美股'} 追蹤起點`);
  }

  // ── 渲染 UI ─────────────────────────────────────────────────
  let _curMarket = 'TW';

  function setMarket(market) {
    _curMarket = market;
    const btnTW = document.getElementById('btnPerfTabTW');
    const btnUS = document.getElementById('btnPerfTabUS');
    if (btnTW && btnUS) {
      if (market === 'TW') {
        btnTW.classList.add('active');
        btnUS.classList.remove('active');
      } else {
        btnUS.classList.add('active');
        btnTW.classList.remove('active');
      }
    }
    render();
  }

  function render() {
    const container = document.getElementById('perfContainer');
    if (!container) return;

    const stats = calcStats(_curMarket);
    const isTW = _curMarket === 'TW';
    const benchName = isTW ? '0050' : 'QQQM';
    const cur = stats.curInfo;

    // 1. 庫存買入成本層 (如果有填入庫存)
    let holdingsHeaderHTML = '';
    if (cur && cur.totalCost > 0) {
      const costRoiClass = cur.totalProfit >= 0 ? 'perf-pos' : 'perf-neg';
      const costSign = cur.totalProfit >= 0 ? '+' : '';
      holdingsHeaderHTML = `
        <div class="perf-holdings-box">
          <div class="perf-holdings-header">
            <span class="perf-holdings-title">💼 庫存總損益 (依買入成本)</span>
            <span class="perf-holdings-badge">實盤持股</span>
          </div>
          <div class="perf-holdings-grid">
            <div>
              <div class="perf-label">總投入成本</div>
              <div class="perf-val-sm">${fmtVal(cur.totalCost, isTW)}</div>
            </div>
            <div>
              <div class="perf-label">當前總市值</div>
              <div class="perf-val-sm">${fmtVal(cur.totalValue, isTW)}</div>
            </div>
            <div>
              <div class="perf-label">累計獲利金額</div>
              <div class="perf-val-sm ${costRoiClass}">${costSign}${fmtVal(cur.totalProfit, isTW)}</div>
            </div>
            <div>
              <div class="perf-label">總報酬率</div>
              <div class="perf-val-sm ${costRoiClass}">${fmtPct(cur.totalProfitPct)}</div>
            </div>
          </div>
        </div>
      `;
    }

    // 2. 追蹤起點層
    if (!stats.hasTracking) {
      container.innerHTML = holdingsHeaderHTML + renderEmpty(isTW, cur);
      return;
    }

    const alphaClass = stats.alpha > 0.05 ? 'perf-alpha-pos' : stats.alpha < -0.05 ? 'perf-alpha-neg' : '';
    const retClass = stats.totalReturn >= 0 ? 'perf-pos' : 'perf-neg';
    const benchClass = stats.benchReturn >= 0 ? 'perf-pos' : 'perf-neg';

    container.innerHTML = `
      ${holdingsHeaderHTML}

      <div class="perf-tracking-title">
        <span>⏱️ 策略追蹤起始錨點</span>
        <span class="perf-tracking-date">起算日: ${fmtDate(stats.startDate)} (${stats.days} 天前)</span>
      </div>

      <div class="perf-cards-row">
        <!-- 動態策略 -->
        <div class="perf-card perf-card-strat">
          <div class="perf-card-header-sub">
            <span class="perf-card-label">🛡️ 我的動態策略</span>
            <span class="universe-badge">實盤調節</span>
          </div>
          <div class="perf-card-val">${fmtVal(stats.curValue, isTW)}</div>
          <div class="perf-card-roi ${retClass}">${fmtPct(stats.totalReturn)}</div>
          <div class="perf-card-pl ${retClass}">${stats.totalPL >= 0 ? '+' : ''}${fmtVal(stats.totalPL, isTW)}</div>
          <div class="perf-card-note">起始資產: ${fmtVal(stats.startValue, isTW)}</div>
        </div>

        <!-- 買入持有基準 -->
        <div class="perf-card perf-card-bench">
          <div class="perf-card-header-sub">
            <span class="perf-card-label">📊 ${benchName} 買入持有</span>
            <span class="universe-badge">對照組</span>
          </div>
          <div class="perf-card-val">${fmtVal(stats.curBenchValue, isTW)}</div>
          <div class="perf-card-roi ${benchClass}">${fmtPct(stats.benchReturn)}</div>
          <div class="perf-card-pl ${benchClass}">${stats.benchPL >= 0 ? '+' : ''}${fmtVal(stats.benchPL, isTW)}</div>
          <div class="perf-card-note">假設起點等值全買 ${benchName}</div>
        </div>
      </div>

      <div class="perf-alpha-box ${alphaClass}">
        <div class="perf-alpha-label">動態調節超額績效</div>
        <div class="perf-alpha-val">${fmtAlpha(stats.alpha)}</div>
        <div class="perf-alpha-hint">
          相較於期初全買 ${benchName} 不動，動態槓桿為你${stats.alpha >= 0 ? '多創造' : '少賺'}了 <strong>${Math.abs(stats.alpha).toFixed(2)}%</strong> 報酬
        </div>
      </div>

      ${renderMonthlyTable(stats.monthly, isTW, benchName)}

      <div class="perf-actions">
        <button class="perf-btn perf-btn-snap" onclick="PerformanceTracker.manualSnap()">
          📸 記錄今日快照
        </button>
        <button class="perf-btn perf-btn-reset" onclick="PerformanceTracker.reset('${_curMarket}')">
          🗑️ 重設追蹤起點
        </button>
      </div>
    `;
  }

  function renderEmpty(isTW, cur) {
    const marketName = isTW ? '台股' : '美股';
    const benchName = isTW ? '0050' : 'QQQM';
    const hasMktVal = cur && cur.totalValue > 0;

    return `
      <div class="perf-empty">
        <div class="perf-empty-icon">📈</div>
        <div class="perf-empty-title">尚未設定 ${marketName} 策略追蹤起始點</div>
        <div class="perf-empty-desc">
          啟動追蹤後，系統將以今日資產為錨點，<br>
          即時計算：<strong>「動態調節策略」對比「純買入持有 ${benchName}」</strong> 的月度超額報酬。
        </div>
        ${hasMktVal ? `
          <button class="perf-btn-start" onclick="PerformanceTracker.initStart('${isTW ? 'TW' : 'US'}')">
            🚀 以當前市值 (${fmtVal(cur.totalValue, isTW)}) 啟動追蹤
          </button>
        ` : `
          <div class="perf-empty-hint">
            ⚠️ 請先在上方儀表板填入你的持股數量與均價，系統將自動算出目前總市值。
          </div>
        `}
      </div>
    `;
  }

  function renderMonthlyTable(monthly, isTW, benchName) {
    if (!monthly || monthly.length === 0) {
      return '<div class="perf-monthly-empty">快照累積中，即時連線將逐月更新對比記錄</div>';
    }
    const rows = monthly.map(m => {
      const aClass = m.alpha > 0.05 ? 'alpha-pos' : m.alpha < -0.05 ? 'alpha-neg' : '';
      const sClass = m.stratReturn >= 0 ? 'perf-pos' : 'perf-neg';
      const bClass = m.benchReturn >= 0 ? 'perf-pos' : 'perf-neg';
      return `
        <tr>
          <td class="perf-col-date">${m.ym}</td>
          <td class="${sClass}">${fmtPct(m.stratReturn)}</td>
          <td class="${bClass}">${fmtPct(m.benchReturn)}</td>
          <td class="${aClass}">${m.alpha > 0 ? '▲' : m.alpha < 0 ? '▼' : '='} ${Math.abs(m.alpha).toFixed(2)}%</td>
          <td class="perf-col-note">${m.note || ''}</td>
        </tr>
      `;
    }).join('');

    return `
      <div class="perf-monthly-wrap">
        <div class="perf-monthly-title">📅 月度累計報酬率對比</div>
        <div class="perf-monthly-scroll">
          <table class="perf-monthly-table">
            <thead>
              <tr>
                <th>月份</th>
                <th>策略累計</th>
                <th>${benchName} 累計</th>
                <th>超額報酬</th>
                <th>備註</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ── 使用者按鈕觸發 ──────────────────────────────────────────
  function manualSnap() {
    const info = getMarketInfo(_curMarket);
    if (!info || info.totalValue <= 0) {
      alert('無法取得即時市值，請先確認持股資料');
      return;
    }
    addSnapshot(_curMarket, info.totalValue, info.benchPrice, '手動記錄');
    showToastLocal(`✅ 已儲存今日快照 (${fmtVal(info.totalValue, _curMarket === 'TW')})`);
    render();
  }

  function autoSnap(market, totalValue, benchPrice) {
    const data = load();
    const m = market.toLowerCase();
    if (!data[m].startDate) return;
    addSnapshot(market, totalValue, benchPrice);
  }

  function initStart(market) {
    const info = getMarketInfo(market);
    if (!info || info.totalValue <= 0 || info.benchPrice <= 0) {
      alert('請先在儀表板填寫持股，並確認價格已更新');
      return;
    }
    const ok = setStart(market, info.totalValue, info.benchPrice);
    if (ok) {
      showToastLocal(`🚀 已成功設定 ${market === 'TW' ? '台股' : '美股'} 追蹤起點！`);
      render();
    }
  }

  function showToastLocal(msg) {
    if (window.showToast) {
      window.showToast(msg, 'success');
    } else {
      console.log('[Perf Toast]', msg);
    }
  }

  function init() {
    render();
  }

  return {
    init,
    setMarket,
    setStart,
    addSnapshot,
    autoSnap,
    calcStats,
    reset,
    manualSnap,
    initStart,
    render
  };
})();
