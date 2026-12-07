/**
 * @fileoverview Task Progress Frontend (`task_ui`).
 *
 * Provides:
 * - Interactive SVG DAG Graph View with hop-radius limiting (`1`, `2`, `3`, `All`)
 *   centered on the selected task (or all in-progress tasks when none is
 *   selected) and pan/zoom.
 * - Sortable & filterable List View (`created`, `updated`, `in_degree`,
 *   `out_degree`, `total_degree`, `status`, `topological`, `title`).
 * - Sticky Selected Task Details Inspector with clickable dependency/dependent
 *   chips, metadata table, and AuxPane file preview integration.
 */
(() => {
  const POLL_INTERVAL_MS = 3000;
  const $ = (id) => document.getElementById(id);
  const iconSvg = (name, size = 12, className = '') =>
    window.TPIcons?.svg(name, { size, className }) || '';

  const urlParams = new URLSearchParams(window.location.search);
  const sidecarToken = urlParams.get('token') || '';
  const boundConversationId = urlParams.get('conversationId') || '';

  const state = {
    conversationId: boundConversationId,
    tasks: [],
    edges: [],
    summary: {
      total: 0,
      completed: 0,
      inProgress: 0,
      pending: 0,
      cancelled: 0,
      blocked: 0,
      completionPercent: 0,
    },
    selectedTaskId: '',
    activeView: 'graph', // 'graph' | 'list'
    statusFilter: 'all', // 'all' | 'in_progress' | 'pending' | 'completed' | 'blocked' | 'cancelled'
    filterMenuOpen: false,
    sortMenuOpen: false,
    graphRadius: 'all', // '1' | '2' | '3' | 'all'
    hideCancelledInGraph: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    hasFittedGraph: false,
    lastLayoutKey: '',
    listSearch: '',
    sortBy: 'created',
    sortOrder: 'asc',
    detailCollapsed: false,
    pendingDeepLink: null,
  };

  const TASK_ICON_DATA_URI =
    "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128' width='16' height='16' fill='none'%3E%3Cpath d='M 74.57 12.06 A 53 53 0 0 1 112.60 85.13' stroke='%2310b981' stroke-width='15' stroke-linecap='round'/%3E%3Cpath d='M 100.48 102.44 A 53 53 0 0 1 42.02 112.23' stroke='%2306b6d4' stroke-width='15' stroke-linecap='round'/%3E%3Cpath d='M 24.92 99.81 A 53 53 0 0 1 14.04 46.31' stroke='%233b82f6' stroke-width='15' stroke-linecap='round'/%3E%3Cpath d='M 24.92 28.19 A 53 53 0 0 1 53.43 12.06' stroke='%2371717a' stroke-width='15' stroke-linecap='round'/%3E%3Cpath d='M64 42L42 79M64 42L86 79' stroke='%23cbd5e1' stroke-width='8.5' stroke-linecap='round'/%3E%3Ccircle cx='64' cy='40' r='14' fill='%232563eb' stroke='%2393c5fd' stroke-width='3.5'/%3E%3Ccircle cx='64' cy='40' r='5.5' fill='%23fde047'/%3E%3Ccircle cx='42' cy='79' r='14' fill='%23059669' stroke='%236ee7b7' stroke-width='3.5'/%3E%3Cpath d='M36.5 79L40.5 83L48.5 75' stroke='%23ecfdf5' stroke-width='4' stroke-linecap='round' stroke-linejoin='round'/%3E%3Ccircle cx='86' cy='79' r='14' fill='%230891b2' stroke='%2367e8f9' stroke-width='3.5'/%3E%3C/svg%3E";

  function buildTaskSidecarLink(task) {
    if (!task || !task.id) {
      return {
        sidecarUri: '',
        markdownPill: '',
        scopeItemLink: '',
        lexicalClipboardJson: '',
      };
    }
    const sidecarUri =
      task.sidecarUri ||
      `sidecar://task-progress/task_ui/?task=${encodeURIComponent(
        task.id
      )}&auto_open=false`;
    const fileUri = `file:///task-progress/${encodeURIComponent(
      task.id
    )}.task-progress`;
    const cleanTitle = String(task.title ?? '').trim();
    const markdownLabel =
      cleanTitle && cleanTitle !== task.id
        ? `\`#${task.id}\` · ${cleanTitle}`
        : `\`#${task.id}\``;
    const pillLabel =
      cleanTitle && cleanTitle !== task.id
        ? `#${task.id} · ${cleanTitle}`
        : `#${task.id}`;
    const markdownPill =
      task.markdownPill || `[${markdownLabel}](${sidecarUri})`;
    const scopeItemLink = `[${pillLabel}](dynamicContext;${fileUri})`;
    const statusText = statusDisplayLabel(task.status);
    const descParts = [`Status: ${statusText}`];
    if (task.isBlocked) descParts.push('Blocked');
    if (task.directTotalCount > 0) {
      descParts.push(
        `Subtasks: ${task.directCompletedCount}/${task.directTotalCount} done`
      );
    }
    const scopeItemJson = JSON.stringify({
      dynamicContext: {
        providerLabel: 'task-progress',
        itemLabel: pillLabel,
        uri: fileUri,
        itemValue: sidecarUri,
        iconUri: TASK_ICON_DATA_URI,
        description: descParts.join(' · '),
      },
    });
    const lexicalClipboardJson = JSON.stringify({
      namespace: 'Input',
      nodes: [
        {
          trigger: '@',
          value: 'contextScopeItemMention',
          data: { data: scopeItemJson },
          type: 'contextScopeItemMention',
          version: 1,
        },
        {
          detail: 0,
          format: 0,
          mode: 'normal',
          style: '',
          text: ' ',
          type: 'text',
          version: 1,
        },
      ],
    });
    return {
      sidecarUri,
      markdownPill,
      scopeItemLink,
      lexicalClipboardJson,
    };
  }

  function consumeUrlDeepLinkParams() {
    const params = new URLSearchParams(window.location.search);
    let rawTask = (params.get('task') || '').trim();
    if (!rawTask) {
      const rawFile = (params.get('file') || '').trim();
      const m = /(?:^|\/)([^/?#]+)\.task-progress$/i.exec(rawFile);
      if (m) {
        try {
          rawTask = decodeURIComponent(m[1]).trim();
        } catch {
          rawTask = m[1].trim();
        }
      }
    }
    if (!rawTask) return;
    state.pendingDeepLink = { taskId: rawTask };
    try {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete('task');
      nextUrl.searchParams.delete('file');
      nextUrl.searchParams.delete('auto_open');
      window.history.replaceState(null, '', nextUrl.toString());
    } catch {
      // Ignore history replace errors
    }
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function setHtmlIfChanged(el, nextHtml) {
    if (!el) return;
    if (el._lastHtml !== nextHtml) {
      el.innerHTML = nextHtml;
      el._lastHtml = nextHtml;
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  async function copyText(text, label = 'Copied to clipboard') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast(label);
    }
  }

  async function copyTaskPillToClipboard(task) {
    const { scopeItemLink, lexicalClipboardJson } = buildTaskSidecarLink(task);
    if (!scopeItemLink) return;
    const label = `Copied task pill for #${task.id}`;
    const onCopy = (e) => {
      if (!e.clipboardData) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', scopeItemLink);
      if (lexicalClipboardJson) {
        e.clipboardData.setData(
          'application/x-lexical-editor',
          lexicalClipboardJson
        );
      }
    };
    document.addEventListener('copy', onCopy, { once: true });
    let copied = false;
    try {
      const ta = document.createElement('textarea');
      ta.value = scopeItemLink;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand('copy');
      document.body.removeChild(ta);
    } finally {
      document.removeEventListener('copy', onCopy);
    }
    if (copied) {
      showToast(label);
      return;
    }
    await copyText(scopeItemLink, label);
  }

  function openFileInAuxPane(filePath) {
    if (!filePath) return;
    const uri = filePath.startsWith('file://')
      ? filePath
      : `file://${filePath}`;
    if (window.sidecar?.ui?.toggleAuxPane) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    } else {
      window.parent.postMessage(
        {
          type: 'toggle-aux-pane',
          payload: { tabType: 'fileView', uri },
        },
        '*'
      );
    }
  }

  function syncThemeScheme() {
    const probe = document.createElement('span');
    probe.style.cssText =
      'position:absolute;visibility:hidden;color:var(--background, #0f1117)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }
  syncThemeScheme();

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change') {
      const vars =
        data.payload?.cssVariables || data.theme?.styles || data.styles || {};
      for (const [k, v] of Object.entries(vars)) {
        if (k.startsWith('--') && typeof v === 'string') {
          document.documentElement.style.setProperty(k, v);
        }
      }
      syncThemeScheme();
    }
    const incomingConvId =
      data.payload?.conversationId ||
      data.context?.conversationId ||
      data.conversationId ||
      '';
    if (
      !boundConversationId &&
      incomingConvId &&
      incomingConvId !== state.conversationId
    ) {
      state.conversationId = incomingConvId;
      fetchState();
    }
  });

  new MutationObserver(syncThemeScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  function resolveConversationId() {
    return (
      boundConversationId ||
      state.conversationId ||
      window.sidecar?.conversationId ||
      ''
    );
  }

  async function apiGet(path, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v));
      }
    }
    const url = qs.toString() ? `${path}?${qs.toString()}` : path;
    const headers = {};
    if (sidecarToken) {
      headers['X-Sidecar-Token'] = sidecarToken;
    }
    const res = await fetch(url, { method: 'GET', headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function formatRelativeTime(isoString) {
    if (!isoString) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return '';
    const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
    if (diffSec < 60) return 'just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return d.toISOString().slice(0, 10);
  }

  function formatTimestamp(isoString) {
    if (!isoString) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(
      d.getDate()
    )} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatDurationTwoUnit(diffSec) {
    if (!Number.isFinite(diffSec) || diffSec < 0) return '0s';
    const totalSec = Math.floor(diffSec);
    if (totalSec < 60) {
      return `${totalSec}s`;
    }
    if (totalSec < 3600) {
      const m = Math.floor(totalSec / 60);
      const s = totalSec % 60;
      return `${m}m${s}s`;
    }
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return `${h}h${m}m`;
  }

  function getTaskTiming(task) {
    const startIso = task.createdAt || task.updatedAt || '';
    const isTerminal =
      task.status === 'completed' || task.status === 'cancelled';
    const endIso = isTerminal
      ? task.completedAt || task.updatedAt || task.createdAt || ''
      : '';

    const startMs = startIso ? Date.parse(startIso) : NaN;
    const endMs = endIso ? Date.parse(endIso) : Date.now();
    const hasValidStart = Number.isFinite(startMs);
    const diffSec =
      hasValidStart && Number.isFinite(endMs)
        ? Math.max(0, Math.floor((endMs - startMs) / 1000))
        : null;

    return {
      startText: formatTimestamp(startIso),
      endText: isTerminal ? formatTimestamp(endIso) : '',
      durationText: diffSec !== null ? formatDurationTwoUnit(diffSec) : '',
    };
  }

  function statusDisplayLabel(status) {
    switch (status) {
      case 'completed':
        return 'Completed';
      case 'in_progress':
        return 'In Progress';
      case 'cancelled':
        return 'Cancelled';
      default:
        return 'Pending';
    }
  }

  function statusColorVar(task) {
    if (task.status === 'completed') return 'var(--status-completed)';
    if (task.status === 'in_progress') return 'var(--status-in-progress)';
    if (task.status === 'cancelled') return 'var(--status-cancelled)';
    return 'var(--status-pending)';
  }

  // Client-side multi-source radius filter matching lib/task_dag.mjs
  function computeRadiusSubgraph() {
    const allTasks = state.tasks || [];
    const allEdges = state.edges || [];
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const rawRadius = state.graphRadius;
    const parsedRadius =
      rawRadius === 'all' ? null : Number.parseInt(String(rawRadius), 10);

    let centerMode = 'none';
    let centerIds = [];
    if (state.selectedTaskId && byId.has(state.selectedTaskId)) {
      centerMode = 'selected';
      centerIds = [state.selectedTaskId];
    } else {
      const activeIds = allTasks
        .filter((t) => t.status === 'in_progress')
        .map((t) => t.id);
      if (activeIds.length > 0) {
        centerMode = 'active';
        centerIds = activeIds;
      }
    }

    const hasCenter = centerIds.length > 0;
    const distances = {};
    if (hasCenter) {
      const queue = [];
      for (const cId of centerIds) {
        distances[cId] = 0;
        queue.push(cId);
      }
      while (queue.length > 0) {
        const curr = queue.shift();
        const d = distances[curr];
        const node = byId.get(curr);
        if (!node) continue;
        const neighbors = [
          ...(node.dependsOn || []),
          ...(node.dependents || []),
        ];
        for (const nId of neighbors) {
          if (byId.has(nId) && distances[nId] === undefined) {
            distances[nId] = d + 1;
            queue.push(nId);
          }
        }
      }
    }

    const isFiltered =
      hasCenter &&
      parsedRadius !== null &&
      Number.isFinite(parsedRadius) &&
      parsedRadius > 0;

    if (!isFiltered) {
      return {
        isFiltered: false,
        centerMode,
        centerIds,
        radius: null,
        totalNodes: allTasks.length,
        visibleNodes: allTasks.length,
        distances,
        nodes: allTasks,
        edges: allEdges,
      };
    }

    const visibleSet = new Set(
      allTasks
        .filter(
          (t) =>
            distances[t.id] !== undefined && distances[t.id] <= parsedRadius
        )
        .map((t) => t.id)
    );
    const nodes = allTasks.filter((t) => visibleSet.has(t.id));
    const edges = allEdges.filter(
      (e) => visibleSet.has(e.from) && visibleSet.has(e.to)
    );

    return {
      isFiltered: true,
      centerMode,
      centerIds,
      radius: parsedRadius,
      totalNodes: allTasks.length,
      visibleNodes: nodes.length,
      distances,
      nodes,
      edges,
    };
  }

  // Client-side sorter matching lib/task_dag.mjs
  function getSortedFilteredTasks() {
    const q = state.listSearch.trim().toLowerCase();
    const sf = state.statusFilter;

    let filtered = state.tasks.filter((t) => {
      if (sf && sf !== 'all') {
        if (sf === 'blocked' && !t.isBlocked) return false;
        if (sf !== 'blocked' && t.status !== sf) {
          return false;
        }
      }
      if (!q) return true;
      const metaStr = JSON.stringify(t.metadata || {}).toLowerCase();
      return (
        t.id.toLowerCase().includes(q) ||
        (t.title || '').toLowerCase().includes(q) ||
        (t.description || '').toLowerCase().includes(q) ||
        metaStr.includes(q)
      );
    });

    const dir = state.sortOrder === 'desc' ? -1 : 1;
    const statusRank = (t) => {
      if (t.status === 'in_progress') return t.isBlocked ? 2 : 1;
      if (t.status === 'pending') return t.isBlocked ? 4 : 3;
      if (t.status === 'completed') return 5;
      if (t.status === 'cancelled') return 6;
      return 7;
    };

    filtered.sort((a, b) => {
      let cmp = 0;
      switch (state.sortBy) {
        case 'created':
          cmp = (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
          break;
        case 'updated':
          cmp =
            (a.updatedStep ?? 0) - (b.updatedStep ?? 0) ||
            (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
          break;
        case 'in_degree':
          cmp =
            (a.inDegree ?? 0) - (b.inDegree ?? 0) ||
            (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
          break;
        case 'out_degree':
          cmp =
            (a.outDegree ?? 0) - (b.outDegree ?? 0) ||
            (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
          break;
        case 'total_degree':
          cmp =
            (a.totalDegree ?? 0) - (b.totalDegree ?? 0) ||
            (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
          break;
        case 'status':
          cmp =
            statusRank(a) - statusRank(b) ||
            (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
          break;
        case 'topological':
          cmp =
            (a.topologicalIndex ?? 0) - (b.topologicalIndex ?? 0) ||
            (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
          break;
        case 'title':
          cmp =
            String(a.title || a.id).localeCompare(String(b.title || b.id)) ||
            String(a.id).localeCompare(String(b.id));
          break;
        default:
          cmp = (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
      }
      return cmp * dir;
    });

    return filtered;
  }

  function selectTask(taskId) {
    if (!taskId) {
      clearSelection();
      return;
    }
    state.selectedTaskId = taskId;
    renderAll();
  }

  function clearSelection() {
    if (!state.selectedTaskId) return;
    state.selectedTaskId = '';
    renderAll();
  }

  const SORT_OPTIONS = [
    { key: 'created', label: 'Created Time', hint: '' },
    { key: 'updated', label: 'Updated Time', hint: '' },
    { key: 'in_degree', label: 'In-Degree', hint: 'Parents waiting' },
    { key: 'out_degree', label: 'Out-Degree', hint: 'Subtasks required' },
    { key: 'total_degree', label: 'Total Degree', hint: 'In + Out' },
    { key: 'status', label: 'Status', hint: '' },
    { key: 'topological', label: 'Topological', hint: 'A > B > D' },
    { key: 'title', label: 'Title', hint: 'A–Z' },
  ];

  function setFilterMenuOpen(open) {
    const nextOpen = Boolean(open);
    if (nextOpen && state.sortMenuOpen) {
      setSortMenuOpen(false);
    }
    state.filterMenuOpen = nextOpen;
    const wrap = $('status-filter-wrap');
    const trigger = $('btn-status-filter');
    const menu = $('status-filter-menu');
    if (wrap) wrap.classList.toggle('open', nextOpen);
    if (trigger) trigger.setAttribute('aria-expanded', String(nextOpen));
    if (menu) menu.classList.toggle('hidden', !nextOpen);
  }

  function setSortMenuOpen(open) {
    const nextOpen = Boolean(open);
    if (nextOpen && state.filterMenuOpen) {
      setFilterMenuOpen(false);
    }
    state.sortMenuOpen = nextOpen;
    const wrap = $('sort-by-wrap');
    const trigger = $('btn-sort-by');
    const menu = $('sort-by-menu');
    if (wrap) wrap.classList.toggle('open', nextOpen);
    if (trigger) trigger.setAttribute('aria-expanded', String(nextOpen));
    if (menu) menu.classList.toggle('hidden', !nextOpen);
  }

  function renderSortDropdown() {
    const activeOpt =
      SORT_OPTIONS.find((o) => o.key === state.sortBy) || SORT_OPTIONS[0];
    const sortText = $('sort-by-text');
    if (sortText) {
      sortText.textContent = activeOpt.label;
    }
    const sortTrigger = $('btn-sort-by');
    if (sortTrigger) {
      sortTrigger.title = activeOpt.hint
        ? `Sort by: ${activeOpt.label} (${activeOpt.hint})`
        : `Sort by: ${activeOpt.label}`;
    }
    const sortMenu = $('sort-by-menu');
    if (sortMenu) {
      const checkSvg = iconSvg('check', 11, 'dropdown-option-check');
      const menuHtml = SORT_OPTIONS.map((opt) => {
        const isSelected = opt.key === activeOpt.key;
        const hintMarkup = opt.hint
          ? `<span class="dropdown-option-hint">${esc(opt.hint)}</span>`
          : '';
        return `<button type="button" role="option" aria-selected="${isSelected}" class="dropdown-option${
          isSelected ? ' selected' : ''
        }" data-sort-value="${esc(opt.key)}"><span class="dropdown-option-label">${esc(
          opt.label
        )}</span>${hintMarkup}${checkSvg}</button>`;
      }).join('');
      setHtmlIfChanged(sortMenu, menuHtml);
    }
  }

  function renderHeaderAndChips() {
    const s = state.summary;
    const totalActive = Math.max(0, s.total - s.cancelled);
    const compPct = s.completionPercent || 0;
    const inProgPct =
      totalActive > 0 ? Math.round((s.inProgress / totalActive) * 100) : 0;
    const pendPct =
      totalActive > 0 ? Math.round((s.pending / totalActive) * 100) : 0;

    const clampedActive = Math.min(100 - compPct, inProgPct);
    const clampedPending = Math.min(100 - compPct - clampedActive, pendPct);

    $('progress-fill-completed').style.width = `${compPct}%`;
    $('progress-fill-active').style.width = `${clampedActive}%`;
    const pendFill = $('progress-fill-pending');
    if (pendFill) {
      pendFill.style.width = `${clampedPending}%`;
    }
    $('progress-label').textContent = `${s.completed} / ${totalActive} done (${compPct}%)`;

    const filterOptions = [
      { key: 'all', label: 'All', count: s.total, color: '' },
      {
        key: 'pending',
        label: 'Pending',
        count: s.pending,
        color: 'var(--status-pending)',
      },
      {
        key: 'in_progress',
        label: 'In Progress',
        count: s.inProgress,
        color: 'var(--status-in-progress)',
      },
      {
        key: 'blocked',
        label: 'Blocked',
        count: s.blocked,
        color: 'var(--status-blocked)',
      },
      {
        key: 'completed',
        label: 'Completed',
        count: s.completed,
        color: 'var(--status-completed)',
      },
      {
        key: 'cancelled',
        label: 'Cancelled',
        count: s.cancelled,
        color: 'var(--status-cancelled)',
      },
    ];

    const activeOpt =
      filterOptions.find((o) => o.key === state.statusFilter) ||
      filterOptions[0];

    const filterTrigger = $('btn-status-filter');
    if (filterTrigger) {
      filterTrigger.classList.toggle('active', activeOpt.key !== 'all');
    }
    const filterDot = $('status-filter-dot');
    if (filterDot) {
      filterDot.classList.toggle('neutral', !activeOpt.color);
      filterDot.style.background = activeOpt.color || '';
    }
    const filterText = $('status-filter-text');
    if (filterText) {
      filterText.textContent = activeOpt.label;
    }
    const filterCount = $('status-filter-count');
    if (filterCount) {
      filterCount.textContent = String(activeOpt.count);
      filterCount.classList.toggle('zero', activeOpt.count === 0);
    }

    const filterMenu = $('status-filter-menu');
    if (filterMenu) {
      const checkSvg = iconSvg('check', 11, 'dropdown-option-check');
      const menuHtml = filterOptions
        .map((opt, idx) => {
          const isSelected = opt.key === activeOpt.key;
          const dotMarkup = opt.color
            ? `<span class="chip-dot" style="background:${opt.color}" aria-hidden="true"></span>`
            : `<span class="chip-dot neutral" aria-hidden="true"></span>`;
          const countClass = opt.count === 0 ? 'filter-count zero' : 'filter-count';
          const divider =
            idx === 0
              ? '<div class="dropdown-menu-divider" role="separator"></div>'
              : '';
          return `<button type="button" role="option" aria-selected="${isSelected}" class="dropdown-option${
            isSelected ? ' selected' : ''
          }" data-filter-value="${esc(opt.key)}">${dotMarkup}<span class="dropdown-option-label">${esc(
            opt.label
          )}</span><span class="${countClass}">${opt.count}</span>${checkSvg}</button>${divider}`;
        })
        .join('');
      setHtmlIfChanged(filterMenu, menuHtml);
    }

    renderSortDropdown();
  }

  // Compute Sugiyama-style top-to-bottom layered DAG positions per connected component
  function computeDagLayout(nodes, edges) {
    const NODE_W = 196;
    const NODE_H = 66;
    const GAP_MAIN = 56;
    const GAP_CROSS = 24;
    const COMPONENT_GAP_X = 64;
    const PAD = 32;

    if (!nodes || nodes.length === 0) {
      return {
        positions: new Map(),
        width: 320,
        height: 220,
        nodeW: NODE_W,
        nodeH: NODE_H,
      };
    }

    const byId = new Map(nodes.map((n) => [n.id, n]));
    const undirectedAdj = new Map(nodes.map((n) => [n.id, []]));
    for (const e of edges) {
      if (!byId.has(e.from) || !byId.has(e.to)) continue;
      undirectedAdj.get(e.from).push(e.to);
      undirectedAdj.get(e.to).push(e.from);
    }

    // Partition nodes into weakly connected components
    const compVisited = new Set();
    const components = [];
    const sortedSeedNodes = [...nodes].sort(
      (a, b) => (a.createdOrder ?? 0) - (b.createdOrder ?? 0)
    );

    for (const seed of sortedSeedNodes) {
      if (compVisited.has(seed.id)) continue;
      const compNodes = [];
      const q = [seed.id];
      compVisited.add(seed.id);
      while (q.length > 0) {
        const currId = q.shift();
        const currNode = byId.get(currId);
        if (currNode) compNodes.push(currNode);
        for (const neighborId of undirectedAdj.get(currId) || []) {
          if (!compVisited.has(neighborId)) {
            compVisited.add(neighborId);
            q.push(neighborId);
          }
        }
      }
      const minCreatedOrder = Math.min(
        ...compNodes.map((n) => n.createdOrder ?? 0)
      );
      components.push({
        nodes: compNodes,
        isSingleIsolated: compNodes.length === 1,
        minCreatedOrder,
      });
    }

    // Place multi-node DAG components first (in creation order), followed by standalone singletons
    components.sort((a, b) => {
      if (a.isSingleIsolated !== b.isSingleIsolated) {
        return a.isSingleIsolated ? 1 : -1;
      }
      return a.minCreatedOrder - b.minCreatedOrder;
    });

    function layoutSingleComponent(compNodes) {
      const compIdSet = new Set(compNodes.map((n) => n.id));
      const inDeg = new Map();
      const parentsOf = new Map();
      const childrenOf = new Map();

      for (const n of compNodes) {
        inDeg.set(n.id, 0);
        parentsOf.set(n.id, []);
        childrenOf.set(n.id, []);
      }

      for (const e of edges) {
        if (!compIdSet.has(e.from) || !compIdSet.has(e.to)) continue;
        childrenOf.get(e.from).push(e.to);
        parentsOf.get(e.to).push(e.from);
        inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
      }

      // Assign layer = longest path from component roots
      const layerMap = new Map();
      const queue = [];
      for (const n of compNodes) {
        if ((inDeg.get(n.id) || 0) === 0) {
          layerMap.set(n.id, 0);
          queue.push(n.id);
        }
      }
      if (queue.length === 0 && compNodes.length > 0) {
        layerMap.set(compNodes[0].id, 0);
        queue.push(compNodes[0].id);
      }

      const remIn = new Map(inDeg);
      const visited = new Set();
      while (queue.length > 0) {
        const u = queue.shift();
        visited.add(u);
        const uLayer = layerMap.get(u) || 0;
        for (const v of childrenOf.get(u) || []) {
          const nextL = Math.max(layerMap.get(v) || 0, uLayer + 1);
          layerMap.set(v, nextL);
          const r = (remIn.get(v) || 1) - 1;
          remIn.set(v, r);
          if (r <= 0 && !visited.has(v)) {
            queue.push(v);
          }
        }
      }

      for (const n of compNodes) {
        if (!layerMap.has(n.id)) {
          layerMap.set(n.id, 0);
        }
      }

      const maxLayer = Math.max(0, ...layerMap.values());
      const layers = Array.from({ length: maxLayer + 1 }, () => []);
      for (const n of compNodes) {
        layers[layerMap.get(n.id)].push(n);
      }

      for (const layer of layers) {
        layer.sort((a, b) => (a.createdOrder ?? 0) - (b.createdOrder ?? 0));
      }

      // 2-pass barycenter sweep within this component to reduce edge crossings
      for (let l = 1; l <= maxLayer; l++) {
        const prevIdx = new Map(layers[l - 1].map((n, i) => [n.id, i]));
        layers[l].sort((a, b) => {
          const pA = (parentsOf.get(a.id) || []).filter((id) =>
            prevIdx.has(id)
          );
          const pB = (parentsOf.get(b.id) || []).filter((id) =>
            prevIdx.has(id)
          );
          const bA =
            pA.length > 0
              ? pA.reduce((s, id) => s + prevIdx.get(id), 0) / pA.length
              : 999;
          const bB =
            pB.length > 0
              ? pB.reduce((s, id) => s + prevIdx.get(id), 0) / pB.length
              : 999;
          return bA - bB || (a.createdOrder ?? 0) - (b.createdOrder ?? 0);
        });
      }

      const maxNodesInLayer = Math.max(1, ...layers.map((l) => l.length));
      const compCrossSpan =
        maxNodesInLayer * NODE_W + (maxNodesInLayer - 1) * GAP_CROSS;
      const compMainSpan = (maxLayer + 1) * NODE_H + maxLayer * GAP_MAIN;

      const localPositions = new Map();
      layers.forEach((layer, lIdx) => {
        const count = layer.length;
        const layerSpan = count * NODE_W + Math.max(0, count - 1) * GAP_CROSS;
        const startCross = (compCrossSpan - layerSpan) / 2;
        const mainCoord = lIdx * (NODE_H + GAP_MAIN);

        layer.forEach((node, idx) => {
          const crossCoord = startCross + idx * (NODE_W + GAP_CROSS);
          localPositions.set(node.id, {
            x: crossCoord,
            y: mainCoord,
            w: NODE_W,
            h: NODE_H,
          });
        });
      });

      return {
        localPositions,
        width: compCrossSpan,
        height: compMainSpan,
      };
    }

    const positions = new Map();
    let currentX = PAD;
    let maxComponentHeight = 0;

    components.forEach((comp, idx) => {
      if (idx > 0) {
        currentX += COMPONENT_GAP_X;
      }
      const compLayout = layoutSingleComponent(comp.nodes);
      for (const [nodeId, pos] of compLayout.localPositions.entries()) {
        positions.set(nodeId, {
          x: currentX + pos.x,
          y: PAD + pos.y,
          w: pos.w,
          h: pos.h,
        });
      }
      currentX += compLayout.width;
      if (compLayout.height > maxComponentHeight) {
        maxComponentHeight = compLayout.height;
      }
    });

    const totalCross = currentX + PAD;
    const totalMain = PAD * 2 + maxComponentHeight;

    return {
      positions,
      width: Math.max(320, totalCross),
      height: Math.max(220, totalMain),
      nodeW: NODE_W,
      nodeH: NODE_H,
    };
  }

  function applySvgTransform() {
    const g = document.getElementById('dag-viewport-g');
    if (g) {
      g.setAttribute(
        'transform',
        `translate(${state.panX}, ${state.panY}) scale(${state.zoom})`
      );
    }
  }

  function zoomAtPoint(targetZoom, clientX, clientY) {
    const wrap = $('graph-canvas-wrap');
    const prevZoom = state.zoom || 1;
    const nextZoom = Math.max(0.3, Math.min(2.4, targetZoom));
    if (Math.abs(nextZoom - prevZoom) < 1e-6) return;

    let cx = 0;
    let cy = 0;
    if (wrap) {
      const rect = wrap.getBoundingClientRect();
      cx =
        typeof clientX === 'number'
          ? clientX - rect.left
          : (rect.width || 380) / 2;
      cy =
        typeof clientY === 'number'
          ? clientY - rect.top
          : (rect.height || 280) / 2;
    }

    const scaleRatio = nextZoom / prevZoom;
    state.panX = cx - (cx - state.panX) * scaleRatio;
    state.panY = cy - (cy - state.panY) * scaleRatio;
    state.zoom = nextZoom;
    applySvgTransform();
  }

  function fitGraphToViewport(layoutW, layoutH) {
    const wrap = $('graph-canvas-wrap');
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const vw = rect.width || 380;
    const vh = rect.height || 280;
    const scaleX = (vw - 24) / Math.max(1, layoutW);
    const scaleY = (vh - 24) / Math.max(1, layoutH);
    const nextZoom = Math.max(0.45, Math.min(1.15, Math.min(scaleX, scaleY)));
    state.zoom = Number(nextZoom.toFixed(2));
    state.panX = Math.round((vw - layoutW * state.zoom) / 2);
    state.panY = Math.round(Math.max(12, (vh - layoutH * state.zoom) / 2));
    applySvgTransform();
  }

  function renderGraphView() {
    const svg = $('dag-svg');
    const emptyEl = $('graph-empty');
    const wrap = $('graph-canvas-wrap');
    const hintEl = $('graph-radius-hint');

    if (state.tasks.length === 0) {
      wrap.classList.add('hidden');
      emptyEl.classList.remove('hidden');
      setHtmlIfChanged(
        emptyEl,
        `
        <div><strong>No tasks registered in this conversation yet.</strong></div>
        <div>Ask the agent to register tasks with dependencies using <code>task_register</code>.</div>
      `
      );
      if (hintEl) hintEl.textContent = '';
      return;
    }

    const sub = computeRadiusSubgraph();
    let visibleNodes = sub.nodes;
    if (state.statusFilter !== 'all') {
      visibleNodes = visibleNodes.filter((t) => {
        if (state.statusFilter === 'blocked') return t.isBlocked;
        return t.status === state.statusFilter;
      });
    } else if (state.hideCancelledInGraph) {
      visibleNodes = visibleNodes.filter((t) => t.status !== 'cancelled');
    }
    const visibleIdSet = new Set(visibleNodes.map((n) => n.id));
    const visibleEdges = sub.edges.filter(
      (e) => visibleIdSet.has(e.from) && visibleIdSet.has(e.to)
    );

    if (hintEl) {
      if (sub.isFiltered) {
        const hopText = `≤${sub.radius} hop${sub.radius > 1 ? 's' : ''}`;
        if (sub.centerMode === 'selected') {
          hintEl.textContent = `Centered on #${sub.centerIds[0]} (${hopText}) · ${visibleNodes.length}/${sub.totalNodes} tasks`;
        } else {
          hintEl.textContent = `Active frontier (${sub.centerIds.length} in progress, ${hopText}) · ${visibleNodes.length}/${sub.totalNodes} tasks`;
        }
      } else if (state.graphRadius !== 'all' && sub.centerMode === 'none') {
        hintEl.textContent = `No in-progress tasks · showing ${visibleNodes.length} of ${sub.totalNodes} tasks`;
      } else {
        hintEl.textContent = `Showing ${visibleNodes.length} of ${sub.totalNodes} tasks`;
      }
    }

    if (visibleNodes.length === 0) {
      wrap.classList.add('hidden');
      emptyEl.classList.remove('hidden');
      setHtmlIfChanged(
        emptyEl,
        `<div>No tasks match the active filter/radius.</div>`
      );
      return;
    }

    wrap.classList.remove('hidden');
    emptyEl.classList.add('hidden');

    const layout = computeDagLayout(visibleNodes, visibleEdges);

    const centerKey = sub.isFiltered ? sub.centerIds.join(',') : '';
    const layoutKey = `${state.graphRadius}::${state.hideCancelledInGraph}::${centerKey}::${visibleNodes
      .map((n) => n.id)
      .join(',')}`;
    const shouldAutoFit = !state.hasFittedGraph || state.lastLayoutKey !== layoutKey;

    const edgesMarkup = visibleEdges
      .map((e) => {
        const fromPos = layout.positions.get(e.from);
        const toPos = layout.positions.get(e.to);
        if (!fromPos || !toPos) return '';

        const x1 = fromPos.x + fromPos.w / 2;
        const y1 = fromPos.y + fromPos.h;
        const x2 = toPos.x + toPos.w / 2;
        const y2 = toPos.y - 4;
        const cy = (y1 + y2) / 2;
        const dPath = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`;

        const isCompleted = e.depStatus === 'completed';
        const edgeClass = isCompleted ? 'completed' : 'blocking';
        const markerId = isCompleted ? 'arrow-completed' : 'arrow-blocking';

        return `<path class="dag-edge-path ${edgeClass}" d="${dPath}" marker-end="url(#${markerId})"><title>${esc(
          e.from
        )} depends on subtask ${esc(e.to)} (${esc(e.depStatus)})</title></path>`;
      })
      .join('');

    const nodesMarkup = visibleNodes
      .map((n) => {
        const pos = layout.positions.get(n.id);
        if (!pos) return '';
        const isSelected = n.id === state.selectedTaskId;
        const accentColor = statusColorVar(n);
        const truncTitle =
          n.title.length > 23 ? `${n.title.slice(0, 22)}…` : n.title;
        const truncId =
          n.id.length > 16 ? `#${n.id.slice(0, 15)}…` : `#${n.id}`;
        const fullId = `#${n.id}`;

        const titleW = Math.ceil(n.title.length * 6.8 + 28);
        const idW = Math.ceil(fullId.length * 6.4 + (n.isBlocked ? 72 : 28));
        const hoverW = Math.max(pos.w, titleW, idW);
        const hoverDx = hoverW - pos.w;

        const blockedBadgeMarkup = n.isBlocked
          ? `
          <rect x="${pos.w - 60}" y="24" width="52" height="15" rx="7.5" fill="var(--status-blocked-bg)"/>
          <text x="${
            pos.w - 34
          }" y="34.5" text-anchor="middle" fill="var(--status-blocked)" font-size="9" font-weight="700">BLOCKED</text>
        `
          : '';

        const depProgress =
          n.directTotalCount > 0
            ? `subtasks: ${n.directCompletedCount}/${n.directTotalCount} done`
            : 'leaf task';
        const timing = getTaskTiming(n);
        const durationLabel = timing.durationText;

        return `
        <g class="dag-node-group status-${esc(n.status)} ${
          isSelected ? 'selected' : ''
        }" transform="translate(${pos.x}, ${pos.y})" style="--hover-w:${hoverW}px;--hover-dx:${hoverDx}px" data-task-id="${esc(
          n.id
        )}">
          <rect class="dag-node-rect" width="${pos.w}" height="${
          pos.h
        }" rx="7" ry="7"/>
          <path d="M 0 7 Q 0 0 7 0 L 7 ${pos.h} Q 0 ${pos.h} 0 ${
          pos.h - 7
        } Z" fill="${accentColor}"/>

          <text class="dag-node-title dag-node-short" x="13" y="20" fill="var(--fg)" font-size="12" font-weight="600">${esc(
            truncTitle
          )}</text>
          <text class="dag-node-title dag-node-full" x="13" y="20" fill="var(--fg)" font-size="12" font-weight="600">${esc(
            n.title
          )}</text>
          <text class="dag-node-short" x="13" y="36" fill="var(--muted-fg)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10.5">${esc(
            truncId
          )}</text>
          <text class="dag-node-full" x="13" y="36" fill="var(--muted-fg)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10.5">${esc(
            fullId
          )}</text>

          <text x="13" y="54" fill="var(--muted-fg)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10">${esc(
            depProgress
          )}</text>
          <g class="dag-node-right">
            ${blockedBadgeMarkup}
            ${
              durationLabel
                ? `<text x="${pos.w - 10}" y="54" text-anchor="end" fill="var(--muted-fg)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10">${esc(
                    durationLabel
                  )}</text>`
                : ''
            }
          </g>
        </g>
      `;
      })
      .join('');

    const svgHtml = `
      <defs>
        <marker id="arrow-completed" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--status-completed)"/>
        </marker>
        <marker id="arrow-blocking" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--status-blocked)"/>
        </marker>
      </defs>
      <g id="dag-viewport-g" transform="translate(${state.panX}, ${state.panY}) scale(${state.zoom})">
        <g class="dag-edges-layer">${edgesMarkup}</g>
        <g class="dag-nodes-layer">${nodesMarkup}</g>
      </g>
    `;

    setHtmlIfChanged(svg, svgHtml);

    if (shouldAutoFit) {
      state.hasFittedGraph = true;
      state.lastLayoutKey = layoutKey;
      requestAnimationFrame(() => fitGraphToViewport(layout.width, layout.height));
    }
  }

  function renderListView() {
    const container = $('list-container');
    if (state.tasks.length === 0) {
      setHtmlIfChanged(
        container,
        `<div class="empty-state">
          <div><strong>No tasks registered yet.</strong></div>
          <div>Ask the agent to register tasks via <code>task_register</code>.</div>
        </div>`
      );
      return;
    }

    const list = getSortedFilteredTasks();
    if (list.length === 0) {
      setHtmlIfChanged(
        container,
        `<div class="empty-state">No tasks match your search or status filter.</div>`
      );
      return;
    }

    const rowsHtml = list
      .map((t) => {
        const isSelected = t.id === state.selectedTaskId;
        const borderClass = `status-${t.status}`;
        const relTime = formatRelativeTime(t.updatedAt || t.createdAt);

        const blockingHint =
          t.isBlocked && t.incompleteDependencies?.length
            ? `<span class="status-badge blocked" title="Blocked by incomplete subtasks: ${esc(
                t.incompleteDependencies.join(', ')
              )}">Blocked by ${t.incompleteDependencies.length}</span>`
            : t.isBlocked
            ? `<span class="status-badge blocked">Blocked</span>`
            : '';

        return `
        <div class="task-row ${borderClass} ${
          isSelected ? 'selected' : ''
        }" data-task-id="${esc(t.id)}">
          <div class="task-row-top">
            <div class="task-row-title-wrap">
              <span class="task-row-title" title="${esc(t.title)}">${esc(
          t.title
        )}</span>
              <span class="task-row-id" data-copy-id="${esc(
                t.id
              )}" title="Click to copy task ID">#${esc(t.id)}</span>
            </div>
            <div class="task-row-badges">
              ${blockingHint}
              <span class="status-badge ${esc(t.status)}">${esc(
          statusDisplayLabel(t.status)
        )}</span>
              <button type="button" class="ghost-btn xs icon-only" data-copy-task-link="${esc(
                t.id
              )}" title="Copy clickable Markdown task pill" aria-label="Copy clickable Markdown task pill">${iconSvg(
          'link',
          12
        )}</button>
            </div>
          </div>
          <div class="task-row-meta">
            ${
              t.directTotalCount > 0
                ? `<span class="deg-pill">subtasks: ${t.directCompletedCount}/${t.directTotalCount} done</span>`
                : ''
            }
            <span>created #${(t.createdOrder ?? 0) + 1}${
          relTime ? ` · ${esc(relTime)}` : ''
        }</span>
          </div>
        </div>
      `;
      })
      .join('');

    setHtmlIfChanged(container, rowsHtml);
  }

  function renderDetailPanel() {
    const panel = $('detail-panel');
    const task = state.selectedTaskId
      ? state.tasks.find((t) => t.id === state.selectedTaskId) || null
      : null;

    if (!task) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');
    panel.classList.toggle('collapsed', state.detailCollapsed);
    const toggleBtn = $('btn-detail-toggle');
    if (toggleBtn) {
      const toggleLabel = state.detailCollapsed
        ? 'Expand task details'
        : 'Collapse task details';
      setHtmlIfChanged(
        toggleBtn,
        iconSvg(state.detailCollapsed ? 'chevron-up' : 'chevron-down', 12)
      );
      toggleBtn.title = toggleLabel;
      toggleBtn.setAttribute('aria-label', toggleLabel);
      toggleBtn.setAttribute('aria-expanded', String(!state.detailCollapsed));
    }

    const idEl = $('detail-selected-id');
    idEl.textContent = `#${task.id}`;
    idEl.dataset.copyId = task.id;

    const statusEl = $('detail-status-badge');
    statusEl.className = `status-badge ${task.status}`;
    statusEl.textContent = statusDisplayLabel(task.status);

    $('detail-blocked-badge').classList.toggle('hidden', !task.isBlocked);

    const byId = new Map(state.tasks.map((t) => [t.id, t]));

    // Subtasks (dependsOn - Out-Degree)
    const depsHtml =
      task.dependsOn.length > 0
        ? task.dependsOn
            .map((depId) => {
              const dep = byId.get(depId);
              const st = dep ? dep.status : 'pending';
              const titleText = dep ? dep.title : depId;
              return `
              <button type="button" class="dep-chip status-${esc(
                st
              )}" data-select-task="${esc(depId)}" title="${esc(
                titleText
              )} (#${esc(depId)})">
                <span class="dep-chip-title">${esc(titleText)}</span>
                <code class="dep-chip-id">#${esc(depId)}</code>
              </button>
            `;
            })
            .join('')
        : `<span style="color:var(--muted-fg);font-size:11px;">None (leaf task — no subtasks required)</span>`;

    // Parents (dependents - In-Degree)
    const parentsHtml =
      task.dependents.length > 0
        ? task.dependents
            .map((pId) => {
              const p = byId.get(pId);
              const st = p ? p.status : 'pending';
              const titleText = p ? p.title : pId;
              return `
              <button type="button" class="dep-chip status-${esc(
                st
              )}" data-select-task="${esc(pId)}" title="${esc(
                titleText
              )} (#${esc(pId)})">
                <span class="dep-chip-title">${esc(titleText)}</span>
                <code class="dep-chip-id">#${esc(pId)}</code>
              </button>
            `;
            })
            .join('')
        : `<span style="color:var(--muted-fg);font-size:11px;">None (top-level root task)</span>`;

    // Transitive blocking paths warning
    let transitiveBlockHtml = '';
    if (
      task.isBlocked &&
      Array.isArray(task.transitiveIncompleteDependencies) &&
      task.transitiveIncompleteDependencies.length > 0
    ) {
      const items = task.transitiveIncompleteDependencies
        .map(
          (item) =>
            `<code>${esc(item.pathString)}</code> (${esc(item.status)})`
        )
        .join(' · ');
      transitiveBlockHtml = `
        <div class="detail-box" style="border-color:color-mix(in srgb, var(--status-blocked) 45%, transparent);background:var(--status-blocked-bg);">
          <div class="detail-box-label" style="color:var(--status-blocked);">
            <span>Blocking Dependency Chain (Must complete before #${esc(
              task.id
            )})</span>
          </div>
          <div style="font-size:11px;">${items}</div>
        </div>
      `;
    }

    // Metadata key-values (str -> str mapping)
    const metaEntries = Object.entries(task.metadata || {}).filter(
      ([, v]) => typeof v === 'string' && v !== ''
    );
    const formatMetaVal = (val) => {
      if (val.startsWith('/') || val.startsWith('file://')) {
        return `<button type="button" class="meta-val-link" data-open-file="${esc(
          val
        )}">${esc(val)}</button>`;
      }
      if (val.startsWith('https://') || val.startsWith('http://')) {
        return `<a class="meta-val-link" href="${esc(
          val
        )}" target="_blank" rel="noopener noreferrer">${esc(val)}</a>`;
      }
      return esc(val);
    };

    const metaHtml =
      metaEntries.length > 0
        ? `
        <div class="detail-box">
          <div class="detail-box-label">
            <span>Metadata</span>
            <span>${metaEntries.length} field(s)</span>
          </div>
          <div class="meta-kv-list">
            ${metaEntries
              .map(
                ([k, v]) => `
              <div class="meta-kv">
                <span class="meta-key">${esc(k)}:</span>
                <span class="meta-val">${formatMetaVal(v)}</span>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `
        : '';

    const timing = getTaskTiming(task);
    const timingItems = [];
    if (timing.startText) {
      timingItems.push(
        `<span class="detail-timing-item"><span class="detail-timing-key">Start:</span> <code>${esc(
          timing.startText
        )}</code></span>`
      );
    }
    if (timing.endText) {
      timingItems.push(
        `<span class="detail-timing-item"><span class="detail-timing-key">End:</span> <code>${esc(
          timing.endText
        )}</code></span>`
      );
    }
    if (timing.durationText) {
      timingItems.push(
        `<span class="detail-timing-item"><span class="detail-timing-key">Duration:</span> <code>${esc(
          timing.durationText
        )}</code></span>`
      );
    }
    const timingHtml =
      timingItems.length > 0
        ? `<div class="detail-timing-row">${timingItems.join('')}</div>`
        : '';

    const bodyHtml = `
      <h2 class="detail-title">${esc(task.title)}</h2>
      ${timingHtml}
      ${
        task.description
          ? `<div class="detail-desc">${esc(task.description)}</div>`
          : ''
      }
      ${transitiveBlockHtml}
      <div class="detail-box">
        <div class="detail-box-label">
          <span>Subtasks Required</span>
          <span>${task.directCompletedCount}/${
      task.directTotalCount
    } done</span>
        </div>
        <div class="dep-chip-list">${depsHtml}</div>
      </div>
      <div class="detail-box">
        <div class="detail-box-label">
          <span>Parent Tasks Waiting</span>
          <span>${task.dependents.length}</span>
        </div>
        <div class="dep-chip-list">${parentsHtml}</div>
      </div>
      ${metaHtml}
    `;

    setHtmlIfChanged($('detail-body'), bodyHtml);
  }

  function renderAll() {
    renderHeaderAndChips();

    // Toggle view tabs & sub-toolbars
    for (const view of ['graph', 'list']) {
      const tab = $(`tab-${view}`);
      const pane = $(`view-${view}`);
      const ctrl = $(`controls-${view}`);
      const isActive = state.activeView === view;
      if (tab) {
        tab.classList.toggle('active', isActive);
        tab.setAttribute('aria-selected', String(isActive));
      }
      if (pane) pane.classList.toggle('hidden', !isActive);
      if (ctrl) ctrl.classList.toggle('hidden', !isActive);
    }

    if (state.activeView === 'graph') {
      renderGraphView();
    } else if (state.activeView === 'list') {
      renderListView();
    }

    renderDetailPanel();
  }

  async function fetchState() {
    try {
      const cid = resolveConversationId();
      const data = await apiGet('/api/state', {
        conversationId: cid,
        centerTaskId: state.selectedTaskId,
        radius: state.graphRadius,
        sortBy: state.sortBy,
        order: state.sortOrder,
      });

      state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
      state.edges = Array.isArray(data.edges) ? data.edges : [];
      if (data.summary) {
        state.summary = data.summary;
      }

      const taskExists = (id) => state.tasks.some((t) => t.id === id);

      if (state.selectedTaskId && !taskExists(state.selectedTaskId)) {
        state.selectedTaskId = '';
      }

      let deepLinkedTask = null;
      if (state.pendingDeepLink && state.tasks.length > 0) {
        const targetId = state.pendingDeepLink.taskId;
        state.pendingDeepLink = null;
        const matched = state.tasks.find((t) => t.id === targetId);
        if (matched) {
          deepLinkedTask = matched;
          state.selectedTaskId = matched.id;
          state.detailCollapsed = false;
          state.hasFittedGraph = false;
          if (state.statusFilter !== 'all') {
            const visibleUnderFilter =
              state.statusFilter === 'blocked'
                ? matched.isBlocked
                : matched.status === state.statusFilter;
            if (!visibleUnderFilter) {
              state.statusFilter = 'all';
            }
          }
          if (state.hideCancelledInGraph && matched.status === 'cancelled') {
            state.hideCancelledInGraph = false;
            const chk = $('chk-hide-cancelled');
            if (chk) chk.checked = false;
          }
        }
      }

      renderAll();

      if (deepLinkedTask) {
        if (state.activeView === 'list') {
          requestAnimationFrame(() => {
            const rowEl = document.querySelector(
              `.task-row[data-task-id="${CSS.escape(deepLinkedTask.id)}"]`
            );
            rowEl?.scrollIntoView({ behavior: 'auto', block: 'center' });
          });
        }
        showToast(`Selected #${deepLinkedTask.id}`);
      }
    } catch (err) {
      console.error('[task_ui] fetchState error:', err);
    }
  }

  // Event bindings
  document.addEventListener('click', (e) => {
    const filterTrigger = e.target.closest('#btn-status-filter');
    if (filterTrigger) {
      e.stopPropagation();
      setFilterMenuOpen(!state.filterMenuOpen);
      return;
    }

    const filterOption = e.target.closest('[data-filter-value]');
    if (filterOption) {
      e.stopPropagation();
      state.statusFilter = filterOption.dataset.filterValue || 'all';
      setFilterMenuOpen(false);
      renderAll();
      $('btn-status-filter')?.focus();
      return;
    }

    const sortTrigger = e.target.closest('#btn-sort-by');
    if (sortTrigger) {
      e.stopPropagation();
      setSortMenuOpen(!state.sortMenuOpen);
      return;
    }

    const sortOption = e.target.closest('[data-sort-value]');
    if (sortOption) {
      e.stopPropagation();
      state.sortBy = sortOption.dataset.sortValue || 'created';
      setSortMenuOpen(false);
      renderSortDropdown();
      renderListView();
      $('btn-sort-by')?.focus();
      return;
    }

    if (state.filterMenuOpen && !e.target.closest('#status-filter-wrap')) {
      setFilterMenuOpen(false);
      return;
    }

    if (state.sortMenuOpen && !e.target.closest('#sort-by-wrap')) {
      setSortMenuOpen(false);
      return;
    }

    const viewTab = e.target.closest('.view-tab');
    if (viewTab) {
      setFilterMenuOpen(false);
      setSortMenuOpen(false);
      state.activeView = viewTab.dataset.view || 'graph';
      renderAll();
      return;
    }

    const radiusBtn = e.target.closest('[data-radius]');
    if (radiusBtn) {
      state.graphRadius = radiusBtn.dataset.radius || 'all';
      for (const b of document.querySelectorAll('#radius-group .seg-btn')) {
        b.classList.toggle('active', b === radiusBtn);
      }
      renderAll();
      return;
    }

    const copyTaskLinkBtn = e.target.closest('[data-copy-task-link]');
    if (copyTaskLinkBtn) {
      e.stopPropagation();
      const id = copyTaskLinkBtn.dataset.copyTaskLink;
      const task = state.tasks.find((t) => t.id === id);
      if (task) {
        copyTaskPillToClipboard(task);
      }
      return;
    }

    const copyIdEl = e.target.closest('[data-copy-id]');
    if (copyIdEl) {
      e.stopPropagation();
      const id = copyIdEl.dataset.copyId;
      if (id) copyText(id, `Copied task ID: ${id}`);
      return;
    }

    const openFileBtn = e.target.closest('[data-open-file]');
    if (openFileBtn) {
      e.stopPropagation();
      openFileInAuxPane(openFileBtn.dataset.openFile);
      return;
    }

    const selectChip = e.target.closest('[data-select-task]');
    if (selectChip) {
      e.stopPropagation();
      selectTask(selectChip.dataset.selectTask);
      return;
    }

    const dagNode = e.target.closest('.dag-node-group');
    if (dagNode && dagNode.dataset.taskId) {
      selectTask(dagNode.dataset.taskId);
      return;
    }

    const taskRow = e.target.closest('.task-row');
    if (taskRow && taskRow.dataset.taskId) {
      selectTask(taskRow.dataset.taskId);
      return;
    }

    if (e.target.closest('#viewport-section')) {
      if (hasDraggedCanvas) {
        hasDraggedCanvas = false;
        return;
      }
      clearSelection();
    }
  });

  $('btn-zoom-in')?.addEventListener('click', () => {
    zoomAtPoint(state.zoom * 1.2);
  });

  $('btn-zoom-out')?.addEventListener('click', () => {
    zoomAtPoint(state.zoom / 1.2);
  });

  $('btn-zoom-fit')?.addEventListener('click', () => {
    state.hasFittedGraph = false;
    renderGraphView();
  });

  $('chk-hide-cancelled')?.addEventListener('change', (e) => {
    state.hideCancelledInGraph = Boolean(e.target.checked);
    renderGraphView();
  });

  function bindDropdownKeydown(wrapId, triggerId, menuId, isOpenFn, setOpenFn) {
    $(wrapId)?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpenFn()) {
        e.preventDefault();
        setOpenFn(false);
        $(triggerId)?.focus();
        return;
      }
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        (isOpenFn() && (e.key === 'Home' || e.key === 'End'))
      ) {
        e.preventDefault();
        if (!isOpenFn()) {
          setOpenFn(true);
        }
        const options = [...document.querySelectorAll(`#${menuId} .dropdown-option`)];
        if (options.length === 0) return;
        let nextIdx = 0;
        if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = options.length - 1;
        } else {
          const curIdx = options.indexOf(document.activeElement);
          if (curIdx === -1) {
            const selIdx = options.findIndex((o) => o.classList.contains('selected'));
            nextIdx = selIdx >= 0 ? selIdx : 0;
          } else {
            nextIdx =
              (curIdx + (e.key === 'ArrowDown' ? 1 : -1) + options.length) %
              options.length;
          }
        }
        options[nextIdx]?.focus();
      }
    });
  }

  bindDropdownKeydown(
    'status-filter-wrap',
    'btn-status-filter',
    'status-filter-menu',
    () => state.filterMenuOpen,
    setFilterMenuOpen
  );

  bindDropdownKeydown(
    'sort-by-wrap',
    'btn-sort-by',
    'sort-by-menu',
    () => state.sortMenuOpen,
    setSortMenuOpen
  );

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (state.filterMenuOpen) {
      setFilterMenuOpen(false);
      $('btn-status-filter')?.focus();
    } else if (state.sortMenuOpen) {
      setSortMenuOpen(false);
      $('btn-sort-by')?.focus();
    }
  });

  $('list-search')?.addEventListener('input', (e) => {
    state.listSearch = e.target.value || '';
    renderListView();
  });

  $('btn-sort-order')?.addEventListener('click', () => {
    state.sortOrder = state.sortOrder === 'asc' ? 'desc' : 'asc';
    const sortBtn = $('btn-sort-order');
    if (sortBtn) {
      const label =
        state.sortOrder === 'asc'
          ? 'Sort: Ascending (click to toggle)'
          : 'Sort: Descending (click to toggle)';
      setHtmlIfChanged(
        sortBtn,
        iconSvg(state.sortOrder === 'asc' ? 'arrow-up' : 'arrow-down', 12)
      );
      sortBtn.title = label;
      sortBtn.setAttribute('aria-label', label);
    }
    renderListView();
  });

  $('btn-copy-selected-link')?.addEventListener('click', () => {
    const task = state.selectedTaskId
      ? state.tasks.find((t) => t.id === state.selectedTaskId)
      : null;
    if (!task) return;
    copyTaskPillToClipboard(task);
  });

  $('btn-detail-toggle')?.addEventListener('click', () => {
    state.detailCollapsed = !state.detailCollapsed;
    renderDetailPanel();
  });

  // Graph canvas pan & wheel zoom
  const canvasWrap = $('graph-canvas-wrap');
  let isDragging = false;
  let hasDraggedCanvas = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let startPanX = 0;
  let startPanY = 0;

  canvasWrap?.addEventListener('pointerover', (e) => {
    if (isDragging) return;
    const dagNode = e.target.closest('.dag-node-group');
    if (
      dagNode &&
      dagNode.parentNode &&
      dagNode.parentNode.lastElementChild !== dagNode
    ) {
      dagNode.parentNode.appendChild(dagNode);
    }
  });

  canvasWrap?.addEventListener('mousedown', (e) => {
    if (e.target.closest('.dag-node-group')) return;
    isDragging = true;
    hasDraggedCanvas = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    startPanX = state.panX;
    startPanY = state.panY;
    canvasWrap.classList.add('dragging');
  });

  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (Math.hypot(dx, dy) > 4) {
      hasDraggedCanvas = true;
    }
    state.panX = startPanX + dx;
    state.panY = startPanY + dy;
    applySvgTransform();
  });

  window.addEventListener('mouseup', () => {
    if (isDragging) {
      isDragging = false;
      canvasWrap?.classList.remove('dragging');
    }
  });

  canvasWrap?.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.002);
      zoomAtPoint(state.zoom * factor, e.clientX, e.clientY);
    },
    { passive: false }
  );

  // Initial load + automatic refresh on focus, visibility, hover, and interval
  let lastRefreshAt = 0;
  async function refreshIfActive({ minIntervalMs = 0 } = {}) {
    const now = Date.now();
    if (minIntervalMs > 0 && now - lastRefreshAt < minIntervalMs) return;
    lastRefreshAt = now;
    await fetchState();
  }

  window.TPIcons?.hydrateIcons(document);
  renderSortDropdown();
  consumeUrlDeepLinkParams();
  refreshIfActive();

  window.addEventListener('focus', () => {
    refreshIfActive({ minIntervalMs: 1000 });
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshIfActive({ minIntervalMs: 1000 });
    }
  });
  document.addEventListener('mouseenter', () => {
    refreshIfActive({ minIntervalMs: 2000 });
  });

  setInterval(() => {
    if (!document.hidden) {
      refreshIfActive();
    }
  }, POLL_INTERVAL_MS);
})();
