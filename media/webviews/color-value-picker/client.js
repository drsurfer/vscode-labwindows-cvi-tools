(function () {
  const stateEl = document.getElementById('cvi-initial-state');
  const initialState = stateEl ? JSON.parse(stateEl.textContent || '{}') : {};

  const vscode = acquireVsCodeApi();
  const color = document.getElementById('color');
  const hex = document.getElementById('hex');
  const red = document.getElementById('red');
  const green = document.getElementById('green');
  const blue = document.getElementById('blue');
  const alpha = document.getElementById('alpha');
  const alphaRange = document.getElementById('alphaRange');
  const brightness = document.getElementById('brightness');
  const brightnessValue = document.getElementById('brightnessValue');
  const format = document.getElementById('format');
  const output = document.getElementById('output');
  const alphaOverlay = document.getElementById('alphaOverlay');
  const brightnessTrack = document.getElementById('brightnessTrack');
  const swatches = document.getElementById('swatches');
  const presets = [
    '#000000', '#FFFFFF', '#FF0000', '#00FF00', '#0000FF', '#FFFF00',
    '#FF00FF', '#00FFFF', '#808080', '#C0C0C0', '#800000', '#008000',
    '#000080', '#FFA500', '#663399', '#2E8B57', '#1E90FF', '#DC143C'
  ];
  let hsvState = { h: 0, s: 0, v: 0 };

  function clampByte(value) {
    const n = Number.parseInt(String(value || '0'), 10);
    return Number.isFinite(n) ? Math.max(0, Math.min(255, n)) : 0;
  }

  function clampPercent(value) {
    const n = Number.parseFloat(String(value || '0'));
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  }

  function hexByte(value) {
    return clampByte(value).toString(16).toUpperCase().padStart(2, '0');
  }

  function normalizeHex(value) {
    const raw = String(value || '').trim().replace(/^#/, '').replace(/^0x/i, '');
    return /^[0-9A-Fa-f]{6}$/.test(raw) ? ('#' + raw.toUpperCase()) : color.value.toUpperCase();
  }

  function rgbFromHexValue(hx) {
    const clean = normalizeHex(hx).slice(1);
    return {
      r: Number.parseInt(clean.slice(0, 2), 16),
      g: Number.parseInt(clean.slice(2, 4), 16),
      b: Number.parseInt(clean.slice(4, 6), 16)
    };
  }

  function rgbToHsv(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    let h = hsvState.h || 0;
    if (delta !== 0) {
      if (max === r) h = ((g - b) / delta) % 6;
      else if (max === g) h = (b - r) / delta + 2;
      else h = (r - g) / delta + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    const s = max === 0 ? 0 : delta / max;
    return { h, s, v: max };
  }

  function hsvToRgb(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (h < 60) { r1 = c; g1 = x; }
    else if (h < 120) { r1 = x; g1 = c; }
    else if (h < 180) { g1 = c; b1 = x; }
    else if (h < 240) { g1 = x; b1 = c; }
    else if (h < 300) { r1 = x; b1 = c; }
    else { r1 = c; b1 = x; }
    return {
      r: Math.round((r1 + m) * 255),
      g: Math.round((g1 + m) * 255),
      b: Math.round((b1 + m) * 255)
    };
  }

  function hexFromRgb(r, g, b) {
    return '#' + hexByte(r) + hexByte(g) + hexByte(b);
  }

  function hexFromChannels() {
    return hexFromRgb(red.value, green.value, blue.value);
  }

  function fullBrightnessHex() {
    const rgb = hsvToRgb(hsvState.h || 0, hsvState.s || 0, 1);
    return hexFromRgb(rgb.r, rgb.g, rgb.b);
  }

  function formatValue(fmt, hx, a) {
    const rgb = rgbFromHexValue(hx);
    const r = rgb.r;
    const g = rgb.g;
    const b = rgb.b;
    const av = clampByte(a);
    const bare = normalizeHex(hx).slice(1);
    const decimal = (r << 16) + (g << 8) + b;
    const alphaNormalized = (av / 255).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
    if (fmt === 'hex-0x') return '0x' + bare;
    if (fmt === 'decimal-rgb-int') return String(decimal);
    if (fmt === 'rgb-function') return 'rgb(' + r + ', ' + g + ', ' + b + ')';
    if (fmt === 'rgba-function') return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alphaNormalized + ')';
    if (fmt === 'c-rgb-list') return r + ', ' + g + ', ' + b;
    if (fmt === 'c-rgba-list') return r + ', ' + g + ', ' + b + ', ' + av;
    if (fmt === 'c-rgb-brace') return '{ ' + r + ', ' + g + ', ' + b + ' }';
    if (fmt === 'c-rgba-brace') return '{ ' + r + ', ' + g + ', ' + b + ', ' + av + ' }';
    if (fmt === 'cvi-make-color') return 'MakeColor(' + r + ', ' + g + ', ' + b + ')';
    if (fmt === 'vba-rgb') return 'RGB(' + r + ', ' + g + ', ' + b + ')';
    return normalizeHex(hx);
  }

  function renderAll() {
    const hx = normalizeHex(color.value);
    const rgb = rgbFromHexValue(hx);
    const a = clampByte(alpha.value);
    hex.value = hx;
    color.value = hx;
    red.value = String(rgb.r);
    green.value = String(rgb.g);
    blue.value = String(rgb.b);
    alpha.value = String(a);
    alphaRange.value = String(a);
    brightness.value = String(Math.round((hsvState.v || 0) * 100));
    brightnessValue.value = brightness.value;
    const rgba = 'rgba(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ', ' + (a / 255) + ')';
    alphaOverlay.style.background = rgba;
    brightnessTrack.style.setProperty('--cvi-current-color', fullBrightnessHex());
    output.value = formatValue(format.value, hx, a);
  }

  function setColorFromHex(value, updateHsv) {
    const hx = normalizeHex(value);
    color.value = hx;
    if (updateHsv) {
      const rgb = rgbFromHexValue(hx);
      hsvState = rgbToHsv(rgb.r, rgb.g, rgb.b);
    }
    renderAll();
  }

  function setColorFromBrightness(value) {
    hsvState.v = clampPercent(value) / 100;
    const rgb = hsvToRgb(hsvState.h || 0, hsvState.s || 0, hsvState.v || 0);
    setColorFromHex(hexFromRgb(rgb.r, rgb.g, rgb.b), false);
  }

  color.addEventListener('input', () => setColorFromHex(color.value, true));
  hex.addEventListener('input', () => setColorFromHex(hex.value, true));
  red.addEventListener('input', () => setColorFromHex(hexFromChannels(), true));
  green.addEventListener('input', () => setColorFromHex(hexFromChannels(), true));
  blue.addEventListener('input', () => setColorFromHex(hexFromChannels(), true));
  alpha.addEventListener('input', renderAll);
  alphaRange.addEventListener('input', () => {
    alpha.value = alphaRange.value;
    renderAll();
  });
  brightness.addEventListener('input', () => setColorFromBrightness(brightness.value));
  brightnessValue.addEventListener('input', () => setColorFromBrightness(brightnessValue.value));
  format.addEventListener('change', renderAll);

  document.getElementById('insertBtn').addEventListener('click', () =>
    vscode.postMessage({ type: 'insertColor', text: output.value })
  );
  document.getElementById('copyBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(output.value);
    } catch {
      // Clipboard API may be unavailable; extension host handles copy fallback
    }
    vscode.postMessage({ type: 'copyColor', text: output.value });
  });
  document.getElementById('cancelBtn').addEventListener('click', () =>
    vscode.postMessage({ type: 'cancel' })
  );

  swatches.innerHTML = presets
    .map((preset) => '<button type="button" class="swatch" title="' + preset + '" data-color="' + preset + '" style="background:' + preset + '"></button>')
    .join('');
  swatches.querySelectorAll('.swatch').forEach((button) =>
    button.addEventListener('click', () => setColorFromHex(button.getAttribute('data-color'), true))
  );

  setColorFromHex(initialState.initialHex || '#000000', true);
}());
