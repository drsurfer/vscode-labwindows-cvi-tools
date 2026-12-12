(function () {
  const stateEl = document.getElementById('cvi-initial-state');
  const initialState = stateEl ? JSON.parse(stateEl.textContent || '{}') : {};

  const vscode = window.__cviVsCodeApi || (window.__cviVsCodeApi = acquireVsCodeApi());
  document.body.classList.add('settings-js-ready');

  const settingsPages = initialState.settingsPages || [];
  const el = (id) => document.getElementById(id);
  const val = (id) => el(id)?.value || '';
  const flag = (id) => !!el(id)?.checked;
  const lines = (id) => val(id).replaceAll(String.fromCharCode(13), '').split(String.fromCharCode(10)).map((v) => v.trim()).filter(Boolean);

  let forcedModules = Array.isArray(initialState.forcedModules) ? [...initialState.forcedModules] : [];
  const bindingOptions = initialState.bindingOptions || { Executable: [], 'Dynamic Link Library': [], 'Static Library': [] };
  const renderedScope = initialState.renderedScope;
  const previewBaseMode = initialState.previewBaseMode;
  const previewConfigNameValue = initialState.previewConfigNameValue;
  const winRegional = initialState.winRegional || {};
  let divergentFields = initialState.divergentFields || {};
  const divergentInitialValues = {};
  const currentTargetType = initialState.currentTargetType;
  let customImportLibBaseName = initialState.customImportLibBaseName || '';
  const defaultExeName = initialState.defaultExeName || 'target.exe';
  const macroUser = initialState.user || '';
  const macroCompany = initialState.companyName || '';
  const macroCviYear = initialState.cviYear || '';
  const macroCviVer = initialState.cviVer || '';

  const pageButtons = [...document.querySelectorAll('[data-settings-page-target]')];
  const sections = [...document.querySelectorAll('[data-settings-section]')];
  const pageTitle = el('pageTitle');
  const pageDescription = el('pageDescription');
  const scopeCard = el('scopeCard');
  const scopeSelect = el('configurationScope');
  const scopeHint = el('scopeHint');
  let currentScopeLabel = initialState.currentScopeLabel || '';
  let webviewState = (vscode && typeof vscode.getState === 'function' ? vscode.getState() : {}) || {};
  const initialTargetPage = initialState.initialTargetPage || null;
  const fallbackFirstPage = initialState.fallbackFirstPage || 'application';
  let activePage = (initialTargetPage && settingsPages.some((page) => page.id === initialTargetPage))
    ? initialTargetPage
    : (settingsPages.some((page) => page.id === webviewState.activePage) ? webviewState.activePage : fallbackFirstPage);

  let saveTimer = null;
  const saveNowButton = el('saveNowButton');
  const saveButtonLabel = el('saveButtonLabel');
  const saveHint = el('saveHint');

  const setSaveState = (state, errorMsg) => {
    if (saveNowButton) {
      saveNowButton.classList.remove('is-dirty', 'is-saving', 'is-error');
      if (state === 'dirty') {
        saveNowButton.classList.add('is-dirty');
        if (saveButtonLabel) saveButtonLabel.textContent = 'Save Now';
      } else if (state === 'saving') {
        saveNowButton.classList.add('is-saving');
        if (saveButtonLabel) saveButtonLabel.textContent = 'Saving…';
      } else if (state === 'error') {
        saveNowButton.classList.add('is-error');
        if (saveButtonLabel) saveButtonLabel.textContent = 'Retry Save';
      } else {
        if (saveButtonLabel) saveButtonLabel.textContent = 'Saved';
      }
    }
    if (saveHint) {
      if (state === 'dirty') saveHint.textContent = 'Pending edits — auto-saving shortly or click Save Now';
      else if (state === 'saving') saveHint.textContent = 'Saving settings to project/workspace…';
      else if (state === 'error') saveHint.textContent = errorMsg ? ('Save failed: ' + errorMsg) : 'Save failed — click Retry Save';
      else saveHint.textContent = 'Auto-save enabled · click button to save immediately';
    }
  };

  const triggerAutoSave = (immediate = false) => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (immediate) {
      setSaveState('saving');
      vscode.postMessage(collectBuildParameters());
    } else {
      setSaveState('dirty');
      saveTimer = setTimeout(() => {
        saveTimer = null;
        setSaveState('saving');
        vscode.postMessage(collectBuildParameters());
      }, 350);
    }
  };

  saveNowButton?.addEventListener('click', () => triggerAutoSave(true));

  const updateScopePresentation = (meta) => {
    const isGlobal = meta && meta.group === 'global';
    if (scopeSelect) scopeSelect.disabled = !!isGlobal;
    if (scopeCard) scopeCard.classList.toggle('scope-disabled', !!isGlobal);
    if (scopeHint) {
      if (isGlobal) {
        scopeHint.textContent = '';
      } else {
        scopeHint.textContent = renderedScope === 'all'
          ? (Object.keys(divergentFields).length > 0
              ? 'Highlighted fields differ across configurations and stay preserved unless edited.'
              : 'Entered values apply to all standard and custom configurations.')
          : ('Editing ' + currentScopeLabel + ' configuration only.');
      }
    }
  };

  const applyPageVisibility = () => {
    sections.forEach((section) => {
      const belongs = section.dataset.settingsPage === activePage;
      section.classList.toggle('page-hidden', !belongs);
    });
  };

  const activatePage = (pageId, scrollToTop = false) => {
    const meta = settingsPages.find((page) => page.id === pageId) || settingsPages[0];
    if (!meta) return;
    activePage = meta.id;
    pageButtons.forEach((button) => {
      const selected = button.dataset.settingsPageTarget === activePage;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-current', selected ? 'page' : 'false');
    });
    if (pageTitle) pageTitle.textContent = meta.label;
    if (pageDescription) pageDescription.textContent = meta.description;
    updateScopePresentation(meta);
    webviewState = { ...webviewState, activePage };
    if (vscode && typeof vscode.setState === 'function') vscode.setState(webviewState);
    vscode.postMessage({ type: 'pageChanged', page: activePage });
    applyPageVisibility();
    if (scrollToTop) window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const replaceOptions = (id, options) => {
    const select = el(id);
    if (!select) return;
    const previous = select.value;
    select.innerHTML = '';
    const values = [...options];
    if (previous && !values.some((v) => v[0] === previous)) values.push([previous, previous + ' (existing value)']);
    for (const option of values) {
      const node = document.createElement('option');
      node.value = option[0];
      node.textContent = option[1];
      if (option[0] === previous) node.selected = true;
      select.appendChild(node);
    }
  };

  const isInstrumentDriverOnly = () => val('runtimeSupport') === 'Instrument Driver Support Only';

  const updateForcedModuleControls = () => {
    const unavailable = isInstrumentDriverOnly();
    const enabled = !unavailable && flag('usingLoadExternalModule');
    const zone = el('loadExternalModuleSection');
    if (zone) {
      zone.classList.toggle('disabled-zone', unavailable);
      zone.setAttribute('aria-disabled', String(unavailable));
    }
    if (el('usingLoadExternalModule')) el('usingLoadExternalModule').disabled = unavailable;
    for (const id of ['addForcedModules', 'addForcedModuleName']) {
      if (el(id)) el(id).disabled = !enabled;
    }
    for (const button of document.querySelectorAll('.module-remove')) {
      button.disabled = !enabled;
    }
    const targetLabel = currentTargetType === 'Dynamic Link Library' ? 'DLL' : 'executable';
    if (el('addForcedModules')) el('addForcedModules').textContent = 'Add files to ' + targetLabel + '…';
  };

  const disableField = (id, disabled) => {
    const node = el(id);
    if (node) node.disabled = disabled;
  };

  const disableBrowse = (field, disabled) => {
    const button = document.querySelector('[data-browse-field="' + field + '"]');
    if (button) button.disabled = disabled;
  };

  const toggleDisabledZone = (id, disabled) => {
    const zone = el(id);
    if (zone) {
      zone.classList.toggle('disabled-control-zone', disabled);
      zone.setAttribute('aria-disabled', String(disabled));
    }
  };

  const updateTargetCreationControls = () => {
    const manifestEnabled = flag('manifestEmbed');
    disableField('manifestPath', !manifestEnabled);
    disableBrowse('manifestPath', !manifestEnabled);
    toggleDisabledZone('manifestPathRow', !manifestEnabled);
  };

  const updateSigningControls = () => {
    const enabled = flag('signEnabled');
    toggleDisabledZone('signingDetailsBlock', !enabled);
    for (const id of ['signDebugBuild', 'signStore', 'signCertificate', 'signTimestampUrl', 'signDescriptionUrl']) {
      disableField(id, !enabled);
    }
  };

  const updateExecutableCommandLineControls = () => {
    const dll = currentTargetType === 'Dynamic Link Library';
    disableField('externalProcessPath', !dll);
    disableBrowse('externalProcessPath', !dll);
    toggleDisabledZone('externalProcessPathRow', !dll);
  };

  const renderForcedModules = () => {
    forcedModules = [...new Set(forcedModules.map((v) => String(v).trim()).filter(Boolean))];
    if (el('forcedModules')) el('forcedModules').value = forcedModules.join(String.fromCharCode(10));
    const host = el('forcedModulesPreview');
    if (!host) return;
    host.innerHTML = '';
    if (!forcedModules.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-modules';
      empty.textContent = 'No module is currently included.';
      host.appendChild(empty);
      updateForcedModuleControls();
      return;
    }
    forcedModules.forEach((value, index) => {
      const row = document.createElement('div');
      row.className = 'module-row';
      const label = document.createElement('span');
      label.textContent = value;
      label.title = value;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'module-remove';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        forcedModules.splice(index, 1);
        renderForcedModules();
        triggerAutoSave(true);
      });
      row.append(label, remove);
      host.appendChild(row);
    });
    updateForcedModuleControls();
  };

  const defaultImportLibName = (dllPath) => {
    const norm = String(dllPath || '').replaceAll(String.fromCharCode(92), '/').split('/').pop() || 'target';
    const dot = norm.lastIndexOf('.');
    const stem = dot > 0 ? norm.slice(0, dot) : norm;
    return (stem || 'target') + '.lib';
  };

  const updateDllControls = () => {
    const useDfltNode = el('useDefaultImportLibBaseName');
    const impNode = el('importLibBaseName');
    const dfltName = defaultImportLibName(val('outputPath'));
    if (useDfltNode && impNode) {
      const useDflt = !!useDfltNode.checked;
      impNode.disabled = useDflt;
      impNode.placeholder = dfltName;
      if (!useDflt && !customImportLibBaseName) {
        customImportLibBaseName = dfltName;
      }
      impNode.value = useDflt ? dfltName : customImportLibBaseName;
    }
    const whereNode = el('whereToCopyDll');
    if (whereNode) {
      const isCustom = whereNode.value === 'Custom directory';
      disableField('customDirectoryToCopyDll', !isCustom);
      disableBrowse('customDirectoryToCopyDll', !isCustom);
      toggleDisabledZone('customCopyDllRow', !isCustom);
    }
  };

  const updateTargetControls = () => {
    document.body.dataset.target = currentTargetType;
    replaceOptions('runtimeBinding', bindingOptions[currentTargetType] || []);
    updateDllControls();
    updateForcedModuleControls();
    updateTargetCreationControls();
    updateSigningControls();
    updateExecutableCommandLineControls();
    applyPageVisibility();
  };

  const updateIconPreview = (dataUri) => {
    const box = el('iconPreviewBox');
    const img = el('iconPreview');
    if (!box || !img) return;
    if (dataUri) {
      img.src = dataUri;
      box.classList.remove('hidden');
    } else {
      img.removeAttribute('src');
      box.classList.add('hidden');
    }
  };

  document.querySelectorAll('[data-browse-field]').forEach((button) =>
    button.addEventListener('click', () => vscode.postMessage({ type: 'browse', field: button.dataset.browseField }))
  );

  const pageNavHost = el('pageNav') || document;
  pageNavHost.addEventListener('click', (event) => {
    const target = event.target && event.target.closest ? event.target.closest('[data-settings-page-target]') : null;
    if (!target) return;
    const page = target.dataset.settingsPageTarget;
    if (!page) return;
    event.preventDefault();
    event.stopPropagation();
    activatePage(page, true);
  });

  document.querySelectorAll('[data-command]').forEach((button) =>
    button.addEventListener('click', () => vscode.postMessage({ type: 'command', command: button.dataset.command }))
  );

  const readControlValue = (node) =>
    node ? (node.type === 'checkbox' ? Boolean(node.checked) : String(node.value ?? '').replaceAll(String.fromCharCode(13), '')) : '';

  const getDivergentHost = (node) =>
    node ? (node.closest('label.field, label.check, .field') || node.parentElement) : null;

  const applyDivergentVisual = (id, isDivergent, summary) => {
    const node = el(id);
    const host = getDivergentHost(node);
    if (!node || !host) return;
    host.classList.toggle('field-divergent', isDivergent);
    const heading = host.querySelector('.field-heading') || host.querySelector('label[for]');
    const existingBadge = host.querySelector('.divergent-badge');
    if (isDivergent) {
      if (!('divergentTitle' in host.dataset)) {
        host.dataset.divergentTitle = host.title || '';
      }
      if (summary) host.title = summary;
      if (!existingBadge) {
        const badge = document.createElement('span');
        badge.className = 'divergent-badge';
        badge.textContent = 'Differs by config';
        if (heading) {
          heading.appendChild(badge);
        } else {
          host.appendChild(badge);
        }
      }
    } else {
      if ('divergentTitle' in host.dataset) {
        host.title = host.dataset.divergentTitle || '';
        delete host.dataset.divergentTitle;
      }
      if (existingBadge) existingBadge.remove();
    }
  };

  const syncDivergentFieldState = (id) => {
    if (renderedScope !== 'all' || !id || !(id in divergentFields)) return;
    const node = el(id);
    if (!node) return;
    const changed = readControlValue(node) !== divergentInitialValues[id];
    applyDivergentVisual(id, !changed, divergentFields[id]);
  };

  const initializeDivergentFields = (nextDivergentMap) => {
    const prevKeys = new Set(Object.keys(divergentFields || {}));
    divergentFields = nextDivergentMap || {};
    for (const oldId of prevKeys) {
      if (!(oldId in divergentFields)) {
        delete divergentInitialValues[oldId];
        applyDivergentVisual(oldId, false);
      }
    }
    if (renderedScope !== 'all') return;
    for (const id of Object.keys(divergentFields)) {
      const node = el(id);
      if (node) {
        divergentInitialValues[id] = readControlValue(node);
        applyDivergentVisual(id, true, divergentFields[id]);
      }
    }
    const meta = settingsPages.find((page) => page.id === activePage) || settingsPages[0];
    updateScopePresentation(meta);
  };

  document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]), textarea').forEach((node) => {
    node.addEventListener('input', () => {
      if (node.id === 'iconFile') {
        vscode.postMessage({ type: 'previewIcon', value: val('iconFile') });
      }
      if (node.id === 'outputPath' && el('importLibBaseName')) {
        const dfltName = defaultImportLibName(val('outputPath'));
        el('importLibBaseName').placeholder = dfltName;
        if (flag('useDefaultImportLibBaseName')) {
          el('importLibBaseName').value = dfltName;
        }
      }
      if (node.id === 'importLibBaseName' && !flag('useDefaultImportLibBaseName')) {
        const stripped = String(node.value || '').replaceAll(String.fromCharCode(92), '/').split('/').pop() || '';
        if (stripped !== node.value) {
          node.value = stripped;
        }
        customImportLibBaseName = stripped;
      }
      syncDivergentFieldState(node.id);
      triggerAutoSave(false);
    });
    node.addEventListener('blur', () => {
      if (saveTimer) triggerAutoSave(true);
    });
  });

  document.querySelectorAll('input[type="checkbox"]:not(#previewSubstitutions), input[type="radio"], select:not(#configurationScope)').forEach((node) =>
    node.addEventListener('change', () => {
      syncDivergentFieldState(node.id);
      triggerAutoSave(true);
    })
  );

  el('configurationScope')?.addEventListener('change', () => {
    if (saveTimer) {
      triggerAutoSave(true);
    }
    vscode.postMessage({ type: 'changeScope', scope: val('configurationScope'), page: activePage });
  });
  el('useDefaultImportLibBaseName')?.addEventListener('change', () => {
    updateDllControls();
    syncDivergentFieldState('useDefaultImportLibBaseName');
    syncDivergentFieldState('importLibBaseName');
    triggerAutoSave(true);
  });
  el('whereToCopyDll')?.addEventListener('change', () => {
    updateDllControls();
    syncDivergentFieldState('whereToCopyDll');
    triggerAutoSave(true);
  });
  el('runtimeSupport')?.addEventListener('change', () => {
    updateForcedModuleControls();
    syncDivergentFieldState('runtimeSupport');
    triggerAutoSave(true);
  });
  el('manifestEmbed')?.addEventListener('change', () => {
    updateTargetCreationControls();
    syncDivergentFieldState('manifestEmbed');
    triggerAutoSave(true);
  });
  el('usingLoadExternalModule')?.addEventListener('change', () => {
    updateForcedModuleControls();
    syncDivergentFieldState('usingLoadExternalModule');
    triggerAutoSave(true);
  });
  el('signEnabled')?.addEventListener('change', () => {
    updateSigningControls();
    syncDivergentFieldState('signEnabled');
    triggerAutoSave(true);
  });
  el('addForcedModules')?.addEventListener('click', () => vscode.postMessage({ type: 'browseForcedModules' }));
  el('addForcedModuleName')?.addEventListener('click', () => vscode.postMessage({ type: 'promptForcedModuleName' }));
  el('macroReferenceBtn')?.addEventListener('click', () => el('macroReferenceDialog')?.classList.remove('hidden'));
  el('closeMacroRefDialog')?.addEventListener('click', () => el('macroReferenceDialog')?.classList.add('hidden'));
  el('macroReferenceDialog')?.addEventListener('click', (event) => {
    if (event.target === el('macroReferenceDialog')) el('macroReferenceDialog')?.classList.add('hidden');
  });

  let macroOriginals = null;
  let isPreviewingMacros = false;
  const macroFields = [
    'versionComments', 'companyName', 'fileDescription', 'fileVersion',
    'internalName', 'legalCopyright', 'legalTrademarks', 'originalFilename',
    'privateBuild', 'productName', 'productVersion', 'specialBuild'
  ];
  const previewCheckbox = el('previewSubstitutions');

  const startMacroPreview = () => {
    if (isPreviewingMacros) return;
    const currentMode = previewBaseMode || 'debug';
    const is64 = currentMode.endsWith('64');
    const isRelease = currentMode.toLowerCase().includes('release');
    const arch = is64 ? 'x64' : 'x86';
    const relDbg = isRelease ? 'Release' : 'Debug';
    const outputPath = val('outputPath');
    const filename = outputPath ? outputPath.replace(/\\/g, '/').split('/').pop() : defaultExeName;
    const basename = filename.indexOf('.') > 0 ? filename.substring(0, filename.lastIndexOf('.')) : filename;
    const appTitle = val('applicationTitle').trim() || basename;
    const fileVer = val('numericFileVersion') || '1.0.0.0';
    const prodVer = val('numericProductVersion') || '1.0.0.0';
    const fParts = fileVer.split(/[,.]/).map((s) => s.split('+').join('').trim());
    const pParts = prodVer.split(/[,.]/).map((s) => s.split('+').join('').trim());
    const now = new Date();
    const configname = previewConfigNameValue || 'Debug';
    const namedMap = {
      company: macroCompany,
      application: appTitle,
      basename,
      filename,
      user: macroUser,
      configname,
      rel_dbg: relDbg,
      arch,
      cvi_year: macroCviYear,
      cvi_ver: macroCviVer,
      f1: fParts[0] || '0',
      f2: fParts[1] || '0',
      f3: fParts[2] || '0',
      f4: fParts[3] || '0',
      p1: pParts[0] || '0',
      p2: pParts[1] || '0',
      p3: pParts[2] || '0',
      p4: pParts[3] || '0'
    };
    const stripLZ = (valStr, hash) => (hash ? valStr.replace(/^0+(?=[0-9])/, '') : valStr);
    const doy1 = Math.floor((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(now.getFullYear(), 0, 1)) / 86400000) + 1;
    const wday = now.getDay();
    const monWday = (wday + 6) % 7;
    const formatFrac = (precRaw, hash) => {
      const digits = precRaw ? Math.min(20, Math.max(1, parseInt(precRaw, 10))) : 3;
      const ms = now.getMilliseconds();
      const raw = digits >= 3
        ? String(ms).padStart(3, '0').padEnd(digits, '0')
        : String(Math.min(Math.pow(10, digits) - 1, Math.round((ms / 1000) * Math.pow(10, digits)))).padStart(digits, '0');
      return stripLZ(raw, hash);
    };
    const formatDT = (spec, hash) => {
      if (spec === 'H') return stripLZ(String(now.getHours()).padStart(2, '0'), hash);
      if (spec === 'I') return stripLZ(String(((now.getHours() + 11) % 12) + 1).padStart(2, '0'), hash);
      if (spec === 'M') return stripLZ(String(now.getMinutes()).padStart(2, '0'), hash);
      if (spec === 'S') return stripLZ(String(now.getSeconds()).padStart(2, '0'), hash);
      if (spec === 'p') return (new Intl.DateTimeFormat(undefined, { hour: 'numeric', hour12: true }).formatToParts(now).find((p) => p.type === 'dayPeriod')?.value) || (now.getHours() >= 12 ? 'PM' : 'AM');
      if (spec === 'b') return new Intl.DateTimeFormat(undefined, { month: 'short' }).format(now);
      if (spec === 'B') return new Intl.DateTimeFormat(undefined, { month: 'long' }).format(now);
      if (spec === 'm') return stripLZ(String(now.getMonth() + 1).padStart(2, '0'), hash);
      if (spec === 'd') return stripLZ(String(now.getDate()).padStart(2, '0'), hash);
      if (spec === 'j') return stripLZ(String(doy1).padStart(3, '0'), hash);
      if (spec === 'a') return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(now);
      if (spec === 'A') return new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(now);
      if (spec === 'w') return String(wday);
      if (spec === 'U') return stripLZ(String(Math.floor((doy1 - 1 + 7 - wday) / 7)).padStart(2, '0'), hash);
      if (spec === 'W') return stripLZ(String(Math.floor((doy1 - 1 + 7 - monWday) / 7)).padStart(2, '0'), hash);
      if (spec === 'Y') return String(now.getFullYear());
      if (spec === 'y') return stripLZ(String(now.getFullYear() % 100).padStart(2, '0'), hash);
      if (spec === 'x') {
        if (winRegional && winRegional.localeName) {
          return new Intl.DateTimeFormat(winRegional.localeName, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
        }
        return now.toLocaleDateString();
      }
      if (spec === 'X') {
        if (winRegional && winRegional.localeName) {
          return new Intl.DateTimeFormat(winRegional.localeName, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(now);
        }
        return now.toLocaleTimeString();
      }
      if (spec === 'c') {
        if (winRegional && winRegional.localeName) {
          return new Intl.DateTimeFormat(winRegional.localeName, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(now);
        }
        return now.toLocaleString();
      }
      if (spec === 'z') return new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value || '';
      if (spec === 'Z') return new Intl.DateTimeFormat(undefined, { timeZoneName: 'long' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value || '';
      return '%' + (hash ? '#' : '') + spec;
    };
    const tokenRx = new RegExp('%%|%(company|application|basename|filename|user|configname|rel_dbg|arch|cvi_year|cvi_ver|[fp][1-4])|%(#?)([1-9]|1[0-9]|20)?f|%(#?)([HIMSpBbmdjaAwUWYyXxczZ])', 'g');
    const expand = (str) => {
      if (!str || !str.includes('%')) return str;
      return str.replace(tokenRx, (m0, named, fHash, fPrec, dtHash, dtSpec) => {
        if (m0 === '%%') return '%';
        if (named) return namedMap[named] ?? m0;
        if (dtSpec) return formatDT(dtSpec, dtHash === '#');
        return formatFrac(fPrec, fHash === '#');
      });
    };

    macroOriginals = {};
    for (const f of macroFields) {
      const node = el(f);
      if (node) {
        macroOriginals[f] = node.value;
        if (node.value && node.value.includes('%')) {
          node.value = expand(node.value);
        }
        node.readOnly = true;
        node.classList.add('macro-preview-active');
      }
    }
    const numFile = el('numericFileVersion');
    const numProd = el('numericProductVersion');
    if (numFile) {
      numFile.readOnly = true;
      numFile.classList.add('macro-preview-active');
    }
    if (numProd) {
      numProd.readOnly = true;
      numProd.classList.add('macro-preview-active');
    }
    isPreviewingMacros = true;
    if (previewCheckbox) previewCheckbox.checked = true;
  };

  const endMacroPreview = () => {
    if (!isPreviewingMacros || !macroOriginals) return;
    for (const f of macroFields) {
      const node = el(f);
      if (node) {
        node.value = macroOriginals[f];
        node.readOnly = false;
        node.classList.remove('macro-preview-active');
      }
    }
    const numFile = el('numericFileVersion');
    const numProd = el('numericProductVersion');
    if (numFile) {
      numFile.readOnly = false;
      numFile.classList.remove('macro-preview-active');
    }
    if (numProd) {
      numProd.readOnly = false;
      numProd.classList.remove('macro-preview-active');
    }
    macroOriginals = null;
    isPreviewingMacros = false;
    if (previewCheckbox) previewCheckbox.checked = false;
  };

  previewCheckbox?.addEventListener('change', () => {
    if (previewCheckbox.checked) {
      startMacroPreview();
    } else {
      endMacroPreview();
    }
  });

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (message?.type === 'activatePage' && typeof message.page === 'string') {
      activatePage(message.page, true);
    }
    if (message?.type === 'saved') {
      setSaveState('saved');
      if (message.divergentFields && typeof message.divergentFields === 'object') {
        initializeDivergentFields(message.divergentFields);
      }
    }
    if (message?.type === 'saveError') {
      setSaveState('error', message.message);
    }
    if (message?.type === 'iconPreview') {
      updateIconPreview(message.dataUri || '');
    }
    if (message?.type === 'setField' && el(message.field)) {
      el(message.field).value = message.value || '';
      if (message.field === 'iconFile') {
        vscode.postMessage({ type: 'previewIcon', value: message.value || '' });
      }
      if (message.field === 'outputPath' && el('importLibBaseName')) {
        const dfltName = defaultImportLibName(message.value || '');
        el('importLibBaseName').placeholder = dfltName;
        if (flag('useDefaultImportLibBaseName')) {
          el('importLibBaseName').value = dfltName;
        }
      }
      syncDivergentFieldState(message.field);
      triggerAutoSave(true);
    }
    if (message?.type === 'appendForcedModules' && Array.isArray(message.values)) {
      forcedModules.push(...message.values);
      renderForcedModules();
      triggerAutoSave(true);
    }
    if (message?.type === 'updateConfigurations' && Array.isArray(message.options) && scopeSelect) {
      const prev = message.selectedScope || scopeSelect.value;
      scopeSelect.innerHTML = '';
      for (const opt of message.options) {
        const node = document.createElement('option');
        node.value = opt.id;
        node.textContent = opt.label;
        if (opt.id === prev) node.selected = true;
        scopeSelect.appendChild(node);
      }
      if (typeof message.scopeLabel === 'string') {
        currentScopeLabel = message.scopeLabel;
        const meta = settingsPages.find((page) => page.id === activePage) || settingsPages[0];
        updateScopePresentation(meta);
      }
      if (typeof message.buildEngine === 'string') {
        document.body.dataset.engine = message.buildEngine;
      }
      if (typeof message.buildLogDetail === 'string' && el('buildLogDetail')) {
        el('buildLogDetail').value = message.buildLogDetail;
      }
      const updateVersionInput = (id, nextVal) => {
        const node = el(id);
        if (typeof nextVal === 'string' && node && document.activeElement !== node) {
          node.value = nextVal;
        }
      };
      updateVersionInput('numericFileVersion', message.numericFileVersion);
      updateVersionInput('numericProductVersion', message.numericProductVersion);
      if (isPreviewingMacros && (typeof message.numericFileVersion === 'string' || typeof message.numericProductVersion === 'string')) {
        endMacroPreview();
        startMacroPreview();
      }
    }
  });

  const collectBuildParameters = () => {
    if (isPreviewingMacros) {
      endMacroPreview();
    }
    const nativeTarget = { targetType: currentTargetType, outputPath: val('outputPath') };
    if (el('applicationTitle')) nativeTarget.applicationTitle = val('applicationTitle');
    if (el('iconFile')) nativeTarget.iconFile = val('iconFile');
    if (el('useDefaultImportLibBaseName')) {
      const useDflt = flag('useDefaultImportLibBaseName');
      nativeTarget.useDefaultImportLibBaseName = useDflt;
      nativeTarget.importLibBaseName = useDflt
        ? customImportLibBaseName
        : (String(val('importLibBaseName')).replaceAll(String.fromCharCode(92), '/').split('/').pop() || '').trim();
      nativeTarget.whereToCopyDll = val('whereToCopyDll');
      nativeTarget.customDirectoryToCopyDll = val('customDirectoryToCopyDll');
      nativeTarget.useIviSubdirectoriesForImportLibraries = flag('useIviSubdirectoriesForImportLibraries');
      nativeTarget.useVxiPnpSubdirectoriesForImportLibraries = flag('useVxiPnpSubdirectoriesForImportLibraries');
    }
    if (el('runtimeSupport')) {
      nativeTarget.runtimeSupport = val('runtimeSupport');
      nativeTarget.runtimeBinding = val('runtimeBinding');
      nativeTarget.generateSourceDocumentation = val('generateSourceDocumentation');
      nativeTarget.manifestEmbed = flag('manifestEmbed');
      nativeTarget.manifestPath = val('manifestPath');
      nativeTarget.embedProjectUirs = flag('embedProjectUirs');
      nativeTarget.generateMapFile = flag('generateMapFile');
      nativeTarget.createConsoleApplication = flag('createConsoleApplication');
      nativeTarget.embedTimestamp = flag('embedTimestamp');
      nativeTarget.usingLoadExternalModule = flag('usingLoadExternalModule');
      nativeTarget.forcedModules = lines('forcedModules');
    }
    if (el('numericFileVersion')) {
      nativeTarget.versionInfo = {
        numericFileVersion: val('numericFileVersion'),
        numericProductVersion: val('numericProductVersion'),
        comments: val('versionComments'),
        companyName: val('companyName'),
        fileDescription: val('fileDescription'),
        fileVersion: val('fileVersion'),
        internalName: val('internalName'),
        legalCopyright: val('legalCopyright'),
        legalTrademarks: val('legalTrademarks'),
        originalFilename: val('originalFilename'),
        privateBuild: val('privateBuild'),
        productName: val('productName'),
        productVersion: val('productVersion'),
        specialBuild: val('specialBuild')
      };
    }
    if (el('signEnabled')) {
      nativeTarget.signing = {
        enabled: flag('signEnabled'),
        store: val('signStore'),
        certificate: val('signCertificate'),
        timestampUrl: val('signTimestampUrl'),
        descriptionUrl: val('signDescriptionUrl'),
        signDebugBuild: flag('signDebugBuild')
      };
    }
    const settingsPayload = {
      preBuildActions: lines('preBuildActions'),
      customBuildActions: lines('customBuildActions'),
      postBuildActions: lines('postBuildActions'),
      dependencies: [...document.querySelectorAll('[data-dependency]:checked')].map((e) => e.dataset.dependency)
    };
    if (el('arguments')) {
      settingsPayload.run = {
        arguments: val('arguments'),
        workingDirectory: val('workingDirectory'),
        environmentOptions: val('environmentOptions'),
        externalProcessPath: val('externalProcessPath')
      };
    }
    return {
      type: 'save',
      scope: renderedScope,
      page: activePage,
      targetType: currentTargetType,
      buildLogDetail: val('buildLogDetail'),
      settings: settingsPayload,
      nativeTarget
    };
  };

  renderForcedModules();
  updateTargetControls();
  initializeDivergentFields(divergentFields);
  activatePage(activePage, false);
  setSaveState('saved');
}());
