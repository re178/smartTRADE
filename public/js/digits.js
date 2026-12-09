// public/js/digits.js
// Renders: big number + arrow, digit frequency bars, Even/Odd, Rise/Fall.
// Handles the dedicated analysis panels and fetches initial state.
//
// [FIX-SYMBOL-NORMALIZE] The digit analyzer normalizes symbols before
//   emitting them (strips 'frx' prefix, removes '_', '/', '-' and
//   uppercases). For FX pairs this is transparent because 'frxEURUSD'
//   normalizes to 'EURUSD' which matches the dropdown value exactly.
//   But for synthetics 'R_100' normalizes to 'R100' — which does NOT
//   match the dropdown value 'R_100' with strict equality, so no
//   synthetic ever rendered in the Digit Stream panel. This file now
//   normalizes BOTH sides of every comparison. It also respects each
//   symbol's own price precision (2dp for R_*, 3dp for JPY, 5dp for FX)
//   instead of the hardcoded 5 decimals that showed '12345.67000' for
//   R_100.

'use strict';

(function () {
  let currentDigitSymbol = 'EURUSD';

  // ────────────────────────────────────────────────────────────
  //  [FIX-SYMBOL-NORMALIZE] Mirror of the analyzer's normalizeSymbol.
  //  Both sides of any comparison must go through this, because the
  //  analyzer emits view.symbol = normalizeSymbol(tick.symbol) while
  //  the dropdown holds the raw Deriv symbol ('R_100', 'frxEURUSD', …).
  // ────────────────────────────────────────────────────────────
  function normalizeSym(sym) {
    return String(sym || '')
      .replace(/^frx/i, '')
      .replace(/[/\-_]/g, '')
      .toUpperCase();
  }

  function symMatches(a, b) {
    if (!a || !b) return false;
    return normalizeSym(a) === normalizeSym(b);
  }

  window.onDigitUpdate = function (data) {
    if (!data) return;

    // ---- Main Digit Panel (Big Number, Arrow, Bars) ----
    if (symMatches(data.symbol, currentDigitSymbol)) {
      const cur = document.getElementById('digitCurrent');
      const prev = document.getElementById('digitPrevious');
      const arrow = document.getElementById('digitArrow');
      const price = document.getElementById('digitPrice');

      if (cur) cur.textContent = data.currentDigit ?? '—';
      if (prev) prev.textContent = data.previousDigit ?? '—';
      if (price) {
        // [FIX-SYMBOL-NORMALIZE] Respect symbol precision, not hardcoded 5dp
        const precision = Number.isFinite(Number(data.precision)) ? Number(data.precision) : 5;
        price.textContent = (Number(data.price) || 0).toFixed(precision);
      }

      if (arrow) {
        if (data.arrow === 'up') { arrow.textContent = '↑'; arrow.style.color = '#00b894'; }
        else if (data.arrow === 'down') { arrow.textContent = '↓'; arrow.style.color = '#e74c5e'; }
        else { arrow.textContent = '·'; arrow.style.color = '#94a3b8'; }
      }

      // Digit Frequency Bars
      const bars = document.getElementById('digitFrequencyBars');
      if (bars && data.digitFreqPct) {
        const max = Math.max.apply(null, data.digitFreqPct.concat([1]));
        bars.innerHTML = data.digitFreqPct.map((pct, digit) => {
          const height = Math.round((pct / max) * 100);
          const color = digit % 2 === 0 ? '#00b894' : '#e74c5e';
          return `<div style="flex:1; display:flex; flex-direction:column; align-items:center;">
            <div style="background:${color}; width:100%; height:${height}px; border-radius:3px 3px 0 0; min-height:2px;"></div>
            <div style="font-weight:700; margin-top:4px; font-size:0.7rem;">${digit}</div>
            <div class="text-muted" style="font-size:0.6rem;">${pct.toFixed(0)}%</div>
          </div>`;
        }).join('');
      }

      // Mini Even/Odd panel (inside Digit Stream section)
      const eo = document.getElementById('digitEvenOdd');
      if (eo) {
        const ePct = data.evenPct || 0;
        const oPct = data.oddPct || 0;
        const eColor = ePct > 50 ? 'text-success' : 'text-muted';
        const oColor = oPct > 50 ? 'text-success' : 'text-muted';
        eo.innerHTML = `
          <div class="d-flex justify-content-between">
            <span class="${eColor}">Even: <strong>${ePct.toFixed(1)}%</strong></span>
            <span class="${oColor}">Odd: <strong>${oPct.toFixed(1)}%</strong></span>
          </div>
          <div class="small text-muted mt-2">Streak: ${data.currentParity || '—'} (${data.evenStreak || data.oddStreak || 0})</div>`;
      }

      // Mini Rise/Fall panel (inside Digit Stream section)
      const rf = document.getElementById('digitRiseFall');
      if (rf) {
        const rPct = data.risePct || 0;
        const fPct = data.fallPct || 0;
        const rColor = rPct > 50 ? 'text-success' : 'text-muted';
        const fColor = fPct > 50 ? 'text-success' : 'text-muted';
        rf.innerHTML = `
          <div class="d-flex justify-content-between">
            <span class="${rColor}">Rise: <strong>${rPct.toFixed(1)}%</strong></span>
            <span class="${fColor}">Fall: <strong>${fPct.toFixed(1)}%</strong></span>
          </div>
          <div class="small text-muted mt-2">Flat: ${(data.flatPct || 0).toFixed(1)}%</div>`;
      }
    }

    // ---- Dedicated Rise/Fall Analysis Section ----
    const rfSym = document.getElementById('rfSymbolSelect')?.value;
    if (rfSym && symMatches(data.symbol, rfSym)) {
      const panel = document.getElementById('riseFallPanel');
      if (panel) {
        panel.innerHTML = `
          <div class="row text-center">
            <div class="col-4"><div class="stat-value text-success">${(data.risePct || 0).toFixed(1)}%</div><div class="small">Rise</div></div>
            <div class="col-4"><div class="stat-value text-danger">${(data.fallPct || 0).toFixed(1)}%</div><div class="small">Fall</div></div>
            <div class="col-4"><div class="stat-value text-muted">${(data.flatPct || 0).toFixed(1)}%</div><div class="small">Flat</div></div>
          </div>
          <div class="mt-3 small text-muted text-center">Samples: ${data.sampleSize || 0}</div>`;
      }
    }

    // ---- Dedicated Even/Odd Analysis Section ----
    const eoSym = document.getElementById('eoSymbolSelect')?.value;
    if (eoSym && symMatches(data.symbol, eoSym)) {
      const panel = document.getElementById('evenOddPanel');
      if (panel) {
        panel.innerHTML = `
          <div class="row text-center">
            <div class="col-6"><div class="stat-value text-success">${(data.evenPct || 0).toFixed(1)}%</div><div class="small">Even</div></div>
            <div class="col-6"><div class="stat-value text-danger">${(data.oddPct || 0).toFixed(1)}%</div><div class="small">Odd</div></div>
          </div>
          <div class="mt-3 small text-muted text-center">Samples: ${data.sampleSize || 0}</div>`;
      }
    }
  };

  document.addEventListener('DOMContentLoaded', function () {
    // Handle dropdown change in the Digit Stream section
    const sel = document.getElementById('digitSymbolSelect');
    if (sel) {
      sel.addEventListener('change', e => {
        currentDigitSymbol = e.target.value;
        fetch(`/api/digit/${currentDigitSymbol}`)
          .then(r => r.json())
          .then(d => { if (d && !d.error) window.onDigitUpdate(d); })
          .catch(() => {});
      });
    }

    // Initial fetch on page load
    fetch(`/api/digit/${currentDigitSymbol}`)
      .then(r => r.json())
      .then(d => { if (d && !d.error) window.onDigitUpdate(d); })
      .catch(() => {});
  });
})();
