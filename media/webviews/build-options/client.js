(function () {
  const stateEl = document.getElementById('cvi-initial-state');
  const initialState = stateEl ? JSON.parse(stateEl.textContent || '{}') : {};

  const vscode = acquireVsCodeApi();
  const catalog = initialState.catalog || [];
  const hostCores = Number(initialState.hostCores) || 4;
  const isRelease = Boolean(initialState.isRelease);

  let currentWarningLevel = initialState.selectedWarningLevel || 'Common';
  const disabledWarningIds = new Set(initialState.disabledWarningIds || []);
  const errorWarningIds = new Set(initialState.errorWarningIds || []);
  let selectedWarningId = null;
  let autoSaveTimer = null;

  function setSaveStatus(text, color) {
    const el = document.getElementById('saveStatus');
    if (el) {
      el.innerHTML = `<span style="display:inline-block; width:8px; height:8px; border-radius:50%; background-color:${color};"></span> ${text}`;
    }
  }

  function triggerAutoSave(delay = 350) {
    setSaveStatus('Saving...', '#cca700');
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      save();
    }, delay);
  }

  function escapeHtml(str) {
    return (str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function changeScope(scope) {
    vscode.postMessage({ command: 'changeScope', scope });
  }

  function browsePrecompiled() {
    vscode.postMessage({ command: 'browsePrecompiledFile' });
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.command === 'setPrecompiledFile') {
      document.getElementById('precompiledFile').value = msg.path;
      triggerAutoSave(50);
    } else if (msg.command === 'saved') {
      setSaveStatus('Saved', '#4ec9b0');
    } else if (msg.command === 'saveError') {
      setSaveStatus('Save error', '#f44336');
    }
  });

  function isWarningActiveByDefault(w, level) {
    if (level === 'None') return false;
    if (level === 'Common') return w.level === 'Common';
    if (level === 'Extended') return w.level === 'Common' || w.level === 'Extended';
    return true;
  }

  function isWarningActive(w) {
    const activeByDefault = isWarningActiveByDefault(w, currentWarningLevel);
    return activeByDefault ? !disabledWarningIds.has(w.id) : false;
  }

  function updateSummary() {
    let activeCount = 0;
    catalog.forEach((w) => {
      if (isWarningActive(w)) activeCount++;
    });
    const summary = `${activeCount} of 139 warnings enabled · ${disabledWarningIds.size} disabled · ${errorWarningIds.size} treated as error`;
    document.getElementById('warningSummaryText').textContent = summary;
    const modalCount = document.getElementById('modalWarningCount');
    if (modalCount) modalCount.textContent = summary;
  }

  function renderWarningTable() {
    const tbody = document.getElementById('warningTableBody');
    const search = (document.getElementById('warningSearch')?.value || '').toLowerCase();
    const levelFilter = document.getElementById('warningFilterLevel')?.value || 'ALL';

    let html = '';
    for (const w of catalog) {
      if (levelFilter !== 'ALL' && w.level !== levelFilter) continue;
      if (search && !w.name.toLowerCase().includes(search) && !w.flag.toLowerCase().includes(search) && !w.description.toLowerCase().includes(search)) {
        continue;
      }

      const active = isWarningActive(w);
      const isError = errorWarningIds.has(w.id);
      const isSel = selectedWarningId === w.id;

      html += `<tr class="${isSel ? 'selected' : ''}" data-warning-id="${w.id}">
        <td style="text-align:center;">
          <input type="checkbox" data-role="active" data-warning-id="${w.id}" ${active ? 'checked' : ''} />
        </td>
        <td><strong>${escapeHtml(w.name)}</strong></td>
        <td style="font-family:monospace; font-size:11px; color:var(--accent);">${escapeHtml(w.flag)}</td>
        <td><span class="badge">${escapeHtml(w.level)}</span></td>
        <td style="text-align:center;">
          <input type="checkbox" data-role="error" data-warning-id="${w.id}" ${isError ? 'checked' : ''} />
        </td>
      </tr>`;
    }
    tbody.innerHTML = html;
    updateSummary();
  }

  function selectWarning(id) {
    selectedWarningId = id;
    const w = catalog.find((x) => x.id === id);
    if (w) {
      document.getElementById('previewTitle').textContent = w.name;
      document.getElementById('previewFlag').textContent = w.flag + ' (' + w.level + ')';
      document.getElementById('previewDesc').textContent = w.description || 'No additional documentation available.';
    }
    renderWarningTable();
  }

  function toggleWarningActive(id, checked) {
    const w = catalog.find((x) => x.id === id);
    if (!w) return;
    const activeByDefault = isWarningActiveByDefault(w, currentWarningLevel);
    if (activeByDefault) {
      if (checked) disabledWarningIds.delete(id);
      else disabledWarningIds.add(id);
    }
    renderWarningTable();
    triggerAutoSave(150);
  }

  function toggleWarningError(id, checked) {
    if (checked) {
      errorWarningIds.add(id);
      disabledWarningIds.delete(id);
    } else {
      errorWarningIds.delete(id);
    }
    renderWarningTable();
    triggerAutoSave(150);
  }

  function onWarningLevelChange(newLevel) {
    currentWarningLevel = newLevel;
    disabledWarningIds.clear();
    errorWarningIds.clear();
    renderWarningTable();
    triggerAutoSave(150);
  }

  function restoreWarningDefaults() {
    disabledWarningIds.clear();
    errorWarningIds.clear();
    renderWarningTable();
    triggerAutoSave(150);
  }

  function openWarningsModal() {
    document.getElementById('warningsModal').style.display = 'flex';
    renderWarningTable();
    if (!selectedWarningId && catalog.length > 0) selectWarning(catalog[0].id);
  }

  function closeWarningsModal() {
    document.getElementById('warningsModal').style.display = 'none';
    updateSummary();
  }

  function openMacrosModal() {
    document.getElementById('macrosModal').style.display = 'flex';
  }

  function closeMacrosModal() {
    document.getElementById('macrosModal').style.display = 'none';
  }

  function validateConcurrency(el) {
    let val = parseInt(el.value, 10);
    if (isNaN(val) || val < 1) {
      val = 1;
    } else if (val > hostCores) {
      val = hostCores;
    }
    el.value = val;
  }

  function save() {
    const selectedEngine = document.querySelector('input[name="buildEngine"]:checked')?.value || 'ninja';
    const concurrentVal = Math.max(1, Math.min(hostCores, parseInt(document.getElementById('concurrentCompiles').value, 10) || hostCores));

    const payload = {
      callingConvention: document.getElementById('callingConvention').value,
      stackReserve: Number(document.getElementById('stackReserve').value) || 1048576,
      stackCommit: Number(document.getElementById('stackCommit').value) || 4096,
      imageBaseAddress: document.getElementById('imageBaseAddress').value.trim() || '0x00400000',
      optimizationLevel: document.getElementById('optimizationLevel').value,
      profiling: document.getElementById('profiling').value,
      debuggingLevel: document.getElementById('debuggingLevel').value,
      detectUninitializedLocalsRuntime: document.getElementById('detectUninitializedLocals').checked,
      compilerDefines: document.getElementById('compilerDefines').value.trim(),
      selectedWarningLevel: currentWarningLevel,
      showWarningFlagsInBuildOutput: document.getElementById('showWarningFlagsInOutput').checked,
      enableC99: document.getElementById('enableC99').checked,
      enableOpenMP: document.getElementById('enableOpenMP').checked,
      compileWithPrecompiledInclude: document.getElementById('compileWithPrecompiled').checked,
      precompiledIncludeFile: document.getElementById('precompiledFile').value.trim(),
      disabledWarningIds: Array.from(disabledWarningIds),
      errorWarningIds: Array.from(errorWarningIds),
      enableUnreferencedIdentifiersWarning: document.getElementById('enableUnreferencedIdentifiers').checked,
      enablePointerMismatchWarning: document.getElementById('enablePointerMismatch').checked,
      enableUnreachableCodeWarning: document.getElementById('enableUnreachableCode').checked,
      enableAssignmentInConditionalWarning: document.getElementById('enableAssignmentInConditional').checked,
      concurrentCompiles: concurrentVal,
      buildEngine: selectedEngine
    };

    vscode.postMessage({ command: 'save', options: payload });
  }

  function updateDebuggingConstraints() {
    const levelEl = document.getElementById('debuggingLevel');
    const detectEl = document.getElementById('detectUninitializedLocals');
    if (levelEl && detectEl && !isRelease) {
      const isNone = levelEl.value === 'None';
      if (isNone) {
        detectEl.disabled = true;
        detectEl.checked = false;
      } else {
        detectEl.disabled = false;
      }
    }
  }

  document.getElementById('scopeSelect')?.addEventListener('change', (e) => changeScope(e.target.value));
  document.getElementById('browsePrecompiledBtn')?.addEventListener('click', browsePrecompiled);

  const concurrentInput = document.getElementById('concurrentCompiles');
  if (concurrentInput) {
    concurrentInput.addEventListener('input', () => validateConcurrency(concurrentInput));
    concurrentInput.addEventListener('change', () => validateConcurrency(concurrentInput));
  }

  document.getElementById('openMacrosModalBtn')?.addEventListener('click', openMacrosModal);
  document.getElementById('closeMacrosModalBtn')?.addEventListener('click', closeMacrosModal);
  document.getElementById('doneMacrosModalBtn')?.addEventListener('click', closeMacrosModal);

  document.getElementById('warningLevel')?.addEventListener('change', (e) => onWarningLevelChange(e.target.value));
  document.getElementById('openWarningsModalBtn')?.addEventListener('click', openWarningsModal);
  document.getElementById('closeWarningsModalBtn')?.addEventListener('click', closeWarningsModal);
  document.getElementById('doneWarningsModalBtn')?.addEventListener('click', closeWarningsModal);
  document.getElementById('warningSearch')?.addEventListener('input', renderWarningTable);
  document.getElementById('warningFilterLevel')?.addEventListener('change', renderWarningTable);
  document.getElementById('restoreWarningDefaultsBtn')?.addEventListener('click', restoreWarningDefaults);

  const warningTableBody = document.getElementById('warningTableBody');
  if (warningTableBody) {
    warningTableBody.addEventListener('click', (e) => {
      if (e.target.closest('input[type="checkbox"]')) return;
      const row = e.target.closest('tr[data-warning-id]');
      if (!row) return;
      const id = Number(row.dataset.warningId);
      if (Number.isFinite(id)) selectWarning(id);
    });
    warningTableBody.addEventListener('change', (e) => {
      const input = e.target.closest('input[type="checkbox"][data-warning-id]');
      if (!input) return;
      const id = Number(input.dataset.warningId);
      if (!Number.isFinite(id)) return;
      if (input.dataset.role === 'active') {
        toggleWarningActive(id, input.checked);
      } else if (input.dataset.role === 'error') {
        toggleWarningError(id, input.checked);
      }
    });
  }

  document.querySelectorAll('input, select, textarea').forEach((el) => {
    if (el.id === 'scopeSelect' || el.id === 'warningSearch' || el.id === 'warningFilterLevel') return;
    if (el.type === 'checkbox' || el.type === 'radio' || el.tagName === 'SELECT') {
      el.addEventListener('change', () => triggerAutoSave(50));
    } else {
      el.addEventListener('input', () => triggerAutoSave(350));
      el.addEventListener('change', () => triggerAutoSave(50));
    }
  });

  document.getElementById('debuggingLevel')?.addEventListener('change', updateDebuggingConstraints);

  updateSummary();
}());
