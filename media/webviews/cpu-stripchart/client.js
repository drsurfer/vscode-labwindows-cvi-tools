(function () {
  const vscodeApi = acquireVsCodeApi();
  const canvas = document.getElementById('stripchartCanvas');
  const ctx = canvas.getContext('2d');
  const procTitle = document.getElementById('procTitle');
  const procPid = document.getElementById('procPid');
  const valCurrent = document.getElementById('valCurrent');
  const valPeak = document.getElementById('valPeak');
  const valAvg = document.getElementById('valAvg');
  const threadCountBadge = document.getElementById('threadCountBadge');
  const threadsBody = document.getElementById('threadsBody');

  let historyData = [];
  let resizeTimer = null;
  let currentSortCol = 'id';
  let currentSortAsc = true;
  let latestThreads = [];
  let isInactive = document.body.dataset.initialInactive === 'true';

  function setInactiveState(inactive) {
    isInactive = inactive;
    document.body.classList.toggle('session-inactive', inactive);
    if (inactive) {
      procPid.textContent = 'PID: Offline';
      valCurrent.textContent = '--';
      valPeak.textContent = '--';
      valAvg.textContent = '--';
      threadCountBadge.textContent = 'Offline';
      threadsBody.innerHTML = '<tr><td colspan="10" class="empty-msg">No active CVI debugging session. Threads and telemetry appear during debug.</td></tr>';
      historyData = [];
      drawStripchart();
    }
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);
    drawStripchart();
  }

  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resizeCanvas, 100);
  });

  function drawStripchart() {
    const rect = canvas.getBoundingClientRect();
    const width = rect.width;
    const height = rect.height;
    if (width <= 0 || height <= 0) return;

    ctx.clearRect(0, 0, width, height);

    const paddingLeft = 45;
    const paddingRight = 15;
    const paddingTop = 15;
    const paddingBottom = 25;
    const plotWidth = width - paddingLeft - paddingRight;
    const plotHeight = height - paddingTop - paddingBottom;

    let maxVal = 10;
    if (historyData.length > 0) {
      const peak = Math.max(...historyData.map((d) => d.cpuPercent || 0));
      maxVal = Math.max(10, Math.ceil((peak * 1.25) / 10) * 10);
    }

    ctx.font = '10px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const steps = 4;
    for (let i = 0; i <= steps; i++) {
      const val = (maxVal / steps) * i;
      const y = paddingTop + plotHeight - (i / steps) * plotHeight;

      ctx.strokeStyle = 'rgba(128, 128, 128, 0.15)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(paddingLeft, y);
      ctx.lineTo(paddingLeft + plotWidth, y);
      ctx.stroke();

      ctx.fillStyle = 'rgba(212, 212, 212, 0.6)';
      ctx.fillText(`${Math.round(val)}%`, paddingLeft - 6, y);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const timeTicks = [
      { label: '-60s', frac: 0 },
      { label: '-45s', frac: 0.25 },
      { label: '-30s', frac: 0.5 },
      { label: '-15s', frac: 0.75 },
      { label: 'Now', frac: 1.0 }
    ];
    for (const t of timeTicks) {
      const x = paddingLeft + t.frac * plotWidth;
      ctx.strokeStyle = 'rgba(128, 128, 128, 0.15)';
      ctx.beginPath();
      ctx.moveTo(x, paddingTop);
      ctx.lineTo(x, paddingTop + plotHeight);
      ctx.stroke();

      ctx.fillStyle = 'rgba(212, 212, 212, 0.6)';
      ctx.fillText(t.label, x, paddingTop + plotHeight + 6);
    }

    if (isInactive) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '12px sans-serif';
      ctx.fillStyle = 'rgba(160, 160, 160, 0.5)';
      ctx.fillText('Debugging session inactive — Waiting for process telemetry...', paddingLeft + plotWidth / 2, paddingTop + plotHeight / 2);
      return;
    }

    if (historyData.length === 0) return;

    const maxSamples = 60;
    const count = historyData.length;
    const points = [];

    for (let i = 0; i < count; i++) {
      const indexFromRight = count - 1 - i;
      const x = paddingLeft + plotWidth - (indexFromRight / (maxSamples - 1)) * plotWidth;
      const cpu = Math.max(0, Math.min(maxVal, historyData[i].cpuPercent || 0));
      const y = paddingTop + plotHeight - (cpu / maxVal) * plotHeight;
      points.push({ x, y });
    }

    const gradient = ctx.createLinearGradient(0, paddingTop, 0, paddingTop + plotHeight);
    gradient.addColorStop(0, 'rgba(0, 122, 204, 0.4)');
    gradient.addColorStop(1, 'rgba(0, 122, 204, 0.02)');

    ctx.beginPath();
    ctx.moveTo(points[0].x, paddingTop + plotHeight);
    for (const p of points) {
      ctx.lineTo(p.x, p.y);
    }
    ctx.lineTo(points[points.length - 1].x, paddingTop + plotHeight);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(points[i].x, points[i].y);
    }
    ctx.strokeStyle = '#007acc';
    ctx.lineWidth = 2;
    ctx.stroke();

    const last = points[points.length - 1];
    ctx.fillStyle = '#007acc';
    ctx.beginPath();
    ctx.arc(last.x, last.y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function getThreadVal(t, col) {
    switch (col) {
      case 'id':
        return Number(t.id) || 0;
      case 'osThreadId':
        return Number(t.osThreadId) || 0;
      case 'name':
        return (t.role === 'main' ? 'Main GUI Thread' : (t.name || 'Thread')).toLowerCase();
      case 'entryPoint':
        return (t.entryPoint || '').toLowerCase();
      case 'state':
        return (t.state || 'Running').toLowerCase();
      case 'waitReason':
        return (t.waitReason || '').toLowerCase();
      case 'priority': {
        const prioOrder = {
          idle: 0,
          lowest: 1,
          belownormal: 2,
          normal: 3,
          abovenormal: 4,
          highest: 5,
          timecritical: 6
        };
        const p = String(t.priority || 'Normal').toLowerCase().replace(/[\s_-]+/g, '');
        return prioOrder[p] !== undefined ? prioOrder[p] : 3;
      }
      case 'cpuMs':
        return Number(t.cpuMs) || 0;
      case 'location':
        return t.topFrame ? (t.topFrame.name || '').toLowerCase() : '';
      default:
        return '';
    }
  }

  function sortThreads(threads) {
    if (!threads || threads.length === 0) return [];
    const list = threads.slice();
    list.sort((a, b) => {
      const valA = getThreadVal(a, currentSortCol);
      const valB = getThreadVal(b, currentSortCol);
      if (valA < valB) return currentSortAsc ? -1 : 1;
      if (valA > valB) return currentSortAsc ? 1 : -1;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });
    return list;
  }

  function updateSortIcons() {
    document.querySelectorAll('.sort-icon').forEach((span) => {
      span.textContent = '';
    });
    const icon = document.getElementById('sort-' + currentSortCol);
    if (icon) {
      icon.textContent = currentSortAsc ? '▲' : '▼';
    }
  }

  document.querySelectorAll('th.sortable').forEach((th) => {
    th.addEventListener('click', () => {
      const col = th.getAttribute('data-col');
      if (currentSortCol === col) {
        currentSortAsc = !currentSortAsc;
      } else {
        currentSortCol = col;
        currentSortAsc = true;
      }
      updateSortIcons();
      renderThreads(latestThreads);
    });
  });

  if (threadsBody) {
    threadsBody.addEventListener('click', (e) => {
      const button = e.target.closest('button[data-action][data-tid]');
      if (!button) return;
      const command = button.dataset.action;
      const tid = Number(button.dataset.tid);
      if ((command === 'suspendThread' || command === 'resumeThread') && Number.isFinite(tid)) {
        vscodeApi.postMessage({ command, tid });
      }
    });
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function renderThreads(threads) {
    latestThreads = threads || [];
    if (!latestThreads || latestThreads.length === 0) {
      threadsBody.innerHTML = '<tr><td colspan="10" class="empty-msg">No active threads detected.</td></tr>';
      threadCountBadge.textContent = '0 Threads';
      return;
    }

    threadCountBadge.textContent = `${latestThreads.length} Thread${latestThreads.length === 1 ? '' : 's'}`;
    const sorted = sortThreads(latestThreads);
    let html = '';

    for (const t of sorted) {
      let stateClass = 'badge-wait';
      if (t.state === 'Running' || t.state === 'Ready') {
        stateClass = 'badge-running';
      } else if (t.state === 'Suspended') {
        stateClass = 'badge-suspended';
      }

      const loc = t.topFrame
        ? `${t.topFrame.name} (${t.topFrame.file ? t.topFrame.file.split(/[\\/]/).pop() : 'unknown'}:${t.topFrame.line || 0})`
        : '-';
      const entry = t.entryPoint || '-';
      const nameText = t.role === 'main' ? 'Main GUI Thread' : (t.name || `Thread #${t.id}`);
      const reasonText = (t.waitReason && t.waitReason !== '-') ? t.waitReason : (t.state === 'Running' ? '-' : 'Wait');

      const btnClass = t.state === 'Suspended' ? 'action-btn resume-btn' : 'action-btn pause-btn';
      const btnText = t.state === 'Suspended' ? '▶ Resume' : '⏸ Suspend';
      const btnAction = t.state === 'Suspended' ? 'resumeThread' : 'suspendThread';
      const tidVal = t.osThreadId || t.id;

      html += `<tr>
        <td>#${t.id}</td>
        <td class="mono">${t.osThreadId || '-'}</td>
        <td><strong>${escapeHtml(nameText)}</strong></td>
        <td class="mono" title="${escapeHtml(entry)}">${escapeHtml(entry)}</td>
        <td><span class="badge ${stateClass}">${escapeHtml(t.state || 'Running')}</span></td>
        <td>${escapeHtml(reasonText)}</td>
        <td>${escapeHtml(t.priority || 'Normal')}</td>
        <td class="mono">${t.cpuMs !== undefined ? t.cpuMs.toFixed(1) + ' ms' : '-'}</td>
        <td title="${escapeHtml(loc)}">${escapeHtml(loc)}</td>
        <td><button type="button" class="${btnClass}" data-action="${btnAction}" data-tid="${tidVal}">${btnText}</button></td>
      </tr>`;
    }

    threadsBody.innerHTML = html;
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg?.type === 'sessionState') {
      setInactiveState(!msg.active);
    } else if (msg?.type === 'telemetry' && msg.data) {
      if (isInactive) {
        setInactiveState(false);
      }
      const d = msg.data;
      if (d.processName) {
        procTitle.textContent = `${d.processName} · Process Threads [Experimental]`;
      }
      if (d.processId) {
        procPid.textContent = `PID: ${d.processId}`;
      }
      if (d.cpuPercent !== undefined) {
        valCurrent.textContent = `${d.cpuPercent.toFixed(1)}%`;
      }
      if (Array.isArray(d.cpuHistory)) {
        historyData = d.cpuHistory;
        const vals = historyData.map((h) => h.cpuPercent || 0);
        const peak = vals.length ? Math.max(...vals) : 0;
        const avg = vals.length ? (vals.reduce((a, b) => a + b, 0) / vals.length) : 0;
        valPeak.textContent = `${peak.toFixed(1)}%`;
        valAvg.textContent = `${avg.toFixed(1)}%`;
      }
      drawStripchart();
      renderThreads(d.threads);
    }
  });

  updateSortIcons();
  setTimeout(resizeCanvas, 50);
  vscodeApi.postMessage({ type: 'ready' });
}());
