(function () {
  const hasDom = typeof document !== 'undefined';
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: function () {} };
  const $ = function (id) { return hasDom ? document.getElementById(id) : null; };

  function cleanToken(text) {
    return String(text || '').trim().replace(/_/g, '');
  }

  function widthValue() {
    const selected = $('bitWidth') && $('bitWidth').value === 'custom'
      ? $('customWidth').value
      : ($('bitWidth') ? $('bitWidth').value : '32');
    const n = Number.parseInt(selected, 10);
    return Number.isFinite(n) && n > 0 ? Math.min(256, n) : 32;
  }

  function maskFor(width) {
    return width <= 0 ? 0n : ((1n << BigInt(width)) - 1n);
  }

  function parseBigIntLiteral(text, baseMode) {
    let s = cleanToken(text);
    if (!s) return undefined;
    let sign = 1n;
    if (s[0] === '-') {
      sign = -1n;
      s = s.slice(1);
    } else if (s[0] === '+') {
      s = s.slice(1);
    }
    s = s.replace(/[uUlL]+$/g, '');
    let base = baseMode || 'auto';
    if (base === 'auto') {
      if (/^0x[0-9a-f]+$/i.test(s)) base = 'hex';
      else if (/^0b[01]+$/i.test(s)) base = 'bin';
      else if (/^0o[0-7]+$/i.test(s)) base = 'oct';
      else if (/^[01]+b$/i.test(s)) {
        base = 'bin';
        s = s.slice(0, -1);
      } else {
        base = 'dec';
      }
    }
    if (base === 'hex') s = s.replace(/^0x/i, '');
    if (base === 'bin') s = s.replace(/^0b/i, '').replace(/b$/i, '');
    if (base === 'oct') s = s.replace(/^0o/i, '');
    if (base === 'dec' && !/^\d+$/.test(s)) return undefined;
    if (base === 'hex' && !/^[0-9a-f]+$/i.test(s)) return undefined;
    if (base === 'bin' && !/^[01]+$/.test(s)) return undefined;
    if (base === 'oct' && !/^[0-7]+$/.test(s)) return undefined;
    try {
      const prefix = base === 'hex' ? '0x' : base === 'bin' ? '0b' : base === 'oct' ? '0o' : '';
      return sign * BigInt(prefix + s);
    } catch {
      return undefined;
    }
  }

  function twosComplementValue(value, width) {
    return value & maskFor(width);
  }

  function signedFromUnsigned(value, width) {
    const signBit = 1n << BigInt(width - 1);
    return (value & signBit) ? value - (1n << BigInt(width)) : value;
  }

  function padBits(bits, width) {
    return bits.length >= width ? bits.slice(-width) : '0'.repeat(width - bits.length) + bits;
  }

  function binMsb(value, width) {
    return padBits((value & maskFor(width)).toString(2), width);
  }

  function groupBits(bits) {
    return String(bits).replace(/(.{4})/g, '$1 ').trim();
  }

  function binaryToGrayValue(value) {
    return value ^ (value >> 1n);
  }

  function grayToBinaryValue(gray) {
    let value = gray;
    for (let shift = 1n; shift < 512n; shift <<= 1n) value ^= (value >> shift);
    return value;
  }

  function hexValue(value, width) {
    const digits = Math.max(1, Math.ceil(width / 4));
    return '0x' + (value & maskFor(width)).toString(16).toUpperCase().padStart(digits, '0');
  }

  function octValue(value) {
    return '0o' + value.toString(8);
  }

  function bytesOf(value, width) {
    const count = Math.max(1, Math.ceil(width / 8));
    const out = [];
    let v = value & maskFor(width);
    for (let i = 0; i < count; i += 1) {
      out.unshift(Number(v & 0xFFn));
      v >>= 8n;
    }
    return out;
  }

  function byteHex(byte) {
    return '0x' + Number(byte & 255).toString(16).toUpperCase().padStart(2, '0');
  }

  function computeBaseConversion(opts) {
    const width = opts && opts.width !== undefined ? opts.width : widthValue();
    const base = opts && opts.base !== undefined ? opts.base : ($('inputBase') ? $('inputBase').value : 'auto');
    const rawInput = opts && opts.input !== undefined ? opts.input : ($('numberInput') ? $('numberInput').value : '');
    let parsed = parseBigIntLiteral(rawInput, base === 'gray' ? 'bin' : base);
    if (parsed === undefined) return { error: 'Unsupported number format.' };
    if (base === 'gray') parsed = grayToBinaryValue(parsed);
    const unsigned = twosComplementValue(parsed, width);
    const signedMode = opts && opts.signed !== undefined ? Boolean(opts.signed) : ($('signedMode') && $('signedMode').value === 'signed');
    const display = signedMode ? signedFromUnsigned(unsigned, width) : unsigned;
    const bits = binMsb(unsigned, width);
    const grayBits = binMsb(binaryToGrayValue(unsigned), width);
    return {
      width,
      parsed,
      unsigned,
      display,
      dec: display.toString(10),
      hex: hexValue(unsigned, width),
      binmsb: '0b' + groupBits(bits),
      binlsb: '0b' + groupBits(bits.split('').reverse().join('')),
      gray: '0b' + groupBits(grayBits),
      oct: octValue(unsigned),
      byteshex: bytesOf(unsigned, width).map(byteHex).join(', ')
    };
  }

  function conversionOutputs() {
    return computeBaseConversion({});
  }

  function updateConversion() {
    const out = conversionOutputs();
    if (out.error) {
      ['outDec', 'outHex', 'outBinMsb', 'outBinLsb', 'outGray', 'outOct', 'outBytes'].forEach(function (id) {
        const el = $(id);
        if (el) el.textContent = out.error;
      });
      return;
    }
    $('outDec').textContent = out.dec;
    $('outHex').textContent = out.hex;
    $('outBinMsb').textContent = out.binmsb;
    $('outBinLsb').textContent = out.binlsb;
    $('outGray').textContent = out.gray;
    $('outOct').textContent = out.oct;
    $('outBytes').textContent = out.byteshex;
  }

  function selectedConversionValue() {
    const out = conversionOutputs();
    if (out.error) return '';
    const key = $('insertFormat') ? $('insertFormat').value : 'dec';
    return out[key] || out.dec || '';
  }

  function computeBitOperation(opts) {
    const width = (opts && opts.width !== undefined ? opts.width : Number.parseInt($('opWidth') ? $('opWidth').value : '32', 10)) || 32;
    const m = maskFor(width);
    const a = parseBigIntLiteral(opts && opts.a !== undefined ? opts.a : ($('opA') ? $('opA').value : ''), 'auto');
    const bRaw = parseBigIntLiteral(opts && opts.b !== undefined ? opts.b : ($('opB') ? $('opB').value : ''), 'auto');
    if (a === undefined || bRaw === undefined) return { error: 'Unsupported A or B value.' };
    const A = a & m;
    const B = bRaw & m;
    const shift = Number(bRaw % BigInt(width || 1));
    let r = 0n;
    const op = (opts && opts.op) || ($('bitOperation') ? $('bitOperation').value : 'and');
    if (op === 'and') r = A & B;
    else if (op === 'or') r = A | B;
    else if (op === 'xor') r = A ^ B;
    else if (op === 'not') r = ~A;
    else if (op === 'shl') r = A << BigInt(shift);
    else if (op === 'shr') r = A >> BigInt(shift);
    else if (op === 'rol') r = ((A << BigInt(shift)) | (A >> BigInt(width - shift))) & m;
    else if (op === 'ror') r = ((A >> BigInt(shift)) | (A << BigInt(width - shift))) & m;
    else if (op === 'mask') r = A & ((1n << BigInt(Math.max(0, shift))) - 1n);
    r &= m;
    return { width, value: r, dec: r.toString(10), hex: hexValue(r, width), bin: '0b' + groupBits(binMsb(r, width)) };
  }

  function opResult() {
    return computeBitOperation({});
  }

  function updateOps() {
    const out = opResult();
    if (out.error) {
      $('opDec').textContent = out.error;
      $('opHex').textContent = out.error;
      $('opBin').textContent = out.error;
      return;
    }
    $('opDec').textContent = out.dec;
    $('opHex').textContent = out.hex;
    $('opBin').textContent = out.bin;
  }

  function parseByteTokens(text) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    const normalized = raw.replace(/[{},;|\[\]()]/g, ' ');
    const tokens = normalized.split(/\s+/).filter(Boolean);
    const out = [];
    for (const token of tokens) {
      const v = parseBigIntLiteral(token, 'auto');
      if (v === undefined) return undefined;
      out.push(Number(v & 0xFFn));
    }
    return out;
  }

  function bytesFromArrayInput(rawOverride, modeOverride) {
    const raw = rawOverride !== undefined ? rawOverride : ($('arrayInput') ? $('arrayInput').value : '');
    const mode = modeOverride !== undefined ? modeOverride : ($('arrayInputMode') ? $('arrayInputMode').value : 'auto');
    if (mode === 'text') return Array.from(raw).map(function (ch) { return ch.codePointAt(0) & 0xFF; });
    if (mode === 'binaryString') {
      const clean = raw.replace(/[^01]/g, '');
      const out = [];
      for (let i = 0; i < clean.length; i += 8) {
        const chunk = clean.slice(i, i + 8);
        if (chunk) out.push(Number.parseInt(chunk.padEnd(8, '0'), 2));
      }
      return out;
    }
    return parseByteTokens(raw);
  }

  function byteBits(byte) {
    return Number(byte & 255).toString(2).padStart(8, '0');
  }

  function aggregateBytes(bytes, endian) {
    let v = 0n;
    const seq = endian === 'little' ? bytes.slice().reverse() : bytes;
    for (const byte of seq) {
      v = (v << 8n) | BigInt(byte & 255);
    }
    return v;
  }

  function computeByteArray(opts) {
    const bytes = bytesFromArrayInput(
      opts && opts.raw !== undefined ? opts.raw : undefined,
      opts && opts.inputMode !== undefined ? opts.inputMode : undefined
    );
    if (!bytes) return { error: 'Unsupported byte array.' };
    const source = bytes.map(function (v, i) { return { byte: v, sourceIndex: i }; });
    const direction = opts && opts.direction !== undefined ? opts.direction : ($('arrayDirection') ? $('arrayDirection').value : 'normal');
    if (direction === 'reverse') source.reverse();
    const bitOrder = opts && opts.bitOrder !== undefined ? opts.bitOrder : ($('bitOrder') ? $('bitOrder').value : 'msb');
    const orderedBits = source.map(function (entry) {
      const bits = byteBits(entry.byte);
      return bitOrder === 'lsb' ? bits.split('').reverse().join('') : bits;
    });
    const endian = opts && opts.aggregateEndian !== undefined ? opts.aggregateEndian : ($('aggregateEndian') ? $('aggregateEndian').value : 'big');
    const aggregate = aggregateBytes(source.map(function (e) { return e.byte; }), endian);
    return {
      source,
      bitOrder,
      bytesText: source.map(function (e) { return byteHex(e.byte); }).join(', '),
      bitsText: orderedBits.join(' '),
      decText: aggregate.toString(10),
      hexText: '0x' + aggregate.toString(16).toUpperCase()
    };
  }

  function updateArray() {
    const res = computeByteArray({});
    if (res.error) {
      ['arrayBytes', 'arrayBits', 'arrayDec', 'arrayHex'].forEach(function (id) {
        $(id).textContent = res.error;
      });
      $('arrayRows').innerHTML = '';
      return;
    }
    $('arrayBytes').textContent = res.bytesText;
    $('arrayBits').textContent = res.bitsText;
    $('arrayDec').textContent = res.decText;
    $('arrayHex').textContent = res.hexText;
    $('arrayRows').innerHTML = res.source.map(function (e, i) {
      const bits = byteBits(e.byte);
      const selected = res.bitOrder === 'lsb' ? bits.split('').reverse().join('') : bits;
      return '<tr><td>' + i + '</td><td>' + e.sourceIndex + '</td><td>' + e.byte + '</td><td>' + byteHex(e.byte) + '</td><td>' + bits + '</td><td>' + selected + '</td></tr>';
    }).join('');
  }

  function refreshAll() {
    updateConversion();
    updateOps();
    updateArray();
  }

  function bind(id, cb) {
    const el = $(id);
    if (!el) return;
    ['input', 'change', 'keyup', 'compositionend'].forEach(function (evt) {
      el.addEventListener(evt, cb);
    });
    el.addEventListener('paste', function () {
      setTimeout(cb, 0);
    });
  }

  if (hasDom) {
    ['numberInput', 'inputBase', 'bitWidth', 'customWidth', 'signedMode', 'insertFormat'].forEach(function (id) {
      bind(id, updateConversion);
    });
    ['opA', 'opB', 'bitOperation', 'opWidth'].forEach(function (id) {
      bind(id, updateOps);
    });
    ['arrayInput', 'arrayInputMode', 'arrayDirection', 'bitOrder', 'aggregateEndian'].forEach(function (id) {
      bind(id, updateArray);
    });

    document.querySelectorAll('.tab').forEach(function (button) {
      button.addEventListener('click', function () {
        const mode = button.getAttribute('data-mode') || 'convert';
        document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('active', b === button); });
        $('panelConvert').hidden = mode !== 'convert';
        $('panelOps').hidden = mode !== 'ops';
        $('panelArray').hidden = mode !== 'array';
        refreshAll();
      });
    });

    function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text || '');
      } catch {
        // ignore
      }
      vscode.postMessage({ type: 'copyNumberValue', text: text || '' });
    }

    $('copyConversion').addEventListener('click', function () {
      const out = conversionOutputs();
      if (out.error) return;
      copyText('dec: ' + out.dec + '\nhex: ' + out.hex + '\nbin MSB: ' + out.binmsb + '\nbin LSB: ' + out.binlsb + '\ngray: ' + out.gray + '\nbytes: ' + out.byteshex);
    });
    $('insertConversion').addEventListener('click', function () {
      vscode.postMessage({ type: 'insertNumberValue', text: selectedConversionValue() });
    });
    $('copyOp').addEventListener('click', function () {
      const out = opResult();
      if (!out.error) copyText(out.hex);
    });
    $('insertOp').addEventListener('click', function () {
      const out = opResult();
      if (!out.error) vscode.postMessage({ type: 'insertNumberValue', text: out.hex });
    });
    $('copyArray').addEventListener('click', function () {
      copyText('bytes: ' + $('arrayBytes').textContent + '\nbits: ' + $('arrayBits').textContent + '\ndec: ' + $('arrayDec').textContent + '\nhex: ' + $('arrayHex').textContent);
    });
    $('insertArray').addEventListener('click', function () {
      vscode.postMessage({ type: 'insertNumberValue', text: $('arrayBits').textContent || '' });
    });

    refreshAll();
    setTimeout(refreshAll, 0);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refreshAll);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      cleanToken,
      maskFor,
      parseBigIntLiteral,
      twosComplementValue,
      signedFromUnsigned,
      padBits,
      binMsb,
      groupBits,
      binaryToGrayValue,
      grayToBinaryValue,
      hexValue,
      octValue,
      bytesOf,
      byteHex,
      parseByteTokens,
      bytesFromArrayInput,
      byteBits,
      aggregateBytes,
      computeBaseConversion,
      computeBitOperation,
      computeByteArray
    };
  }
}());
