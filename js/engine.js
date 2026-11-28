/**
 * js/engine.js — 機構級四維動態槓桿配置系統 V4.0
 * 數學模型核心引擎 (Pure calculation engine)
 *
 * 標的：
 *   台股：0050 原型 / 00631L 正二
 *   美股：QQQM 原型 / QLD    正二
 *
 * 四大正交模組：
 *   模組一：微結構趨勢與斜率濾網 (KAMA200 + 5日斜率判定市場象限)
 *   模組二：波動率結構與恐慌退潮偵測 (DD + V_ratio + 狙擊鎖定與買點)
 *   模組三：總經利率與隱含融資成本修正 (Carry Multiplier: 0.85 / 1.00 / 1.08)
 *   模組四：波動率目標化與非對稱緩衝帶 (Vol-Targeting + [-5%, +10%] 靜音帶)
 *   跨市場：雙引擎資金調度機制 (Cross-Market Alpha via Z-Score)
 */

'use strict';

const LeverageEngine = (() => {

  // ─────────────────────────────────────────────
  // 數學與統計輔助函式
  // ─────────────────────────────────────────────

  function clamp(val, min, max) {
    return Math.min(Math.max(val, min), max);
  }

  function stddev(arr) {
    if (!arr || arr.length < 2) return 0;
    const n = arr.length;
    const mean = arr.reduce((s, v) => s + v, 0) / n;
    const variance = arr.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / n;
    return Math.sqrt(variance);
  }

  function logReturns(prices) {
    const rets = [];
    for (let i = 1; i < prices.length; i++) {
      const pPrev = prices[i - 1].c;
      const pCurr = prices[i].c;
      if (pPrev > 0 && pCurr > 0) {
        rets.push(Math.log(pCurr / pPrev));
      } else {
        rets.push(0);
      }
    }
    return rets;
  }

  /** 年化實現波動率 σ_n = StdDev(ln(P_i / P_{i-1}))_n * sqrt(252) */
  function calcRealizedVol(prices, n) {
    if (!prices || prices.length <= n) return null;
    const rets = logReturns(prices.slice(prices.length - n - 1));
    if (rets.length < n) return null;
    return stddev(rets) * Math.sqrt(252);
  }

  function calcSMA(prices, window) {
    if (!prices || prices.length < window) return null;
    const slice = prices.slice(prices.length - window);
    const sum = slice.reduce((s, p) => s + p.c, 0);
    return sum / window;
  }

  function toNum(v) {
    if (v == null) return null;
    return typeof v === 'number' ? v : (v.c ?? null);
  }

  // ─────────────────────────────────────────────
  // 模組一：考夫曼自適應均線 (KAMA200)
  // ─────────────────────────────────────────────

  function calcKAMA(prices, period = 200, fastPeriod = 2, slowPeriod = 30) {
    const n = prices.length;
    const kama = new Array(n).fill(NaN);
    const warnings = [];

    if (n < 21) {
      warnings.push('資料少於 21 筆，無法計算 KAMA 效率係數 ER。');
      return { values: kama, warnings };
    }

    const fastSC = 2 / (fastPeriod + 1);
    const slowSC = 2 / (slowPeriod + 1);

    // 起始 KAMA 錨定在前 20 根的 SMA
    let seedSum = 0;
    for (let i = 0; i < 20; i++) seedSum += prices[i].c;
    kama[19] = seedSum / 20;

    for (let t = 20; t < n; t++) {
      const change = Math.abs(prices[t].c - prices[t - 20].c);
      let vol = 0;
      for (let j = 0; j < 20; j++) {
        vol += Math.abs(prices[t - j].c - prices[t - j - 1].c);
      }
      const er = vol > 0 ? change / vol : 0;
      const sc = Math.pow(er * (fastSC - slowSC) + slowSC, 2);
      kama[t] = kama[t - 1] + sc * (prices[t].c - kama[t - 1]);
    }

    return { values: kama, warnings };
  }

  function getTrendQuadrant(currentPrice, currentKama, kama5BarsAgo) {
    const slope = currentKama - kama5BarsAgo;
    if (currentPrice > currentKama && slope > 0) {
      return {
        quadrant: '強多頭順風區',
        quadrantKey: 'BULL',
        quadrantClass: 'bull',
        quadrantIcon: '🚀',
        lTrend: 1.40,
        slope,
      };
    }
    if (currentPrice <= currentKama && slope > 0) {
      return {
        quadrant: '高檔轉折震盪區',
        quadrantKey: 'HIGH_REV',
        quadrantClass: 'neutral',
        quadrantIcon: '⚠️',
        lTrend: 1.00,
        slope,
      };
    }
    if (currentPrice <= currentKama && slope <= 0) {
      return {
        quadrant: '空頭主跌防禦區',
        quadrantKey: 'BEAR',
        quadrantClass: 'bear',
        quadrantIcon: '🛡️',
        lTrend: 0.85,
        slope,
      };
    }
    // currentPrice > currentKama && slope <= 0: 多頭均線走平轉折，保護性退回原型
    return {
      quadrant: '高檔轉折震盪區',
      quadrantKey: 'HIGH_REV',
      quadrantClass: 'neutral',
      quadrantIcon: '⚠️',
      lTrend: 1.00,
      slope,
    };
  }

  // ─────────────────────────────────────────────
  // 模組二：波動率結構與狙擊偵測 (Sniper)
  // ─────────────────────────────────────────────

  function calcDrawdown(prices) {
    let peak = -Infinity;
    for (const p of prices) {
      if (p.c > peak) peak = p.c;
    }
    const current = prices[prices.length - 1].c;
    const dd = peak > 0 ? (current - peak) / peak : 0;
    return { drawdown: dd, peakPrice: peak, drawdownPct: dd * 100 };
  }

  function getSniperState(opts) {
    const { market, drawdown, vRatio, vRatioPrev, vRatioHistory } = opts;
    let sniperLocked = false;
    let sniperShot = 0; // 0 = none, 1 = shot1 (1.55), 2 = shot2 (1.85)

    // 1. 恐慌擴散期鎖死狀態
    if (market === 'US') {
      if (vRatio > 1.05 && vRatio >= vRatioPrev) {
        sniperLocked = true;
      }
    } else {
      if (vRatio > 1.80 && vRatio >= vRatioPrev) {
        sniperLocked = true;
      }
    }

    // 檢查連續 2 日下降 (恐慌退潮確認)
    let vRatioDeclined2Days = false;
    if (vRatioHistory && vRatioHistory.length >= 3) {
      const v0 = vRatioHistory[vRatioHistory.length - 1];
      const v1 = vRatioHistory[vRatioHistory.length - 2];
      const v2 = vRatioHistory[vRatioHistory.length - 3];
      if (v0 < v1 && v1 < v2) {
        vRatioDeclined2Days = true;
      }
    } else {
      vRatioDeclined2Days = vRatio < vRatioPrev;
    }

    // 2. 第二槍 (極端恐慌區重擊)
    const shot2Threshold = market === 'US' ? -0.28 : -0.25;
    const shot2VThresh = market === 'US' ? 1.00 : 1.30;
    if (drawdown <= shot2Threshold && vRatio < shot2VThresh) {
      sniperShot = 2;
    }
    // 3. 第一槍 (中度深水區加碼)
    else {
      const shot1Threshold = market === 'US' ? -0.18 : -0.15;
      if (drawdown <= shot1Threshold && vRatioDeclined2Days) {
        sniperShot = 1;
      }
    }

    return { sniperLocked, sniperShot };
  }

  // ─────────────────────────────────────────────
  // 模組三：總經利率融資成本修正 (Carry)
  // ─────────────────────────────────────────────

  function getCarryMultiplier(rfRate, market) {
    let rf = rfRate;
    if (rf == null || isNaN(rf) || rf <= 0) {
      rf = market === 'TW' ? 1.5 : 4.15;
    }
    if (rf > 4.5) return { carryMultiplier: 0.85, rfUsed: rf };
    if (rf >= 2.5) return { carryMultiplier: 1.00, rfUsed: rf };
    return { carryMultiplier: 1.08, rfUsed: rf };
  }

  // ─────────────────────────────────────────────
  // 模組四：波動率目標化 (Vol-Targeting)
  // ─────────────────────────────────────────────

  function getVolTarget(sigma20, market) {
    const sigmaTarget = market === 'US' ? 0.20 : 0.16;
    if (sigma20 == null || sigma20 <= 0) return 1.00;
    const raw = sigmaTarget / sigma20;
    return clamp(raw, 0.70, 1.25);
  }

  // ─────────────────────────────────────────────
  // 法人動態現金防禦模型 (Target Cash Allocation)
  // ─────────────────────────────────────────────

  function calcTargetCash(opts) {
    const { quadrantClass, drawdownPct, vRatio, vixVal, sniperState, earlyPeakWarning } = opts;
    const absDD = Math.abs(drawdownPct || 0);

    // 1. 若狙擊手開火：立即將防禦現金轉化為抄底火力
    if (sniperState === 'shot2') {
      return {
        cashTarget: 5,
        cashLevel: 'min',
        cashReason: '狙擊第二槍重擊：現金全數投入抄底 (保留5%)',
      };
    }
    if (sniperState === 'shot1') {
      return {
        cashTarget: 15,
        cashLevel: 'low',
        cashReason: '狙擊第一槍加碼：釋放大部分現金布局 (保留15%)',
      };
    }

    // 2. 高檔過熱極值：強制提高現金比例鎖定獲利 (Profit Take)
    if (earlyPeakWarning?.level === 'climax') {
      const biasSign = earlyPeakWarning.bias200 >= 0 ? '+' : '';
      return {
        cashTarget: 30,
        cashLevel: 'high',
        cashReason: `高檔正乖離過熱 (${biasSign}${earlyPeakWarning.bias200}%)：鎖定利潤，拉高現金至 30%`,
      };
    }

    // 3. 高點初跌 / 背離警戒
    if (earlyPeakWarning?.level === 'warning' && absDD < 10) {
      const warnReason = (earlyPeakWarning.divergence && earlyPeakWarning.pullback20 > -2.5)
        ? '高檔波動背離警戒：預先保留 25% 現金防禦'
        : `高點初跌警報 (${earlyPeakWarning.pullback20}%)：預先保留 25% 現金防禦`;
      return {
        cashTarget: 25,
        cashLevel: 'high',
        cashReason: warnReason,
      };
    }

    // 4. 恐慌鎖死狀態
    if (sniperState === 'locked') {
      if (absDD >= 15 || (vixVal && vixVal >= 32)) {
        return {
          cashTarget: 50,
          cashLevel: 'critical',
          cashReason: '恐慌全面擴散且深度回檔：高現金防禦 (50%)',
        };
      }
      return {
        cashTarget: 35,
        cashLevel: 'high',
        cashReason: '波動率飆升鎖死：拉高現金至 35% 避險',
      };
    }

    // 5. 空頭格局或深度回落
    if (quadrantClass === 'bear') {
      if (absDD >= 12) {
        return {
          cashTarget: 45,
          cashLevel: 'critical',
          cashReason: '空頭格局且深度回落：防禦為上，保留 45% 現金',
        };
      }
      return {
        cashTarget: 30,
        cashLevel: 'high',
        cashReason: '均線走空偏弱：建議保留 30% 現金防守',
      };
    }

    // 6. 震盪整理或短線回檔
    if (quadrantClass === 'neutral' || absDD >= 7 || (vixVal && vixVal >= 22)) {
      return {
        cashTarget: 20,
        cashLevel: 'medium',
        cashReason: '震盪整理或短線拉回：維持 20% 現金彈性',
      };
    }

    // 7. 健康多頭常態
    return {
      cashTarget: 10,
      cashLevel: 'low',
      cashReason: '趨勢健康多頭：維持 10% 基本流動現金即可',
    };
  }

  // ─────────────────────────────────────────────
  // 模組五：高點回落早期偵測與過熱雷達 (Early Peak Warning & Climax Detector)
  // ─────────────────────────────────────────────

  function detectEarlyPeakWarning(opts) {
    const {
      market = 'TW',
      prices,          // array of { t, c }
      currentPrice,
      sma200,
      kamaVal,
      vix,
      vixHistory = [],
      vRatio,
      drawdownPct = 0,
    } = opts;

    if (!prices || prices.length < 20) {
      return {
        level: 'normal',
        score: 0,
        pullback20: 0,
        peak20: currentPrice,
        bias200: 0,
        divergence: false,
        warnings: [],
        message: '高點監測正常',
        climaxCap: null,
        sma5: null,
        sma20: null,
      };
    }

    const n = prices.length;
    const warnings = [];
    let score = 0;

    // 1. 近 20 日滾動高點與初跌幅 (Rolling 20-day Peak & Pullback)
    const window20 = prices.slice(Math.max(0, n - 20));
    let peak20 = -Infinity;
    for (const p of window20) {
      if (p.c > peak20) peak20 = p.c;
    }
    const pullback20 = peak20 > 0 ? ((currentPrice - peak20) / peak20) * 100 : 0;

    // 短天期均線 (SMA5 & SMA20)
    const sma5 = calcSMA(prices, 5);
    const sma20 = calcSMA(prices, 20);
    const bias200 = sma200 > 0 ? ((currentPrice - sma200) / sma200) * 100 : 0;
    const kamaBias = kamaVal > 0 ? ((currentPrice - kamaVal) / kamaVal) * 100 : 0;

    // 若整體已陷入 >= 12% 波段深水區，交由風控與狙擊模組接管，不觸發高檔預警避免衝突
    if (drawdownPct != null && drawdownPct <= -12) {
      return {
        level: 'normal',
        score: 0,
        pullback20: parseFloat(pullback20.toFixed(2)),
        peak20: parseFloat(peak20.toFixed(2)),
        bias200: parseFloat(bias200.toFixed(1)),
        divergence: false,
        warnings: [],
        message: '波段深水區（由狙擊與風控模組主導）',
        climaxCap: null,
        sma5: sma5 ? parseFloat(sma5.toFixed(2)) : null,
        sma20: sma20 ? parseFloat(sma20.toFixed(2)) : null,
      };
    }

    // 2. 正乖離率過熱偵測 (Bias Climax)
    let climaxCap = null;

    if (bias200 >= 25 || kamaBias >= 20) {
      score += 45;
      climaxCap = 50; // 強迫正二上限降至 50%，高檔主動落袋
      warnings.push(`正乖離極度過熱 (+${bias200.toFixed(1)}%)，觸發高檔強制停利上限 (正二降至 50%)`);
    } else if (bias200 >= 20 || kamaBias >= 15) {
      score += 25;
      climaxCap = 65; // 限制正二最高 65%
      warnings.push(`正乖離偏高 (+${bias200.toFixed(1)}%)，短線噴出過熱警戒`);
    }

    // 3. 高點初跌與破線偵測 (Early Pullback & Breakdown)
    if (pullback20 <= -4.5) {
      score += 40;
      warnings.push(`自 20 日高點急挫 ${pullback20.toFixed(1)}%，觸發顯著初跌回檔警報`);
    } else if (pullback20 <= -2.5) {
      score += 20;
      warnings.push(`自近期高點回落 ${pullback20.toFixed(1)}%，進入初跌警戒區`);
    }

    if (sma5 && sma20 && sma5 < sma20 && currentPrice < sma20) {
      score += 15;
      warnings.push('短天期均線死亡交叉且跌破月線 (5MA < 20MA)');
    }

    // 4. 波動率高檔隱性背離 (Volatility Divergence)
    const nearHigh = Math.abs(pullback20) < 1.5;
    let divergence = false;
    if (nearHigh) {
      if (vixHistory && vixHistory.length >= 5) {
        const vix5Ago = toNum(vixHistory[vixHistory.length - 5]);
        const curVix = vix != null ? vix : toNum(vixHistory[vixHistory.length - 1]);
        if (vix5Ago > 0 && curVix != null && (curVix - vix5Ago) / vix5Ago >= 0.15) {
          divergence = true;
          score += 30;
          warnings.push('高檔隱性背離：指數貼近高點，但 VIX 5日內急升 15%+ (聰明錢買 Put 避險)');
        }
      }
      const vRatioDivThresh = market === 'US' ? 1.02 : 1.35;
      if (vRatio && vRatio >= vRatioDivThresh) {
        divergence = true;
        score += 25;
        warnings.push(market === 'US'
          ? '高檔隱性背離：價格位處高檔，但恐慌期限比轉倒掛 (VIX/3M ≥ 1.02)'
          : '高檔隱性背離：價格位處高檔，但短天期波動率異常放大 (波動比值 ≥ 1.35)');
      }
    }

    // 5. 評定高點風險等級
    let level = 'normal';
    let message = '短線結構健康，無高檔回落異常';

    if (score >= 60 || (climaxCap != null && climaxCap <= 50)) {
      level = 'climax';
      message = warnings[0] || '高檔過熱極值，強烈建議分批停利';
    } else if (score >= 35 || pullback20 <= -3.5) {
      level = 'warning';
      message = warnings[0] || '短線高點回落警戒，提防擴大下殺';
    } else if (score >= 20 || pullback20 <= -2.0) {
      level = 'caution';
      message = warnings[0] || '短線微幅回檔，注意高檔震盪';
    }

    return {
      level,
      score: Math.min(100, score),
      pullback20: parseFloat(pullback20.toFixed(2)),
      peak20: parseFloat(peak20.toFixed(2)),
      bias200: parseFloat(bias200.toFixed(1)),
      divergence,
      warnings,
      message,
      climaxCap,
      sma5: sma5 ? parseFloat(sma5.toFixed(2)) : null,
      sma20: sma20 ? parseFloat(sma20.toFixed(2)) : null,
    };
  }

  // ─────────────────────────────────────────────
  // 最終槓桿 L* 與非對稱緩衝帶
  // ─────────────────────────────────────────────

  function computeFinal(opts) {
    const {
      lTrend, wVol, carryMultiplier,
      sniperLocked, sniperShot,
      currentW2x, // 0 ~ 85 (%)
      earlyPeakWarning,
    } = opts;

    let lStar;
    let overrideReason = '';

    if (sniperShot === 2) {
      lStar = 1.85;
      overrideReason = '極端恐慌區，黃金狙擊第二槍重擊 (L*=1.85)';
    } else if (sniperShot === 1) {
      lStar = 1.55;
      overrideReason = '中度深水區，黃金狙擊第一槍加碼 (L*=1.55)';
    } else {
      const rawL = lTrend * wVol * carryMultiplier;
      lStar = clamp(rawL, 1.00, 1.85);
    }

    // 正二目標權重 W2x* = (L* - 1.00) * 100% (範圍 0% ~ 85%)
    let w2xTarget = clamp((lStar - 1.00) * 100, 0, 85);

    // ── 高檔過熱停利上限 (Climax Cap) ──
    if (sniperShot === 0 && earlyPeakWarning?.climaxCap != null && w2xTarget > earlyPeakWarning.climaxCap) {
      w2xTarget = earlyPeakWarning.climaxCap;
      lStar = clamp(1.00 + w2xTarget / 100, 1.00, 1.85);
      overrideReason = `觸發高檔過熱停利，強迫限制正二上限至 ${earlyPeakWarning.climaxCap}% (保護獲利)`;
    }

    // ── 高點初跌警戒限制加碼 ──
    if (sniperShot === 0 && earlyPeakWarning?.level === 'warning' && w2xTarget > currentW2x) {
      w2xTarget = clamp(currentW2x, 0, 85);
      lStar = clamp(1.00 + w2xTarget / 100, 1.00, 1.85);
      overrideReason = `高點初跌/背離警戒 (${earlyPeakWarning.pullback20}%)，暫停追高加碼`;
    }

    // 若恐慌擴散鎖死中，嚴禁主動加碼正二
    if (sniperLocked && w2xTarget > currentW2x) {
      w2xTarget = clamp(currentW2x, 0, 85);
      lStar = clamp(1.00 + w2xTarget / 100, 1.00, 1.85);
      overrideReason = '恐慌仍在飆升擴散，強制鎖死正二加碼';
    }

    // 非對稱緩衝帶 ΔW = W2x* - W_current
    const deltaW = w2xTarget - currentW2x;
    let signal = 'HOLD';
    let signalReason = '處於無交易靜音區間，維持現有部位';

    if (deltaW <= -5) {
      signal = 'REDUCE';
      signalReason = overrideReason || '權重偏離觸發避險減碼 (正二轉回原型)';
    } else if (deltaW >= 10 && !sniperLocked) {
      signal = 'ADD';
      signalReason = overrideReason || '權重偏離且波動收斂，觸發抄底加碼 (原型轉正二)';
    } else if (overrideReason) {
      signalReason = overrideReason;
    }

    return {
      lStar: parseFloat(lStar.toFixed(2)),
      w2xTarget: parseFloat(w2xTarget.toFixed(1)),
      deltaW: parseFloat(deltaW.toFixed(1)),
      signal,
      signalReason,
    };
  }

  // ─────────────────────────────────────────────
  // 主入口：computeSignals
  // ─────────────────────────────────────────────

  function computeSignals(params) {
    const {
      market,
      prices: rawPrices,
      prices2x: rawPrices2x,
      vixHistory = [],
      vix3mHistory = [],
      vix,
      vix3m,
      rfRate,
      currentW2x = 0,
    } = params;

    const warnings = [];

    if (!rawPrices || rawPrices.length === 0) {
      return buildDefaultResult(market, '無歷史價格數據');
    }

    // 格式標準化：[{ t, c }]
    const prices = rawPrices.map((p, idx) => {
      if (typeof p === 'number') return { t: idx, c: p };
      return { t: p.t || idx, c: p.c ?? p.close ?? 0 };
    }).filter(p => p.c > 0);

    const n = prices.length;
    const currentPrice = prices[n - 1].c;

    // 模組一：KAMA200
    const { values: kamaValues, warnings: kamaWarnings } = calcKAMA(prices, 200);
    warnings.push(...kamaWarnings);
    const currentKama = kamaValues[n - 1];
    const kama5BarsAgo = n >= 6 ? kamaValues[n - 6] : currentKama;

    let trendData;
    if (!isNaN(currentKama) && !isNaN(kama5BarsAgo)) {
      trendData = getTrendQuadrant(currentPrice, currentKama, kama5BarsAgo);
    } else {
      trendData = {
        quadrant: '高檔轉折震盪區',
        quadrantKey: 'HIGH_REV',
        quadrantClass: 'neutral',
        quadrantIcon: '⚠️',
        lTrend: 1.00,
        slope: 0,
      };
      warnings.push('KAMA 資料不足 200 天，趨勢槓桿預設為 1.00');
    }

    // 模組二：波段回檔 & 實現波動率
    const { drawdown, peakPrice, drawdownPct } = calcDrawdown(prices);
    const sigma10 = calcRealizedVol(prices, 10);
    const sigma20 = calcRealizedVol(prices, 20);
    const sigma60 = calcRealizedVol(prices, 60);

    // 計算 V_ratio
    let vRatio = 1.0;
    let vRatioPrev = 1.0;
    const vRatioHist = [];

    if (market === 'TW') {
      // 台股：短長實現波動率比值 σ_10 / σ_60
      if (sigma10 != null && sigma60 != null && sigma60 > 0) {
        vRatio = sigma10 / sigma60;
      }
      // 回溯過去幾天的 σ_10 / σ_60 來判斷是否連續 2 天下降
      for (let offset = 4; offset >= 0; offset--) {
        const subPrices = prices.slice(0, prices.length - offset);
        const s10 = calcRealizedVol(subPrices, 10);
        const s60 = calcRealizedVol(subPrices, 60);
        if (s10 != null && s60 != null && s60 > 0) {
          vRatioHist.push(s10 / s60);
        }
      }
      if (vRatioHist.length >= 2) {
        vRatioPrev = vRatioHist[vRatioHist.length - 2];
      } else {
        vRatioPrev = vRatio;
      }
    } else {
      // 美股：VIX / VIX3M 期限結構比值
      if (vixHistory && vix3mHistory && vixHistory.length > 0 && vix3mHistory.length > 0) {
        const minLen = Math.min(vixHistory.length, vix3mHistory.length);
        for (let i = Math.max(0, minLen - 5); i < minLen; i++) {
          const vx = typeof vixHistory[i] === 'number' ? vixHistory[i] : (vixHistory[i].c ?? 20);
          const vm = typeof vix3mHistory[i] === 'number' ? vix3mHistory[i] : (vix3mHistory[i].c ?? 22);
          vRatioHist.push(vm > 0 ? vx / vm : 1.0);
        }
        if (vRatioHist.length > 0) {
          vRatio = vRatioHist[vRatioHist.length - 1];
          vRatioPrev = vRatioHist.length >= 2 ? vRatioHist[vRatioHist.length - 2] : vRatio;
        }
      } else if (vix != null) {
        const vm = vix3m != null ? vix3m : vix * 1.05;
        vRatio = vm > 0 ? vix / vm : 1.0;
        vRatioPrev = vRatio;
        vRatioHist.push(vRatioPrev, vRatio);
      }
    }

    const { sniperLocked, sniperShot } = getSniperState({
      market,
      drawdown,
      vRatio,
      vRatioPrev,
      vRatioHistory: vRatioHist,
    });

    // 模組三：利率乘數
    const { carryMultiplier, rfUsed } = getCarryMultiplier(rfRate, market);

    // 模組四：波動率縮放係數
    const wVol = getVolTarget(sigma20, market);

    // currentW2x 可能傳入 0.30 (小數) 或 30 (百分比)
    const currentW2xPct = currentW2x > 1 ? currentW2x : currentW2x * 100;

    // 跨市場 Z-Score vs SMA200
    let zScore = 0;
    const sma200 = calcSMA(prices, Math.min(200, n));
    if (n >= 60 && sma200 != null) {
      const windowN = Math.min(200, n);
      const deviations = [];
      for (let i = n - windowN; i < n; i++) {
        const sub = prices.slice(0, i + 1);
        const subSma = calcSMA(sub, Math.min(windowN, sub.length));
        if (subSma != null) deviations.push(prices[i].c - subSma);
      }
      const devStd = stddev(deviations);
      if (devStd > 0) {
        zScore = (currentPrice - sma200) / devStd;
      }
    }

    const sma200Val = sma200 != null ? parseFloat(sma200.toFixed(2)) : null;
    const sma200Bias = sma200 != null ? parseFloat(((currentPrice - sma200) / sma200 * 100).toFixed(1)) : null;
    const kamaVal = !isNaN(currentKama) ? parseFloat(currentKama.toFixed(2)) : null;
    const kamaBias = (!isNaN(currentKama) && currentKama > 0) ? parseFloat(((currentPrice - currentKama) / currentKama * 100).toFixed(1)) : null;

    let sniperStateStr = 'standby';
    if (sniperShot === 2) sniperStateStr = 'shot2';
    else if (sniperShot === 1) sniperStateStr = 'shot1';
    else if (sniperLocked) sniperStateStr = 'locked';

    const latestVix = (vix != null)
      ? vix
      : (vixHistory && vixHistory.length > 0 ? toNum(vixHistory[vixHistory.length - 1]) : null);

    // 模組五：高點回落早期偵測與過熱雷達
    const earlyPeakWarning = detectEarlyPeakWarning({
      market,
      prices,
      currentPrice,
      sma200,
      kamaVal: !isNaN(currentKama) ? currentKama : null,
      vix: latestVix,
      vixHistory,
      vRatio,
      drawdownPct,
    });

    // 最終槓桿與緩衝帶 (納入高檔過熱停利與初跌限制加碼)
    const finalCalc = computeFinal({
      lTrend: trendData.lTrend,
      wVol,
      carryMultiplier,
      sniperLocked,
      sniperShot,
      currentW2x: currentW2xPct,
      earlyPeakWarning,
    });

    const cashData = calcTargetCash({
      quadrantClass: trendData.quadrantClass,
      drawdownPct,
      vRatio,
      vixVal: latestVix,
      sniperState: sniperStateStr,
      earlyPeakWarning,
    });

    return {
      market,
      computedAt: Date.now(),
      price: currentPrice,
      kama: kamaVal,
      slope: parseFloat(trendData.slope.toFixed(2)),
      sma200: sma200Val,
      sma200Bias,
      kamaBias,
      quadrant: trendData.quadrant,
      quadrantClass: trendData.quadrantClass,
      quadrantIcon: trendData.quadrantIcon,
      lstar: finalCalc.lStar,
      lStar: finalCalc.lStar,
      w2x: finalCalc.w2xTarget,
      w2xTarget: finalCalc.w2xTarget,
      currentW2x: currentW2xPct,
      deltaW: finalCalc.deltaW,
      signal: finalCalc.signal,
      signalReason: finalCalc.signalReason,
      cashTarget: cashData.cashTarget,
      cashLevel: cashData.cashLevel,
      cashReason: cashData.cashReason,
      earlyPeakWarning,
      zScore: parseFloat(zScore.toFixed(2)),
      drawdownPct: parseFloat(drawdownPct.toFixed(1)),
      modules: {
        trend: parseFloat(trendData.lTrend.toFixed(2)),
        volScale: parseFloat(wVol.toFixed(2)),
        rateMultiplier: parseFloat(carryMultiplier.toFixed(2)),
        drawdown: parseFloat(drawdownPct.toFixed(1)),
        vRatio: parseFloat(vRatio.toFixed(2)),
        vix3mRatio: parseFloat(vRatio.toFixed(2)),
        sniperState: sniperStateStr,
        cashTarget: cashData.cashTarget,
        cashLevel: cashData.cashLevel,
        cashReason: cashData.cashReason,
        kama: kamaVal,
        kamaSlope: parseFloat(trendData.slope.toFixed(2)),
        kamaBias,
        sma200: sma200Val,
        sma200Bias,
        peakWarningLevel: earlyPeakWarning.level,
        peakWarningScore: earlyPeakWarning.score,
        peakPullback20: earlyPeakWarning.pullback20,
        peakPeak20: earlyPeakWarning.peak20,
        peakBias200: earlyPeakWarning.bias200,
        peakDivergence: earlyPeakWarning.divergence,
        peakMessage: earlyPeakWarning.message,
        climaxCap: earlyPeakWarning.climaxCap,
        sma5: earlyPeakWarning.sma5,
        sma20: earlyPeakWarning.sma20,
      },
      sigma10: sigma10 ? parseFloat((sigma10 * 100).toFixed(1)) : null,
      sigma20: sigma20 ? parseFloat((sigma20 * 100).toFixed(1)) : null,
      sigma60: sigma60 ? parseFloat((sigma60 * 100).toFixed(1)) : null,
      rfRate: rfUsed,
      warnings,
    };
  }

  function crossMarketCheck(twResult, usResult) {
    const zTW = twResult?.zScore ?? null;
    const zUS = usResult?.zScore ?? null;
    const usSniper = usResult?.modules?.sniperState ?? 'standby';

    const messages = [];

    // 核心規則：美股超賣 Z < -2.0 且觸發狙擊買點，台股 Z > +0.5 高檔順風區
    if (zUS != null && zUS < -2.0 && usSniper !== 'locked' && usSniper !== 'standby' && zTW != null && zTW > 0.5) {
      messages.push({
        type: 'alpha',
        title: '跨市場黃金資金調度觸發！',
        content: `美股 QQQM 處於極度超賣區 (Z = ${zUS.toFixed(1)}) 且觸發黃金狙擊加碼，台股 0050 則處於高檔順風區 (Z = +${zTW.toFixed(1)})。建議優先將當月新增定期定額現金流或 0050 獲利再平衡資金，集中挹注到 QLD (美股正二) 部位！`,
      });
    }

    return {
      triggered: messages.length > 0,
      messages,
      zTW,
      zUS,
    };
  }

  function buildDefaultResult(market, reason) {
    return {
      market,
      computedAt: Date.now(),
      lstar: 1.00,
      lStar: 1.00,
      w2x: 0,
      w2xTarget: 0,
      currentW2x: 0,
      deltaW: 0,
      signal: 'HOLD',
      signalReason: reason || '資料讀取中...',
      cashTarget: 20,
      cashLevel: 'medium',
      cashReason: '預設保留 20% 現金防禦',
      earlyPeakWarning: { level: 'normal', score: 0, pullback20: 0, peak20: 0, bias200: 0, divergence: false, warnings: [], message: '初始化中', climaxCap: null, sma5: null, sma20: null },
      quadrant: '高檔轉折震盪區',
      quadrantClass: 'neutral',
      quadrantIcon: '⚠️',
      zScore: 0,
      drawdownPct: 0,
      sma200: null,
      sma200Bias: null,
      kama: null,
      kamaBias: null,
      modules: {
        trend: 1.0,
        volScale: 1.0,
        rateMultiplier: 1.0,
        drawdown: 0,
        vRatio: 1.0,
        vix3mRatio: 1.0,
        sniperState: 'standby',
        cashTarget: 20,
        cashLevel: 'medium',
        cashReason: '預設保留 20% 現金防禦',
        kama: null,
        kamaSlope: 0,
        kamaBias: null,
        sma200: null,
        sma200Bias: null,
        peakWarningLevel: 'normal',
        peakWarningScore: 0,
        peakPullback20: 0,
        peakPeak20: 0,
        peakBias200: 0,
        peakDivergence: false,
        peakMessage: '初始化中',
        climaxCap: null,
        sma5: null,
        sma20: null,
      },
    };
  }

  return {
    computeSignals,
    crossMarketCheck,
    detectEarlyPeakWarning,
    calcKAMA,
    calcRealizedVol,
    calcSMA,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = LeverageEngine;
}
