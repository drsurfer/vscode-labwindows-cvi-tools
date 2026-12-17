(function () {
  const hasDom = typeof document !== 'undefined';
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: function () {} };
  const $ = function (id) { return hasDom ? document.getElementById(id) : null; };

  function splitNames(text) {
    return String(text || '')
      .split(/[\s,;]+/)
      .map(function (v) { return v.trim(); })
      .filter(Boolean)
      .map(function (v) { return v.replace(/[^A-Za-z0-9_]/g, '_'); })
      .filter(Boolean);
  }

  function unique(values) {
    const seen = new Set();
    return values.filter(function (v) {
      if (seen.has(v)) return false;
      seen.add(v);
      return true;
    });
  }

  function cIdent(v) {
    v = String(v || '').replace(/[^A-Za-z0-9_]/g, '_');
    return /^[A-Za-z_]/.test(v) ? v : ('_' + v);
  }

  function comboRows(n) {
    const rows = [];
    const total = Math.pow(2, Math.max(0, n));
    for (let i = 0; i < total; i++) {
      const bits = [];
      for (let b = n - 1; b >= 0; b--) bits.push((i >> b) & 1);
      rows.push(bits);
    }
    return rows;
  }

  const truthOutputs = new Map();
  function truthKey(bits) { return bits.join(''); }
  function getTruthFlags() { return unique(splitNames($('truthInputs').value)).slice(0, 10); }

  function renderTruthRows() {
    const flags = getTruthFlags();
    const rows = comboRows(flags.length);
    $('truthHead').innerHTML = '<tr>' + flags.map(function (f) { return '<th>' + f + '</th>'; }).join('') + '<th>' + cIdent($('truthOutputName').value || 'out') + '</th></tr>';
    $('truthBody').innerHTML = rows.map(function (bits) {
      const key = truthKey(bits);
      if (!truthOutputs.has(key)) truthOutputs.set(key, '0');
      return '<tr>' + bits.map(function (bit) { return '<td>' + bit + '</td>'; }).join('') + '<td><select class="row-output" data-key="' + key + '"><option value="0">0</option><option value="1">1</option><option value="X">X</option></select></td></tr>';
    }).join('');
    document.querySelectorAll('.row-output').forEach(function (sel) {
      sel.value = truthOutputs.get(sel.getAttribute('data-key')) || '0';
      sel.addEventListener('change', function () {
        truthOutputs.set(sel.getAttribute('data-key'), sel.value);
        updateTruthGenerated();
      });
    });
    updateTruthGenerated();
  }

  function termFor(flags, bits, lang) {
    if (lang === 'python') return flags.map(function (f, i) { return bits[i] ? f : ('not ' + f); }).join(' and ');
    return flags.map(function (f, i) { return bits[i] ? f : ('!' + f); }).join(' && ');
  }

  function maxTermFor(flags, bits) {
    return flags.map(function (f, i) { return bits[i] ? ('!' + f) : f; }).join(' || ');
  }

  function truthRowsWithValues(flagsArg, outputsArg) {
    const flags = flagsArg || getTruthFlags();
    const map = outputsArg || truthOutputs;
    return comboRows(flags.length).map(function (bits) {
      return { bits, out: map.get(truthKey(bits)) || '0' };
    });
  }

  function dnfExpr(lang, flagsArg, outputsArg) {
    const flags = flagsArg || getTruthFlags();
    const ones = truthRowsWithValues(flags, outputsArg).filter(function (r) { return r.out === '1'; });
    if (!flags.length) return '0';
    if (!ones.length) return lang === 'python' ? 'False' : '0';
    return ones.map(function (r) { return '(' + termFor(flags, r.bits, lang) + ')'; }).join(lang === 'python' ? ' or ' : ' || ');
  }

  function cnfExpr(flagsArg, outputsArg) {
    const flags = flagsArg || getTruthFlags();
    const zeros = truthRowsWithValues(flags, outputsArg).filter(function (r) { return r.out === '0'; });
    if (!flags.length) return '1';
    if (!zeros.length) return '1';
    return zeros.map(function (r) { return '(' + maxTermFor(flags, r.bits) + ')'; }).join(' && ');
  }

  function markdownTruth(flagsArg, outputNameArg, outputsArg) {
    const flags = flagsArg || getTruthFlags();
    const out = cIdent(outputNameArg !== undefined ? outputNameArg : ($('truthOutputName').value || 'out'));
    const header = '| ' + flags.concat([out]).join(' | ') + ' |';
    const sep = '| ' + flags.concat([out]).map(function () { return '---'; }).join(' | ') + ' |';
    const rows = truthRowsWithValues(flags, outputsArg).map(function (r) { return '| ' + r.bits.concat([r.out]).join(' | ') + ' |'; });
    return [header, sep].concat(rows).join('\n');
  }

  function csvTruth(flagsArg, outputNameArg, outputsArg) {
    const flags = flagsArg || getTruthFlags();
    const out = cIdent(outputNameArg !== undefined ? outputNameArg : ($('truthOutputName').value || 'out'));
    return [flags.concat([out]).join(',')].concat(truthRowsWithValues(flags, outputsArg).map(function (r) { return r.bits.concat([r.out]).join(','); })).join('\n');
  }

  function cLookup(flagsArg, outputNameArg, outputsArg) {
    const flags = flagsArg || getTruthFlags();
    const out = cIdent(outputNameArg !== undefined ? outputNameArg : ($('truthOutputName').value || 'out'));
    const rows = truthRowsWithValues(flags, outputsArg);
    const values = rows.map(function (r) { return r.out === 'X' ? '0' : r.out; }).join(', ');
    const maskLines = flags.map(function (f, i) {
      const shift = flags.length - 1 - i;
      return '    key |= (' + cIdent(f) + ' ? 1u : 0u) << ' + shift + ';';
    });
    return (
      'static const uint8_t ' + out + '_table[' + rows.length + '] = { ' + values + ' };\n\n' +
      'uint8_t compute_' + out + '(' + flags.map(function (f) { return 'uint8_t ' + cIdent(f); }).join(', ') + ')\n{\n' +
      '    uint8_t key = 0u;\n' + maskLines.join('\n') + '\n    return ' + out + '_table[key];\n}'
    );
  }

  function selectedTruthText() {
    const fmt = $('truthInsertFormat').value;
    if (fmt === 'pythonExpr') return dnfExpr('python');
    if (fmt === 'markdown') return markdownTruth();
    if (fmt === 'csv') return csvTruth();
    if (fmt === 'lookupC') return cLookup();
    return dnfExpr('c');
  }

  function updateTruthGenerated() {
    $('truthExpr').textContent = 'DNF: ' + dnfExpr('c') + '\nCNF: ' + cnfExpr();
    $('truthGenerated').value = selectedTruthText();
  }

  function setAllTruth(value) {
    truthRowsWithValues().forEach(function (r) { truthOutputs.set(truthKey(r.bits), value); });
    renderTruthRows();
  }

  function setTruthSafetyExample() {
    const flags = getTruthFlags();
    truthRowsWithValues().forEach(function (r) {
      const vals = {};
      flags.forEach(function (f, i) { vals[f] = r.bits[i]; });
      const allowed = vals.enable === 1 && vals.fault === 0;
      truthOutputs.set(truthKey(r.bits), allowed ? '1' : '0');
    });
    renderTruthRows();
  }

  function setTruthFirstOnly() {
    truthRowsWithValues().forEach(function (r) {
      truthOutputs.set(truthKey(r.bits), r.bits[0] === 1 ? '1' : '0');
    });
    renderTruthRows();
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text || '');
    } catch {
      // ignore
    }
    vscode.postMessage({ type: 'copyLogicValue', text: text || '' });
  }

  function insertText(text) {
    vscode.postMessage({ type: 'insertLogicValue', text: text || '' });
  }

  const mealyTransitions = new Map();
  const mooreTransitions = new Map();
  function transitionKey(state, input) { return state + '|' + input; }

  function selectHtml(className, value, states, key) {
    return '<select class="' + className + '" data-key="' + key + '">' + states.map(function (s) { return '<option value="' + s + '">' + s + '</option>'; }).join('') + '</select>';
  }

  function outputInputHtml(className, value, key) {
    return '<input class="' + className + '" data-key="' + key + '" value="' + String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '" />';
  }

  function getMealyStates() { return unique(splitNames($('mealyStates').value)).slice(0, 20); }
  function getMealyInputs() { return unique(splitNames($('mealyInputs').value)).slice(0, 20); }

  function renderMealy() {
    const states = getMealyStates();
    const inputs = getMealyInputs();
    $('mealyHead').innerHTML = '<tr><th>Current state</th><th>Input</th><th>Next state</th><th>Output</th></tr>';
    $('mealyBody').innerHTML = states.flatMap(function (st) {
      return inputs.map(function (inp) {
        const key = transitionKey(st, inp);
        const rec = mealyTransitions.get(key) || { next: st, output: $('mealyOutputDefault').value || '0' };
        mealyTransitions.set(key, rec);
        return '<tr><td>' + st + '</td><td>' + inp + '</td><td>' + selectHtml('mealy-next', rec.next, states, key) + '</td><td>' + outputInputHtml('mealy-output', rec.output, key) + '</td></tr>';
      });
    }).join('');
    document.querySelectorAll('.mealy-next').forEach(function (el) {
      el.value = (mealyTransitions.get(el.getAttribute('data-key')) || {}).next || states[0] || '';
      el.addEventListener('change', function () {
        const rec = mealyTransitions.get(el.getAttribute('data-key')) || {};
        rec.next = el.value;
        mealyTransitions.set(el.getAttribute('data-key'), rec);
        updateMealyGenerated();
      });
    });
    document.querySelectorAll('.mealy-output').forEach(function (el) {
      el.addEventListener('input', function () {
        const rec = mealyTransitions.get(el.getAttribute('data-key')) || {};
        rec.output = el.value;
        mealyTransitions.set(el.getAttribute('data-key'), rec);
        updateMealyGenerated();
      });
    });
    updateMealyGenerated();
  }

  function enumName(name) { return 'STATE_' + cIdent(name).toUpperCase(); }
  function eventName(name) { return 'EV_' + cIdent(name).toUpperCase(); }

  function buildMealyCode(states, inputs, transitionsMap) {
    const lines = [];
    lines.push('typedef enum');
    lines.push('{');
    states.forEach(function (s, i) { lines.push('    ' + enumName(s) + (i + 1 < states.length ? ',' : '')); });
    lines.push('} state_t;\n');
    lines.push('typedef enum');
    lines.push('{');
    inputs.forEach(function (s, i) { lines.push('    ' + eventName(s) + (i + 1 < inputs.length ? ',' : '')); });
    lines.push('} event_t;\n');
    lines.push('state_t mealy_step(state_t state, event_t event, int *output)');
    lines.push('{');
    lines.push('    if (output) *output = 0;');
    lines.push('    switch (state)');
    lines.push('    {');
    states.forEach(function (st) {
      lines.push('    case ' + enumName(st) + ':');
      lines.push('        switch (event)');
      lines.push('        {');
      inputs.forEach(function (inp) {
        const rec = transitionsMap.get(transitionKey(st, inp)) || { next: st, output: '0' };
        lines.push('        case ' + eventName(inp) + ': if (output) *output = ' + (rec.output || '0') + '; return ' + enumName(rec.next || st) + ';');
      });
      lines.push('        default: return state;');
      lines.push('        }');
    });
    lines.push('    default: return state;');
    lines.push('    }');
    lines.push('}');
    return lines.join('\n');
  }

  function updateMealyGenerated() {
    $('mealyGenerated').value = buildMealyCode(getMealyStates(), getMealyInputs(), mealyTransitions);
  }

  function mealyFaultExample() {
    const states = getMealyStates();
    const inputs = getMealyInputs();
    states.forEach(function (st) {
      inputs.forEach(function (inp) {
        const key = transitionKey(st, inp);
        const rec = mealyTransitions.get(key) || { next: st, output: '0' };
        if (inp.toLowerCase().includes('fault')) {
          rec.next = states.find(function (s) { return s.toLowerCase().includes('error'); }) || st;
          rec.output = '0';
        } else if (st.toLowerCase().includes('idle') && inp.toLowerCase().includes('start')) {
          rec.next = states.find(function (s) { return s.toLowerCase().includes('run'); }) || st;
          rec.output = '1';
        } else if (st.toLowerCase().includes('run') && inp.toLowerCase().includes('stop')) {
          rec.next = states.find(function (s) { return s.toLowerCase().includes('idle'); }) || st;
          rec.output = '0';
        }
        mealyTransitions.set(key, rec);
      });
    });
    renderMealy();
  }

  function getMooreStates() { return unique(splitNames($('mooreStates').value)).slice(0, 20); }
  function getMooreInputs() { return unique(splitNames($('mooreInputs').value)).slice(0, 20); }

  function parseMooreOutputMap(text) {
    const map = {};
    String(text || '').split(String.fromCharCode(10)).forEach(function (line) {
      const idx = String(line || '').indexOf(':');
      if (idx >= 0) {
        const name = cIdent(String(line).slice(0, idx).trim());
        const value = String(line).slice(idx + 1).trim() || '0';
        if (name) map[name] = value;
      }
    });
    return map;
  }

  function mooreOutputMap() {
    return parseMooreOutputMap($('mooreOutputs').value);
  }

  function renderMoore() {
    const states = getMooreStates();
    const inputs = getMooreInputs();
    $('mooreHead').innerHTML = '<tr><th>Current state</th><th>Input</th><th>Next state</th></tr>';
    $('mooreBody').innerHTML = states.flatMap(function (st) {
      return inputs.map(function (inp) {
        const key = transitionKey(st, inp);
        const next = mooreTransitions.get(key) || st;
        mooreTransitions.set(key, next);
        return '<tr><td>' + st + '</td><td>' + inp + '</td><td>' + selectHtml('moore-next', next, states, key) + '</td></tr>';
      });
    }).join('');
    document.querySelectorAll('.moore-next').forEach(function (el) {
      el.value = mooreTransitions.get(el.getAttribute('data-key')) || states[0] || '';
      el.addEventListener('change', function () {
        mooreTransitions.set(el.getAttribute('data-key'), el.value);
        updateMooreGenerated();
      });
    });
    updateMooreGenerated();
  }

  function buildMooreCode(states, inputs, outs, transitionsMap) {
    const lines = [];
    lines.push('typedef enum');
    lines.push('{');
    states.forEach(function (s, i) { lines.push('    ' + enumName(s) + (i + 1 < states.length ? ',' : '')); });
    lines.push('} state_t;\n');
    lines.push('typedef enum');
    lines.push('{');
    inputs.forEach(function (s, i) { lines.push('    ' + eventName(s) + (i + 1 < inputs.length ? ',' : '')); });
    lines.push('} event_t;\n');
    lines.push('int moore_output(state_t state)');
    lines.push('{');
    lines.push('    switch (state)');
    lines.push('    {');
    states.forEach(function (st) { lines.push('    case ' + enumName(st) + ': return ' + (outs[cIdent(st)] || '0') + ';'); });
    lines.push('    default: return 0;');
    lines.push('    }');
    lines.push('}\n');
    lines.push('state_t moore_step(state_t state, event_t event)');
    lines.push('{');
    lines.push('    switch (state)');
    lines.push('    {');
    states.forEach(function (st) {
      lines.push('    case ' + enumName(st) + ':');
      lines.push('        switch (event)');
      lines.push('        {');
      inputs.forEach(function (inp) {
        const next = transitionsMap.get(transitionKey(st, inp)) || st;
        lines.push('        case ' + eventName(inp) + ': return ' + enumName(next) + ';');
      });
      lines.push('        default: return state;');
      lines.push('        }');
    });
    lines.push('    default: return state;');
    lines.push('    }');
    lines.push('}');
    return lines.join('\n');
  }

  function updateMooreGenerated() {
    $('mooreGenerated').value = buildMooreCode(getMooreStates(), getMooreInputs(), mooreOutputMap(), mooreTransitions);
  }

  function mooreFaultExample() {
    const states = getMooreStates();
    const inputs = getMooreInputs();
    states.forEach(function (st) {
      inputs.forEach(function (inp) {
        let next = st;
        if (inp.toLowerCase().includes('fault')) next = states.find(function (s) { return s.toLowerCase().includes('error'); }) || st;
        else if (st.toLowerCase().includes('idle') && inp.toLowerCase().includes('start')) next = states.find(function (s) { return s.toLowerCase().includes('run'); }) || st;
        else if (st.toLowerCase().includes('run') && inp.toLowerCase().includes('stop')) next = states.find(function (s) { return s.toLowerCase().includes('idle'); }) || st;
        mooreTransitions.set(transitionKey(st, inp), next);
      });
    });
    renderMoore();
  }

  if (hasDom) {
    document.querySelectorAll('.tab').forEach(function (button) {
      button.addEventListener('click', function () {
        const mode = button.getAttribute('data-mode') || 'truth';
        document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('active', b === button); });
        $('panelTruth').hidden = mode !== 'truth';
        $('panelMealy').hidden = mode !== 'mealy';
        $('panelMoore').hidden = mode !== 'moore';
        if (mode === 'truth') renderTruthRows();
        if (mode === 'mealy') renderMealy();
        if (mode === 'moore') renderMoore();
      });
    });

    ['truthInputs', 'truthOutputName', 'truthInsertFormat'].forEach(function (id) {
      $(id).addEventListener('input', renderTruthRows);
      $(id).addEventListener('change', renderTruthRows);
    });
    $('truthAllZero').addEventListener('click', function () { setAllTruth('0'); });
    $('truthAllOne').addEventListener('click', function () { setAllTruth('1'); });
    $('truthOneWhenOnlyFirst').addEventListener('click', setTruthFirstOnly);
    $('truthDefaultExample').addEventListener('click', setTruthSafetyExample);
    $('copyTruth').addEventListener('click', function () { copyText($('truthGenerated').value); });
    $('insertTruth').addEventListener('click', function () { insertText($('truthGenerated').value); });

    ['mealyStates', 'mealyInputs', 'mealyOutputDefault'].forEach(function (id) {
      $(id).addEventListener('change', renderMealy);
      $(id).addEventListener('input', function () { updateMealyGenerated(); });
    });
    $('mealyBuild').addEventListener('click', renderMealy);
    $('mealyFaultExample').addEventListener('click', mealyFaultExample);
    $('copyMealy').addEventListener('click', function () { copyText($('mealyGenerated').value); });
    $('insertMealy').addEventListener('click', function () { insertText($('mealyGenerated').value); });

    ['mooreStates', 'mooreInputs', 'mooreOutputs'].forEach(function (id) {
      $(id).addEventListener('change', renderMoore);
      $(id).addEventListener('input', function () { updateMooreGenerated(); });
    });
    $('mooreBuild').addEventListener('click', renderMoore);
    $('mooreFaultExample').addEventListener('click', mooreFaultExample);
    $('copyMoore').addEventListener('click', function () { copyText($('mooreGenerated').value); });
    $('insertMoore').addEventListener('click', function () { insertText($('mooreGenerated').value); });

    renderTruthRows();
    renderMealy();
    renderMoore();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      splitNames,
      unique,
      cIdent,
      comboRows,
      truthKey,
      termFor,
      maxTermFor,
      truthRowsWithValues,
      dnfExpr,
      cnfExpr,
      markdownTruth,
      csvTruth,
      cLookup,
      transitionKey,
      enumName,
      eventName,
      buildMealyCode,
      parseMooreOutputMap,
      buildMooreCode
    };
  }
}());
