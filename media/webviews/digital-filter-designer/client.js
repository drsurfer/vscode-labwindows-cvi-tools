(function () {
  'use strict';

  const hasDom = typeof document !== 'undefined';
  const stateEl = hasDom ? document.getElementById('cvi-initial-state') : null;
  const initialState = stateEl ? JSON.parse(stateEl.textContent || '{}') : {};

  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: function () {} };
  const seedText = initialState.seedText || '';
  const $ = function (id) { return hasDom ? document.getElementById(id) : null; };
  const EPS = 1e-12;

  function clamp(x, a, b) {
    x = Number(x);
    return Math.max(a, Math.min(b, Number.isFinite(x) ? x : a));
  }

  function fmt(x, digits) {
    if (!Number.isFinite(x)) return 'NaN';
    const d = digits === undefined ? 8 : digits;
    let s = Number(x).toPrecision(d);
    s = s.replace(/\.0+(e|$)/, '$1').replace(/(\.\d*?)0+(e|$)/, '$1$2');
    return s;
  }

  function parseNumber(x, fallback) {
    const n = Number(String(x || '').trim().replace(',', '.'));
    return Number.isFinite(n) ? n : fallback;
  }

  function parseCoeffs(text) {
    const matches = String(text || '').match(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g);
    const out = (matches || []).map(Number).filter(Number.isFinite);
    return out.length ? out : [0];
  }

  function coeffText(values) {
    return values.map(function (v) { return fmt(v, 12); }).join(', ');
  }

  function sinc(x) {
    if (Math.abs(x) < 1e-12) return 1;
    return Math.sin(Math.PI * x) / (Math.PI * x);
  }

  function windowValue(kind, n, N) {
    if (N <= 1) return 1;
    const a = (2 * Math.PI * n) / (N - 1);
    if (kind === 'hann') return 0.5 - 0.5 * Math.cos(a);
    if (kind === 'blackman') return 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a);
    if (kind === 'rectangular') return 1;
    return 0.54 - 0.46 * Math.cos(a);
  }

  function normalizeBA(b, a) {
    a = a && a.length ? a.slice() : [1];
    b = b && b.length ? b.slice() : [0];
    const a0 = Math.abs(a[0]) < EPS ? 1 : a[0];
    return {
      b: b.map(function (x) { return x / a0; }),
      a: a.map(function (x) { return x / a0; })
    };
  }

  function designBiquad(type, fs, f0, Q, gainDb) {
    fs = Math.max(1, fs);
    f0 = clamp(f0, 0.0001, fs / 2 - 0.0001);
    Q = Math.max(0.0001, Q);
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f0) / fs;
    const cosw = Math.cos(w0);
    const sinw = Math.sin(w0);
    let alpha = sinw / (2 * Q);
    let b0 = 1;
    let b1 = 0;
    let b2 = 0;
    let a0 = 1;
    let a1 = 0;
    let a2 = 0;
    if (type === 'lowpass') {
      b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = (1 - cosw) / 2;
      a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
    } else if (type === 'highpass') {
      b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = (1 + cosw) / 2;
      a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
    } else if (type === 'bandpass') {
      b0 = alpha; b1 = 0; b2 = -alpha;
      a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
    } else if (type === 'notch') {
      b0 = 1; b1 = -2 * cosw; b2 = 1;
      a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
    } else if (type === 'allpass') {
      b0 = 1 - alpha; b1 = -2 * cosw; b2 = 1 + alpha;
      a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
    } else if (type === 'peaking') {
      b0 = 1 + alpha * A; b1 = -2 * cosw; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cosw; a2 = 1 - alpha / A;
    } else {
      const sqrtA = Math.sqrt(A);
      alpha = (sinw / 2) * Math.sqrt((A + 1 / A) * (1 / Q - 1) + 2);
      if (type === 'lowshelf') {
        b0 = A * ((A + 1) - (A - 1) * cosw + 2 * sqrtA * alpha);
        b1 = 2 * A * ((A - 1) - (A + 1) * cosw);
        b2 = A * ((A + 1) - (A - 1) * cosw - 2 * sqrtA * alpha);
        a0 = (A + 1) + (A - 1) * cosw + 2 * sqrtA * alpha;
        a1 = -2 * ((A - 1) + (A + 1) * cosw);
        a2 = (A + 1) + (A - 1) * cosw - 2 * sqrtA * alpha;
      } else {
        b0 = A * ((A + 1) + (A - 1) * cosw + 2 * sqrtA * alpha);
        b1 = -2 * A * ((A - 1) + (A + 1) * cosw);
        b2 = A * ((A + 1) + (A - 1) * cosw - 2 * sqrtA * alpha);
        a0 = (A + 1) - (A - 1) * cosw + 2 * sqrtA * alpha;
        a1 = 2 * ((A - 1) - (A + 1) * cosw);
        a2 = (A + 1) - (A - 1) * cosw - 2 * sqrtA * alpha;
      }
    }
    return normalizeBA([b0, b1, b2], [a0, a1, a2]);
  }

  function lowpassFir(fc, fs, taps, win) {
    const N = taps | 0;
    const M = (N - 1) / 2;
    const out = [];
    const norm = clamp(fc / fs, 0.000001, 0.499999);
    for (let n = 0; n < N; n++) {
      const k = n - M;
      out.push(2 * norm * sinc(2 * norm * k) * windowValue(win, n, N));
    }
    return out;
  }

  function normalizeFirDc(b) {
    const s = b.reduce(function (a, x) { return a + x; }, 0);
    if (Math.abs(s) > EPS) return b.map(function (x) { return x / s; });
    return b;
  }

  function designFir(type, fs, f0, f1, taps, win) {
    taps = Math.max(3, Math.min(501, Math.round(taps)));
    if (taps % 2 === 0) taps += 1;
    fs = Math.max(1, fs);
    f0 = clamp(f0, 1e-6, fs / 2 - 1e-6);
    f1 = clamp(f1, 1e-6, fs / 2 - 1e-6);
    if (f1 < f0) {
      const t = f0;
      f0 = f1;
      f1 = t;
    }
    let b = [];
    const lp0 = lowpassFir(f0, fs, taps, win);
    const lp1 = lowpassFir(f1, fs, taps, win);
    const mid = (taps - 1) / 2;
    if (type === 'highpass') {
      b = lp0.map(function (v, i) { return (i === mid ? 1 : 0) - v; });
    } else if (type === 'bandpass') {
      b = lp1.map(function (v, i) { return v - lp0[i]; });
    } else if (type === 'notch') {
      b = lp1.map(function (v, i) { return (i === mid ? 1 : 0) - (v - lp0[i]); });
    } else {
      b = normalizeFirDc(lp0);
    }
    return { b, a: [1] };
  }

  function currentDesigned() {
    const kind = $('designKind').value;
    if (kind === 'manual') return normalizeBA(parseCoeffs($('bCoeffs').value), parseCoeffs($('aCoeffs').value));
    const fs = parseNumber($('sampleRate').value, 48000);
    const f0 = parseNumber($('f0').value, 1000);
    const f1 = parseNumber($('f1').value, 3000);
    const Q = parseNumber($('qValue').value, 0.7071);
    const g = parseNumber($('gainDb').value, 0);
    const taps = parseNumber($('firTaps').value, 51);
    if (kind === 'fir') return designFir($('filterType').value, fs, f0, f1, taps, $('firWindow').value);
    return designBiquad($('filterType').value, fs, f0, Q, g);
  }

  function applyDesignToText() {
    const d = currentDesigned();
    $('bCoeffs').value = coeffText(d.b);
    $('aCoeffs').value = coeffText(d.a);
    updateAll();
  }

  function c(re, im) { return { re, im }; }
  function cadd(a, b) { return c(a.re + b.re, a.im + b.im); }
  function csub(a, b) { return c(a.re - b.re, a.im - b.im); }
  function cmul(a, b) { return c(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re); }
  function cdiv(a, b) {
    const d = b.re * b.re + b.im * b.im || EPS;
    return c((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d);
  }
  function cabs(a) { return Math.hypot(a.re, a.im); }
  function cpowReal(theta) { return c(Math.cos(theta), Math.sin(theta)); }

  function evalPoly(coeffs, z) {
    let y = c(0, 0);
    for (let i = 0; i < coeffs.length; i++) {
      y = cmul(y, z);
      y = cadd(y, c(coeffs[i], 0));
    }
    return y;
  }

  function roots(coeffs) {
    coeffs = (coeffs || []).slice().filter(Number.isFinite);
    while (coeffs.length > 1 && Math.abs(coeffs[0]) < EPS) coeffs.shift();
    const n = coeffs.length - 1;
    if (n <= 0) return [];
    if (n === 1) return [c(-coeffs[1] / coeffs[0], 0)];
    if (n === 2) {
      const A = coeffs[0];
      const B = coeffs[1];
      const C = coeffs[2];
      if (Math.abs(A) < EPS) return roots([B, C]);
      const disc = B * B - 4 * A * C;
      if (disc >= 0) {
        const s = Math.sqrt(disc);
        return [c((-B + s) / (2 * A), 0), c((-B - s) / (2 * A), 0)];
      }
      const s = Math.sqrt(-disc);
      return [c(-B / (2 * A), s / (2 * A)), c(-B / (2 * A), -s / (2 * A))];
    }
    coeffs = coeffs.map(function (x) { return x / coeffs[0]; });
    const r = [];
    const radius = 1 + Math.max.apply(null, coeffs.slice(1).map(Math.abs));
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * (i + 0.5)) / n;
      r.push(c(radius * Math.cos(a), radius * Math.sin(a)));
    }
    for (let iter = 0; iter < 220; iter++) {
      let maxDelta = 0;
      for (let i = 0; i < n; i++) {
        let denom = c(1, 0);
        for (let j = 0; j < n; j++) {
          if (i !== j) denom = cmul(denom, csub(r[i], r[j]));
        }
        if (cabs(denom) < EPS) denom = c(EPS, EPS);
        const delta = cdiv(evalPoly(coeffs, r[i]), denom);
        r[i] = csub(r[i], delta);
        maxDelta = Math.max(maxDelta, cabs(delta));
      }
      if (maxDelta < 1e-10) break;
    }
    return r.filter(function (z) { return Number.isFinite(z.re) && Number.isFinite(z.im); });
  }

  function rootInfo(coeffs, maxDegree) {
    const clean = (coeffs || []).slice().filter(Number.isFinite);
    let degree = clean.length - 1;
    while (clean.length > 1 && Math.abs(clean[0]) < EPS) {
      clean.shift();
      degree = clean.length - 1;
    }
    if (degree <= 0) return { roots: [], skipped: false, degree: 0 };
    if (degree > maxDegree) return { roots: [], skipped: true, degree };
    return { roots: roots(clean), skipped: false, degree };
  }

  function evalResponseAtHz(b, a, hz, fs) {
    const w = (2 * Math.PI * hz) / Math.max(fs, 1);
    let num = c(0, 0);
    let den = c(0, 0);
    for (let k = 0; k < b.length; k++) {
      num = cadd(num, cmul(c(b[k], 0), cpowReal(-w * k)));
    }
    for (let k = 0; k < a.length; k++) {
      den = cadd(den, cmul(c(a[k], 0), cpowReal(-w * k)));
    }
    const h = cdiv(num, den);
    return { w, hz, mag: cabs(h), phase: Math.atan2(h.im, h.re) };
  }

  function freqResponse(b, a, N, axis, fsOverride) {
    const out = [];
    const fs = fsOverride !== undefined ? fsOverride : parseNumber($('sampleRate') ? $('sampleRate').value : '', 48000);
    const nyq = fs / 2;
    const logAxis = axis === 'log';
    const minHz = Math.max(0.1, nyq / 10000);
    for (let i = 0; i < N; i++) {
      const hz = logAxis
        ? minHz * Math.pow(nyq / minHz, i / Math.max(1, N - 1))
        : (nyq * i) / Math.max(1, N - 1);
      out.push(evalResponseAtHz(b, a, hz, fs));
    }
    return out;
  }

  function unwrap(ph) {
    const out = [];
    let prev = ph.length ? ph[0] : 0;
    let off = 0;
    for (const p of ph) {
      let v = p + off;
      while (v - prev > Math.PI) {
        off -= 2 * Math.PI;
        v = p + off;
      }
      while (v - prev < -Math.PI) {
        off += 2 * Math.PI;
        v = p + off;
      }
      out.push(v);
      prev = v;
    }
    return out;
  }

  function finiteRange(values, fallbackMin, fallbackMax) {
    const finite = values.filter(Number.isFinite);
    if (!finite.length) return { min: fallbackMin, max: fallbackMax };
    let min = Math.min.apply(null, finite);
    let max = Math.max.apply(null, finite);
    if (Math.abs(max - min) < 1e-9) {
      const pad = Math.max(1, Math.abs(max) * 0.08);
      min -= pad;
      max += pad;
    }
    return { min, max };
  }

  function niceStep(span) {
    const raw = span / 4;
    const pow = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-12))));
    const n = raw / pow;
    const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return m * pow;
  }

  function svgLine(data, opts) {
    const W = 760;
    const H = 300;
    const padL = 54;
    const padR = 20;
    const padT = 30;
    const padB = 42;
    let minY = opts.minY;
    let maxY = opts.maxY;
    if (!Number.isFinite(minY) || !Number.isFinite(maxY) || Math.abs(maxY - minY) < 1e-12) {
      const r = finiteRange(data, -1, 1);
      minY = r.min;
      maxY = r.max;
    }
    const span = maxY - minY || 1;
    const step = niceStep(span);
    const y0 = Math.floor(minY / step) * step;
    const y1 = Math.ceil(maxY / step) * step;
    minY = y0;
    maxY = y1;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    function x(i) { return padL + (i * plotW) / Math.max(1, data.length - 1); }
    function y(v) { return padT + ((maxY - v) * plotH) / (maxY - minY || 1); }
    let grid = '';
    for (let gy = minY; gy <= maxY + step * 0.2; gy += step) {
      const yy = y(gy);
      grid += '<line x1="' + padL + '" y1="' + yy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + yy.toFixed(1) + '" stroke="var(--vscode-panel-border)" opacity="0.55"/><text x="6" y="' + (yy + 4).toFixed(1) + '" fill="currentColor" font-size="10">' + fmt(gy, 5) + '</text>';
    }
    const samples = data.map(function (v) { return Number.isFinite(v) ? v : minY; });
    let d = '';
    samples.forEach(function (v, i) {
      d += (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1) + ' ';
    });
    let xgrid = '';
    if (opts.xTicks && opts.xTicks.length) {
      opts.xTicks.forEach(function (t) {
        const xx = x(t.index);
        xgrid += '<line x1="' + xx.toFixed(1) + '" y1="' + padT + '" x2="' + xx.toFixed(1) + '" y2="' + (H - padB) + '" stroke="var(--vscode-panel-border)" opacity="0.38"/><text x="' + (xx - 16).toFixed(1) + '" y="' + (H - 20) + '" fill="currentColor" font-size="10">' + t.label + '</text>';
      });
    }
    const zero = minY < 0 && maxY > 0
      ? '<line x1="' + padL + '" y1="' + y(0).toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y(0).toFixed(1) + '" stroke="var(--vscode-editorWarning-foreground, #ffcc00)" opacity="0.5" />'
      : '';
    let marker = '';
    if (Number.isFinite(opts.markerIndex)) {
      const mx = x(Math.max(0, Math.min(data.length - 1, opts.markerIndex)));
      marker = '<line x1="' + mx.toFixed(1) + '" y1="' + padT + '" x2="' + mx.toFixed(1) + '" y2="' + (H - padB) + '" stroke="var(--vscode-editorWarning-foreground, #ffcc00)" stroke-width="1.5" opacity="0.85"/><text x="' + (mx + 4).toFixed(1) + '" y="' + (padT + 14) + '" fill="currentColor" font-size="10">' + (opts.markerLabel || 'f0') + '</text>';
    }
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none"><rect x="0" y="0" width="' + W + '" height="' + H + '" fill="transparent"/>' + grid + xgrid + '<line x1="' + padL + '" y1="' + (H - padB) + '" x2="' + (W - padR) + '" y2="' + (H - padB) + '" stroke="var(--vscode-panel-border)"/><line x1="' + padL + '" y1="' + padT + '" x2="' + padL + '" y2="' + (H - padB) + '" stroke="var(--vscode-panel-border)"/>' + zero + marker + '<path d="' + d + '" fill="none" stroke="var(--vscode-charts-blue)" stroke-width="2.4"/><text x="' + padL + '" y="18" fill="currentColor" font-size="11">' + opts.label + '</text><text x="' + (W - padR - 250) + '" y="' + (H - 8) + '" fill="currentColor" font-size="11">' + (opts.xLabel || 'frequency') + '</text></svg>';
  }

  function nearestIndex(resp, hz) {
    let best = 0;
    let err = Infinity;
    resp.forEach(function (r, i) {
      const e = Math.abs(r.hz - hz);
      if (e < err) {
        err = e;
        best = i;
      }
    });
    return best;
  }

  function hzLabel(hz) {
    if (!Number.isFinite(hz)) return '';
    if (hz >= 1000) return fmt(hz / 1000, 4) + ' k';
    return fmt(hz, 4);
  }

  function makeXTicks(resp, axis) {
    if (!resp.length) return [];
    const out = [];
    if (axis === 'log') {
      const min = Math.max(resp[0].hz, 1e-9);
      const max = resp[resp.length - 1].hz;
      let p = Math.pow(10, Math.ceil(Math.log10(min)));
      while (p < max) {
        out.push({ index: nearestIndex(resp, p), label: hzLabel(p) });
        p *= 10;
      }
    } else {
      [0, 0.25, 0.5, 0.75, 1].forEach(function (t) {
        const i = Math.round(t * (resp.length - 1));
        out.push({ index: i, label: hzLabel(resp[i].hz) });
      });
    }
    return out;
  }

  function updatePlots() {
    const d = normalizeBA(parseCoeffs($('bCoeffs').value), parseCoeffs($('aCoeffs').value));
    const N = parseInt($('responsePoints').value, 10) || 256;
    const floor = parseNumber($('dbFloor').value, -80);
    const axis = $('responseXAxis') ? $('responseXAxis').value : 'linear';
    const resp = freqResponse(d.b, d.a, N, axis);
    const fs = parseNumber($('sampleRate').value, 48000);
    const nyq = fs / 2;
    const rawMags = resp.map(function (r) { return 20 * Math.log10(Math.max(1e-14, r.mag)); });
    const mags = rawMags.map(function (v) { return Math.max(floor, v); });
    let phases = resp.map(function (r) { return r.phase; });
    if ($('phaseMode').value === 'unwrapped') phases = unwrap(phases);
    phases = phases.map(function (p) { return (p * 180) / Math.PI; });
    const magRange = finiteRange(mags, floor, 6);
    let minMag = Math.max(floor, magRange.min);
    let maxMag = magRange.max;
    if (maxMag - minMag < 12) {
      const cVal = (maxMag + minMag) / 2;
      minMag = Math.max(floor, cVal - 6);
      maxMag = cVal + 6;
    }
    maxMag = Math.max(maxMag, 3);
    const markerHz = clamp(parseNumber($('f0').value, 0), 0, nyq);
    const markerIndex = nearestIndex(resp, markerHz);
    const xLabel = (axis === 'log' ? 'log frequency ' : 'linear frequency ') + '· Fs/2 = ' + fmt(nyq, 7) + ' Hz';
    const xTicks = makeXTicks(resp, axis);
    $('magPlot').innerHTML = svgLine(mags, {
      minY: minMag,
      maxY: maxMag,
      label: 'Magnitude in dB',
      xLabel,
      xTicks,
      markerIndex,
      markerLabel: 'f0 ' + hzLabel(markerHz)
    });
    const phaseRange = finiteRange(phases, -180, 180);
    let minP = phaseRange.min;
    let maxP = phaseRange.max;
    if (maxP - minP < 45) {
      const cVal = (minP + maxP) / 2;
      minP = cVal - 22.5;
      maxP = cVal + 22.5;
    }
    $('phasePlot').innerHTML = svgLine(phases, {
      minY: minP,
      maxY: maxP,
      label: 'Phase in degrees',
      xLabel,
      xTicks,
      markerIndex,
      markerLabel: 'f0 ' + hzLabel(markerHz)
    });
    const peak = Math.max.apply(null, mags);
    const idx = mags.indexOf(peak);
    const dc = evalResponseAtHz(d.b, d.a, 0, fs);
    const nq = evalResponseAtHz(d.b, d.a, nyq, fs);
    const dcDb = 20 * Math.log10(Math.max(1e-14, dc.mag));
    const nqDb = 20 * Math.log10(Math.max(1e-14, nq.mag));
    $('responseSummary').innerHTML =
      '<div class="metric-grid">' +
      '<div class="metric"><strong>Peak on plotted grid</strong>' + fmt(peak, 6) + ' dB at ' + fmt(resp[idx].hz, 7) + ' Hz</div>' +
      '<div class="metric"><strong>DC gain</strong>' + fmt(Math.max(floor, dcDb), 6) + ' dB</div>' +
      '<div class="metric"><strong>Nyquist gain</strong>' + fmt(Math.max(floor, nqDb), 6) + ' dB</div>' +
      '<div class="metric"><strong>Cutoff / center marker</strong>' + fmt(markerHz, 7) + ' Hz</div>' +
      '<div class="metric"><strong>Source</strong>current b/a textareas</div>' +
      '<div class="metric"><strong>Axis</strong>' + (axis === 'log' ? 'logarithmic' : 'linear') + '</div>' +
      '</div>';
    if ($('responseTrace')) {
      $('responseTrace').innerHTML =
        'Bode and phase use the normalized coefficients currently shown in <span class="mono">b</span> and <span class="mono">a</span>. b length = ' +
        d.b.length + ', a length = ' + d.a.length + '. Last coefficient snapshot:<br/>' +
        '<span class="mono">b = [' + coeffText(d.b) + ']</span><br/>' +
        '<span class="mono">a = [' + coeffText(d.a) + ']</span>';
    }
  }

  function evaluateJurySecondOrder(a) {
    const a1 = a.length > 1 ? a[1] : 0;
    const a2 = a.length > 2 ? a[2] : 0;
    const inSecondOrder = a.length === 3;
    const c1 = 1 + a1 + a2;
    const c2 = 1 - a1 + a2;
    const c3 = 1 - a2;
    const juryStable = inSecondOrder && c1 > 0 && c2 > 0 && c3 > 0;
    return { inSecondOrder, a1, a2, c1, c2, c3, juryStable };
  }

  function updateJuryTriangle(a) {
    const W = 460;
    const H = 330;
    const pad = 48;
    const cx = W / 2;
    const top = 42;
    const bottom = H - 48;
    const left = pad;
    const right = W - pad;
    const jury = evaluateJurySecondOrder(a);
    const { inSecondOrder, a1, a2, c1, c2, c3, juryStable } = jury;
    const px = ((v) => cx + ((v / 2) * (right - left)) / 2)(Math.max(-2.2, Math.min(2.2, a1)));
    const py = ((v) => top + ((1 - v) / 2) * (bottom - top))(Math.max(-1.2, Math.min(1.2, a2)));
    function x(v) { return cx + ((v / 2) * (right - left)) / 2; }
    function y(v) { return top + ((1 - v) / 2) * (bottom - top); }
    let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '"><rect width="' + W + '" height="' + H + '" fill="transparent"/>';
    for (let tx = -2; tx <= 2; tx += 1) {
      const xx = x(tx);
      svg += '<line x1="' + xx.toFixed(1) + '" y1="' + top + '" x2="' + xx.toFixed(1) + '" y2="' + bottom + '" stroke="var(--vscode-panel-border)" opacity="0.32"/><text x="' + (xx - 6).toFixed(1) + '" y="' + (bottom + 18) + '" fill="currentColor" font-size="10">' + tx + '</text>';
    }
    for (let ty = -1; ty <= 1.0001; ty += 0.5) {
      const yy = y(ty);
      svg += '<line x1="' + left + '" y1="' + yy.toFixed(1) + '" x2="' + right + '" y2="' + yy.toFixed(1) + '" stroke="var(--vscode-panel-border)" opacity="0.32"/><text x="12" y="' + (yy + 4).toFixed(1) + '" fill="currentColor" font-size="10">' + fmt(ty, 3) + '</text>';
    }
    svg += '<line x1="' + left + '" y1="' + y(0) + '" x2="' + right + '" y2="' + y(0) + '" stroke="var(--vscode-panel-border)"/><line x1="' + cx + '" y1="' + top + '" x2="' + cx + '" y2="' + bottom + '" stroke="var(--vscode-panel-border)"/>';
    svg += '<polygon points="' + x(-2) + ',' + y(1) + ' ' + x(2) + ',' + y(1) + ' ' + x(0) + ',' + y(-1) + '" fill="var(--vscode-charts-yellow)" opacity="0.12" stroke="var(--vscode-charts-yellow)" stroke-width="2"/>';
    svg += '<text x="' + (right - 26) + '" y="' + (y(0) - 8) + '" fill="currentColor" font-size="11">a1</text><text x="' + (cx + 8) + '" y="' + (top + 14) + '" fill="currentColor" font-size="11">a2</text><text x="' + (left + 8) + '" y="24" fill="currentColor" font-size="11">Jury stable area for 1 + a1 z^-1 + a2 z^-2</text>';
    svg += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="6" fill="' + (juryStable ? 'var(--vscode-testing-iconPassed, #73c991)' : 'var(--vscode-testing-iconFailed, #f48771)') + '" stroke="currentColor"/><text x="' + (px + 9).toFixed(1) + '" y="' + (py - 8).toFixed(1) + '" fill="currentColor" font-size="10">current a1/a2</text>';
    svg += '</svg>';
    $('juryTrianglePlot').innerHTML = svg;
    if (!inSecondOrder) {
      $('jurySummary').innerHTML = 'Jury triangle is specific to a normalized second-order denominator <span class="mono">1 + a1 z^-1 + a2 z^-2</span>. Current denominator order: ' + Math.max(0, a.length - 1) + '.';
      return;
    }
    $('jurySummary').innerHTML =
      '<strong class="' + (juryStable ? 'ok' : 'bad') + '">' +
      (juryStable ? 'Inside Jury triangle: stable second-order section' : 'Outside Jury triangle: unstable or marginal second-order section') +
      '</strong><br/>a1 = ' + fmt(a1, 8) + ', a2 = ' + fmt(a2, 8) +
      '<br/>Conditions: 1+a1+a2 = ' + fmt(c1, 8) + ' &gt; 0, 1-a1+a2 = ' + fmt(c2, 8) + ' &gt; 0, 1-a2 = ' + fmt(c3, 8) + ' &gt; 0.';
  }

  function evaluateStability(bCoeffs, aCoeffs, maxDegree) {
    const d = normalizeBA(bCoeffs, aCoeffs);
    const limit = maxDegree === undefined ? 48 : maxDegree;
    const poleInfo = rootInfo(d.a, limit);
    const zeroInfo = rootInfo(d.b, limit);
    const poles = poleInfo.roots;
    const zeros = zeroInfo.roots;
    const stable = !poleInfo.skipped && poles.every(function (p) { return cabs(p) < 1 - 1e-9; });
    const maxPole = poles.length ? Math.max.apply(null, poles.map(cabs)) : 0;
    return { normalized: d, poleInfo, zeroInfo, poles, zeros, stable, maxPole, jury: evaluateJurySecondOrder(d.a) };
  }

  function updateStability() {
    const analysis = evaluateStability(parseCoeffs($('bCoeffs').value), parseCoeffs($('aCoeffs').value), 48);
    const d = analysis.normalized;
    const poleInfo = analysis.poleInfo;
    const zeroInfo = analysis.zeroInfo;
    const poles = analysis.poles;
    const zeros = analysis.zeros;
    const stable = analysis.stable;
    const allRoots = poles.concat(zeros);
    const maxR = Math.max(1.2, allRoots.length ? Math.max.apply(null, allRoots.map(cabs).map(function (x) { return Math.ceil(x * 10) / 10; })) : 1.2);
    const W = 420;
    const H = 420;
    const cx = W / 2;
    const cy = H / 2;
    const R = 155 / maxR;
    let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '"><rect width="' + W + '" height="' + H + '" fill="transparent"/>';
    [0.5, 1].forEach(function (rr) {
      svg += '<circle cx="' + cx + '" cy="' + cy + '" r="' + (rr * R).toFixed(1) + '" fill="none" stroke="var(--vscode-panel-border)" opacity="' + (rr === 1 ? '0.95' : '0.42') + '" stroke-width="' + (rr === 1 ? '2' : '1') + '"/>';
    });
    for (let tx = -Math.floor(maxR); tx <= Math.ceil(maxR); tx += 0.5) {
      if (Math.abs(tx) > maxR + 1e-9) continue;
      const xx = cx + tx * R;
      const strong = Math.abs(tx % 1) < 1e-9;
      svg += '<line x1="' + xx.toFixed(1) + '" y1="' + (cy - 4) + '" x2="' + xx.toFixed(1) + '" y2="' + (cy + 4) + '" stroke="currentColor" opacity="0.7"/>';
      if (strong && Math.abs(tx) > EPS) svg += '<text x="' + (xx - 7).toFixed(1) + '" y="' + (cy + 18) + '" fill="currentColor" font-size="10">' + fmt(tx, 3) + '</text>';
    }
    for (let ty = -Math.floor(maxR); ty <= Math.ceil(maxR); ty += 0.5) {
      if (Math.abs(ty) > maxR + 1e-9 || Math.abs(ty) < EPS) continue;
      const yy = cy - ty * R;
      const strong = Math.abs(ty % 1) < 1e-9;
      svg += '<line x1="' + (cx - 4) + '" y1="' + yy.toFixed(1) + '" x2="' + (cx + 4) + '" y2="' + yy.toFixed(1) + '" stroke="currentColor" opacity="0.7"/>';
      if (strong) svg += '<text x="' + (cx + 8) + '" y="' + (yy + 4).toFixed(1) + '" fill="currentColor" font-size="10">' + fmt(ty, 3) + '</text>';
    }
    svg += '<line x1="20" y1="' + cy + '" x2="' + (W - 20) + '" y2="' + cy + '" stroke="var(--vscode-panel-border)"/><line x1="' + cx + '" y1="20" x2="' + cx + '" y2="' + (H - 20) + '" stroke="var(--vscode-panel-border)"/><text x="' + (cx + R + 4).toFixed(1) + '" y="' + (cy - 6) + '" fill="currentColor" font-size="10">|z|=1</text>';
    zeros.forEach(function (z) {
      const x = cx + z.re * R;
      const y = cy - z.im * R;
      svg += '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="6" fill="none" stroke="var(--vscode-charts-blue)" stroke-width="2"/>';
    });
    poles.forEach(function (p) {
      const x = cx + p.re * R;
      const y = cy - p.im * R;
      svg += '<path d="M ' + (x - 6).toFixed(1) + ' ' + (y - 6).toFixed(1) + ' L ' + (x + 6).toFixed(1) + ' ' + (y + 6).toFixed(1) + ' M ' + (x + 6).toFixed(1) + ' ' + (y - 6).toFixed(1) + ' L ' + (x - 6).toFixed(1) + ' ' + (y + 6).toFixed(1) + '" stroke="var(--vscode-charts-red)" stroke-width="2"/>';
    });
    svg += '<text x="12" y="20" fill="currentColor" font-size="12">o zeros · x poles · graduated unit circle</text></svg>';
    $('poleZeroPlot').innerHTML = svg;
    const maxPole = analysis.maxPole;
    const skipMsg = (zeroInfo.skipped || poleInfo.skipped)
      ? '<div class="warning">Root display is limited to degree 48. ' +
        (zeroInfo.skipped ? 'Zeros skipped: numerator degree ' + zeroInfo.degree + '. ' : '') +
        (poleInfo.skipped ? 'Poles skipped: denominator degree ' + poleInfo.degree + '. ' : '') +
        '</div>'
      : '';
    $('stabilitySummary').innerHTML =
      '<div class="' + (stable ? 'ok' : 'bad') + '"><strong>' + (stable ? 'Stable' : 'Unstable, marginal, or not fully evaluated') + '</strong></div>' +
      '<div>Current source: normalized coefficients from the b/a textareas.</div>' +
      '<div>For a causal IIR digital filter, every pole must be strictly inside the unit circle: |p| &lt; 1.</div>' +
      '<div>Poles: ' + poles.length + (poleInfo.skipped ? ' / skipped high order' : '') + ' · zeros: ' + zeros.length + (zeroInfo.skipped ? ' / skipped high order' : '') + ' · max pole radius: ' + fmt(maxPole, 8) + '</div>' +
      '<div>FIR filters with a(z)=1 have no feedback poles; they are BIBO stable when coefficients are finite. The plotted FIR roots are zeros, not stability poles.</div>' +
      skipMsg +
      '<div class="svg-caption"><span class="legend-dot" style="border:2px solid var(--vscode-charts-blue)"></span>zeros · <span class="legend-dot" style="background:var(--vscode-charts-red)"></span>poles · unit circle = |z|=1.</div>';
    const rows = [];
    zeros.forEach(function (z, i) { rows.push(['zero', i, z]); });
    poles.forEach(function (z, i) { rows.push(['pole', i, z]); });
    $('rootRows').innerHTML = rows.map(function (r) {
      return '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td><td>' + fmt(r[2].re, 8) + '</td><td>' + fmt(r[2].im, 8) + '</td><td>' + fmt(cabs(r[2]), 8) + '</td></tr>';
    }).join('') || '<tr><td colspan="5">No finite roots to display. Constant numerator/denominator, or root display skipped for high order.</td></tr>';
    updateJuryTriangle(d.a);
  }

  function polyExpr(name, coeffs) {
    return coeffs.map(function (v, i) {
      const t = fmt(v, 8);
      return i === 0 ? t : t + ' z^-' + i;
    }).join(' + ').split('+ -').join('- ');
  }

  function buildFilterArtifacts(bCoeffs, aCoeffs) {
    const d = normalizeBA(bCoeffs, aCoeffs);
    const b = d.b;
    const a = d.a;
    let eq = 'y[n] = ';
    eq += b.map(function (v, i) { return fmt(v, 8) + ' x[n-' + i + ']'; }).join(' + ');
    for (let i = 1; i < a.length; i++) {
      eq += ' - (' + fmt(a[i], 8) + ') y[n-' + i + ']';
    }
    const H = 'H(z) = (' + polyExpr('b', b) + ') / (' + polyExpr('a', a) + ')';
    const order = Math.max(b.length, a.length) - 1;
    const code = [];
    code.push('/* Generated by CVI digital filter designer. Coefficients are normalized with a0 = 1. */');
    code.push('#include <stddef.h>');
    code.push('');
    code.push('static const double b[] = { ' + coeffText(b) + ' };');
    code.push('static const double a[] = { ' + coeffText(a) + ' };');
    code.push('');
    if (a.length <= 1) {
      code.push('typedef struct { double x[' + Math.max(1, b.length) + ']; } FirFilter;');
      code.push('double fir_step(FirFilter *s, double x)');
      code.push('{');
      code.push('    for (size_t i = ' + (b.length - 1) + '; i > 0; --i) s->x[i] = s->x[i - 1];');
      code.push('    s->x[0] = x;');
      code.push('    double y = 0.0;');
      code.push('    for (size_t i = 0; i < ' + b.length + '; ++i) y += b[i] * s->x[i];');
      code.push('    return y;');
      code.push('}');
    } else {
      code.push('typedef struct { double w[' + Math.max(1, order) + ']; } IirFilter;');
      code.push('double iir_step(IirFilter *s, double x)');
      code.push('{');
      code.push('    double y = b[0] * x + s->w[0];');
      for (let i = 1; i < order; i++) {
        code.push('    s->w[' + (i - 1) + '] = b[' + i + '] * x - a[' + i + '] * y + s->w[' + i + '];');
      }
      code.push('    s->w[' + (order - 1) + '] = ' + (b.length > order ? 'b[' + order + '] * x' : '0.0') + ' - ' + (a.length > order ? 'a[' + order + '] * y' : '0.0') + ';');
      code.push('    return y;');
      code.push('}');
    }
    return {
      normalized: d,
      differenceEquation: eq,
      transferFunction: H,
      cImplementation: code.join('\n')
    };
  }

  function updateStructures() {
    const artifacts = buildFilterArtifacts(parseCoeffs($('bCoeffs').value), parseCoeffs($('aCoeffs').value));
    $('differenceEquation').textContent = artifacts.differenceEquation;
    $('transferFunction').textContent = artifacts.transferFunction;
    $('zCurrent').textContent = artifacts.transferFunction + '\n\nPoles are roots of the denominator after multiplying by z^N. Zeros are roots of the numerator.';
    $('cImplementation').value = artifacts.cImplementation;
  }

  function familyComparison() {
    const W = 720;
    const H = 300;
    const pad = 36;
    const xs = [];
    for (let i = 0; i < 240; i++) xs.push((i / 239) * 2.4);
    function ydb(db) {
      const min = -70;
      const max = 6;
      return H - pad - ((Math.max(min, Math.min(max, db)) - min) * (H - 2 * pad)) / (max - min);
    }
    function xmap(x) { return pad + (x / 2.4) * (W - 2 * pad); }
    function curve(fn) {
      let d = '';
      xs.forEach(function (x, i) {
        const db = fn(x);
        d += (i ? 'L' : 'M') + xmap(x).toFixed(1) + ' ' + ydb(db).toFixed(1) + ' ';
      });
      return d;
    }
    const curves = [
      ['Butterworth', 'var(--vscode-charts-pink)', function (x) { return 20 * Math.log10(1 / Math.sqrt(1 + Math.pow(Math.max(x, 1e-6), 8))); }],
      ['Bessel', 'var(--vscode-charts-blue)', function (x) { return -8 * Math.log10(1 + Math.pow(x, 3.2)); }],
      ['Chebyshev', 'var(--vscode-charts-green)', function (x) { return x < 1 ? -1.2 * Math.pow(Math.cos(8 * x), 2) : -10 * Math.log10(1 + Math.pow(x, 10)); }],
      ['Elliptic', 'var(--vscode-charts-red)', function (x) { return x < 1 ? -0.8 * Math.pow(Math.sin(10 * x), 2) : -18 * Math.log10(1 + Math.pow(x, 9)); }],
      ['FIR linear phase', 'var(--vscode-charts-purple)', function (x) { return x < 0.92 ? -0.05 : -24 * Math.log10(1 + Math.pow(Math.max(0, x - 0.9) * 4, 3)); }]
    ];
    let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none"><rect width="' + W + '" height="' + H + '" fill="transparent"/><line x1="' + pad + '" y1="' + (H - pad) + '" x2="' + (W - pad) + '" y2="' + (H - pad) + '" stroke="var(--vscode-panel-border)"/><line x1="' + pad + '" y1="' + pad + '" x2="' + pad + '" y2="' + (H - pad) + '" stroke="var(--vscode-panel-border)"/>';
    curves.forEach(function (cu, idx) {
      svg += '<path d="' + curve(cu[2]) + '" fill="none" stroke="' + cu[1] + '" stroke-width="2"/><text x="' + (pad + 10) + '" y="' + (25 + idx * 16) + '" fill="' + cu[1] + '" font-size="12">' + cu[0] + '</text>';
    });
    svg += '<text x="' + (W - pad - 160) + '" y="' + (H - 10) + '" fill="currentColor" font-size="11">normalized frequency</text></svg>';
    $('familyPlot').innerHTML = svg;
  }

  function updateDesignSummary() {
    const d = normalizeBA(parseCoeffs($('bCoeffs').value), parseCoeffs($('aCoeffs').value));
    const kind = d.a.length <= 1 ? 'FIR / non-recursive' : 'IIR / recursive';
    $('designSummary').textContent =
      kind + '\nOrder numerator: ' + (d.b.length - 1) +
      '\nOrder denominator: ' + (d.a.length - 1) +
      '\nb = [' + coeffText(d.b) + ']\na = [' + coeffText(d.a) + ']';
  }

  function updateAll() {
    updateDesignSummary();
    updatePlots();
    updateStability();
    updateStructures();
    familyComparison();
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text || '');
    } catch {
      // ignore
    }
    vscode.postMessage({ type: 'copyFilterValue', text: text || '' });
  }

  function insertText(text) {
    vscode.postMessage({ type: 'insertFilterValue', text: text || '' });
  }

  if (hasDom) {
    document.querySelectorAll('.tab').forEach(function (button) {
      button.addEventListener('click', function () {
        const mode = button.getAttribute('data-mode') || 'design';
        document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('active', b === button); });
        ['Design', 'Response', 'Stability', 'Structures', 'Families', 'Ztransform'].forEach(function (name) {
          const p = $('panel' + name);
          if (p) p.hidden = name.toLowerCase() !== mode;
        });
        updateAll();
      });
    });

    function bind(id, fn) {
      const el = $(id);
      if (!el) return;
      ['input', 'change', 'keyup', 'compositionend'].forEach(function (evt) { el.addEventListener(evt, fn); });
      el.addEventListener('paste', function () { setTimeout(fn, 0); });
    }

    ['designKind', 'filterType', 'sampleRate', 'f0', 'f1', 'qValue', 'gainDb', 'firTaps', 'firWindow'].forEach(function (id) {
      bind(id, function () {
        if ($('designKind').value !== 'manual') applyDesignToText();
        else updateAll();
      });
    });

    ['bCoeffs', 'aCoeffs', 'responsePoints', 'dbFloor', 'phaseMode', 'responseXAxis'].forEach(function (id) {
      bind(id, updateAll);
    });

    $('applyDesign').addEventListener('click', applyDesignToText);
    $('normalizeCoeffs').addEventListener('click', function () {
      const d = normalizeBA(parseCoeffs($('bCoeffs').value), parseCoeffs($('aCoeffs').value));
      $('bCoeffs').value = coeffText(d.b);
      $('aCoeffs').value = coeffText(d.a);
      updateAll();
    });
    $('copyCoeffs').addEventListener('click', function () {
      copyText('b = [' + $('bCoeffs').value + ']\na = [' + $('aCoeffs').value + ']');
    });
    $('insertCoeffs').addEventListener('click', function () {
      insertText('static const double b[] = { ' + $('bCoeffs').value + ' };\nstatic const double a[] = { ' + $('aCoeffs').value + ' };');
    });
    $('copyImplementation').addEventListener('click', function () { copyText($('cImplementation').value); });
    $('insertImplementation').addEventListener('click', function () { insertText($('cImplementation').value); });

    if (seedText && seedText.trim()) {
      $('bCoeffs').value = seedText;
      $('designKind').value = 'manual';
    } else {
      applyDesignToText();
    }
    updateAll();
    setTimeout(updateAll, 0);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(updateAll);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      clamp,
      fmt,
      parseNumber,
      parseCoeffs,
      coeffText,
      sinc,
      windowValue,
      normalizeBA,
      designBiquad,
      lowpassFir,
      normalizeFirDc,
      designFir,
      c,
      cadd,
      csub,
      cmul,
      cdiv,
      cabs,
      cpowReal,
      evalPoly,
      roots,
      rootInfo,
      evalResponseAtHz,
      freqResponse,
      unwrap,
      finiteRange,
      niceStep,
      nearestIndex,
      hzLabel,
      makeXTicks,
      evaluateJurySecondOrder,
      evaluateStability,
      polyExpr,
      buildFilterArtifacts
    };
  }
}());
