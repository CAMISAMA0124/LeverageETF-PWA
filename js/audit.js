/**
 * js/audit.js — 操作紀錄點、平行世界比較表與檢討系統
 * Institutional-Grade Audit & Parallel Universe System
 */

'use strict';

const AuditSystem = (() => {
  const STORAGE_KEY = 'leverage_etf_audit_v1';

  // 預設資料結構
  let data = {
    anchors: {
      TW: null, // { timestamp, dateStr, capital, p1x, p2x }
      US: null,
    },
    logs: [],
  };

  let activeMarket = 'TW'; // 當前檢討面板顯示的市場 ('TW' 或 'US')

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          data = Object.assign(data, parsed);
        }
      }
    } catch (e) {
      console.warn('[AuditSystem] Failed to load audit data:', e);
    }
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      console.error('[AuditSystem] Failed to save audit data:', e);
    }
  }

  /**
   * 切換檢討市場視角
   */
  function setMarket(market) {
    activeMarket = market;
    if (window.PerformanceTracker) {
      PerformanceTracker.setMarket(market);
    }
    render();
  }

  function getActiveMarket() {
    return activeMarket;
  }

  /**
   * 初始化或重設平行世界錨點 (基準點)
   */
  function setAnchor(market = activeMarket, customCapital = null) {
    const isTW = market === 'TW';
    const port = typeof calcPortfolioStats === 'function' ? calcPortfolioStats(market) : { totalMktVal: 1000000 };
    const capital = customCapital || (port?.totalMktVal > 0 ? port.totalMktVal : (isTW ? 1000000 : 30000));

    let p1x = 0;
    let p2x = 0;

    if (isTW) {
      p1x = state.tw.batch?.['0050.TW']?.price || 90.20;
      p2x = state.tw.batch?.['00631L.TW']?.price || 24.57;
    } else {
      p1x = state.us.batch?.['QQQM']?.price || 272.47;
      p2x = state.us.batch?.['QLD']?.price || 75.02;
    }

    data.anchors[market] = {
      timestamp: Date.now(),
      dateStr: new Date().toLocaleDateString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit' }),
      capital: Math.round(capital),
      p1x: parseFloat(p1x) || 1,
      p2x: parseFloat(p2x) || 1,
    };

    save();
    render();
    if (typeof showToast === 'function') {
      showToast(`${isTW ? '台股' : '美股'}平行世界起始基準已更新！`, 'success');
    }
  }

  /**
   * 記錄一筆操作點 (Trade Execution Checkpoint)
   */
  function logDecision(market, opts = {}) {
    const isTW = market === 'TW';
    const prefix = isTW ? 'tw' : 'us';
    const result = isTW ? state.tw.result : state.us.result;
    const port = typeof calcPortfolioStats === 'function' ? calcPortfolioStats(market) : null;
    const currentW2x = (port?.totalMktVal > 0 && port.w2xActual != null)
      ? port.w2xActual
      : (isTW ? state.settings.twCurrentW2x : state.settings.usCurrentW2x);

    const targetW2x = opts.targetW2x != null ? opts.targetW2x : (result?.w2x ?? 0);
    const action = opts.action || result?.signal || (currentW2x > targetW2x + 5 ? 'REDUCE' : (currentW2x < targetW2x - 10 ? 'ADD' : 'HOLD'));
    const portfolioVal = port?.totalMktVal > 0 ? port.totalMktVal : (isTW ? 1000000 : 30000);

    let p1x = 0;
    let p2x = 0;
    let p2xExtra = 0;

    if (isTW) {
      p1x = state.tw.batch?.['0050.TW']?.price || 90.20;
      p2x = state.tw.batch?.['00631L.TW']?.price || 24.57;
      p2xExtra = state.tw.batch?.['00685L.TW']?.price || 7.95;
    } else {
      p1x = state.us.batch?.['QQQM']?.price || 272.47;
      p2x = state.us.batch?.['QLD']?.price || 75.02;
    }

    // 若尚未設定錨點，自動以第一筆交易作為平行宇宙起點
    if (!data.anchors[market]) {
      setAnchor(market, portfolioVal);
    }

    // 計算調整金額規模 (Traded Amount)
    const deltaW = Math.abs(targetW2x - currentW2x);
    const tradedAmount = Math.round(portfolioVal * (deltaW / 100));

    const now = new Date();
    const dateStr = now.toLocaleDateString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit' }) +
      ' ' + now.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });

    let actionTitle = '';
    if (action === 'REDUCE') actionTitle = '避險減碼：賣正二換原型';
    else if (action === 'ADD') actionTitle = '抄底加碼：買進正二';
    else actionTitle = '持倉覆盤：維持現狀';

    const logEntry = {
      id: 'log_' + Date.now(),
      market,
      timestamp: Date.now(),
      dateStr,
      action,
      actionTitle,
      reason: result?.signalReason || opts.reason || (action === 'REDUCE' ? '跌破均線空頭防禦' : (action === 'ADD' ? '觸發恐慌加碼訊號' : '無交易靜音帶')),
      portfolioVal: Math.round(portfolioVal),
      actualW2x: parseFloat(currentW2x.toFixed(1)),
      targetW2x: parseFloat(targetW2x.toFixed(1)),
      tradedAmount: tradedAmount > 0 ? tradedAmount : Math.round(portfolioVal * 0.3),
      prices: {
        p1x: parseFloat(p1x.toFixed(2)),
        p2x: parseFloat(p2x.toFixed(2)),
        p2xExtra: p2xExtra > 0 ? parseFloat(p2xExtra.toFixed(2)) : null,
      },
      note: opts.note || '',
    };

    data.logs.unshift(logEntry); // 最新置頂
    save();
    render();

    if (typeof showToast === 'function') {
      showToast(`已成功記錄【${actionTitle}】操作點！`, 'success');
    }
  }

  /**
   * 刪除指定操作紀錄
   */
  function deleteLog(id) {
    if (!confirm('確定要刪除這筆決策紀錄嗎？')) return;
    data.logs = data.logs.filter(l => l.id !== id);
    save();
    render();
    if (typeof showToast === 'function') showToast('已刪除紀錄', 'info');
  }

  /**
   * 更新紀錄備註
   */
  function updateNote(id, note) {
    const item = data.logs.find(l => l.id === id);
    if (item) {
      item.note = note;
      save();
    }
  }

  function fmtCurrency(val, isTW, showSign = false) {
    const clean = Object.is(val, -0) || Math.abs(val) < 0.001 ? 0 : Math.round(val);
    const sign = clean < 0 ? '-' : (showSign && clean > 0 ? '+' : '');
    const absStr = Math.abs(clean).toLocaleString();
    return isTW ? `${sign}${absStr} 元` : `${sign}$ ${absStr}`;
  }

  /**
   * 計算平行宇宙三方表現 (Real vs Pure 1X vs Pure 2X)
   */
  function calcParallelUniverse(market) {
    const isTW = market === 'TW';
    const anchor = data.anchors[market];
    const port = typeof calcPortfolioStats === 'function' ? calcPortfolioStats(market) : null;

    let curP1x = isTW ? (state.tw.batch?.['0050.TW']?.price || 90.20) : (state.us.batch?.['QQQM']?.price || 272.47);
    let curP2x = isTW ? (state.tw.batch?.['00631L.TW']?.price || 24.57) : (state.us.batch?.['QLD']?.price || 75.02);

    if (!anchor) {
      const defaultCap = port?.totalMktVal > 0 ? port.totalMktVal : (isTW ? 1000000 : 30000);
      return {
        hasAnchor: false,
        anchorDate: '--',
        initialCapital: defaultCap,
        currency: isTW ? '元' : '$',
        real: { val: defaultCap, roi: 0, profit: 0 },
        pure1x: { val: defaultCap, roi: 0, profit: 0, diff: 0, diffRoi: 0 },
        pure2x: { val: defaultCap, roi: 0, profit: 0, diff: 0, diffRoi: 0 },
      };
    }

    const V0 = anchor.capital;
    const P1x0 = anchor.p1x;
    const P2x0 = anchor.p2x;

    // 1. 我的真實策略市值
    const V_real = port?.totalMktVal > 0 ? port.totalMktVal : V0;
    const profit_real = V_real - V0;
    const roi_real = V0 > 0 ? (profit_real / V0) * 100 : 0;

    // 2. 平行世界 A：純 100% 原型 (Buy & Hold)
    const V_1x = P1x0 > 0 ? V0 * (curP1x / P1x0) : V0;
    const profit_1x = V_1x - V0;
    const roi_1x = V0 > 0 ? (profit_1x / V0) * 100 : 0;
    const diff_1x = V_real - V_1x; // 正數代表策略贏過純原型
    const diffRoi_1x = roi_real - roi_1x;

    // 3. 平行世界 B：純 100% 正二 (Buy & Hold)
    const V_2x = P2x0 > 0 ? V0 * (curP2x / P2x0) : V0;
    const profit_2x = V_2x - V0;
    const roi_2x = V0 > 0 ? (profit_2x / V0) * 100 : 0;
    const diff_2x = V_real - V_2x; // 正數代表策略贏過純正二 (例如少虧或多賺)
    const diffRoi_2x = roi_real - roi_2x;

    const fixNum = n => (Object.is(n, -0) || Math.abs(n) < 0.0001 ? 0 : n);

    return {
      hasAnchor: true,
      anchorDate: anchor.dateStr,
      initialCapital: V0,
      currency: isTW ? '元' : '$',
      real: {
        val: Math.round(V_real),
        profit: fixNum(Math.round(profit_real)),
        roi: fixNum(parseFloat(roi_real.toFixed(1))),
      },
      pure1x: {
        val: Math.round(V_1x),
        profit: fixNum(Math.round(profit_1x)),
        roi: fixNum(parseFloat(roi_1x.toFixed(1))),
        diff: fixNum(Math.round(diff_1x)),
        diffRoi: fixNum(parseFloat(diffRoi_1x.toFixed(1))),
      },
      pure2x: {
        val: Math.round(V_2x),
        profit: fixNum(Math.round(profit_2x)),
        roi: fixNum(parseFloat(roi_2x.toFixed(1))),
        diff: fixNum(Math.round(diff_2x)),
        diffRoi: fixNum(parseFloat(diffRoi_2x.toFixed(1))),
      },
    };
  }

  /**
   * 針對單筆歷史操作點進行動態實時檢討 (Post-Mortem Review)
   */
  function evaluateLog(log) {
    const isTW = log.market === 'TW';
    const curP1x = isTW ? (state.tw.batch?.['0050.TW']?.price || 90.20) : (state.us.batch?.['QQQM']?.price || 272.47);
    const curP2x = isTW ? (state.tw.batch?.['00631L.TW']?.price || 24.57) : (state.us.batch?.['QLD']?.price || 75.02);

    const P1x0 = log.prices.p1x;
    const P2x0 = log.prices.p2x;

    const r1x = P1x0 > 0 ? ((curP1x - P1x0) / P1x0) * 100 : 0;
    const r2x = P2x0 > 0 ? ((curP2x - P2x0) / P2x0) * 100 : 0;

    const daysElapsed = Math.max(0, Math.round((Date.now() - log.timestamp) / (24 * 3600 * 1000)));

    let status = 'pending';
    let statusBadge = '⏳ 觀察中';
    let summary = '';
    let diffVal = 0;

    if (log.action === 'REDUCE') {
      // 避險減碼：賣正二換原型
      diffVal = Math.round(log.tradedAmount * ((r1x - r2x) / 100));

      if (r2x < -1.5) {
        status = 'hedge-win';
        statusBadge = '🛡️ 成功避險';
        summary = `正二自操作日起下跌 ${Math.abs(r2x).toFixed(1)}%！及早換回原型為您<strong>保全了約 ${fmtCurrency(Math.abs(diffVal), isTW)}</strong>，有效避開下行波動耗損！`;
      } else if (r2x > 1.5) {
        status = 'whipsaw';
        statusBadge = '⚠️ 假跌破磨損';
        summary = `市場後續假跌破反彈 +${r2x.toFixed(1)}%，因提前避險防禦少賺約 ${fmtCurrency(Math.abs(diffVal), isTW)}，但嚴格執行了風控紀律，避免了潛在黑天鵝風險。`;
      } else {
        status = 'pending';
        statusBadge = '⏳ 震盪觀察中';
        summary = `操作後累積 ${daysElapsed} 日，正二微幅變動 (${r2x >= 0 ? '+' : ''}${r2x.toFixed(1)}%)，目前處於震盪靜音緩衝區間。`;
      }
    } else if (log.action === 'ADD') {
      // 抄底加碼：買進正二
      diffVal = Math.round(log.tradedAmount * ((r2x - r1x) / 100));

      if (r2x > 1.5) {
        status = 'sniper-win';
        statusBadge = '🎯 抄底獲利';
        summary = `正二自加碼日起強勢反彈 +${r2x.toFixed(1)}%！相較純原型<strong>為您多賺超額收益約 ${fmtCurrency(Math.abs(diffVal), isTW)}</strong>！`;
      } else if (r2x < -1.5) {
        status = 'scale-in';
        statusBadge = '📉 左側分批中';
        summary = `正二加碼後回檔 ${Math.abs(r2x).toFixed(1)}%，目前處於左側分批布局階段，浮動回撤約 ${fmtCurrency(Math.abs(diffVal), isTW)}。`;
      } else {
        status = 'pending';
        statusBadge = '⏳ 觀察中';
        summary = `加碼後正二平盤震盪 (${r2x >= 0 ? '+' : ''}${r2x.toFixed(1)}%)，耐心靜待恐慌退潮動能釋放。`;
      }
    } else {
      status = 'pending';
      statusBadge = '✅ 維持現狀';
      summary = `處於智能靜音帶，零交易磨損。`;
    }

    return {
      status,
      statusBadge,
      summary,
      diffVal,
      r1x: parseFloat(r1x.toFixed(1)),
      r2x: parseFloat(r2x.toFixed(1)),
      daysElapsed,
    };
  }

  /**
   * 統計檢討匯總指標
   */
  function calcSummaryMetrics() {
    let totalLogs = data.logs.length;
    let hedgeWins = 0;
    let whipsaws = 0;
    let sniperWins = 0;
    let totalPreserved = 0;

    data.logs.forEach(log => {
      const evalRes = evaluateLog(log);
      if (evalRes.status === 'hedge-win') {
        hedgeWins++;
        totalPreserved += evalRes.diffVal;
      } else if (evalRes.status === 'whipsaw') {
        whipsaws++;
        totalPreserved += evalRes.diffVal; // 負值
      } else if (evalRes.status === 'sniper-win') {
        sniperWins++;
        totalPreserved += evalRes.diffVal;
      }
    });

    const hedgeDecisions = hedgeWins + whipsaws;
    const hedgeSuccessRate = hedgeDecisions > 0 ? (hedgeWins / hedgeDecisions) * 100 : 0;

    return {
      totalLogs,
      hedgeWins,
      whipsaws,
      sniperWins,
      hedgeSuccessRate: parseFloat(hedgeSuccessRate.toFixed(1)),
      totalPreserved: Math.round(totalPreserved),
    };
  }

  /**
   * 渲染檢討面板與平行世界
   */
  function render() {
    const isTW = activeMarket === 'TW';
    const u = calcParallelUniverse(activeMarket);
    const metrics = calcSummaryMetrics();
    const sym1x = isTW ? '0050' : 'QQQM';
    const sym2x = isTW ? '正二' : 'QLD';

    const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    const setHtml = (id, val) => { const el = document.getElementById(id); if (el) el.innerHTML = val; };

    // 1. 市場切換標籤樣式
    const btnTW = document.getElementById('btnAuditTabTW');
    const btnUS = document.getElementById('btnAuditTabUS');
    if (btnTW) btnTW.className = `audit-tab-btn ${isTW ? 'active' : ''}`;
    if (btnUS) btnUS.className = `audit-tab-btn ${!isTW ? 'active' : ''}`;

    setTxt('auditUniverseTitle', isTW ? '🌌 台股平行世界推演對決' : '🌌 美股平行世界推演對決');
    setTxt('auditAnchorDate', `基準起始日: ${u.anchorDate}`);
    setTxt('uni1xTitle', `純 100% ${sym1x}`);
    setTxt('uni2xTitle', `純 100% ${sym2x}死抱`);

    // 2. 平行宇宙卡片渲染
    const fmtRoiSign = (n) => {
      const val = Object.is(n, -0) || Math.abs(n) < 0.05 ? 0 : n;
      return `${val > 0 ? '+' : ''}${val.toFixed(1)}%`;
    };

    setTxt('uniRealVal', fmtCurrency(u.real.val, isTW));
    setTxt('uniRealRoi', `${fmtCurrency(u.real.profit, isTW, true)} (${fmtRoiSign(u.real.roi)})`);

    setTxt('uni1xVal', fmtCurrency(u.pure1x.val, isTW));
    setTxt('uni1xRoi', `${fmtCurrency(u.pure1x.profit, isTW, true)} (${fmtRoiSign(u.pure1x.roi)})`);
    const diff1xClass = u.pure1x.diff >= 0 ? 'alpha-pos' : 'alpha-neg';
    setHtml('uni1xDiff', `<span class="${diff1xClass}">策略領先 ${fmtCurrency(u.pure1x.diff, isTW, true)} (${fmtRoiSign(u.pure1x.diffRoi)})</span>`);

    setTxt('uni2xVal', fmtCurrency(u.pure2x.val, isTW));
    setTxt('uni2xRoi', `${fmtCurrency(u.pure2x.profit, isTW, true)} (${fmtRoiSign(u.pure2x.roi)})`);
    const diff2xClass = u.pure2x.diff >= 0 ? 'alpha-pos' : 'alpha-neg';
    setHtml('uni2xDiff', `<span class="${diff2xClass}">相較死抱${sym2x} ${u.pure2x.diff >= 0 ? '少虧/多賺' : '落後'} ${fmtCurrency(u.pure2x.diff, isTW, true)} (${fmtRoiSign(u.pure2x.diffRoi)})</span>`);

    // 3. 檢討統計摘要卡片
    setTxt('metricTotalLogs', metrics.totalLogs);
    setTxt('metricHedgeRate', metrics.totalLogs > 0 ? `${metrics.hedgeSuccessRate}%` : '--');
    const netPreservedEl = document.getElementById('metricNetPreserved');
    if (netPreservedEl) {
      const isPos = metrics.totalPreserved >= 0;
      netPreservedEl.className = `metric-num ${isPos ? 'text-pos' : 'text-neg'}`;
      netPreservedEl.textContent = fmtCurrency(metrics.totalPreserved, isTW, true);
    }

    // 4. 歷次操作紀錄列表
    const listEl = document.getElementById('auditLogList');
    if (listEl) {
      if (data.logs.length === 0) {
        listEl.innerHTML = `
          <div class="audit-empty-state">
            <span style="font-size:32px; display:block; margin-bottom:8px;">📝</span>
            <p>目前尚未記錄任何操作點。</p>
            <p style="font-size:12px; color:var(--muted); margin-top:4px;">
              當主畫面出現「買賣推薦」時，點擊<strong>【✍️ 記錄此操作點】</strong>，系統將自動啟動覆盤檢討！
            </p>
          </div>
        `;
      } else {
        listEl.innerHTML = data.logs.map(log => {
          const evalRes = evaluateLog(log);
          const isTWLog = log.market === 'TW';
          const curSym1x = isTWLog ? '0050' : 'QQQM';
          const curSym2x = isTWLog ? '00631L' : 'QLD';

          return `
            <div class="audit-card">
              <div class="audit-card-top">
                <div class="audit-card-title-wrap">
                  <span class="audit-market-tag ${log.market.toLowerCase()}">${log.market === 'TW' ? '🇹🇼 台股' : '🇺🇸 美股'}</span>
                  <span class="audit-action-title">${log.actionTitle}</span>
                </div>
                <span class="post-mortem-badge ${evalRes.status}">${evalRes.statusBadge}</span>
              </div>

              <div class="audit-time-row">
                <span>執行時間：${log.dateStr} (已過 ${evalRes.daysElapsed} 天)</span>
                <span>調節規模：約 ${fmtCurrency(log.tradedAmount, isTWLog)}</span>
              </div>

              <!-- Price snapshot at trade -->
              <div class="audit-price-snapshot">
                <span>當時價位: ${curSym1x} <strong>${log.prices.p1x}</strong> / ${curSym2x} <strong>${log.prices.p2x}</strong></span>
                <span>正二目標 ${log.targetW2x}% (現持 ${log.actualW2x}%)</span>
              </div>

              <!-- Real-time post-mortem evaluation -->
              <div class="audit-eval-box ${evalRes.status}">
                <div class="audit-eval-headline">🔍 實時檢討結果：</div>
                <div class="audit-eval-desc">${evalRes.summary}</div>
                <div class="audit-eval-rates">
                  <span>${curSym1x} 原型累積: ${evalRes.r1x >= 0 ? '+' : ''}${evalRes.r1x}%</span>
                  <span>${curSym2x} 正二累積: ${evalRes.r2x >= 0 ? '+' : ''}${evalRes.r2x}%</span>
                </div>
              </div>

              <!-- Notes & Actions -->
              <div class="audit-card-footer">
                <input type="text" class="audit-note-input" placeholder="輸入個人操作筆記或心得..." 
                       value="${log.note || ''}" onchange="AuditSystem.updateNote('${log.id}', this.value)">
                <button class="btn-del-log" onclick="AuditSystem.deleteLog('${log.id}')" title="刪除此紀錄">🗑️</button>
              </div>
            </div>
          `;
        }).join('');
      }
    }
  }

  function openAudit() {
    if (typeof closeSettings === 'function') closeSettings();
    if (typeof closeHelp === 'function') closeHelp();

    const overlay = document.getElementById('auditOverlay');
    const panel = document.getElementById('auditPanel');
    if (overlay) { overlay.classList.add('open'); overlay.setAttribute('aria-hidden', 'false'); }
    if (panel) panel.classList.add('open');

    document.getElementById('navDashboard')?.classList.remove('active');
    document.getElementById('navDashboard')?.removeAttribute('aria-current');
    document.getElementById('navPortfolio')?.classList.remove('active');
    document.getElementById('navPortfolio')?.removeAttribute('aria-current');
    document.getElementById('navSettings')?.classList.remove('active');
    document.getElementById('navSettings')?.removeAttribute('aria-current');
    document.getElementById('navHelp')?.classList.remove('active');
    document.getElementById('navHelp')?.removeAttribute('aria-current');
    document.getElementById('navAudit')?.classList.add('active');
    document.getElementById('navAudit')?.setAttribute('aria-current', 'page');

    render();
  }

  function closeAudit() {
    const overlay = document.getElementById('auditOverlay');
    const panel = document.getElementById('auditPanel');
    if (overlay) { overlay.classList.remove('open'); overlay.setAttribute('aria-hidden', 'true'); }
    if (panel) panel.classList.remove('open');

    document.getElementById('navAudit')?.classList.remove('active');
    document.getElementById('navAudit')?.removeAttribute('aria-current');
    if (typeof window.restorePrimaryNav === 'function') {
      window.restorePrimaryNav();
    } else {
      document.getElementById('navDashboard')?.classList.add('active');
      document.getElementById('navDashboard')?.setAttribute('aria-current', 'page');
    }
  }

  return {
    init: () => {
      load();
      render();
    },
    logDecision,
    deleteLog,
    updateNote,
    setAnchor,
    setMarket,
    getActiveMarket,
    calcParallelUniverse,
    render,
    openAudit,
    closeAudit,
  };
})();

// 自動掛載全域
window.AuditSystem = AuditSystem;
