(function () {
  'use strict';

  const hasDom = typeof document !== 'undefined';
  const stateEl = hasDom ? document.getElementById('cvi-initial-state') : null;
  const initialState = stateEl ? JSON.parse(stateEl.textContent || '{}') : {};

  const vscode = (typeof acquireVsCodeApi === 'function') ? acquireVsCodeApi() : { postMessage: function () {} };
  const initialText = initialState.initialText ?? 'A';
  const tableData = initialState.tableData || [];

  function byId(id) {
    return hasDom ? document.getElementById(id) : null;
  }

  const textInput = byId('textInput');
  const textEncoding = byId('textEncoding');
  const valueFormat = byId('valueFormat');
  const separator = byId('separator');
  const valuesOutput = byId('valuesOutput');
  const numericInput = byId('numericInput');
  const numericBase = byId('numericBase');
  const numericEncoding = byId('numericEncoding');
  const decodedOutput = byId('decodedOutput');
  const decodedCount = byId('decodedCount');
  const tableRange = byId('tableRange');
  const tableFilter = byId('tableFilter');
  const asciiRows = byId('asciiRows');
  const referenceCount = byId('referenceCount');
  const textPanel = byId('textToValuesPanel');
  const valuesPanel = byId('valuesToTextPanel');

  function clampByte(value) {
    return Math.max(0, Math.min(255, Number(value) || 0));
  }

  function toHex(value, width) {
    return '0x' + Number(value).toString(16).toUpperCase().padStart(width || 2, '0');
  }

  function toBin(value, width) {
    return '0b' + Number(value).toString(2).padStart(width || 8, '0');
  }

  function htmlEsc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function utf8EncodeCodePoint(codePoint) {
    if (codePoint <= 0x7F) return [codePoint];
    if (codePoint <= 0x7FF) return [0xC0 | (codePoint >> 6), 0x80 | (codePoint & 0x3F)];
    if (codePoint <= 0xFFFF) return [0xE0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3F), 0x80 | (codePoint & 0x3F)];
    return [0xF0 | (codePoint >> 18), 0x80 | ((codePoint >> 12) & 0x3F), 0x80 | ((codePoint >> 6) & 0x3F), 0x80 | (codePoint & 0x3F)];
  }

  function utf8BytesForString(text) {
    const bytes = [];
    for (const ch of Array.from(String(text || ''))) {
      bytes.push.apply(bytes, utf8EncodeCodePoint(ch.codePointAt(0) || 0));
    }
    return bytes;
  }

  function stringFromUtf8Bytes(values) {
    const bytes = values.map(clampByte);
    const codePoints = [];
    for (let i = 0; i < bytes.length; ) {
      const b0 = bytes[i++];
      if (b0 < 0x80) {
        codePoints.push(b0);
        continue;
      }
      if ((b0 & 0xE0) === 0xC0 && i < bytes.length) {
        const b1 = bytes[i++];
        codePoints.push(((b0 & 0x1F) << 6) | (b1 & 0x3F));
        continue;
      }
      if ((b0 & 0xF0) === 0xE0 && i + 1 < bytes.length) {
        const b1 = bytes[i++];
        const b2 = bytes[i++];
        codePoints.push(((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F));
        continue;
      }
      if ((b0 & 0xF8) === 0xF0 && i + 2 < bytes.length) {
        const b1 = bytes[i++];
        const b2 = bytes[i++];
        const b3 = bytes[i++];
        codePoints.push(((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F));
        continue;
      }
      codePoints.push(0xFFFD);
    }
    try {
      return String.fromCodePoint.apply(String, codePoints);
    } catch {
      return '';
    }
  }

  function valuesFromText(text, mode) {
    const value = String(text == null ? '' : text);
    if (mode === 'utf8') return utf8BytesForString(value);
    if (mode === 'utf16') {
      const out = [];
      for (let i = 0; i < value.length; i += 1) out.push(value.charCodeAt(i));
      return out;
    }
    return Array.from(value).map(function (ch) {
      return ch.codePointAt(0) || 0;
    });
  }

  function separatorValue() {
    const value = separator ? separator.value : 'space';
    if (value === 'comma') return ', ';
    if (value === 'semicolon') return '; ';
    if (value === 'newline') return '\n';
    return ' ';
  }

  function formatValue(value, format) {
    if (format === 'hexadecimal') return toHex(value, value > 0xFFFF ? 6 : value > 0xFF ? 4 : 2);
    if (format === 'binary') return toBin(value, value > 0xFF ? 16 : 8);
    return String(value);
  }

  function normalizeNumericToken(token, base) {
    const clean = String(token || '').trim().replace(/[,;]+$/g, '').replace(/_/g, '');
    if (!clean) return undefined;
    const m = clean.match(/^([+-]?)(.*)$/);
    const sign = m && m[1] === '-' ? -1 : 1;
    const body = m ? m[2] : clean;
    let n;
    if (base === 'hexadecimal' || /^0x[0-9a-f]+$/i.test(body) || /^[0-9a-f]+h$/i.test(body)) {
      const hex = body.replace(/^0x/i, '').replace(/h$/i, '');
      if (!/^[0-9a-f]+$/i.test(hex)) return undefined;
      n = parseInt(hex, 16);
    } else if (base === 'binary' || /^0b[01]+$/i.test(body) || /^[01]+b$/i.test(body)) {
      const bin = body.replace(/^0b/i, '').replace(/b$/i, '');
      if (!/^[01]+$/.test(bin)) return undefined;
      n = parseInt(bin, 2);
    } else {
      if (!/^[0-9]+$/.test(body)) return undefined;
      n = parseInt(body, 10);
    }
    return Number.isFinite(n) ? sign * n : undefined;
  }

  function parseValues(text, base) {
    const tokens = String(text || '').trim().split(/[\s,;|]+/).filter(Boolean);
    const out = [];
    for (const token of tokens) {
      const value = normalizeNumericToken(token, base);
      if (value === undefined) return undefined;
      out.push(value);
    }
    return out;
  }

  function textFromValues(values, mode) {
    try {
      if (mode === 'utf8') return stringFromUtf8Bytes(values);
      if (mode === 'utf16') return String.fromCharCode.apply(String, values);
      return String.fromCodePoint.apply(String, values);
    } catch {
      return '';
    }
  }

  function updateTextToValues() {
    if (!textInput || !valuesOutput) return;
    try {
      const values = valuesFromText(textInput.value, textEncoding ? textEncoding.value : 'codepoint');
      valuesOutput.value = values
        .map(function (v) {
          return formatValue(v, valueFormat ? valueFormat.value : 'decimal');
        })
        .join(separatorValue());
    } catch (error) {
      valuesOutput.value = 'Conversion error: ' + String(error && error.message ? error.message : error);
    }
  }

  function updateValuesToText() {
    if (!numericInput || !decodedOutput || !decodedCount) return;
    const values = parseValues(numericInput.value, numericBase ? numericBase.value : 'auto');
    if (!values || !values.length) {
      decodedOutput.value = '';
      decodedCount.value = '0 value';
      return;
    }
    decodedOutput.value = textFromValues(values, numericEncoding ? numericEncoding.value : 'codepoint');
    decodedCount.value = String(values.length) + (values.length === 1 ? ' value' : ' values');
  }

  function rowHtml(row) {
    return (
      '<tr><td>' + htmlEsc(row.char) +
      '</td><td>' + htmlEsc(row.name) +
      '</td><td>' + htmlEsc(row.dec) +
      '</td><td>' + htmlEsc(row.hex) +
      '</td><td>' + htmlEsc(row.binary) +
      '</td><td>' + htmlEsc(row.cEscape) +
      '</td><td>' + htmlEsc(row.utf8) +
      '</td><td>' + htmlEsc(row.utf16) +
      '</td></tr>'
    );
  }

  function updateAsciiTable() {
    if (!asciiRows) return;
    const limit = tableRange && tableRange.value === 'latin1' ? 256 : 128;
    const filter = tableFilter ? tableFilter.value.trim().toLowerCase() : '';
    const rows = [];
    for (let i = 0; i < limit; i += 1) {
      const row = tableData[i];
      if (!row) continue;
      const hay = [row.char, row.name, row.dec, row.hex, row.binary, row.cEscape, row.utf8, row.utf16].join(' ').toLowerCase();
      if (filter && hay.indexOf(filter) < 0) continue;
      rows.push(row);
    }
    asciiRows.innerHTML = rows.length ? rows.map(rowHtml).join('') : '<tr><td colspan="8" class="warning">No matching character.</td></tr>';
    if (referenceCount) referenceCount.textContent = String(rows.length) + (rows.length === 1 ? ' row' : ' rows');
  }

  function copyText(value) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value || '');
    } catch {
      // ignore
    }
    vscode.postMessage({ type: 'copyCharacterValue', text: value || '' });
  }

  function bindLiveUpdate(element, callback) {
    if (!element) return;
    ['input', 'change', 'keyup', 'compositionend'].forEach(function (eventName) {
      element.addEventListener(eventName, callback);
    });
    element.addEventListener('paste', function () {
      setTimeout(callback, 0);
    });
  }

  function setMode(mode) {
    const isTextMode = mode !== 'valuesToText';
    if (textPanel) textPanel.hidden = !isTextMode;
    if (valuesPanel) valuesPanel.hidden = isTextMode;
    document.querySelectorAll('.mode-tab').forEach(function (button) {
      button.classList.toggle('active', button.getAttribute('data-mode') === (isTextMode ? 'textToValues' : 'valuesToText'));
    });
    if (isTextMode) updateTextToValues();
    else updateValuesToText();
  }

  function refreshAllConverters() {
    updateTextToValues();
    updateValuesToText();
    updateAsciiTable();
  }

  if (hasDom) {
    if (textInput && !textInput.value) textInput.value = initialText;
    if (numericInput && !numericInput.value) numericInput.value = valuesFromText(initialText, 'codepoint').join(' ');
    [textInput, textEncoding, valueFormat, separator].forEach(function (el) {
      bindLiveUpdate(el, updateTextToValues);
    });
    [numericInput, numericBase, numericEncoding].forEach(function (el) {
      bindLiveUpdate(el, updateValuesToText);
    });
    [tableRange, tableFilter].forEach(function (el) {
      bindLiveUpdate(el, updateAsciiTable);
    });
    document.querySelectorAll('.mode-tab').forEach(function (button) {
      button.addEventListener('click', function () {
        setMode(button.getAttribute('data-mode') || 'textToValues');
      });
    });

    const copyValues = byId('copyValues');
    if (copyValues) copyValues.addEventListener('click', function () { copyText(valuesOutput ? valuesOutput.value : ''); });
    const copyDecoded = byId('copyDecoded');
    if (copyDecoded) copyDecoded.addEventListener('click', function () { copyText(decodedOutput ? decodedOutput.value : ''); });
    const insertValues = byId('insertValues');
    if (insertValues) insertValues.addEventListener('click', function () { vscode.postMessage({ type: 'insertCharacterValue', text: valuesOutput ? valuesOutput.value : '' }); });
    const insertDecoded = byId('insertDecoded');
    if (insertDecoded) insertDecoded.addEventListener('click', function () { vscode.postMessage({ type: 'insertCharacterValue', text: decodedOutput ? decodedOutput.value : '' }); });

    refreshAllConverters();
    setTimeout(refreshAllConverters, 0);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refreshAllConverters);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      clampByte,
      toHex,
      toBin,
      htmlEsc,
      utf8EncodeCodePoint,
      utf8BytesForString,
      stringFromUtf8Bytes,
      valuesFromText,
      formatValue,
      normalizeNumericToken,
      parseValues,
      textFromValues
    };
  }
}());
