
(() => {
  const MAX_ROWS = 500;
  const BODY_SEARCH_CAP = 20 * 1024; 
  const FILTER_DEBOUNCE_MS = 80;

  const listEl = document.getElementById('list');
  const emptyEl = document.getElementById('empty');
  const filterEmptyEl = document.getElementById('filterEmpty');
  const countEl = document.getElementById('count');
  const pulseEl = document.getElementById('pulse');
  const filterEl = document.getElementById('filter');
  const scopeBtns = Array.from(document.querySelectorAll('.scope-btn'));
  const logToolbar = document.getElementById('logToolbar');
  const logLevels = document.getElementById('logLevels');
  const selectedLevels = new Set();
  let currentScope = 'all';
  const pauseBtn = document.getElementById('pauseBtn');
  const clearBtn = document.getElementById('clearBtn');

  let currentTabId = null;
  let currentTabUrl = '';
  let panelWindowId = null;
  let entries = [];
  let currentRevealContext = null;
  let lastRevealSig = null;
  const restoredIds = new Set();
  const socketRows = new Map();           
  // Placeholder rows for requests still streaming, keyed by id:startedAt.
  const pendingRows = new Map();
  const endpoints = new Map();
  let sessions = [];
  let paused = false;
  let pulseTimer = null;

  // Drawer panels register here so opening one closes the rest instead of
  // stacking. Fullscreen isn't part of this group — it's a full overlay.
  const slidePanels = [];

  document.getElementById('version').textContent = `v${chrome.runtime.getManifest().version}`;

  const TOOLBAR_ITEMS = [
    { key: 'reveal', label: 'Reveal API source', sel: '#revealBtn', panel: 'revealPanel', def: true },
    { key: 'inspect', label: 'Element inspector', sel: '#inspectBtn', panel: 'inspectPanel', def: true },
    { key: 'palette', label: 'Page styles', sel: '#paletteBtn', panel: 'palettePanel', def: true },
    { key: 'diag', label: 'Diagnostics', sel: '#diagBtn', panel: 'diagPanel', def: false },
    { key: 'history', label: 'Saved sessions', sel: '#historyBtn', panel: 'historyPanel', def: true },
    { key: 'count', label: 'Request count', sel: '.statusbar', def: true },
    { key: 'scopes', label: 'Scope tabs', sel: '.filterbar .scope-group', def: true },
  ];
  const toolbarDefaults = () => Object.fromEntries(TOOLBAR_ITEMS.map((i) => [i.key, i.def]));

  function wireToolbarSettings() {
    const itemsEl = document.getElementById('setToolbarItems');
    const minimalEl = document.getElementById('setMinimal');
    if (!itemsEl || !minimalEl) return () => {};
    let state = toolbarDefaults();
    const boxes = new Map();

    const apply = () => {
      for (const item of TOOLBAR_ITEMS) {
        const show = !!state[item.key];
        boxes.get(item.key).checked = show;
        const el = document.querySelector(item.sel);
        if (el) el.hidden = !show;
        if (show) continue;
        const panel = item.panel && document.getElementById(item.panel);
        if (panel && !panel.hidden) document.getElementById(`${item.panel}Close`)?.click();
        if (item.key === 'scopes' && currentScope !== 'all') {
          scopeBtns.find((b) => b.dataset.scope === 'all')?.click();
        }
      }
      minimalEl.checked = TOOLBAR_ITEMS.every((i) => !state[i.key]);
    };
    const save = (next) => {
      state = next;
      apply();
      chrome.storage.local.set({ netlensToolbar: state });
    };

    for (const item of TOOLBAR_ITEMS) {
      const row = document.createElement('label');
      row.className = 'set-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      const text = document.createElement('span');
      text.textContent = item.label;
      row.append(box, text);
      itemsEl.appendChild(row);
      boxes.set(item.key, box);
      box.addEventListener('change', () => save({ ...state, [item.key]: box.checked }));
    }
    minimalEl.addEventListener('change', () => {
      save(minimalEl.checked
        ? Object.fromEntries(TOOLBAR_ITEMS.map((i) => [i.key, false]))
        : toolbarDefaults());
    });

    try {
      chrome.storage.local.get(['netlensToolbar', 'netlensShowDiag'], (res) => {
        const saved = res && res.netlensToolbar;
        if (saved) {
          for (const item of TOOLBAR_ITEMS) {
            if (typeof saved[item.key] === 'boolean') state[item.key] = saved[item.key];
          }
        } else {
          state.diag = !!(res && res.netlensShowDiag);
        }
        apply();
      });
    } catch {}

    return () => save(toolbarDefaults());
  }
  const resetToolbar = wireToolbarSettings();

  function buildSeparatorContent(el, url, timestamp, isCurrent = true) {
    el.textContent = '';
    
    const label = document.createElement('span');
    label.className = 'session-label';
    label.textContent = isCurrent ? 'Current Page' : 'Previous Page';
    
    const urlSpan = document.createElement('span');
    urlSpan.className = 'session-url';
    urlSpan.textContent = pathOf(url);
    urlSpan.title = url;
    
    const timeSpan = document.createElement('span');
    timeSpan.className = 'session-time';
    const d = new Date(timestamp);
    timeSpan.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    
    el.append(label, urlSpan, timeSpan);
  }

  function renderValueNode(value) {
    if (typeof value === 'object' && value !== null) {
      const tree = document.createElement('div');
      tree.className = 'jtree';
      const root = jsonNode(null, value, true);
      if (root.tagName === 'DETAILS') root.open = true;
      tree.appendChild(root);
      return tree;
    }
    const pre = document.createElement('pre');
    pre.className = 'raw';
    pre.textContent = String(value);
    return pre;
  }

  function buildDecodedTable(items) {
    const table = document.createElement('table');
    table.className = 'kv decoded-table';
    for (const item of items) {
      const tr = document.createElement('tr');
      const tdKey = document.createElement('td');
      tdKey.className = 'decoded-key-cell';
      tdKey.textContent = item.key;
      const tdVal = document.createElement('td');
      tdVal.className = 'decoded-val-cell';
      tdVal.appendChild(renderValueNode(item.value));
      tr.append(tdKey, tdVal);
      table.appendChild(tr);
    }
    return table;
  }

  function addSessionDecodedIfAny(containerEl, url) {
    const existing = containerEl.querySelector('.session-decoded');
    if (existing) existing.remove();

    try {
      const u = new URL(url);
      const decodedParams = [];
      for (const [key, val] of u.searchParams.entries()) {
        const decoded = tryDecodeStructure(val, customDecoders, url);
        if (decoded) {
          decodedParams.push({ key, method: decoded.method, value: decoded.value });
        }
      }
      
      const segments = u.pathname.split('/').filter(Boolean);
      const decodedSegments = [];
      for (let i = 0; i < segments.length; i++) {
        const decoded = tryDecodeStructure(segments[i], customDecoders, url);
        if (decoded) {
          decodedSegments.push({ key: `Path Segment [${i}]`, method: decoded.method, value: decoded.value });
        }
      }

      if (decodedParams.length > 0 || decodedSegments.length > 0) {
        const decDiv = document.createElement('div');
        decDiv.className = 'session-decoded';
        
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = '🔍 View Decoded URL Parameters';
        details.appendChild(summary);

        const inner = document.createElement('div');
        inner.className = 'session-decoded-inner';
        
        if (decodedParams.length > 0) {
          const title = document.createElement('div');
          title.className = 'decoded-section-title';
          title.textContent = 'Query Parameters';
          inner.appendChild(title);
          inner.appendChild(buildDecodedTable(decodedParams));
        }

        if (decodedSegments.length > 0) {
          const title = document.createElement('div');
          title.className = 'decoded-section-title';
          title.textContent = 'URL Path Segments';
          inner.appendChild(title);
          inner.appendChild(buildDecodedTable(decodedSegments));
        }

        details.appendChild(inner);
        decDiv.appendChild(details);
        containerEl.appendChild(decDiv);
      }
    } catch {}
  }

  function startNewSession(url) {
    if (!url) url = currentTabUrl || 'Unknown URL';

    // Socket ids are numbered per injected-script instance, so a reload starts
    // again at ws1 and would otherwise find the previous page's row still
    // registered — new frames would append to the old page's connection.
    socketRows.clear();
    pendingRows.clear();
    endpoints.clear();

    if (sessions.length > 0) {
      const current = sessions[sessions.length - 1];
      if (current.entries.length === 0) {
        current.url = url;
        current.timestamp = Date.now();
        if (current.separatorEl) {
          buildSeparatorContent(current.separatorEl, url, current.timestamp, true);
        }
        if (current.dbId != null) dbUpdateSession(current.dbId, url, current.timestamp).catch(() => {});
        addSessionDecodedIfAny(current.containerEl, url);
        return;
      }
    }

    if (sessions.length > 0) {
      const current = sessions[sessions.length - 1];
      for (const entry of current.entries) {
        entry.el.classList.add('archived');
      }
      if (current.separatorEl) {
        buildSeparatorContent(current.separatorEl, current.url, current.timestamp, false);
      }
      const openRows = listEl.querySelectorAll('.row.open');
      openRows.forEach(r => {
        r.classList.remove('open');
        r.querySelector('.row-head')?.setAttribute('aria-expanded', 'false');
        if (r.logData) r.querySelector('.row-detail').inert = true;
      });
    }

    const containerEl = document.createElement('div');
    containerEl.className = 'session-container';

    const separatorEl = document.createElement('div');
    separatorEl.className = 'session-separator';
    const timestamp = Date.now();
    buildSeparatorContent(separatorEl, url, timestamp, true);

    containerEl.appendChild(separatorEl);
    addSessionDecodedIfAny(containerEl, url);
    listEl.prepend(containerEl);

    const newSession = {
      url,
      timestamp,
      entries: [],
      separatorEl,
      containerEl,
      dbId: null,
      // Entries can arrive before IndexedDB hands back the session id, so they
      // queue here rather than being dropped.
      pending: []
    };
    sessions.push(newSession);

    dbStartSession(url, timestamp).then((id) => {
      newSession.dbId = id;
      if (newSession.pending.length) dbAddEntries(id, newSession.pending.splice(0)).catch(() => {});
      return dbPrune();
    }).catch(() => {});

    while (sessions.length > 2) {
      const oldSession = sessions.shift();
      if (oldSession.containerEl) oldSession.containerEl.remove();
      for (const entry of oldSession.entries) {
        entry.el.remove();
        const idx = entries.indexOf(entry);
        if (idx !== -1) {
          entries.splice(idx, 1);
        }
      }
    }

    updateCount();
  }

  // ------------------------------------------------------- decoder registry
  // Pure decode logic (DECODER_STEPS, tryDecode, tryDecodeStructure,
  // hasDecodableData, ...) lives in decoders.js, loaded before this file.
  // customDecoders stays here — it's UI-owned state (chrome.storage-backed,
  // edited by the decoder-manager panel) — and is passed into those pure
  // functions as an explicit argument at each call site.
  let customDecoders = [];
  let rulesVersion = 0;
  try {
    chrome.storage.local.get(['netlensCustomDecoders'], (res) => {
      if (res && Array.isArray(res.netlensCustomDecoders)) customDecoders = res.netlensCustomDecoders;
      renderDecoderList();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.netlensCustomDecoders) {
        customDecoders = changes.netlensCustomDecoders.newValue || [];
        rulesVersion++;
      }
    });
  } catch {}

  function saveCustomDecoders() {
    chrome.storage.local.set({ netlensCustomDecoders: customDecoders });
  }

  // --------------------------------------------------------- toast settings
  // Read by content.js on every page, so the toast fires with the panel closed.
  // The rules live in net-format.js and are shared with that content script.
  let toastSettings = normalizeToastSettings(null);

  const setEls = {
    enabled: document.getElementById('setEnabled'),
    slowMs: document.getElementById('setSlowMs'),
    urlMatch: document.getElementById('setUrlMatch'),
    gqlMutationsOnly: document.getElementById('setGqlMutationsOnly'),
    dismissMs: document.getElementById('setDismissMs'),
    errorDismissMs: document.getElementById('setErrorDismissMs'),
    maxStack: document.getElementById('setMaxStack'),
    position: document.getElementById('setPosition'),
    dedupe: document.getElementById('setDedupe'),
    bodyPeek: document.getElementById('setBodyPeek'),
  };
  const settingsBody = document.querySelector('.settings-body');
  const statusChipsEl = document.getElementById('setStatus');
  const methodChipsEl = document.getElementById('setMethods');
  const methodGroupChipsEl = document.getElementById('setMethodGroups');

  const STATUS_CHIP_LABELS = { s2xx: '2xx', s3xx: '3xx', s4xx: '4xx', s5xx: '5xx', failed: 'failed' };

  function buildChips(container, keys, label, extraClass) {
    container.replaceChildren();
    for (const key of keys) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'set-chip';
      chip.dataset.key = key;
      chip.textContent = label(key);
      if (extraClass) chip.classList.add(extraClass(key));
      container.appendChild(chip);
    }
  }

  const METHOD_GROUP_LABELS = {
    reads: `Reads (${TOAST_METHOD_GROUPS.reads.join(', ')})`,
    writes: `Writes (${TOAST_METHOD_GROUPS.writes.join(', ')})`,
  };

  buildChips(statusChipsEl, TOAST_STATUS_CLASSES, (k) => STATUS_CHIP_LABELS[k], (k) =>
    k === 's4xx' || k === 's5xx' || k === 'failed' ? 'chip-err' : 'chip-ok');
  buildChips(methodChipsEl, TOAST_METHODS, (k) => k);
  buildChips(methodGroupChipsEl, Object.keys(TOAST_METHOD_GROUPS), (k) => METHOD_GROUP_LABELS[k]);

  const methodOn = (key) => toastSettings.methods[key] !== false;

  // Built from TOAST_POSITIONS rather than hardcoded in the HTML, so the
  // dropdown can never offer a value normalizeToastSettings() wouldn't accept.
  for (const pos of TOAST_POSITIONS) {
    const option = document.createElement('option');
    option.value = pos;
    option.textContent = pos;
    setEls.position.appendChild(option);
  }

  function renderSettings() {
    const s = toastSettings;
    setEls.enabled.checked = s.enabled;
    setEls.slowMs.value = s.slowMs;
    setEls.urlMatch.value = s.urlMatch;
    setEls.gqlMutationsOnly.checked = s.gqlMutationsOnly;
    setEls.dismissMs.value = s.dismissMs;
    setEls.errorDismissMs.value = s.errorDismissMs;
    setEls.maxStack.value = s.maxStack;
    setEls.position.value = s.position;
    setEls.dedupe.checked = s.dedupe;
    setEls.bodyPeek.checked = s.bodyPeek;
    const markChip = (chip, on, partial = false) => {
      chip.classList.toggle('on', on);
      chip.classList.toggle('partial', partial);
      chip.setAttribute('aria-pressed', partial ? 'mixed' : String(on));
    };
    for (const chip of statusChipsEl.children) markChip(chip, !!s.status[chip.dataset.key]);
    for (const chip of methodChipsEl.children) markChip(chip, methodOn(chip.dataset.key));
    // A group chip is 'partial' when the per-method list underneath disagrees
    // with itself — otherwise expanding it would contradict what it shows.
    for (const chip of methodGroupChipsEl.children) {
      const members = TOAST_METHOD_GROUPS[chip.dataset.key];
      const onCount = members.filter(methodOn).length;
      markChip(chip, onCount > 0, onCount > 0 && onCount < members.length);
    }
    settingsBody.classList.toggle('off', !s.enabled);
  }

  function saveSettings(patch) {
    toastSettings = normalizeToastSettings({ ...toastSettings, ...patch });
    renderSettings();
    try {
      chrome.storage.local.set({ netlensToastSettings: toastSettings });
    } catch {}
  }

  let shortcutSettings = typeof normalizeShortcuts === 'function'
    ? normalizeShortcuts(null)
    : { reveal: 'Alt+Shift+R', inspect: 'Alt+Shift+C' };

  const shortcutEls = {
    reveal: document.getElementById('setShortcutReveal'),
    inspect: document.getElementById('setShortcutInspect'),
    openBtn: document.getElementById('openShortcutsBtn'),
  };

  if (shortcutEls.reveal && shortcutEls.inspect && typeof SHORTCUT_OPTIONS !== 'undefined') {
    for (const opt of SHORTCUT_OPTIONS) {
      const text = opt === 'none' ? 'Disabled' : opt;
      const o1 = document.createElement('option');
      o1.value = opt;
      o1.textContent = text;
      shortcutEls.reveal.appendChild(o1);

      const o2 = document.createElement('option');
      o2.value = opt;
      o2.textContent = text;
      shortcutEls.inspect.appendChild(o2);
    }
  }

  function renderShortcuts() {
    if (shortcutEls.reveal) shortcutEls.reveal.value = shortcutSettings.reveal;
    if (shortcutEls.inspect) shortcutEls.inspect.value = shortcutSettings.inspect;
  }

  function saveShortcuts(patch) {
    shortcutSettings = normalizeShortcuts({ ...shortcutSettings, ...patch });
    renderShortcuts();
    try {
      chrome.storage.local.set({ netlensShortcuts: shortcutSettings });
    } catch {}
  }

  try {
    chrome.storage.local.get(['netlensToastSettings', 'netlensShortcuts'], (res) => {
      toastSettings = normalizeToastSettings(res && res.netlensToastSettings);
      if (res && res.netlensShortcuts) shortcutSettings = normalizeShortcuts(res.netlensShortcuts);
      renderSettings();
      renderShortcuts();
    });
  } catch {}
  renderSettings();
  renderShortcuts();

  if (shortcutEls.reveal) {
    shortcutEls.reveal.addEventListener('change', () => saveShortcuts({ reveal: shortcutEls.reveal.value }));
  }
  if (shortcutEls.inspect) {
    shortcutEls.inspect.addEventListener('change', () => saveShortcuts({ inspect: shortcutEls.inspect.value }));
  }
  if (shortcutEls.openBtn) {
    shortcutEls.openBtn.hidden = typeof browser !== 'undefined' && !!browser.runtime.getBrowserInfo;
    shortcutEls.openBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    });
  }

  const captureAllLogsEl = document.getElementById('setCaptureAllLogs');
  const logCaptureEl = document.getElementById('setLogCapture');
  logCaptureEl.addEventListener('change', () => {
    chrome.storage.local.set({ netlensLogCapture: logCaptureEl.value });
  });
  if (captureAllLogsEl) {
    try {
      chrome.storage.local.get(['netlensCaptureAllLogs', 'netlensLogCapture'], (res) => {
        logCaptureEl.value = res?.netlensLogCapture || 'standard';
        captureAllLogsEl.checked = res && res.netlensCaptureAllLogs !== undefined ? !!res.netlensCaptureAllLogs : true;
      });
    } catch {}
    captureAllLogsEl.addEventListener('change', () => {
      chrome.storage.local.set({ netlensCaptureAllLogs: captureAllLogsEl.checked });
    });
  }

  const themeEl = document.getElementById('setTheme');
  const renderTheme = (value) => {
    const theme = value === 'light' || value === 'dark' ? value : 'system';
    themeEl.querySelector(`input[value="${theme}"]`).checked = true;
    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  };
  const saveTheme = (theme) => {
    renderTheme(theme);
    if (theme === 'system') localStorage.removeItem('netlensTheme');
    else localStorage.setItem('netlensTheme', theme);
  };
  renderTheme(document.documentElement.dataset.theme);
  themeEl.addEventListener('change', (e) => saveTheme(e.target.value));
  window.addEventListener('storage', (e) => {
    if (e.key === 'netlensTheme') renderTheme(e.newValue);
  });

  const maxBodyEl = document.getElementById('setMaxBody');
  const maxBodyWarnEl = document.getElementById('setMaxBodyWarn');
  if (maxBodyEl) {
    const showWarn = () => { maxBodyWarnEl.hidden = Number(maxBodyEl.value) <= 200 * 1024; };
    try {
      chrome.storage.local.get(['netlensMaxBody'], (res) => {
        if (res && res.netlensMaxBody) maxBodyEl.value = String(res.netlensMaxBody);
        showWarn();
      });
    } catch {}
    maxBodyEl.addEventListener('change', () => {
      showWarn();
      chrome.storage.local.set({ netlensMaxBody: Number(maxBodyEl.value) });
    });
  }

  const mcpEls = {
    enabled: document.getElementById('setMcpEnabled'),
    token: document.getElementById('setMcpToken'),
    port: document.getElementById('setMcpPort'),
    replay: document.getElementById('setMcpReplay'),
    override: document.getElementById('setMcpOverride'),
    status: document.getElementById('setMcpStatus'),
    servers: document.getElementById('setMcpServers'),
    setup: document.getElementById('setMcpSetup'),
    client: document.getElementById('setMcpClient'),
    instructions: document.getElementById('setMcpInstructions'),
    register: document.getElementById('setMcpRegister'),
    hint: document.getElementById('setMcpHint'),
    reveal: document.getElementById('setMcpReveal'),
  };
  function showMcpToken(visible) {
    mcpEls.token.type = visible ? 'text' : 'password';
    mcpEls.reveal.textContent = visible ? 'Hide' : 'Show';
    mcpEls.reveal.setAttribute('aria-label', visible ? 'Hide token' : 'Show token');
  }

  if (mcpEls.enabled) {
    const clientInstructions = {
      generic: 'Add a local server named netlens. Use npx as the command and pass -y and @armstain/netlens-mcp as separate arguments.',
      claude: 'Run this in your project’s terminal, then start Claude Code.',
      cursor: 'Merge this into Cursor’s mcp.json, then start the server in Cursor.',
      desktop: 'Merge this into claude_desktop_config.json, then restart Claude Desktop.',
    };
    const renderClient = () => {
      const client = mcpEls.client.value;
      mcpEls.instructions.textContent = clientInstructions[client];
      const command = 'npx -y @armstain/netlens-mcp';
      if (client === 'generic') mcpEls.register.textContent = command;
      else if (client === 'claude') mcpEls.register.textContent = `claude mcp add netlens -- ${command}`;
      else mcpEls.register.textContent = JSON.stringify({
        mcpServers: { netlens: { command: 'npx', args: ['-y', '@armstain/netlens-mcp'] } },
      }, null, 2);
    };
    mcpEls.client.addEventListener('change', renderClient);
    renderClient();
    for (const block of mcpEls.setup.querySelectorAll('.mcp-command')) {
      const code = block.querySelector('code');
      const button = addCopyButton(block, () => code.textContent);
      button.setAttribute('aria-live', 'polite');
      button.setAttribute('aria-describedby', code.id);
    }
    mcpEls.reveal.addEventListener('click', () => showMcpToken(mcpEls.token.type === 'password'));
    mcpEls.setup.addEventListener('toggle', () => {
      if (!mcpEls.setup.open) showMcpToken(false);
    });
    const MCP_STATUS_TEXT = {
      off: ['Access off', 'Follow the steps below to connect a client.'],
      'no-token': ['Token required', 'Run the token command and paste the result below.'],
      waiting: ['Waiting for a server', 'Start your AI client and check that its NetLens server is running.'],
      'auth-failed': ['Token mismatch', 'Run the token command again and replace your saved token.'],
      connected: ['Connected', 'Ask your AI client to list captured requests.'],
    };
    const updateConnect = () => {
      const hasToken = !!mcpEls.token.value.trim();
      mcpEls.enabled.disabled = !hasToken && !mcpEls.enabled.checked;
      if (mcpEls.status.dataset.state === 'off') {
        mcpEls.hint.textContent = hasToken ? 'Turn on the connection below to allow access.' : MCP_STATUS_TEXT.off[1];
      }
    };
    let lastStatus;
    const showMcpStatus = ({ status, servers = [] }) => {
      const signature = JSON.stringify([status, servers]);
      if (lastStatus === signature) return;
      lastStatus = signature;
      const [title, hint] = MCP_STATUS_TEXT[status] || MCP_STATUS_TEXT.off;
      const previous = mcpEls.status.dataset.state;
      mcpEls.status.dataset.state = status;
      mcpEls.status.textContent = status === 'connected'
        ? `${title} · ${servers.length} server${servers.length === 1 ? '' : 's'}`
        : title;
      mcpEls.hint.textContent = hint;
      if (previous !== status) {
        if (status === 'connected') {
          if (mcpEls.setup.contains(document.activeElement)) mcpEls.setup.querySelector('summary').focus();
          mcpEls.setup.open = false;
        } else if (status === 'auth-failed' || status === 'no-token') {
          mcpEls.setup.open = true;
        }
      }
      updateConnect();
      mcpEls.servers.replaceChildren(...servers.map((sv) => {
        const row = document.createElement('li');
        row.title = sv.cwd || '';
        row.textContent = [sv.client || 'AI client', sv.project, `:${sv.port}`].filter(Boolean).join(' · ');
        return row;
      }));
    };
    const basePort = (value) => Math.max(Number(mcpEls.port.min),
      Math.min(Number(mcpEls.port.max), Math.round(Number(value) || 17373)));
    const saveMcp = () => {
      const mcpSettings = {
        enabled: mcpEls.enabled.checked,
        token: mcpEls.token.value.trim(),
        port: basePort(mcpEls.port.value),
        allowReplay: mcpEls.replay.checked,
        allowOverride: mcpEls.override.checked,
      };
      mcpEls.port.value = String(mcpSettings.port);
      updateConnect();
      chrome.storage.local.set({ netlensMcp: mcpSettings });
    };
    try {
      chrome.storage.local.get(['netlensMcp'], (res) => {
        const mcpSettings = (res && res.netlensMcp) || {};
        mcpEls.enabled.checked = !!mcpSettings.enabled;
        mcpEls.token.value = mcpSettings.token || '';
        mcpEls.port.value = String(basePort(mcpSettings.port));
        mcpEls.replay.checked = !!mcpSettings.allowReplay;
        mcpEls.override.checked = !!mcpSettings.allowOverride;
        updateConnect();
      });
      chrome.runtime.sendMessage({ type: 'netlens:mcp:getStatus' }, (res) => {
        if (!chrome.runtime.lastError && res) showMcpStatus(res);
      });
    } catch {}
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'netlens:mcp:status') showMcpStatus(msg);
    });
    showMcpToken(false);
    updateConnect();
    mcpEls.token.addEventListener('input', updateConnect);
    mcpEls.enabled.addEventListener('change', saveMcp);
    mcpEls.replay.addEventListener('change', saveMcp);
    mcpEls.override.addEventListener('change', saveMcp);
    // 'change', not 'input': each save restarts the connection.
    mcpEls.token.addEventListener('change', saveMcp);
    mcpEls.port.addEventListener('change', saveMcp);
  }

  setEls.enabled.addEventListener('change', () => saveSettings({ enabled: setEls.enabled.checked }));
  setEls.gqlMutationsOnly.addEventListener('change', () => saveSettings({ gqlMutationsOnly: setEls.gqlMutationsOnly.checked }));
  setEls.dedupe.addEventListener('change', () => saveSettings({ dedupe: setEls.dedupe.checked }));
  setEls.bodyPeek.addEventListener('change', () => saveSettings({ bodyPeek: setEls.bodyPeek.checked }));
  setEls.position.addEventListener('change', () => saveSettings({ position: setEls.position.value }));
  setEls.urlMatch.addEventListener('input', () => saveSettings({ urlMatch: setEls.urlMatch.value }));
  for (const key of ['slowMs', 'dismissMs', 'errorDismissMs', 'maxStack']) {
    // 'change' not 'input': normalize clamps, and clamping mid-keystroke would
    // fight the typist (typing "1" toward "1500" would snap to the minimum).
    setEls[key].addEventListener('change', () => saveSettings({ [key]: setEls[key].value }));
  }

  statusChipsEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.set-chip');
    if (!chip) return;
    saveSettings({ status: { ...toastSettings.status, [chip.dataset.key]: !chip.classList.contains('on') } });
  });
  methodChipsEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.set-chip');
    if (!chip) return;
    saveSettings({ methods: { ...toastSettings.methods, [chip.dataset.key]: !chip.classList.contains('on') } });
  });
  methodGroupChipsEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.set-chip');
    if (!chip) return;
    // Partial counts as off, so one click on a half-lit group turns all of it
    // on rather than making you clear the odd one out first.
    const members = TOAST_METHOD_GROUPS[chip.dataset.key];
    const turnOn = !members.every(methodOn);
    const methods = { ...toastSettings.methods };
    for (const method of members) methods[method] = turnOn;
    saveSettings({ methods });
  });

  // Presets write into the same fields the chips edit, so there is one source
  // of truth and a preset is just a starting point you can then tweak.
  document.querySelector('.set-presets').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (!btn) return;
    saveSettings({ ...TOAST_PRESETS[btn.dataset.preset], enabled: true });
  });

  const resetDialog = document.getElementById('setResetDialog');
  const resetResult = document.getElementById('setResetResult');
  document.getElementById('setReset').addEventListener('click', () => {
    resetResult.textContent = '';
    resetDialog.showModal();
  });
  document.getElementById('setResetCancel').addEventListener('click', () => resetDialog.close());
  document.getElementById('setResetConfirm').addEventListener('click', () => {
    toastSettings = normalizeToastSettings(null);
    saveSettings({});
    saveShortcuts(normalizeShortcuts(null));
    resetToolbar();
    if (captureAllLogsEl) {
      captureAllLogsEl.checked = true;
      logCaptureEl.value = 'standard';
      chrome.storage.local.set({ netlensCaptureAllLogs: true, netlensLogCapture: 'standard' });
    }
    saveTheme('system');
    if (maxBodyEl) {
      maxBodyEl.value = '204800';
      maxBodyWarnEl.hidden = true;
      chrome.storage.local.set({ netlensMaxBody: 204800 });
    }
    resetDialog.close();
    resetResult.textContent = 'Defaults restored.';
    setTimeout(() => { resetResult.textContent = ''; }, 3000);
  });

  const testToastBtn = document.getElementById('setTestToast');
  const testToastResult = document.getElementById('setTestToastResult');
  let testToastTimer;
  testToastBtn.addEventListener('click', async () => {
    clearTimeout(testToastTimer);
    testToastBtn.disabled = true;
    testToastResult.classList.remove('set-warning');
    testToastResult.textContent = 'Sending to the active page…';
    try {
      const api = globalThis.browser || chrome;
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      if (tab?.id == null || !/^(https?|file):/.test(tab.url || '')) {
        testToastResult.textContent = 'Open a website to preview a toast. Browser pages don’t allow extensions.';
        return;
      }
      const send = () => api.tabs.sendMessage(tab.id, { type: 'netlens:toast:test' });
      let result = await send().catch(() => null);
      if (!result) {
        const files = api.runtime.getManifest().content_scripts.find((entry) => entry.js?.includes('content.js')).js;
        await api.scripting.executeScript({ target: { tabId: tab.id }, files });
        result = await send();
      }
      if (!result?.ok) {
        testToastResult.textContent = 'The page couldn’t display the preview. Reload it and try again.';
        return;
      }
      const corner = result.position || toastSettings.position;
      testToastResult.textContent = `Test toast sent to the ${corner} corner of the page.`;
      testToastTimer = setTimeout(() => { testToastResult.textContent = ''; }, 4000);
    } catch {
      testToastResult.textContent = 'NetLens can’t reach this page. Check site access or try another website.';
      testToastResult.classList.add('set-warning');
    } finally {
      testToastBtn.disabled = false;
    }
  });

  // MV3 extension pages default to a CSP with no 'unsafe-eval', which a
  // Worker created here would inherit — new Function() would throw. The
  // sanctioned exception is a manifest "sandbox" page (sandbox.html), which
  // gets a relaxed CSP but zero access to chrome.* APIs, tabs, or storage.
  // The eval itself still runs in a Worker inside that page so a runaway
  // loop is recoverable via Worker.terminate() rather than hanging a frame.
  let sandboxFrame = null;
  let sandboxReadyPromise = null;
  const sandboxPending = new Map(); // reqId -> { resolve, reject }
  let sandboxReqSeq = 0;

  function ensureSandbox() {
    if (sandboxReadyPromise) return sandboxReadyPromise;
    sandboxReadyPromise = new Promise((resolve) => {
      sandboxFrame = document.createElement('iframe');
      sandboxFrame.hidden = true;
      sandboxFrame.src = chrome.runtime.getURL('sandbox.html');
      sandboxFrame.addEventListener('load', () => resolve(), { once: true });
      document.body.appendChild(sandboxFrame);
    });
    return sandboxReadyPromise;
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!sandboxFrame || event.source !== sandboxFrame.contentWindow) return;
    if (!data || data.__netlensSandbox !== true) return;
    const entry = sandboxPending.get(data.reqId);
    if (!entry) return;
    sandboxPending.delete(data.reqId);
    if (data.ok) entry.resolve(data.result);
    else entry.reject(new Error(data.error || 'Unknown error'));
  });

  async function runCustomFunction(code, input, timeoutMs = 1000) {
    await ensureSandbox();
    const reqId = ++sandboxReqSeq;
    return new Promise((resolve, reject) => {
      sandboxPending.set(reqId, { resolve, reject });
      // targetOrigin '*': sandbox.html has an opaque ("null") origin by spec,
      // so it can't be addressed by an origin string. Only our own iframe —
      // one we created, pointed at our own extension's sandbox.html — ever
      // receives this, so it isn't an exposure.
      sandboxFrame.contentWindow.postMessage(
        { __netlensSandbox: true, op: 'run', reqId, code, input, timeoutMs }, '*'
      );
    });
  }

  const CONFIDENCE_INFO = {
    rule: { prefix: 'Rule: ', title: 'Decoded by one of your rules' },
    json: { prefix: '', title: 'Auto-detected: decodes to valid JSON' },
    text: { prefix: 'Possibly ', title: 'Auto-detected guess: decodes to readable text, which can be a coincidence' },
  };

  function methodBadge(method, confidence) {
    const span = document.createElement('span');
    span.className = 'decoded-method-label';
    const info = CONFIDENCE_INFO[confidence];
    if (info) {
      span.classList.add(`conf-${confidence}`);
      span.title = info.title;
    }
    span.textContent = `${info ? info.prefix : ''}${method}`;
    return span;
  }

  function suggestedMatch(url) {
    try {
      const u = new URL(url);
      const first = u.pathname.split('/').filter(Boolean)[0];
      return first ? `${u.host}/${first}/*` : `${u.host}/*`;
    } catch { return ''; }
  }

  function saveAsRuleButton(result, url, sample) {
    if (!result || result.confidence === 'rule' || !Array.isArray(result.steps) || !result.steps.length) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mini-btn decoded-save-rule';
    btn.textContent = 'Save as rule';
    btn.title = 'Always decode this site with these steps';
    btn.addEventListener('click', () => {
      let host = '';
      try { host = new URL(url).host; } catch {}
      openRuleEditor({ name: host ? `${host} decoder` : '', match: suggestedMatch(url), type: 'chain', steps: result.steps }, sample);
    });
    return btn;
  }

  function decodedHeading(item, url) {
    const wrap = document.createElement('span');
    wrap.className = 'decoded-heading';
    if (item.method && item.method !== 'JSON Structure') wrap.appendChild(methodBadge(item.method, item.confidence));
    const save = saveAsRuleButton(item, url, item.raw);
    if (save) wrap.appendChild(save);
    return wrap;
  }

  function renderDecoded(container, d) {
    container.textContent = '';
    const decodedSections = [];
    const url = d.url;
    const decode = (raw, key) => {
      const decoded = tryDecodeStructure(raw, customDecoders, url);
      return decoded && { key, raw, method: decoded.method, value: decoded.value, confidence: decoded.confidence, steps: decoded.steps };
    };

    const fnRules = rulesFor(customDecoders, url).filter(r => r.type === 'function' && (r.match || '').trim());
    if (fnRules.length) {
      const host = document.createElement('div');
      container.appendChild(host);
      renderFunctionRules(host, d, fnRules);
    }

    try {
      const u = new URL(url);
      const decodedParams = [];
      for (const [key, val] of u.searchParams.entries()) {
        const item = decode(val, key);
        if (item) decodedParams.push(item);
      }
      if (decodedParams.length) decodedSections.push({ title: 'Query Parameters', items: decodedParams });

      const segments = u.pathname.split('/').filter(Boolean);
      const decodedSegments = [];
      for (let i = 0; i < segments.length; i++) {
        const item = decode(segments[i], `Path Segment [${i}]`);
        if (item) decodedSegments.push(item);
      }
      if (decodedSegments.length) decodedSections.push({ title: 'URL Path Segments', items: decodedSegments });
    } catch {}

    if (d.requestBody) {
      const item = decode(d.requestBody, 'Body');
      if (item) decodedSections.push({ title: 'Request Body', items: [item] });
    }
    if (d.responseBody) {
      const item = decode(d.responseBody, 'Body');
      if (item) decodedSections.push({ title: 'Response Body', items: [item] });
    }

    const decodedHeaders = [];
    for (const [headers, type] of [[d.requestHeaders, 'Request'], [d.responseHeaders, 'Response']]) {
      for (const [k, v] of Object.entries(headers || {})) {
        const item = decode(v, `${type}: ${k}`);
        if (item) decodedHeaders.push(item);
      }
    }
    if (decodedHeaders.length) decodedSections.push({ title: 'Headers', items: decodedHeaders });

    if (!decodedSections.length && !fnRules.length) {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = 'No encoded data detected. Paste a value below to try it by hand.';
      container.appendChild(note);
    }

    const toRenderable = (value) => {
      if (typeof value !== 'string') return value;
      const p = parseBody(value);
      return (p && typeof p === 'object') ? p : value;
    };

    for (const sec of decodedSections) {
      const secTitle = document.createElement('div');
      secTitle.className = 'decoded-section-title';
      secTitle.textContent = sec.title;

      if (sec.items.length === 1 && sec.items[0].key === 'Body') {
        const item = sec.items[0];
        secTitle.appendChild(decodedHeading(item, url));
        container.append(secTitle, renderValueNode(toRenderable(item.value)));
        continue;
      }

      container.appendChild(secTitle);
      const table = document.createElement('table');
      table.className = 'kv decoded-table';
      for (const item of sec.items) {
        const tr = document.createElement('tr');
        const tdKey = document.createElement('td');
        tdKey.className = 'decoded-key-cell';
        const keySpan = document.createElement('span');
        keySpan.textContent = item.key;
        tdKey.append(keySpan, decodedHeading(item, url));
        const tdVal = document.createElement('td');
        tdVal.className = 'decoded-val-cell';
        tdVal.appendChild(renderValueNode(toRenderable(item.value)));
        tr.append(tdKey, tdVal);
        table.appendChild(tr);
      }
      container.appendChild(table);
    }

    appendManualDecodePanel(container, d);
  }

  async function renderFunctionRules(host, d, rules) {
    const inputs = [];
    if (d.responseBody) inputs.push(['Response Body', d.responseBody]);
    if (d.requestBody) inputs.push(['Request Body', d.requestBody]);
    try {
      for (const [k, v] of new URL(d.url).searchParams.entries()) inputs.push([`Query: ${k}`, v]);
    } catch {}

    for (const rule of rules) {
      const title = document.createElement('div');
      title.className = 'decoded-section-title';
      title.textContent = 'Your rule';
      title.appendChild(methodBadge(rule.name, 'rule'));
      const body = document.createElement('div');
      const status = document.createElement('div');
      status.className = 'note';
      status.textContent = 'Running…';
      body.appendChild(status);
      host.append(title, body);

      let hits = 0;
      for (const [label, raw] of inputs) {
        const input = unwrapJsonString(raw);
        let result;
        try { result = await runCustomFunction(rule.code, input); } catch (err) {
          status.className = 'manual-error';
          status.textContent = `Rule failed: ${err.message || err}`;
          hits = -1;
          break;
        }
        if (!isUsefulResult(result, input)) continue;
        hits++;
        const where = document.createElement('div');
        where.className = 'decoded-rule-source';
        where.textContent = label;
        body.append(where, renderValueNode(result));
      }
      if (hits === 0) status.textContent = 'This rule matched the URL but produced nothing for this request.';
      else if (hits > 0) status.remove();
    }
  }

  function appendManualDecodePanel(container, d) {
    const details = document.createElement('details');
    details.className = 'manual-decode';
    const summary = document.createElement('summary');
    summary.textContent = 'Decode a value by hand';
    details.appendChild(summary);

    const inner = document.createElement('div');
    inner.className = 'manual-decode-inner';

    const textarea = document.createElement('textarea');
    textarea.className = 'manual-input';
    textarea.placeholder = 'Paste a value to decode…';
    textarea.spellcheck = false;

    const controls = document.createElement('div');
    controls.className = 'manual-controls';

    const select = document.createElement('select');
    select.className = 'manual-select';
    select.setAttribute('aria-label', 'Decoder');
    select.add(new Option('Auto detect', 'auto:'));
    const stepGroup = document.createElement('optgroup');
    stepGroup.label = 'Single step';
    for (const step of DECODER_STEPS) stepGroup.appendChild(new Option(step.label, `builtin:${step.id}`));
    select.appendChild(stepGroup);
    if (customDecoders.length) {
      const ruleGroup = document.createElement('optgroup');
      ruleGroup.label = 'Your rules';
      for (const cd of customDecoders) ruleGroup.appendChild(new Option(cd.name, `custom:${cd.id}`));
      select.appendChild(ruleGroup);
    }

    const argInput = document.createElement('input');
    argInput.type = 'number';
    argInput.className = 'decoder-arg';
    argInput.hidden = true;
    select.addEventListener('change', () => {
      const [kind, id] = select.value.split(':');
      const step = kind === 'builtin' && DECODER_STEP_MAP[id];
      argInput.hidden = !(step && step.arg);
      if (step && step.arg) {
        argInput.min = step.arg.min;
        argInput.max = step.arg.max;
        argInput.value = step.arg.def;
        argInput.setAttribute('aria-label', step.arg.label);
        argInput.title = step.arg.label;
      }
    });

    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'mini-btn';
    runBtn.textContent = 'Decode';

    const output = document.createElement('div');
    output.className = 'manual-output';
    output.setAttribute('aria-live', 'polite');

    runBtn.addEventListener('click', async () => {
      const raw = textarea.value.trim();
      if (!raw) return;
      const val = unwrapJsonString(raw);
      output.textContent = '';
      const [kind, id] = select.value.split(':');
      runBtn.disabled = true;
      try {
        let result;
        if (kind === 'auto') {
          const found = tryDecodeStructure(val, customDecoders, d && d.url);
          if (!found) throw new Error('Nothing recognised. If this site uses its own scheme, add a rule for it.');
          const head = document.createElement('div');
          head.className = 'decoded-heading';
          head.appendChild(methodBadge(found.method, found.confidence));
          const save = saveAsRuleButton(found, d && d.url, raw);
          if (save) head.appendChild(save);
          output.appendChild(head);
          result = found.value;
        } else if (kind === 'builtin') {
          const step = DECODER_STEP_MAP[id];
          result = runChainDecoder([step.arg ? `${id}:${argInput.value}` : id], val);
          if (!isUsefulResult(result, val)) throw new Error(`${step.label} produced nothing for this input.`);
        } else {
          const cd = customDecoders.find(c => c.id === id);
          if (!cd) throw new Error('Rule not found.');
          if (cd.type === 'function') {
            runBtn.textContent = 'Decoding…';
            result = await runCustomFunction(cd.code, val);
          } else {
            result = runChainDecoder(cd.steps, val);
          }
          if (!isUsefulResult(result, val)) throw new Error(`"${cd.name}" produced nothing for this input.`);
        }
        output.appendChild(renderValueNode(result));
      } catch (err) {
        const errEl = document.createElement('div');
        errEl.className = 'manual-error';
        errEl.textContent = err.message || String(err);
        output.appendChild(errEl);
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = 'Decode';
      }
    });

    controls.append(select, argInput, runBtn);
    inner.append(textarea, controls, output);
    details.appendChild(inner);
    container.appendChild(details);
  }

  // ------------------------------------------------------------- helpers
  // fmtDuration, fmtSize, statusClass, isError, isLog, isApi and pathOf live in
  // net-format.js — the page's toast classifies requests with the same rules.

  function pulse() {
    if (paused) return;
    pulseEl.classList.add('active');
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => pulseEl.classList.remove('active'), 400);
  }

  function updateCount() {
    emptyEl.classList.toggle('visible', entries.length === 0);
    refreshLogGroups();
    applyFilter(); // owns the count badge and the filtered-empty state
  }

  function isPinnedToBottom() {
    if (sessions.length === 0) return true;
    const currentSession = sessions[sessions.length - 1];
    const container = currentSession.containerEl;
    if (!container) return true;

    // Sessions are prepended, so the current (newest) session sits at the
    // TOP of #list and grows downward within itself as rows arrive. "Pinned"
    // means still tracking that growing edge — not just close to it (the
    // old check), but also not scrolled past it into older, archived
    // sessions below. Without the scrollTop bound, scrolling down into
    // archived history reads as "pinned" too (viewportBottom is huge,
    // containerBottom - viewportBottom is very negative, still < 40) and
    // every incoming batch yanks the view back up mid-read.
    const containerBottom = container.offsetTop + container.offsetHeight;
    const viewportBottom = listEl.scrollTop + listEl.clientHeight;
    const scrolledPastContainer = listEl.scrollTop > containerBottom;
    return !scrolledPastContainer && (containerBottom - viewportBottom) < 40;
  }


  // --------------------------------------------------------- JSON tree UI
  function jsonNode(key, value, forceOpen = false, targetPath = null, currentPath = '') {
    const path = currentPath;

    const isObj = value !== null && typeof value === 'object';
    if (isObj) {
      if (value.__decoded) {
        const det = document.createElement('details');
        if (forceOpen) det.open = true;
        const sum = document.createElement('summary');
        
        if (key !== null) {
          const k = document.createElement('span');
          k.className = 'j-key';
          k.textContent = JSON.stringify(key) + ': ';
          sum.appendChild(k);
        }
        
        const badge = methodBadge(value.method, value.confidence);
        badge.style.marginTop = '0';
        badge.style.marginLeft = '6px';
        sum.appendChild(badge);
        det.appendChild(sum);
        
        det.appendChild(jsonNode(null, value.value, forceOpen, targetPath, path));
        return det;
      }

      const isArr = Array.isArray(value);
      const keys = isArr ? value : Object.keys(value);
      const det = document.createElement('details');

      const isRoot = currentPath === '';
      const shouldOpen = isRoot || forceOpen || (targetPath && (
        targetPath === path ||
        targetPath.startsWith(path + '.') ||
        targetPath.startsWith(path + '[')
      ));
      if (shouldOpen) det.open = true;

      const sum = document.createElement('summary');

      if (key !== null) {
        const k = document.createElement('span');
        k.className = 'j-key';
        k.textContent = JSON.stringify(key) + ': ';
        sum.appendChild(k);
      }
      const hint = document.createElement('span');
      hint.className = 'j-hint';
      hint.textContent = isArr ? `Array(${value.length})` : `Object {${keys.length}}`;
      sum.appendChild(hint);
      det.appendChild(sum);

      let rendered = false;
      const renderChildren = () => {
        if (rendered) return;
        rendered = true;
        delete det.__value;
        const children = isArr ? value.map((v, i) => [i, v]) : Object.entries(value);
        for (const [k, v] of children) {
          const childPath = path ? (isArr ? `${path}[${k}]` : `${path}.${k}`) : (isArr ? `[${k}]` : String(k));
          det.appendChild(jsonNode(String(k), v, forceOpen, targetPath, childPath));
        }
      };

      if (shouldOpen) {
        renderChildren();
      } else {
        det.__value = value;
        det.__expand = () => { det.open = true; renderChildren(); };
        det.addEventListener('toggle', () => {
          if (det.open) renderChildren();
        });
      }
      return det;
    }

    const div = document.createElement('div');
    div.className = 'leaf';
    if (targetPath && (path === targetPath || targetPath.includes(path))) {
      div.classList.add('j-match');
    }

    if (key !== null) {
      const k = document.createElement('span');
      k.className = 'j-key';
      k.textContent = JSON.stringify(key) + ': ';
      div.appendChild(k);
    }
    const v = document.createElement('span');
    if (typeof value === 'string') { v.className = 'j-str'; v.textContent = JSON.stringify(value); }
    else if (typeof value === 'number') { v.className = 'j-num'; v.textContent = String(value); }
    else if (typeof value === 'boolean') { v.className = 'j-bool'; v.textContent = String(value); }
    else { v.className = 'j-null'; v.textContent = 'null'; }
    div.appendChild(v);
    return div;
  }

  function renderBody(container, text, truncated, targetPath = null, responseSize = null) {
    container.textContent = '';
    if (truncated) {
      const note = document.createElement('div');
      note.className = 'trunc-note';
      const captured = typeof text === 'string' && text.length > 0 ? fmtSize(text.length) : null;
      const total = responseSize ? fmtSize(responseSize) : null;
      if (captured && total && captured !== total) {
        note.textContent = `⚠ Body truncated: captured ${captured} of ${total} (capture limit reached, see Settings)`;
      } else if (total) {
        note.textContent = `⚠ Body truncated: ${total} total (capture limit reached, see Settings)`;
      } else {
        note.textContent = '⚠ Body truncated (capture limit reached, see Settings)';
      }
      container.appendChild(note);
    }
    if (text == null || text === '') {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = '(empty)';
      container.appendChild(note);
      return;
    }
    addCopyButton(container, text);
    const parsed = parseBody(text);

    if (parsed !== null && typeof parsed === 'object') {
      const tree = document.createElement('div');
      tree.className = 'jtree';
      const root = jsonNode(null, parsed, false, targetPath, '');
      if (root.tagName === 'DETAILS') root.open = true;
      tree.appendChild(root);

      const rawPre = document.createElement('pre');
      rawPre.className = 'raw';
      rawPre.textContent = text;
      rawPre.hidden = true;

      const toggleBtn = document.createElement('button');
      toggleBtn.className = 'copy-btn raw-toggle-btn';
      toggleBtn.textContent = 'Raw';
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const showingRaw = !rawPre.hidden;
        rawPre.hidden = showingRaw;
        tree.hidden = !showingRaw;
        toggleBtn.textContent = showingRaw ? 'Raw' : 'Pretty';
        refreshSearchIn(toggleBtn);
      });

      container.append(toggleBtn, tree, rawPre);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'raw';
      pre.textContent = text;
      container.appendChild(pre);
    }
  }

  function renderHeaders(container, d) {
    container.textContent = '';
    const table = document.createElement('table');
    table.className = 'kv';

    const addSection = (label, obj) => {
      const keys = Object.keys(obj || {});
      const head = document.createElement('tr');
      const th = document.createElement('td');
      th.textContent = `— ${label} —`;
      th.colSpan = 2;
      th.style.color = 'var(--faint)';
      head.appendChild(th);
      table.appendChild(head);
      if (!keys.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 2;
        td.className = 'note';
        td.textContent = '(none captured)';
        tr.appendChild(td);
        table.appendChild(tr);
        return;
      }
      for (const k of keys) {
        const tr = document.createElement('tr');
        const kd = document.createElement('td');
        kd.textContent = k;
        const vd = document.createElement('td');
        vd.textContent = obj[k];
        tr.append(kd, vd);
        table.appendChild(tr);
      }
    };

    addSection('request', d.requestHeaders);
    addSection('response', d.responseHeaders);
    container.appendChild(table);
  }

  const COPY_LOG_ICON = '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h1"/>';
  const COPY_LOG_LIST_ICON = '<rect x="8" y="2" width="8" height="4" rx="1.5"/><path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2M8 11h8M8 16h8"/>';

  // `text` can be a function instead of a string, for a caller whose value
  // has to be computed at click time rather than when the button is built —
  // the replay panel's cURL export, where the fields can change after the
  // button exists.
  function addCopyButton(container, text, label = 'Copy', icon = null) {
    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    const render = (state) => {
      const title = state || label;
      if (icon) {
        btn.title = title;
        btn.setAttribute('aria-label', title);
        const glyph = state === 'Copied' ? '<path d="M4 12l5 5L20 6"/>'
          : state === 'Copy failed' ? '<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 4h.01"/>' : icon;
        btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyph}</svg>`;
      } else btn.textContent = title;
      btn.classList.toggle('copied', state === 'Copied');
      btn.classList.toggle('copy-failed', state === 'Copy failed');
    };
    render();
    let feedbackTimer;
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      clearTimeout(feedbackTimer);
      try {
        const value = typeof text === 'function' ? text() : text;
        await navigator.clipboard.writeText(value);
        render('Copied');
      } catch {
        render('Copy failed');
      }
      feedbackTimer = setTimeout(() => render(), 1600);
    });
    container.appendChild(btn);
    return btn;
  }

  // ------------------------------------------------------- replay snippets
  const BODY_PLACEHOLDER = /^\[(FormData|Blob|Binary|Unserializable)/;

  function usableBody(body) {
    return typeof body === 'string' && body && !BODY_PLACEHOLDER.test(body) ? body : null;
  }

  function shellQuote(s) {
    return `'${String(s).replace(/'/g, "'\\''")}'`;
  }

  function buildCurl(d) {
    const parts = ['curl', shellQuote(d.url)];
    if (d.method && d.method !== 'GET') parts.push('-X', d.method);
    for (const [k, v] of Object.entries(d.requestHeaders || {})) {
      parts.push('-H', shellQuote(`${k}: ${v}`));
    }
    const body = usableBody(d.requestBody);
    if (body) parts.push('--data-raw', shellQuote(body));
    return parts.join(' ');
  }

  function buildFetchSnippet(d) {
    const opts = { method: d.method };
    if (d.requestHeaders && Object.keys(d.requestHeaders).length) opts.headers = d.requestHeaders;
    const body = usableBody(d.requestBody);
    if (body) opts.body = body;
    return `fetch(${JSON.stringify(d.url)}, ${JSON.stringify(opts, null, 2)});`;
  }

  // --------------------------------------------------------------- search
  function bodyHay(d) {
    if (d.__bodyHay !== undefined) return d.__bodyHay;
    const low = (s) => (typeof s === 'string' ? s.slice(0, BODY_SEARCH_CAP).toLowerCase() : '');
    d.__bodyHay = d.kind === 'log'
      ? { log: low(`${d.source || ''}\n${d.stack || ''}`) }
      : { response: low(d.responseBody), payload: low(d.requestBody) };
    return d.__bodyHay;
  }

  // ------------------------------------------------------------ row build
  function attachRowToggle(row, head, detail, buildDetailFn) {
    let built = false;
    const toggle = () => {
      const open = row.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
      if (row.logData) detail.inert = !open;
      if (open) {
        if (!built) {
          built = true;
          buildDetailFn();
        }
        searchDetail(detail, filterEl.value.trim().toLowerCase(), true);
      }
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
  }

  const LOG_LEVEL_LABELS = {
    error: 'ERR',
    warn: 'WARN',
    info: 'INFO',
    log: 'LOG',
    debug: 'DBG',
  };

  function buildLogRow(d) {
    const row = document.createElement('div');
    row.className = 'row log-row log-' + d.level;
    row.logData = d;
    row.dataset.hay = (d.message || '').toLowerCase();
    row.dataset.err = d.level === 'error' ? '1' : '0';
    row.dataset.kind = 'log';
    row.dataset.level = d.level || 'log';

    const line = document.createElement('div');
    line.className = 'log-line';
    const repeats = document.createElement('button');
    repeats.className = 'log-repeats';
    repeats.hidden = true;
    repeats.setAttribute('aria-expanded', 'false');
    repeats.addEventListener('click', () => {
      repeats.setAttribute('aria-expanded', String(repeats.getAttribute('aria-expanded') !== 'true'));
      refreshLogGroups();
    });
    row.repeatButton = repeats;

    const head = document.createElement('div');
    head.className = 'row-head';
    head.tabIndex = 0;
    head.setAttribute('role', 'button');
    head.setAttribute('aria-expanded', 'false');
    const level = document.createElement('span');
    level.className = 'method log-level-' + d.level;
    level.textContent = LOG_LEVEL_LABELS[d.level] || 'LOG';
    const msg = document.createElement('span');
    msg.className = 'path';
    const bdo = document.createElement('bdo');
    bdo.textContent = d.message || '';
    msg.appendChild(bdo);
    msg.title = d.message || '';
    head.append(level, msg);
    if (d.logTruncated) {
      const hint = document.createElement('span');
      hint.className = 'log-truncated';
      hint.textContent = 'Truncated';
      hint.title = d.logTruncated;
      head.appendChild(hint);
    }
    const time = document.createElement('span');
    time.className = 'dur';
    time.textContent = logTime(d.startedAt);
    head.appendChild(time);
    line.append(repeats, head);
    addCopyButton(line, () => formatLog(d), 'Copy full log', COPY_LOG_ICON);
    const detail = document.createElement('div');
    detail.className = 'row-detail';
    const inner = document.createElement('div');
    inner.className = 'row-detail-inner';
    detail.appendChild(inner);
    row.append(line, detail);
    attachRowToggle(row, head, detail, () => buildLogDetail(inner, d));
    return row;
  }

  // Group only adjacent siblings in the same session. All occurrences remain
  // separate entries for diagnostics, eviction, counts and filtered copying.
  function refreshLogGroups() {
    let leader;
    let count = 0;
    const finish = () => {
      if (!leader) return;
      const button = leader.repeatButton;
      button.hidden = count < 2;
      if (count < 2) return;
      button.textContent = count + '×';
      button.title = (button.getAttribute('aria-expanded') === 'true' ? 'Collapse ' : 'Show ') + count + ' occurrences';
      button.setAttribute('aria-label', button.title);
    };
    for (const row of listEl.querySelectorAll('.log-row')) {
      const prev = row.previousElementSibling;
      // Log records are immutable. Compare the full arguments just once.
      if (!prev?.logData) row.repeated = false;
      else if (row.repeated === undefined) row.repeated = sameLog(prev.logData, row.logData);
      if (!row.repeated) {
        finish();
        leader = row;
        count = 0;
      }
      count++;
      row.logLeader = leader;
      row.hidden = row !== leader && leader.repeatButton.getAttribute('aria-expanded') !== 'true';
    }
    finish();
  }

  function buildLogDetail(container, d) {
    if (d.source) {
      const source = document.createElement('div');
      source.className = 'detail-url log-source';
      source.textContent = d.source;
      container.appendChild(source);
    }
    if (d.logTruncated) {
      const note = document.createElement('div');
      note.className = 'trunc-note log-note';
      note.textContent = 'Truncated during capture (' + d.logTruncated + '). Copy includes all retained values.';
      container.appendChild(note);
    }
    const tabs = document.createElement('div');
    tabs.className = 'tabs log-tabs';
    const body = document.createElement('div');
    body.className = 'tab-body log-body';
    container.append(tabs, body);
    const args = d.args?.length ? d.args : [d.message || ''];
    const value = args.length === 1 ? args[0] : args;
    const names = d.stack ? ['Pretty', 'Raw', 'Stack'] : ['Pretty', 'Raw'];
    const buttons = names.map((name) => {
      const button = document.createElement('button');
      button.className = 'tab';
      button.textContent = name;
      button.addEventListener('click', () => {
        show(name);
        refreshSearchIn(body);
      });
      tabs.appendChild(button);
      return button;
    });
    function show(name) {
      for (const button of buttons) {
        const active = button.textContent === name;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      }
      tabs.querySelector('.copy-btn')?.remove();
      body.replaceChildren();
      body.scrollTop = 0;
      if (name === 'Pretty') {
        addCopyButton(tabs, () => JSON.stringify(value, null, 2), 'Copy JSON');
        const tree = document.createElement('div');
        tree.className = 'jtree log-args';
        tree.appendChild(jsonNode(null, value));
        body.appendChild(tree);
      } else {
        const pre = document.createElement('pre');
        pre.className = 'raw';
        pre.textContent = name === 'Raw' ? logText(d) : d.stack;
        addCopyButton(tabs, pre.textContent, 'Copy ' + name.toLowerCase());
        body.appendChild(pre);
      }
    }
    const query = filterEl.value.trim().toLowerCase();
    show(query && d.stack?.toLowerCase().includes(query) && !d.message?.toLowerCase().includes(query) ? 'Stack' : 'Pretty');
    tabs.__markHits = (q) => {
      for (const btn of buttons) {
        const text = btn.textContent === 'Stack' ? d.stack : d.message;
        btn.classList.toggle('has-hit', !!q && !!text?.toLowerCase().includes(q));
      }
    };
  }

  // -------------------------------------------------------------- sockets
  // A long-lived connection can outlive thousands of frames. The data model
  // keeps every frame as its own entry so it persists and restores like
  // anything else; only the DOM is capped.
  const MAX_SOCKET_FRAMES = 200;

  function socketLabel(d) {
    return d.transport === 'sse' ? 'SSE' : 'WS';
  }

  function updateSocketStatus(rec, d) {
    const st = d.event || 'open';
    rec.statusEl.textContent = st === 'connecting' ? '···' : st;
    rec.row.classList.remove('s2xx', 's3xx', 'failed');
    const bad = st === 'error' || (st === 'close' && d.wasClean === false);
    if (bad) {
      rec.row.classList.add('failed');
      rec.row.dataset.err = '1';
    } else if (st === 'close') {
      rec.row.classList.add('s3xx');
    } else if (st === 'open') {
      rec.row.classList.add('s2xx');
    }
    if (st === 'close' && typeof d.code === 'number') {
      rec.statusEl.title = `code ${d.code}${d.reason ? ` — ${d.reason}` : ''}`;
    }
  }

  function updateSocketCounts(rec) {
    rec.countsEl.textContent = `↑${rec.sent} ↓${rec.recv}`;
  }

  function buildFrameEl(d) {
    const wrap = document.createElement('details');
    wrap.className = `frame frame-${d.dir}`;

    const sum = document.createElement('summary');
    const time = document.createElement('span');
    time.className = 'frame-time';
    time.textContent = new Date(d.startedAt).toLocaleTimeString([], { hour12: false });

    const arrow = document.createElement('span');
    arrow.className = 'frame-arrow';
    arrow.textContent = d.dir === 'send' ? '↑' : '↓';

    const preview = document.createElement('span');
    preview.className = 'frame-preview';
    const text = typeof d.data === 'string' ? d.data : '';
    preview.textContent = (d.eventName ? `[${d.eventName}] ` : '') + text.replace(/\s+/g, ' ').slice(0, 300);

    sum.append(time, arrow, preview);
    wrap.appendChild(sum);

    const body = document.createElement('div');
    body.className = 'frame-body';
    wrap.appendChild(body);

    // A socket that has run all day has hundreds of frames in the DOM already;
    // rendering every payload up front would cost far more than it is worth.
    let built = false;
    wrap.addEventListener('toggle', () => {
      if (!wrap.open || built) return;
      built = true;
      renderBody(body, prettyJson(text) || text, d.truncated, null, d.size);
    });
    return wrap;
  }

  const MAX_STREAM_EVENT_ROWS = 500;
  const fmtOffset = (t) => (t == null ? '' : `+${fmtDuration(t)}`);

  function buildStreamEventEl(e) {
    const wrap = document.createElement('details');
    wrap.className = 'frame frame-recv';
    const sum = document.createElement('summary');
    const time = document.createElement('span');
    time.className = 'frame-time';
    time.textContent = `#${e.index + 1} ${fmtOffset(e.t)}`;
    const preview = document.createElement('span');
    preview.className = 'frame-preview';
    preview.textContent = (e.type !== 'message' ? `[${e.type}] ` : '') + e.data.replace(/\s+/g, ' ').slice(0, 300);
    sum.append(time, preview);
    const body = document.createElement('div');
    body.className = 'frame-body';
    wrap.append(sum, body);
    let built = false;
    wrap.addEventListener('toggle', () => {
      if (!wrap.open || built) return;
      built = true;
      renderBody(body, prettyJson(e.data) || e.data, false, null, e.data.length);
    });
    return wrap;
  }

  function streamSection(title, meta) {
    const section = document.createElement('div');
    section.className = 'stream-section';
    const head = document.createElement('div');
    head.className = 'stream-head';
    const name = document.createElement('span');
    name.className = 'stream-title';
    name.textContent = title;
    head.appendChild(name);
    if (meta) {
      const m = document.createElement('span');
      m.className = 'stream-meta';
      m.textContent = meta;
      head.appendChild(m);
    }
    section.appendChild(head);
    return { section, head };
  }

  function buildGroupTable(c) {
    const table = document.createElement('table');
    table.className = 'stream-groups';
    const headRow = table.insertRow();
    for (const label of [c.groupBy, 'items', 'events', 'first', 'last']) {
      const th = document.createElement('th');
      th.textContent = label;
      headRow.appendChild(th);
    }
    for (const g of c.groups) {
      const tr = table.insertRow();
      for (const v of [g.value, g.count, g.events, fmtOffset(g.firstT), fmtOffset(g.lastT)]) {
        tr.insertCell().textContent = String(v);
      }
    }
    return table;
  }

  function renderStreamShape(container, d, parsed, shape) {
    container.textContent = '';
    const done = !d.pending;
    const bits = [parsed.format.toUpperCase(), `${parsed.events.length}${parsed.overflow ? '+' : ''} events`];
    if (shape.timing) {
      bits.push(`first ${fmtOffset(shape.timing.first)}`, `last ${fmtOffset(shape.timing.last)}`);
      if (shape.timing.maxGapAfter != null && shape.timing.maxGap > 0) {
        bits.push(`longest gap ${fmtDuration(shape.timing.maxGap)} after #${shape.timing.maxGapAfter + 1}`);
      }
    }
    bits.push(done ? (d.streamError ? `ended early: ${d.streamError}` : 'complete') : 'streaming…');
    const summary = document.createElement('div');
    summary.className = 'stream-summary';
    summary.textContent = bits.join(' · ');
    container.appendChild(summary);

    const types = Object.entries(shape.types);
    if (types.length > 1) {
      const chips = document.createElement('div');
      chips.className = 'stream-types';
      for (const [type, n] of types) {
        const chip = document.createElement('span');
        chip.className = 'stream-chip';
        chip.textContent = `${type} ×${n}`;
        chips.appendChild(chip);
      }
      container.appendChild(chips);
    }

    if (d.truncated) {
      const note = document.createElement('div');
      note.className = 'trunc-note';
      note.textContent = `⚠ Stream passed the body capture limit after ${fmtSize(d.responseBody.length)}; later events are not parsed.`;
      container.appendChild(note);
    }

    const texts = parsed.format === 'text' && d.responseBody
      ? [{ path: 'raw text', mode: 'raw', count: 1, text: d.responseBody }]
      : shape.texts;
    for (const t of texts) {
      const { section, head } = streamSection('Output', `${t.path} · ${t.count} ${t.mode === 'snapshot' ? 'snapshots' : 'pieces'}`);
      addCopyButton(head, t.text, 'Copy');
      const pre = document.createElement('pre');
      pre.className = 'stream-output';
      pre.textContent = t.text;
      section.appendChild(pre);
      container.appendChild(section);
    }

    for (const c of shape.collections.slice(0, 2)) {
      const meta = [`${c.total} items from ${c.events} events`];
      if (c.keyField) meta.push(`unique by ${c.keyField}: ${c.unique}${c.duplicates ? ` (${c.duplicates} duplicates)` : ''}`);
      const { section, head } = streamSection(`Merged · ${c.path}`, meta.join(' · '));
      addCopyButton(head, () => JSON.stringify(c.merged, null, 2), 'Copy JSON');
      if (c.groups.length) section.appendChild(buildGroupTable(c));
      const more = document.createElement('details');
      more.className = 'stream-merged';
      const sum = document.createElement('summary');
      sum.textContent = `View ${c.merged.length} merged items`;
      const body = document.createElement('div');
      more.append(sum, body);
      let built = false;
      more.addEventListener('toggle', () => {
        if (!more.open || built) return;
        built = true;
        renderBody(body, JSON.stringify(c.merged, null, 2), false);
      });
      section.appendChild(more);
      container.appendChild(section);
    }
  }

  function renderStream(target, d) {
    let view = target.__streamView;
    if (!view || !target.contains(view.root)) {
      target.textContent = '';
      const root = document.createElement('div');
      root.className = 'stream-view';
      const shapeEl = document.createElement('div');
      const { section, head } = streamSection('Events');
      const eventsEl = document.createElement('div');
      eventsEl.className = 'frames stream-events';
      section.appendChild(eventsEl);
      root.append(shapeEl, section);
      target.appendChild(root);
      view = target.__streamView = { root, shapeEl, eventsEl, eventsHead: head, rendered: 0 };
    }
    const parsed = parseStream(d.responseBody || '', { timeline: d.streamTimeline, done: !d.pending });
    renderStreamShape(view.shapeEl, d, parsed, inferShape(parsed.events));

    const atBottom = view.eventsEl.scrollTop + view.eventsEl.clientHeight >= view.eventsEl.scrollHeight - 4;
    const frag = document.createDocumentFragment();
    for (let i = view.rendered; i < parsed.events.length; i++) frag.appendChild(buildStreamEventEl(parsed.events[i]));
    view.rendered = parsed.events.length;
    view.eventsEl.appendChild(frag);
    while (view.eventsEl.children.length > MAX_STREAM_EVENT_ROWS) view.eventsEl.removeChild(view.eventsEl.firstChild);
    if (atBottom) view.eventsEl.scrollTop = view.eventsEl.scrollHeight;
  }

  const dirtyStreams = new Set();
  let streamRefreshTimer = null;

  function refreshStreams() {
    streamRefreshTimer = null;
    for (const entry of dirtyStreams) {
      const dur = entry.el.querySelector('.row-head .dur');
      if (dur) dur.textContent = `streaming · ${fmtSize(entry.data.responseSize) || '0 B'}`;
      if (entry.data.__streamLive) entry.data.__streamLive();
    }
    dirtyStreams.clear();
  }

  function applyStreamChunk(d) {
    const entry = pendingRows.get(`${d.id}:${d.startedAt}`);
    if (!entry || !entry.data.streaming) return;
    const data = entry.data;
    data.responseBody = (data.responseBody || '') + d.text;
    data.responseSize = data.responseBody.length;
    if (!Array.isArray(data.streamTimeline)) data.streamTimeline = [];
    data.streamTimeline.push(...d.marks);
    delete data.__bodyHay;
    dirtyStreams.add(entry);
    if (!streamRefreshTimer) streamRefreshTimer = setTimeout(refreshStreams, 400);
  }

  function createSocketRow(d) {
    const row = document.createElement('div');
    row.className = 'row socket-row';
    row.dataset.hay = `${socketLabel(d)} ${d.url || ''}`.toLowerCase();
    row.dataset.err = '0';

    const head = document.createElement('div');
    head.className = 'row-head';
    head.tabIndex = 0;
    head.setAttribute('role', 'button');
    head.setAttribute('aria-expanded', 'false');

    const badge = document.createElement('span');
    badge.className = 'method m-ws';
    badge.textContent = socketLabel(d);

    const path = document.createElement('span');
    path.className = 'path';
    const bdo = document.createElement('bdo');
    bdo.textContent = pathOf(d.url || '');
    path.appendChild(bdo);
    path.title = d.url || '';

    const statusEl = document.createElement('span');
    statusEl.className = 'status';

    const countsEl = document.createElement('span');
    countsEl.className = 'dur socket-counts';

    head.append(badge, path, statusEl, countsEl);
    row.appendChild(head);

    const detail = document.createElement('div');
    detail.className = 'row-detail';
    const detailInner = document.createElement('div');
    detailInner.className = 'row-detail-inner';
    const framesEl = document.createElement('div');
    framesEl.className = 'frames';
    detailInner.appendChild(framesEl);
    detail.appendChild(detailInner);
    row.appendChild(detail);

    // Not attachRowToggle: frames stream in after the row exists, so there is
    // no one-shot detail to build lazily.
    const toggle = () => {
      const open = row.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });

    const rec = { row, framesEl, statusEl, countsEl, sent: 0, recv: 0 };
    socketRows.set(d.wsId, rec);
    updateSocketCounts(rec);
    return row;
  }

  // Returns the row element only when it had to be created, so the caller can
  // add it to the list exactly once.
  function getOrCreateSocket(d) {
    const existing = socketRows.get(d.wsId);
    if (existing) return { rec: existing, createdEl: null };
    // A frame can arrive with no connection row behind it: the ring buffer
    // trimmed the open, or the panel attached mid-stream.
    const createdEl = createSocketRow(d);
    return { rec: socketRows.get(d.wsId), createdEl };
  }

  function buildSocketRow(d) {
    const { rec, createdEl } = getOrCreateSocket(d);
    updateSocketStatus(rec, d);
    return createdEl;
  }

  function buildFrameRow(d) {
    const { rec, createdEl } = getOrCreateSocket(d);
    if (d.dir === 'send') rec.sent++; else rec.recv++;
    updateSocketCounts(rec);
    rec.framesEl.appendChild(buildFrameEl(d));
    while (rec.framesEl.children.length > MAX_SOCKET_FRAMES) {
      rec.framesEl.removeChild(rec.framesEl.firstChild);
    }
    return createdEl;
  }

  function buildRow(d) {
    if (isLog(d)) return buildLogRow(d);
    if (d.kind === 'ws') return buildSocketRow(d);
    if (d.kind === 'wsframe') return buildFrameRow(d);
    const row = document.createElement('div');
    row.className = `row ${statusClass(d)}`;
    row.dataset.hay = `${d.method} ${d.url}`.toLowerCase();
    row.dataset.err = isError(d) ? '1' : '0';

    const head = document.createElement('div');
    head.className = 'row-head';
    head.tabIndex = 0;
    head.setAttribute('role', 'button');
    head.setAttribute('aria-expanded', 'false');

    const method = document.createElement('span');
    method.className = `method m-${d.method.toLowerCase()}`;
    method.textContent = d.method;

    const path = document.createElement('span');
    path.className = 'path';
    const bdo = document.createElement('bdo');
    bdo.textContent = pathOf(d.url);
    path.appendChild(bdo);
    path.title = d.url;

    const status = document.createElement('span');
    status.className = 'status';
    status.textContent = d.pending && !d.status ? '…' : d.aborted ? 'CANCEL' : d.failed || d.status === 0 ? 'ERR' : String(d.status);
    if (d.statusText) status.title = d.statusText;

    const dur = document.createElement('span');
    dur.className = 'dur';
    dur.textContent = d.streaming && d.pending ? `streaming · ${fmtSize(d.responseSize) || '0 B'}` : d.pending ? 'pending' : fmtDuration(d.duration);
    if (d.responseSize) dur.title = fmtSize(d.responseSize);

    head.append(method, path, status, dur);
    if (d.overridden) {
      const ovr = document.createElement('span');
      ovr.className = 'ovr-tag';
      ovr.textContent = 'OVR';
      ovr.title = 'Response came from a NetLens override, not the server';
      status.before(ovr);
    }
    row.appendChild(head);

    const detail = document.createElement('div');
    detail.className = 'row-detail';
    const detailInner = document.createElement('div');
    detailInner.className = 'row-detail-inner';
    detail.appendChild(detailInner);
    row.appendChild(detail);

    attachRowToggle(row, head, detail, () => buildDetail(detailInner, d));

    return row;
  }

  // Field to highlight in a row's Response tab, set when Reveal jumps to it.
  const revealTargets = new WeakMap();

  function buildDetail(container, d) {
    const urlLine = document.createElement('div');
    urlLine.className = 'detail-url';
    urlLine.textContent = `${d.kind.toUpperCase()} · ${d.url}` + (d.statusText ? ` · ${d.statusText}` : '');
    container.appendChild(urlLine);

    const actions = document.createElement('div');
    actions.className = 'detail-actions';
    addCopyButton(actions, buildFetchSnippet(d), 'Copy fetch');
    addCopyButton(actions, buildCurl(d), 'Copy cURL');
    container.appendChild(actions);

    const tabs = document.createElement('div');
    tabs.className = 'tabs';
    const body = document.createElement('div');
    body.className = 'tab-body';

    function renderView(name, target) {
      if (name === 'Response') renderBody(target, d.responseBody, d.truncated, revealTargets.get(d), d.responseSize);
      else if (name === 'Payload') renderBody(target, d.requestBody, d.requestBodyTruncated);
      else if (name === 'Headers') renderHeaders(target, d);
      else if (name === 'Decoded') renderDecoded(target, d);
      else if (name === 'Stream') renderStream(target, d);
    }

    const isStream = isStreamEntry(d);
    const views = {};
    if (isStream) views.Stream = () => renderView('Stream', body);
    Object.assign(views, { Response: () => renderView('Response', body), Payload: () => renderView('Payload', body), Headers: () => renderView('Headers', body) });
    if (isStream && d.pending) {
      d.__streamLive = () => {
        if (activeName === 'Stream' && body.isConnected) renderView('Stream', body);
      };
    }
    if (d.__hasDecoded === undefined || d.__decodedRulesVersion !== rulesVersion) {
      d.__hasDecoded = hasDecodableData(d, customDecoders);
      d.__decodedRulesVersion = rulesVersion;
    }
    if (d.__hasDecoded) {
      views.Decoded = () => renderView('Decoded', body);
    }

    const q = filterEl.value.trim().toLowerCase();
    let defaultTab = isStream ? 'Stream' : 'Response';
    if (q) {
      if (typeof d.responseBody === 'string' && d.responseBody.toLowerCase().includes(q)) {
        defaultTab = 'Response';
      } else if (views.Decoded && Object.values(bodyHay(d)).some(h => h.includes(q))) {
        defaultTab = 'Decoded';
      } else if (typeof d.requestBody === 'string' && d.requestBody.toLowerCase().includes(q)) {
        defaultTab = 'Payload';
      }
    }

    let activeBtn = null;
    let activeName = defaultTab;
    for (const name of Object.keys(views)) {
      const btn = document.createElement('button');
      btn.className = 'tab';
      btn.textContent = name;
      btn.addEventListener('click', () => {
        if (activeBtn) activeBtn.classList.remove('active');
        activeBtn = btn;
        activeName = name;
        btn.classList.add('active');
        views[name]();
        searchDetail(container.closest('.row-detail'), filterEl.value.trim().toLowerCase(), true);
      });
      tabs.appendChild(btn);
      if (name === defaultTab) { activeBtn = btn; }
    }

    if (!activeBtn && tabs.firstChild) {
      activeBtn = tabs.firstChild;
      activeName = Object.keys(views)[0];
    }

    const fsBtn = document.createElement('button');
    fsBtn.className = 'icon-btn fullscreen-btn';
    fsBtn.type = 'button';
    fsBtn.title = 'View full screen';
    fsBtn.setAttribute('aria-label', 'View full screen');
    fsBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
    fsBtn.addEventListener('click', () => {
      fullscreenTitleEl.textContent = activeName;
      renderView(activeName, fullscreenBodyEl);
      const currentQ = filterEl.value.trim().toLowerCase();
      fullscreenSearchEl.value = currentQ;
      runFullscreenSearch();
      openSlidePanel(fullscreenPanel);
      fullscreenSearchEl.focus();
    });
    tabs.appendChild(fsBtn);

    container.append(tabs, body);
    if (activeBtn) activeBtn.classList.add('active');
    views[activeName]();
    tabs.__markHits = (query) => {
      const re = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
      const sources = {
        Response: d.responseBody,
        Stream: d.responseBody,
        Payload: d.requestBody,
        Headers: JSON.stringify([d.requestHeaders, d.responseHeaders]),
      };
      for (const btn of tabs.querySelectorAll('.tab')) {
        const src = sources[btn.textContent];
        btn.classList.toggle('has-hit', !!re && typeof src === 'string' && re.test(src));
      }
    };

    buildReplay(container, d);
  }

  // --------------------------------------------------------------- replay
  const REPLAY_UNREACHABLE = 'Could not reach the page — reload the tab and try again.';

  function replayNote(text, cls) {
    const el = document.createElement('div');
    el.className = cls || 'replay-note';
    el.textContent = text;
    return el;
  }

  function statusPill(status, failed) {
    const wrap = document.createElement('span');
    wrap.className = statusClass({ status, failed });
    const pill = document.createElement('span');
    pill.className = 'status';
    pill.textContent = failed || status === 0 ? 'ERR' : String(status);
    wrap.appendChild(pill);
    return wrap;
  }

  function renderDiff(container, beforeText, afterText) {
    // Diff the pretty-printed form so a single changed field shows as one
    // changed line rather than one enormous one.
    const before = prettyJson(beforeText) || (beforeText == null ? '' : String(beforeText));
    const after = prettyJson(afterText) || (afterText == null ? '' : String(afterText));
    if (before === after) {
      container.appendChild(replayNote('Identical to the original response.', 'note'));
      return;
    }
    const rows = diffLines(before, after);
    if (!rows) {
      container.appendChild(replayNote('Too large to diff.', 'note'));
      return;
    }
    const pre = document.createElement('pre');
    pre.className = 'raw diff';
    for (const r of collapseDiff(rows)) {
      const span = document.createElement('span');
      if (r.type === '@') {
        span.className = 'diff-skip';
        span.textContent = `⋯ ${r.text}\n`;
      } else {
        span.className = r.type === '+' ? 'diff-add' : r.type === '-' ? 'diff-del' : 'diff-same';
        span.textContent = `${r.type} ${r.text}\n`;
      }
      pre.appendChild(span);
    }
    container.appendChild(pre);
  }

  function renderReplayResult(container, res, d, sentHeaders) {
    container.textContent = '';
    if (!res || !res.ok) {
      container.appendChild(replayNote(`⚠ ${(res && res.error) || 'Replay failed'}`, 'replay-error'));
      return;
    }

    const mk = (cls, text) => {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      return s;
    };

    const compare = document.createElement('div');
    compare.className = 'replay-compare';
    compare.append(
      statusPill(d.status, d.failed),
      mk('replay-arrow', '→'),
      statusPill(res.status, false),
      mk('replay-sep', '·'),
      mk('replay-metric', `${fmtDuration(d.duration)} → ${fmtDuration(res.duration)}`),
      mk('replay-sep', '·'),
      mk('replay-metric', `${fmtSize(d.responseSize || 0)} → ${fmtSize(res.responseSize || 0)}`)
    );
    container.appendChild(compare);

    // The executor reports the headers it actually sent, so anything missing
    // was stripped as browser-owned. Saying which beats leaving the user to
    // wonder why their Cookie header had no effect.
    const dropped = Object.keys(sentHeaders || {}).filter((k) => !(k in (res.requestHeaders || {})));
    if (dropped.length) {
      container.appendChild(replayNote(`⚠ Browser-owned headers dropped: ${dropped.join(', ')}`));
    }

    const tabs = document.createElement('div');
    tabs.className = 'tabs';
    const out = document.createElement('div');
    out.className = 'tab-body';
    const views = {
      Diff: () => { out.textContent = ''; renderDiff(out, d.responseBody, res.responseBody); },
      Response: () => renderBody(out, res.responseBody, res.truncated, null, res.responseSize),
      Headers: () => renderHeaders(out, res),
    };
    let active = null;
    for (const name of Object.keys(views)) {
      const btn = document.createElement('button');
      btn.className = 'tab';
      btn.type = 'button';
      btn.textContent = name;
      btn.addEventListener('click', () => {
        if (active) active.classList.remove('active');
        active = btn;
        btn.classList.add('active');
        views[name]();
      });
      tabs.appendChild(btn);
    }
    container.append(tabs, out);
    tabs.firstChild.click();
  }

  const OVERRIDE_SKIP_HEADERS = /^(content-length|content-encoding|transfer-encoding|set-cookie)$/i;

  function buildOverride(d, target) {
    const box = document.createElement('section');
    box.className = 'ovr';

    const head = document.createElement('div');
    head.className = 'ovr-head';
    const title = document.createElement('span');
    title.className = 'ovr-title';
    title.textContent = 'Response override';
    const badge = document.createElement('span');
    badge.className = 'ovr-badge';
    badge.hidden = true;
    head.append(title, badge);

    const desc = document.createElement('p');
    desc.className = 'ovr-desc';
    desc.textContent = 'The page receives this instead of the server response for the method + URL above, and fetch calls never reach the server. Older XHR calls are only overridden for GET; other XHR methods go to the server as normal. Stays on in this tab until removed or the tab closes.';

    const line = document.createElement('div');
    line.className = 'ovr-line';
    const statusLabel = document.createElement('label');
    statusLabel.className = 'ovr-status';
    const statusText = document.createElement('span');
    statusText.textContent = 'Status';
    const statusEl = document.createElement('input');
    statusEl.type = 'number';
    statusEl.min = '200';
    statusEl.max = '599';
    statusEl.inputMode = 'numeric';
    statusLabel.append(statusText, statusEl);
    const sourceEl = document.createElement('span');
    sourceEl.className = 'ovr-source';
    line.append(statusLabel, sourceEl);

    const bodyEl = document.createElement('textarea');
    bodyEl.className = 'replay-field';
    bodyEl.rows = 9;
    bodyEl.spellcheck = false;
    bodyEl.setAttribute('aria-label', 'Override response body');

    const warn = document.createElement('div');
    warn.className = 'replay-warn';
    warn.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'replay-actions';
    const pushBtn = document.createElement('button');
    pushBtn.className = 'replay-send';
    pushBtn.type = 'button';
    pushBtn.textContent = 'Push & reload';
    pushBtn.title = 'Arm this response and reload the page so it shows up';
    const fmtBtn = document.createElement('button');
    fmtBtn.className = 'btn-ghost';
    fmtBtn.type = 'button';
    fmtBtn.textContent = 'Format';
    const resetBtn = document.createElement('button');
    resetBtn.className = 'btn-ghost';
    resetBtn.type = 'button';
    resetBtn.textContent = 'Reset';
    actions.append(pushBtn, fmtBtn, resetBtn);

    const out = document.createElement('div');
    out.className = 'replay-result';

    const active = document.createElement('div');
    active.className = 'ovr-active';
    active.hidden = true;

    let headers = {};
    let sourceStatus = { status: 0, statusText: '' };
    let dirty = false;
    let lastSource = { src: d, label: 'captured response' };

    const validate = () => {
      const t = bodyEl.value.trim();
      let bad = false;
      if (t && (t[0] === '{' || t[0] === '[') && t.length < 200000) {
        try { JSON.parse(t); } catch { bad = true; }
      }
      warn.hidden = !bad;
      warn.textContent = bad ? '⚠ Not valid JSON. The page will get it exactly as typed.' : '';
    };

    bodyEl.addEventListener('input', () => { dirty = true; validate(); });
    statusEl.addEventListener('input', () => { dirty = true; });
    box.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        pushBtn.click();
      }
    });

    const seed = (src, label, force) => {
      if (dirty && !force) return;
      lastSource = { src, label };
      dirty = false;
      headers = {};
      for (const [k, v] of Object.entries(src.responseHeaders || {})) {
        if (!OVERRIDE_SKIP_HEADERS.test(k)) headers[k] = v;
      }
      statusEl.value = String(src.status >= 200 && src.status <= 599 ? src.status : 200);
      sourceStatus = { status: Number(statusEl.value), statusText: src.statusText || '' };
      const body = usableBody(src.responseBody) || '';
      bodyEl.value = prettyJson(body) || body;
      sourceEl.textContent = `from ${label}`;
      sourceEl.classList.toggle('warn', !!src.truncated);
      if (src.truncated) sourceEl.textContent += ' · clipped at capture';
      validate();
    };

    const renderActive = (list) => {
      const items = list || [];
      badge.hidden = !items.length;
      badge.textContent = `${items.length} active`;
      active.hidden = !items.length;
      if (!items.length) { active.replaceChildren(); return; }
      const rows = items.map((o) => {
        const row = document.createElement('div');
        row.className = 'ovr-item';
        const m = document.createElement('span');
        m.className = `method m-${o.method.toLowerCase()}`;
        m.textContent = o.method;
        const u = document.createElement('span');
        u.className = 'ovr-item-url';
        u.textContent = pathOf(o.url);
        u.title = o.url;
        const st = document.createElement('span');
        st.className = 'ovr-item-status';
        st.textContent = String(o.status);
        const rm = document.createElement('button');
        rm.className = 'ovr-item-remove';
        rm.type = 'button';
        rm.textContent = '×';
        rm.title = 'Remove and reload';
        rm.setAttribute('aria-label', `Remove override for ${o.method} ${o.url}`);
        rm.addEventListener('click', () => {
          ask({ op: 'clear', method: o.method, url: o.url }, (res) => {
            if (res.ok) chrome.tabs.reload(currentTabId);
          });
        });
        row.append(m, u, st, rm);
        return row;
      });
      const foot = document.createElement('div');
      foot.className = 'ovr-active-foot';
      const label = document.createElement('span');
      label.textContent = 'Active in this tab';
      const clearBtn = document.createElement('button');
      clearBtn.className = 'btn-ghost danger';
      clearBtn.type = 'button';
      clearBtn.textContent = 'Remove all & reload';
      clearBtn.addEventListener('click', () => {
        ask({ op: 'clear' }, (res) => {
          if (res.ok) chrome.tabs.reload(currentTabId);
        });
      });
      foot.append(label, clearBtn);
      active.replaceChildren(foot, ...rows);
    };

    const ask = (msg, cb) => {
      if (currentTabId == null) return;
      chrome.tabs.sendMessage(currentTabId, { type: 'netlens:override', ...msg }, (res) => {
        if (chrome.runtime.lastError || !res) {
          pushBtn.disabled = false;
          pushBtn.textContent = 'Push & reload';
          out.replaceChildren(replayNote(`⚠ ${REPLAY_UNREACHABLE}`, 'replay-error'));
          return;
        }
        renderActive(res.overrides);
        if (!res.ok) {
          pushBtn.disabled = false;
          pushBtn.textContent = 'Push & reload';
          out.replaceChildren(replayNote(`⚠ ${res.error}`, 'replay-error'));
        } else {
          out.replaceChildren();
        }
        if (cb) cb(res);
      });
    };

    pushBtn.addEventListener('click', () => {
      const t = target();
      if (!t.url || pushBtn.disabled) return;
      pushBtn.disabled = true;
      pushBtn.textContent = 'Reloading…';
      ask({
        op: 'set',
        override: {
          method: t.method,
          url: t.url,
          status: Number(statusEl.value) || 200,
          statusText: Number(statusEl.value) === sourceStatus.status ? sourceStatus.statusText : '',
          headers,
          body: bodyEl.value,
        },
      }, (res) => {
        if (res.ok) chrome.tabs.reload(currentTabId);
      });
    });
    fmtBtn.addEventListener('click', () => {
      const pretty = prettyJson(bodyEl.value);
      if (pretty) bodyEl.value = pretty;
      validate();
    });
    resetBtn.addEventListener('click', () => seed(lastSource.src, lastSource.label, true));

    box.append(head, desc, line, bodyEl, warn, actions, out, active);
    seed(d, 'captured response', true);
    return {
      el: box,
      seed,
      refresh: () => ask({ op: 'list' }),
    };
  }

  function buildReplay(container, d) {
    const wrap = document.createElement('details');
    wrap.className = 'replay';
    const sum = document.createElement('summary');
    sum.textContent = 'Replay';
    wrap.appendChild(sum);

    const inner = document.createElement('div');
    inner.className = 'replay-inner';
    wrap.appendChild(inner);

    const line = document.createElement('div');
    line.className = 'replay-line';
    // A picker, not a text field: switching GET to POST is a real thing to
    // want, typing a method by hand only ever produces typos that fetch will
    // dutifully put on the wire.
    const methodEl = document.createElement('select');
    methodEl.className = 'replay-method';
    methodEl.setAttribute('aria-label', 'Method');
    const captured = String(d.method || 'GET').toUpperCase();
    const methodOptions = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
    if (!methodOptions.includes(captured)) methodOptions.unshift(captured);
    for (const m of methodOptions) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      methodEl.appendChild(opt);
    }
    const urlEl = document.createElement('input');
    urlEl.className = 'replay-url';
    urlEl.spellcheck = false;
    urlEl.setAttribute('aria-label', 'URL');
    line.append(methodEl, urlEl);

    const headersEl = document.createElement('textarea');
    headersEl.className = 'replay-field';
    headersEl.rows = 5;
    headersEl.spellcheck = false;
    headersEl.setAttribute('aria-label', 'Request headers');

    const bodyEl = document.createElement('textarea');
    bodyEl.className = 'replay-field';
    bodyEl.rows = 9;
    bodyEl.spellcheck = false;
    bodyEl.setAttribute('aria-label', 'Request body');

    const warn = document.createElement('div');
    warn.className = 'replay-warn';
    warn.hidden = true;

    const out = document.createElement('div');
    out.className = 'replay-result';

    const originalBody = usableBody(d.requestBody) || '';

    const validate = () => {
      const t = bodyEl.value.trim();
      // Only JSON-looking bodies are checked; form-encoded and plain text are
      // valid as typed and must not be flagged.
      const looksJson = t && (t[0] === '{' || t[0] === '[');
      let bad = false;
      if (looksJson && t.length < 200000) {
        try { JSON.parse(t); } catch { bad = true; }
      }
      warn.hidden = !bad;
      warn.textContent = bad ? '⚠ Not valid JSON — it will be sent exactly as typed.' : '';
    };

    const reset = () => {
      methodEl.value = captured;
      urlEl.value = d.url || '';
      headersEl.value = formatHeaderLines(d.requestHeaders);
      bodyEl.value = prettyJson(originalBody) || originalBody;
      validate();
    };

    const tabs = document.createElement('div');
    tabs.className = 'tabs replay-tabs';
    const panes = { Headers: headersEl, Body: bodyEl };
    let activeTab = null;
    for (const name of Object.keys(panes)) {
      const btn = document.createElement('button');
      btn.className = 'tab';
      btn.type = 'button';
      btn.textContent = name;
      btn.addEventListener('click', () => {
        if (activeTab) activeTab.classList.remove('active');
        activeTab = btn;
        btn.classList.add('active');
        for (const k of Object.keys(panes)) panes[k].hidden = k !== name;
      });
      tabs.appendChild(btn);
    }

    const currentRequest = () => ({
      method: methodEl.value || 'GET',
      url: urlEl.value.trim(),
      requestHeaders: parseHeaderLines(headersEl.value),
      requestBody: bodyEl.value,
    });

    const actions = document.createElement('div');
    actions.className = 'replay-actions';

    const sendBtn = document.createElement('button');
    sendBtn.className = 'replay-send';
    sendBtn.type = 'button';
    sendBtn.textContent = 'Send';

    const send = () => {
      if (currentTabId == null || sendBtn.disabled) return;
      const req = currentRequest();
      const payload = {
        method: req.method,
        url: req.url,
        headers: req.requestHeaders,
        body: bodyEl.value,
        credentials: d.credentials || undefined,
        mode: d.mode || undefined,
        redirect: d.redirect || undefined,
      };
      sendBtn.disabled = true;
      sendBtn.textContent = 'Sending…';
      out.textContent = '';
      chrome.tabs.sendMessage(currentTabId, { type: 'netlens:replay', req: payload }, (res) => {
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send';
        if (chrome.runtime.lastError || !res) {
          renderReplayResult(out, { ok: false, error: REPLAY_UNREACHABLE }, d, payload.headers);
          return;
        }
        renderReplayResult(out, res, d, payload.headers);
        if (res.ok) override.seed(res, 'replay response');
      });
    };
    sendBtn.addEventListener('click', send);

    const fmtBtn = document.createElement('button');
    fmtBtn.className = 'btn-ghost';
    fmtBtn.type = 'button';
    fmtBtn.textContent = 'Format';
    fmtBtn.addEventListener('click', () => {
      const pretty = prettyJson(bodyEl.value);
      if (pretty) bodyEl.value = pretty;
      validate();
    });

    const resetBtn = document.createElement('button');
    resetBtn.className = 'btn-ghost';
    resetBtn.type = 'button';
    resetBtn.textContent = 'Reset';
    resetBtn.addEventListener('click', reset);

    const hint = document.createElement('span');
    hint.className = 'replay-hint';
    hint.textContent = '⌘/Ctrl+Enter';

    actions.append(sendBtn, fmtBtn, resetBtn);
    // The fields can change after this button exists, so the cURL text has to
    // be computed at click time — addCopyButton's `text` accepts a function
    // for exactly this.
    addCopyButton(actions, () => buildCurl(currentRequest()), 'Copy cURL');
    actions.appendChild(hint);

    bodyEl.addEventListener('input', validate);
    wrap.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        send();
      }
    });

    inner.append(line, tabs, headersEl, bodyEl, warn);
    // A body we never fully captured must not be resent as if it were the
    // real one, so say what is missing instead of silently differing.
    if (d.requestBody && !originalBody) {
      inner.appendChild(replayNote(`⚠ Original body was ${d.requestBody} — not replayable, type a replacement.`));
    }
    if (d.requestBodyTruncated) {
      inner.appendChild(replayNote('⚠ Captured body hit the capture limit and is clipped — sending it will not match the original.'));
    }
    const override = buildOverride(d, () => ({ method: methodEl.value || 'GET', url: urlEl.value.trim() }));
    inner.append(actions, out, override.el);
    wrap.addEventListener('toggle', () => { if (wrap.open) override.refresh(); });
    container.appendChild(wrap);

    reset();
    (bodyEl.value ? tabs.children[1] : tabs.children[0]).click();
  }

  // -------------------------------------------------------- text highlighting
  const MAX_MARKS = 500;

  function clearHighlights(containerEl) {
    if (!containerEl) return;
    const parents = new Set();
    for (const mark of containerEl.querySelectorAll('mark.hl')) {
      const parent = mark.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        parents.add(parent);
      }
    }
    for (const parent of parents) parent.normalize();
  }

  function highlightMatches(containerEl, queryStr) {
    const createdMarks = [];
    createdMarks.total = 0;
    if (!containerEl) return createdMarks;
    clearHighlights(containerEl);
    if (!queryStr) return createdMarks;
    const q = queryStr.toLowerCase();

    const walker = document.createTreeWalker(containerEl, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 1) {
          return n.hidden || n.matches('.copy-btn, .tab, .match-nav, mark') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) {
      const lower = node.nodeValue.toLowerCase();
      let i = lower.indexOf(q);
      if (i === -1) continue;
      if (createdMarks.total < MAX_MARKS) textNodes.push(node);
      while (i !== -1) { createdMarks.total++; i = lower.indexOf(q, i + q.length); }
    }

    for (const textNode of textNodes) {
      const text = textNode.nodeValue;
      const lower = text.toLowerCase();
      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      let idx = lower.indexOf(q);

      while (idx !== -1 && createdMarks.length < MAX_MARKS) {
        if (idx > lastIdx) {
          frag.appendChild(document.createTextNode(text.slice(lastIdx, idx)));
        }
        const mark = document.createElement('mark');
        mark.className = 'hl';
        mark.textContent = text.slice(idx, idx + q.length);
        frag.appendChild(mark);
        createdMarks.push(mark);
        lastIdx = idx + q.length;
        idx = lower.indexOf(q, lastIdx);
      }
      if (lastIdx < text.length) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx)));
      }
      if (textNode.parentNode) {
        textNode.parentNode.replaceChild(frag, textNode);
      }
    }

    for (const mark of createdMarks) {
      let p = mark.parentElement;
      while (p && p !== containerEl) {
        if (p.tagName === 'DETAILS') {
          p.open = true;
        }
        p = p.parentElement;
      }
    }

    return createdMarks;
  }

  function renderMatchNav(host, marks, query, scroll) {
    let nav = host.querySelector(':scope > .match-nav');
    if (!query) { nav?.remove(); return; }
    if (!nav) {
      nav = document.createElement('span');
      nav.className = 'match-nav';
      nav.innerHTML = '<span class="match-count"></span><button type="button" class="mini-btn" aria-label="Previous match">‹</button><button type="button" class="mini-btn" aria-label="Next match">›</button>';
      const [, prev, next] = nav.children;
      prev.addEventListener('click', (e) => { e.stopPropagation(); nav.__step(-1); });
      next.addEventListener('click', (e) => { e.stopPropagation(); nav.__step(1); });
      host.insertBefore(nav, host.querySelector(':scope > .fullscreen-btn'));
    }
    let cur = -1;
    const countEl = nav.firstChild;
    const more = marks.total > marks.length ? '+' : '';
    nav.classList.toggle('none', !marks.length);
    nav.__step = (dir) => {
      if (!marks.length) return;
      marks[cur]?.classList.remove('cur');
      cur = (cur + dir + marks.length) % marks.length;
      const m = marks[cur];
      m.classList.add('cur');
      countEl.textContent = `${cur + 1}/${marks.length}${more}`;
      try { m.scrollIntoView({ block: 'center' }); } catch {}
    };
    countEl.textContent = marks.length ? `${marks.length}${more} match${marks.length === 1 && !more ? '' : 'es'}` : 'no match here';
    if (scroll) nav.__step(1);
  }

  function expandJsonMatches(root, q) {
    if (!root || !q) return;
    const lazy = (el) => el.__value !== undefined && !el.closest('[hidden]');
    const queue = [...root.querySelectorAll('details')].filter(lazy);
    let opened = 0;
    while (queue.length && opened < MAX_MARKS) {
      const det = queue.shift();
      if (det.__value === undefined) continue;
      let text;
      try { text = JSON.stringify(det.__value); } catch { continue; }
      if (!text || !text.toLowerCase().includes(q)) continue;
      det.__expand();
      opened++;
      for (const child of det.querySelectorAll(':scope > details')) if (lazy(child)) queue.push(child);
    }
  }

  function searchDetail(detail, q, scroll = false) {
    if (!detail) return;
    detail.__q = q;
    expandJsonMatches(detail, q);
    const tabs = detail.querySelector('.tabs');
    tabs?.__markHits?.(q);
    renderMatchNav(tabs || detail.querySelector('.row-detail-inner') || detail, highlightMatches(detail, q), q, scroll);
  }

  function runFullscreenSearch() {
    const q = fullscreenSearchEl.value.trim().toLowerCase();
    expandJsonMatches(fullscreenBodyEl, q);
    renderMatchNav(fullscreenSearchEl.parentElement, highlightMatches(fullscreenBodyEl, q), q, true);
  }

  function refreshSearchIn(el) {
    const detail = el.closest('.row-detail');
    if (detail) searchDetail(detail, filterEl.value.trim().toLowerCase());
    else if (fullscreenBodyEl.contains(el)) runFullscreenSearch();
  }

  // ------------------------------------------------------------ filtering
  const levelButtons = new Map();
  for (const [level, label] of Object.entries({ all: 'All', error: 'Error', warn: 'Warn', info: 'Info', log: 'Log', debug: 'Debug' })) {
    const button = document.createElement('button');
    button.className = 'log-filter log-level-' + level;
    button.dataset.level = level;
    const count = document.createElement('span');
    button.append(label, count);
    button.addEventListener('click', () => {
      if (level === 'all') selectedLevels.clear();
      else if (!selectedLevels.delete(level)) selectedLevels.add(level);
      if (selectedLevels.size === levelButtons.size - 1) selectedLevels.clear();
      applyFilter();
      saveFilterFlags();
    });
    logLevels.appendChild(button);
    levelButtons.set(level, { button, count });
  }

  const copyVisible = addCopyButton(logToolbar, () => {
    // Use display order, including each occurrence behind a count badge.
    return Array.from(listEl.querySelectorAll('.log-row'))
      .filter((row) => row.style.display !== 'none')
      .map((row) => formatLog(row.logData)).join('\n\n');
  }, 'Copy all visible logs, including repeats', COPY_LOG_LIST_ICON);
  const defaultPlaceholder = filterEl.placeholder;
  const defaultEmptyHint = emptyEl.querySelector('.empty-hint').textContent;
  const defaultFilterHint = filterEmptyEl.querySelector('.empty-hint').textContent;

  function applyFilter() {
    const qRaw = filterEl.value.trim();
    const q = qRaw.toLowerCase();
    const test = qRaw ? buildUrlTest(qRaw) : null;
    const consoleOnly = currentScope === 'console';
    logToolbar.hidden = !consoleOnly;
    const counts = { all: 0, error: 0, warn: 0, info: 0, log: 0, debug: 0 };
    let logTotal = 0;
    let visibleCount = 0;
    for (const { data, el } of entries) {
      const isEntryLog = data.kind === 'log';
      let hit = '';
      let matchesText = !test || test(el.dataset.hay);
      if (!matchesText) {
        const hays = bodyHay(data);
        hit = Object.keys(hays).find(k => test(hays[k])) || '';
        matchesText = !!hit;
      }
      const statusEl = el.querySelector('.row-head > .status');
      if (statusEl) {
        if (hit && hit !== 'log') statusEl.dataset.hit = `in ${hit}`;
        else delete statusEl.dataset.hit;
      }

      if (isEntryLog) {
        logTotal++;
        if (matchesText) {
          counts.all++;
          counts[data.level]++;
        }
      }
      const matches = matchesText && matchesScope(data, currentScope, selectedLevels);

      el.style.display = matches ? '' : 'none';
      if (matches) visibleCount++;

      const pathBdo = el.querySelector('.path bdo');
      if (pathBdo) {
        // Highlighting is literal-substring only; a /regex/ query still
        // filters correctly above, it just won't paint match spans.
        highlightMatches(pathBdo, matches ? q : '');
      }

      if (el.classList.contains('open')) {
        const detail = el.querySelector('.row-detail');
        const dq = matches ? q : '';
        if (detail && detail.__q !== dq) searchDetail(detail, dq, true);
      }
    }
    for (const session of sessions) {
      if (session.containerEl) {
        const hasVisible = session.entries.some(entry => entry.el.style.display !== 'none');
        session.containerEl.style.display = hasVisible ? '' : 'none';
      }
    }

    // The badge otherwise keeps reading the unfiltered total, so filtering
    // 200 rows down to zero looked identical to the capture having died.
    if (consoleOnly) {
      for (const [level, { button, count }] of levelButtons) {
        const active = level === 'all' ? !selectedLevels.size : selectedLevels.has(level);
        button.setAttribute('aria-pressed', String(active));
        count.textContent = counts[level];
      }
      copyVisible.disabled = !visibleCount;
    }
    const total = consoleOnly ? logTotal : entries.length;
    const noun = (consoleOnly ? 'log' : logTotal ? 'entry' : 'request');
    const label = total === 1 ? noun : noun === 'entry' ? 'entries' : noun + 's';
    countEl.textContent = (visibleCount === total ? '' : visibleCount + ' of ') + total + ' ' + label;
    filterEmptyEl.classList.toggle('visible', entries.length > 0 && visibleCount === 0);
  }

  let filterDebounce = null;
  function scheduleFilter() {
    clearTimeout(filterDebounce);
    if (currentScope === 'console') copyVisible.disabled = true;
    filterDebounce = setTimeout(applyFilter, FILTER_DEBOUNCE_MS);
  }

  filterEl.addEventListener('input', scheduleFilter);
  filterEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const nav = listEl.querySelector('.row.open .match-nav');
    if (nav) { e.preventDefault(); nav.__step(e.shiftKey ? -1 : 1); }
  });

  function setScope(scope) {
    currentScope = scope;
    for (const btn of scopeBtns) {
      btn.classList.toggle('active', btn.dataset.scope === scope);
    }
    filterEl.placeholder = scope === 'console' ? 'Search logs…' : defaultPlaceholder;
    emptyEl.querySelector('.empty-title').textContent = scope === 'console' ? 'No logs captured yet' : 'No requests captured yet';
    filterEmptyEl.querySelector('.empty-title').textContent = scope === 'console' ? 'No logs match this filter' : 'No requests match this filter';
    emptyEl.querySelector('.empty-hint').textContent = scope === 'console'
      ? 'Reload the page to capture startup logs. Check Settings → Capture if you only see warnings and errors.'
      : defaultEmptyHint;
    filterEmptyEl.querySelector('.empty-hint').textContent = scope === 'console'
      ? 'Clear the search and select All in the level filters.'
      : defaultFilterHint;
    applyFilter();
    saveFilterFlags();
  }

  for (const btn of scopeBtns) {
    btn.addEventListener('click', () => setScope(btn.dataset.scope));
  }

  // The query itself stays session-only — reusing yesterday's URL substring
  // on a different site would just hide everything.
  function saveFilterFlags() {
    chrome.storage.local.set({
      netlensFilterFlags: {
        scope: currentScope,
        logLevels: [...selectedLevels],
      },
    });
  }
  try {
    chrome.storage.local.get(['netlensFilterFlags'], (res) => {
      const flags = res && res.netlensFilterFlags;
      if (!flags) return;
      const levels = Array.isArray(flags.logLevels) ? flags.logLevels : [flags.logLevel];
      for (const level of levels) {
        if (level !== 'all' && levelButtons.has(level)) selectedLevels.add(level);
      }
      if (flags.scope && ['all', 'api', 'console'].includes(flags.scope)) {
        setScope(flags.scope);
      }
    });
  } catch {}

  // ------------------------------------------------------------- ingest
  // Rows sit in send order, but responses land in any order and the page
  // usually renders whichever arrived last. Dim older calls to the same
  // endpoint, and flag one that finished after a newer call, since the page
  // may now be showing that stale response. Ids restart per page load, so
  // this is only valid within one session.
  function markRepeats(entry) {
    const d = entry.data;
    if (d.kind !== 'fetch' && d.kind !== 'xhr') return;
    let key;
    try {
      const u = new URL(d.url);
      key = `${d.method} ${u.origin}${u.pathname}`;
    } catch {
      key = `${d.method} ${d.url}`;
    }
    let ep = endpoints.get(key);
    if (!ep) endpoints.set(key, (ep = { latest: entry, doneId: 0 }));
    if (d.id > ep.latest.data.id) {
      ep.latest.el.classList.add('superseded');
      ep.latest = entry;
    } else if (ep.latest !== entry) {
      entry.el.classList.add('superseded');
    }
    if (d.pending) return;
    if (d.id < ep.doneId) {
      entry.el.classList.add('stale');
      entry.el.querySelector('.row-head').title = 'Finished after a newer call to this endpoint, so the page may be showing this older response';
    }
    ep.doneId = Math.max(ep.doneId, d.id);
  }

  function addEntries(batch) {
    if (!batch || !batch.length) return;
    const pinned = isPinnedToBottom();
    const frag = document.createDocumentFragment();

    if (sessions.length === 0) {
      startNewSession(currentTabUrl);
    }
    const currentSession = sessions[sessions.length - 1];

    for (const d of batch) {
      if (d.kind === 'streamchunk') {
        applyStreamChunk(d);
        continue;
      }
      const key = `${d.id}:${d.startedAt}`;
      const placeholder = pendingRows.get(key);
      if (placeholder) {
        if (d.pending && (!d.streaming || placeholder.data.streaming)) continue;
        if (!d.pending) pendingRows.delete(key);
        dirtyStreams.delete(placeholder);
        const wasOpen = placeholder.el.classList.contains('open');
        const el = buildRow(d);
        placeholder.el.replaceWith(el);
        placeholder.el = el;
        placeholder.data = d;
        markRepeats(placeholder);
        if (wasOpen) el.querySelector('.row-head').click();
        continue;
      }
      const el = buildRow(d);
      // Socket lifecycle events and frames fold into a connection row that
      // already exists, so there is nothing new to place in the list.
      if (!el) continue;
      const entry = { data: d, el };
      markRepeats(entry);
      if (d.pending) pendingRows.set(key, entry);
      entries.push(entry);
      currentSession.entries.push(entry);
      frag.appendChild(el);
    }
    currentSession.containerEl.appendChild(frag);

    if (currentSession.pending) {
      currentSession.pending.push(...batch.filter((d) => !d.pending && d.kind !== 'streamchunk'));
      scheduleDbFlush();
    }

    while (entries.length > MAX_ROWS) {
      // A connection row is where every later frame gets appended, so evicting
      // it on request churn orphans a live socket into a detached node and the
      // frames silently stop appearing. Sockets are few and long-lived, so
      // evict the oldest entry that isn't one.
      let i = 0;
      while (i < entries.length && entries[i].data && entries[i].data.kind === 'ws') i++;
      if (i >= entries.length) break;
      const [removed] = entries.splice(i, 1);
      removed.el.remove();
      if (removed.data) pendingRows.delete(`${removed.data.id}:${removed.data.startedAt}`);
      for (const s of sessions) {
        const idx = s.entries.indexOf(removed);
        if (idx !== -1) {
          s.entries.splice(idx, 1);
          break;
        }
      }
    }

    updateCount();
    pulse();
    scheduleDiagUpdate();
    if (pinned) {
      const lastEntry = currentSession.entries.findLast(({ el }) => !el.hidden && el.style.display !== 'none');
      if (lastEntry) lastEntry.el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
    if (currentRevealContext && revealPanel && !revealPanel.hidden) {
      renderRevealResult(currentRevealContext, true);
    }
  }

  // One IndexedDB transaction per 100ms flush means constant disk writes of
  // full response bodies on a busy page. Batching them costs at most one
  // second of unsaved captures, and the page-hide flush covers the common way
  // of losing them.
  const DB_FLUSH_MS = 1000;
  let dbFlushTimer = null;

  function flushDbWrites() {
    if (dbFlushTimer) { clearTimeout(dbFlushTimer); dbFlushTimer = null; }
    for (const s of sessions) {
      if (s.dbId == null || !s.pending || !s.pending.length) continue;
      dbAddEntries(s.dbId, s.pending.splice(0)).catch(() => {});
    }
  }

  function scheduleDbFlush() {
    if (dbFlushTimer) return;
    dbFlushTimer = setTimeout(flushDbWrites, DB_FLUSH_MS);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushDbWrites();
  });
  window.addEventListener('pagehide', flushDbWrites);

  function clearAll(alsoBuffer) {
    entries = [];
    sessions = [];
    restoredIds.clear();
    socketRows.clear();
    pendingRows.clear();
    endpoints.clear();
    if (diagBadge) diagBadge.hidden = true;
    listEl.textContent = '';
    updateCount();
    if (alsoBuffer && currentTabId != null) {
      chrome.tabs.sendMessage(currentTabId, { type: 'netlens:clear' }, () => {
        void chrome.runtime.lastError;
      });
    }
  }

  function requestDump(tabId) {
    chrome.tabs.sendMessage(tabId, { type: 'netlens:dump' }, (res) => {
      if (chrome.runtime.lastError || !res) return; // no content script here (chrome:// etc.)
      clearAll(false);
      addEntries(res.buffer);
    });
  }

  // A same-tab reload never calls requestDump — only trackTab does, on tab
  // switch — so the panel relies entirely on live 'netlens:batch' messages
  // for a page it's already watching. Chrome's messaging channel can drop or
  // race those in the first moments after document_start, and until now
  // nothing ever re-synced: the only fix was closing and reopening the panel,
  // which forces trackTab to run again. Pulling the content script's ring
  // buffer and merging in whatever this session is missing, by id, closes
  // that gap without the destructive clearAll a full requestDump would do —
  // wiping mid-reload would also throw away the session bookkeeping
  // startNewSession just set up.
  function resyncCurrentSession(tabId) {
    if (tabId !== currentTabId) return;
    chrome.tabs.sendMessage(tabId, { type: 'netlens:dump' }, (res) => {
      if (chrome.runtime.lastError || !res || !Array.isArray(res.buffer)) return;
      const currentSession = sessions[sessions.length - 1];
      if (!currentSession) return;
      // A placeholder's id must not count as known, or the finished entry
      // sitting in the buffer would never replace it.
      const known = new Set(currentSession.entries.filter((e) => e.data && !e.data.pending).map((e) => e.data.id));
      const missing = res.buffer.filter((d) => !known.has(d.id));
      if (missing.length) addEntries(missing);
    });
  }

  // -------------------------------------------------------- tab tracking
  function trackTab(tabId) {
    if (tabId == null || tabId === currentTabId) return;
    currentTabId = tabId;
    currentRevealContext = null;
    clearAll(false);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) return;
      currentTabUrl = tab.url;
      requestDump(tabId);
    });
  }

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs && tabs[0]) {
      panelWindowId = tabs[0].windowId;
      currentTabUrl = tabs[0].url;
      trackTab(tabs[0].id);
    }
  });

  function isOwnWindow(tab) {
    return panelWindowId == null || tab.windowId === panelWindowId;
  }

  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    if (isOwnWindow({ windowId })) trackTab(tabId);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (tabId !== currentTabId) return;
    if (changeInfo.status === 'loading') {
      currentTabUrl = tab.url;
      startNewSession(tab.url);
      // Early page captures are the ones most likely to race the messaging
      // channel right after a fresh document_start; a slow page can still
      // take seconds to reach 'complete', so don't wait for it to catch these.
      setTimeout(() => resyncCurrentSession(tabId), 1500);
    } else if (changeInfo.status === 'complete') {
      resyncCurrentSession(tabId);
    }
  });

  // ---------------------------------------------------------- live batches
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !sender.tab || sender.tab.id !== currentTabId) return;
    if (msg.type === 'netlens:batch') {
      // Without a reply the content script sees "port closed" as lastError,
      // decides the panel is gone and drops every batch for the next 2s.
      sendResponse(true);
      if (paused) return;
      addEntries(msg.batch);
    } else if (msg.type === 'netlens:locate' && msg.id != null) {
      sendResponse(true);
      jumpToEntryId(msg.id);
    }
  });

  // -------------------------------------------------------------- controls
  const PAUSE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="10"/><line x1="10" y1="9" x2="10" y2="15"/><line x1="14" y1="9" x2="14" y2="15"/></svg>';
  const PLAY_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="10"/><path d="M10 8.5v7l5.5-3.5z"/></svg>';
  pauseBtn.addEventListener('click', () => {
    paused = !paused;
    pauseBtn.classList.toggle('active', paused);
    pauseBtn.innerHTML = paused ? PLAY_ICON : PAUSE_ICON;
    pauseBtn.title = paused ? 'Resume capture' : 'Pause capture';
    pulseEl.classList.toggle('paused', paused);
  });

  clearBtn.addEventListener('click', () => clearAll(true));

  // ------------------------------------------------------------ page styles
  const paletteBtn = document.getElementById('paletteBtn');
  const palettePanel = document.getElementById('palettePanel');
  const palettePanelClose = document.getElementById('palettePanelClose');
  const paletteRefreshBtn = document.getElementById('paletteRefreshBtn');
  const paletteEyedropperBtn = document.getElementById('paletteEyedropperBtn');
  const paletteEyedropperResult = document.getElementById('paletteEyedropperResult');
  const paletteBodyEl = document.getElementById('paletteBody');

  function paletteNote(text) {
    paletteBodyEl.textContent = '';
    const note = document.createElement('div');
    note.className = 'note storage-empty';
    note.textContent = text;
    paletteBodyEl.appendChild(note);
  }

  function buildColorGrid(colors) {
    const grid = document.createElement('div');
    grid.className = 'swatch-grid';
    for (const { value, count, roles } of colors) {
      const chip = document.createElement('button');
      chip.className = 'swatch-chip';
      chip.type = 'button';
      const hex = rgbToHex(value);
      chip.title = `${value} · ${count} use${count === 1 ? '' : 's'} · ${roles.join(', ')}`;
      const box = document.createElement('span');
      box.className = 'swatch-box';
      box.style.background = value;
      const label = document.createElement('span');
      label.className = 'swatch-label';
      label.textContent = hex || value;
      chip.append(box, label);
      chip.addEventListener('click', () => {
        navigator.clipboard.writeText(hex || value).then(() => {
          chip.classList.add('copied');
          setTimeout(() => chip.classList.remove('copied'), 900);
        }).catch(() => {});
      });
      grid.appendChild(chip);
    }
    return grid;
  }

  function buildFontList(fonts) {
    const list = document.createElement('div');
    list.className = 'font-list';
    for (const { family, count, sizes, weights } of fonts) {
      const row = document.createElement('div');
      row.className = 'font-row';
      const name = document.createElement('div');
      name.className = 'font-name';
      // Preview the family in its own face, so a stack that never actually
      // loaded is visible as such instead of reading like a success.
      name.style.fontFamily = family;
      name.textContent = family;
      const meta = document.createElement('div');
      meta.className = 'font-meta';
      meta.textContent = `${count} element${count === 1 ? '' : 's'} · ${sizes.join(', ')} · ${weights.join(', ')}`;
      row.append(name, meta);
      list.appendChild(row);
    }
    return list;
  }

  function loadPageStyles() {
    if (currentTabId == null) { paletteNote('No active tab.'); return; }
    paletteNote('Scanning…');
    chrome.tabs.sendMessage(currentTabId, { type: 'netlens:pagestyles' }, (res) => {
      void chrome.runtime.lastError;
      if (!res) { paletteNote('Could not scan this page. Reload it and try again.'); return; }

      paletteBodyEl.textContent = '';
      if (res.truncated) {
        const note = document.createElement('div');
        note.className = 'trunc-note';
        note.textContent = `⚠ Stopped after the first ${res.scanned.toLocaleString()} elements.`;
        paletteBodyEl.appendChild(note);
      }

      const colorWrap = document.createElement('div');
      colorWrap.style.position = 'relative';
      if (res.colors.length) {
        addCopyButton(colorWrap, res.colors.map((c) => rgbToHex(c.value) || c.value).join('\n'), 'Copy all');
        colorWrap.appendChild(buildColorGrid(res.colors));
      }
      // Collapsed by default — the eyedropper above covers the common case,
      // this list is a fallback for when you want every colour in one place.
      paletteBodyEl.appendChild(buildInspectSection(`Colours (${res.colors.length})`, false, colorWrap));

      const fontWrap = document.createElement('div');
      fontWrap.style.position = 'relative';
      if (res.fonts.length) {
        addCopyButton(fontWrap, res.fonts.map((f) => f.family).join('\n'), 'Copy all');
        fontWrap.appendChild(buildFontList(res.fonts));
      }
      paletteBodyEl.appendChild(buildInspectSection(`Fonts (${res.fonts.length})`, true, fontWrap));
    });
  }

  if (paletteBtn && palettePanel) {
    const openPalettePanel = () => { openSlidePanel(palettePanel); loadPageStyles(); };
    const closePalettePanel = () => closeSlidePanel(palettePanel);
    slidePanels.push({ el: palettePanel, close: closePalettePanel });

    paletteBtn.addEventListener('click', () => {
      if (palettePanel.hidden) openPalettePanel(); else closePalettePanel();
    });
    palettePanelClose.addEventListener('click', closePalettePanel);
    paletteRefreshBtn.addEventListener('click', loadPageStyles);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !palettePanel.hidden) closePalettePanel();
    });
  }

  if (paletteEyedropperBtn) {
    paletteEyedropperBtn.addEventListener('click', async () => {
      if (typeof EyeDropper === 'undefined') {
        paletteEyedropperResult.hidden = false;
        paletteEyedropperResult.textContent = "This browser doesn't support the eyedropper API.";
        return;
      }
      try {
        // Screen-wide, not page-scoped — the side panel window itself is a
        // valid (if unlikely) target, same as it would be in DevTools.
        const { sRGBHex } = await new EyeDropper().open();
        paletteEyedropperResult.hidden = false;
        paletteEyedropperResult.textContent = '';
        const box = document.createElement('span');
        box.className = 'swatch-box';
        box.style.background = sRGBHex;
        const label = document.createElement('span');
        label.textContent = sRGBHex;
        paletteEyedropperResult.append(box, label);
        addCopyButton(paletteEyedropperResult, sRGBHex, 'Copy');
      } catch {
        // User pressed Escape to cancel — not an error worth surfacing.
      }
    });
  }

  function openSlidePanel(panel) {
    for (const p of slidePanels) {
      if (p.el !== panel && !p.el.hidden) p.close();
    }
    panel.hidden = false;
    requestAnimationFrame(() => panel.classList.add('panel-open'));
  }
  function closeSlidePanel(panel) {
    panel.classList.remove('panel-open');
    const ms = parseFloat(getComputedStyle(panel).transitionDuration) * 1000 || 180;
    setTimeout(() => { panel.hidden = true; }, ms);
  }

  const fullscreenPanel = document.getElementById('fullscreenPanel');
  const fullscreenPanelClose = document.getElementById('fullscreenPanelClose');
  const fullscreenTitleEl = document.getElementById('fullscreenTitle');
  const fullscreenBodyEl = document.getElementById('fullscreenBody');
  const fullscreenSearchEl = document.getElementById('fullscreenSearch');
  if (fullscreenPanel && fullscreenPanelClose) {
    const closeFullscreen = () => closeSlidePanel(fullscreenPanel);
    fullscreenPanelClose.addEventListener('click', closeFullscreen);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !fullscreenPanel.hidden) closeFullscreen();
    });
  }
  if (fullscreenSearchEl) {
    let fsDebounce = null;
    fullscreenSearchEl.addEventListener('input', () => {
      clearTimeout(fsDebounce);
      fsDebounce = setTimeout(runFullscreenSearch, FILTER_DEBOUNCE_MS);
    });
    fullscreenSearchEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      fullscreenSearchEl.parentElement.querySelector(':scope > .match-nav')?.__step(e.shiftKey ? -1 : 1);
    });
  }

  // ----------------------------------------------------------- diagnostics
  const diagBtn = document.getElementById('diagBtn');
  const diagBadge = document.getElementById('diagBadge');
  const diagPanel = document.getElementById('diagPanel');
  const diagPanelClose = document.getElementById('diagPanelClose');
  const diagBody = document.getElementById('diagBody');

  function jumpToEntry(d, jsonPath = null) {
    // Diagnostics passes the live object by reference; a jump requested from
    // the page's own toast only has the id that crossed the message boundary.
    const entry = entries.find((e) => e.data === d || (e.data && d && e.data.id === d.id));
    if (!entry) return false;
    // Scrolling to a row the filter hides is a silent no-op.
    if (entry.el.style.display === 'none') {
      filterEl.value = '';
      setScope('all');
    }
    if (entry.el.hidden && entry.el.logLeader) entry.el.logLeader.repeatButton.click();
    // Slide panels sit above the list and would cover the row being shown.
    let closing = false;
    for (const p of slidePanels) {
      if (!p.el.hidden) { p.close(); closing = true; }
    }
    if (jsonPath) revealTargets.set(entry.data, jsonPath);
    if (!entry.el.classList.contains('open')) {
      const head = entry.el.querySelector('.row-head');
      if (head) head.click();
    }
    if (jsonPath) {
      const responseTab = Array.from(entry.el.querySelectorAll('.tabs .tab')).find((b) => b.textContent === 'Response');
      if (responseTab) responseTab.click();
    }
    setTimeout(() => {
      const match = entry.el.querySelector('.j-match');
      (match || entry.el).scrollIntoView({ block: 'center', behavior: 'smooth' });
      entry.el.classList.add('jump-flash');
      setTimeout(() => entry.el.classList.remove('jump-flash'), 900);
      if (match) {
        match.classList.add('j-match-flash');
        setTimeout(() => match.classList.remove('j-match-flash'), 1500);
      }
    }, closing ? 200 : 0);
    return true;
  }

  // The toast that asked for this can fire the instant the panel finishes
  // opening, before requestDump's round trip has populated entries. A couple
  // of retries covers that without polling indefinitely for a ghost id.
  function jumpToEntryId(id, attemptsLeft = 5) {
    if (jumpToEntry({ id })) return;
    if (attemptsLeft <= 0) return;
    setTimeout(() => jumpToEntryId(id, attemptsLeft - 1), 300);
  }

  function diagFindingRow(d, extra) {
    const row = document.createElement('button');
    row.className = 'diag-row';
    row.type = 'button';

    const isLogEntry = isLog(d);
    const tag = document.createElement('span');
    tag.className = isLogEntry ? `method log-level-${d.level}` : `method m-${(d.method || '').toLowerCase()}`;
    tag.textContent = isLogEntry ? (LOG_LEVEL_LABELS[d.level] || (d.level || 'LOG').toUpperCase()) : d.method;

    const label = document.createElement('span');
    label.className = 'diag-label';
    label.textContent = isLogEntry ? (d.message || '').slice(0, 120) : pathOf(d.url);
    label.title = isLogEntry ? (d.message || '') : d.url;

    const meta = document.createElement('span');
    meta.className = 'diag-meta';
    meta.textContent = extra;

    row.append(tag, label, meta);
    row.addEventListener('click', () => { jumpToEntry(d); });
    return row;
  }

  function diagSection(title, list, extraFn) {
    if (!list.length) return null;
    const details = document.createElement('details');
    details.className = 'storage-section';
    details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = `${title} (${list.length})`;
    details.appendChild(summary);
    for (const d of list) details.appendChild(diagFindingRow(d, extraFn(d)));
    return details;
  }

  // Split from the full render so a busy page updates the toolbar badge on
  // every batch without rebuilding the panel's DOM while it is closed.
  function diagCounts() {
    const report = diagnose(entries.map((e) => e.data));
    const total = report.failed.length + report.consoleErrors.length + report.slow.length + report.large.length;
    if (diagBadge) {
      diagBadge.hidden = total === 0;
      diagBadge.textContent = total > 99 ? '99+' : String(total);
    }
    return report;
  }

  function renderDiagnostics() {
    const report = diagCounts();
    diagBody.textContent = '';

    const sections = [
      diagSection('Failed requests', report.failed, (d) => (d.failed || d.status === 0 ? 'ERR' : String(d.status))),
      diagSection('Console errors', report.consoleErrors, () => ''),
      diagSection('Slow requests (>3s)', report.slow, (d) => fmtDuration(d.duration)),
      diagSection('Large responses (>1MB)', report.large, (d) => fmtSize(d.responseSize)),
    ].filter(Boolean);

    if (!sections.length) {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = 'Nothing flagged — no failures, slow requests, large responses or console errors captured.';
      diagBody.appendChild(note);
    } else {
      for (const s of sections) diagBody.appendChild(s);
    }
  }

  // Rescanning every capture on every 100ms batch is wasted work for a panel
  // that is usually closed and a button that is off by default.
  const DIAG_THROTTLE_MS = 750;
  let diagTimer = null;

  function scheduleDiagUpdate() {
    if (!diagBtn || diagBtn.hidden || diagTimer) return;
    diagTimer = setTimeout(() => {
      diagTimer = null;
      if (!diagPanel.hidden) renderDiagnostics();
      else diagCounts();
    }, DIAG_THROTTLE_MS);
  }

  function closeDiagPanel() { closeSlidePanel(diagPanel); }

  if (diagBtn && diagPanel) {
    slidePanels.push({ el: diagPanel, close: closeDiagPanel });
    diagBtn.addEventListener('click', () => {
      if (diagPanel.hidden) { renderDiagnostics(); openSlidePanel(diagPanel); }
      else closeDiagPanel();
    });
    diagPanelClose.addEventListener('click', closeDiagPanel);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !diagPanel.hidden) closeDiagPanel();
    });
  }


  // --------------------------------------------------------- saved sessions
  const historyBtn = document.getElementById('historyBtn');
  const historyPanel = document.getElementById('historyPanel');
  const historyPanelClose = document.getElementById('historyPanelClose');
  const historyClearBtn = document.getElementById('historyClearBtn');
  const historyBody = document.getElementById('historyBody');

  function historyNote(text) {
    const el = document.createElement('div');
    el.className = 'note';
    el.textContent = text;
    return el;
  }

  async function restoreSession(session) {
    if (restoredIds.has(session.id)) return;
    restoredIds.add(session.id);
    const datas = await dbLoadEntries(session.id);
    const container = document.createElement('div');
    container.className = 'session-container restored';

    const sep = document.createElement('div');
    sep.className = 'session-separator';
    buildSeparatorContent(sep, session.url, session.startedAt, false);
    const label = sep.querySelector('.session-label');
    if (label) label.textContent = 'Saved';
    container.appendChild(sep);

    const frag = document.createDocumentFragment();
    for (const d of datas) {
      const el = buildRow(d);
      if (!el) continue;
      el.classList.add('archived');
      // Restored rows join `entries` so the filter and search reach them, but
      // not `sessions` — the live session must stay the one new captures
      // append to.
      entries.push({ data: d, el });
      frag.appendChild(el);
    }
    container.appendChild(frag);
    listEl.prepend(container);
    updateCount();
    applyFilter();
  }

  function renderHistory(list) {
    historyBody.textContent = '';
    if (!list.length) {
      historyBody.appendChild(historyNote('Nothing saved yet — captures appear here as they arrive.'));
      return;
    }
    let lastDay = null;
    for (const s of list) {
      const day = dayLabel(s.startedAt);
      if (day !== lastDay) {
        lastDay = day;
        const head = document.createElement('div');
        head.className = 'history-day';
        head.textContent = day;
        historyBody.appendChild(head);
      }

      const row = document.createElement('div');
      row.className = 'history-row';

      const main = document.createElement('button');
      main.className = 'history-main';
      main.type = 'button';
      main.title = s.url || '';

      const url = document.createElement('span');
      url.className = 'history-url';
      url.textContent = pathOf(s.url) || s.url || 'Unknown URL';

      const meta = document.createElement('span');
      meta.className = 'history-meta';
      const time = new Date(s.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      meta.textContent = `${time} · ${s.count} req · ${fmtSize(s.bytes || 0)}`;
      if (s.errors) {
        const err = document.createElement('span');
        err.className = 'history-errors';
        err.textContent = ` · ${s.errors} err`;
        meta.appendChild(err);
      }

      main.append(url, meta);
      main.addEventListener('click', () => {
        restoreSession(s).catch(() => {});
        closeHistoryPanel();
      });

      const del = document.createElement('button');
      del.className = 'icon-btn history-del';
      del.type = 'button';
      del.title = 'Delete this session';
      del.setAttribute('aria-label', 'Delete this session');
      del.textContent = '\u00d7';
      del.addEventListener('click', () => {
        dbDeleteSessions([s.id]).then(loadHistory).catch(() => {});
      });

      row.append(main, del);
      historyBody.appendChild(row);
    }
  }

  function loadHistory() {
    return dbListSessions().then(renderHistory).catch(() => {
      historyBody.textContent = '';
      historyBody.appendChild(historyNote('Could not read saved sessions.'));
    });
  }

  let historyClearArmed = false;
  function disarmHistoryClear() {
    historyClearArmed = false;
    if (historyClearBtn) historyClearBtn.textContent = 'Clear all';
  }

  function closeHistoryPanel() {
    closeSlidePanel(historyPanel);
    disarmHistoryClear();
  }

  if (historyBtn && historyPanel) {
    slidePanels.push({ el: historyPanel, close: closeHistoryPanel });

    historyBtn.addEventListener('click', () => {
      if (historyPanel.hidden) { openSlidePanel(historyPanel); loadHistory(); }
      else closeHistoryPanel();
    });
    historyPanelClose.addEventListener('click', closeHistoryPanel);

    // Deleting every saved capture is not undoable, so it takes two clicks.
    historyClearBtn.addEventListener('click', () => {
      if (!historyClearArmed) {
        historyClearArmed = true;
        historyClearBtn.textContent = 'Delete everything?';
        return;
      }
      disarmHistoryClear();
      dbClearAll().then(loadHistory).catch(() => {});
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !historyPanel.hidden) closeHistoryPanel();
    });
  }

  // ------------------------------------------------------- element inspector
  const inspectBtn = document.getElementById('inspectBtn');
  const inspectPanel = document.getElementById('inspectPanel');
  const inspectPanelClose = document.getElementById('inspectPanelClose');
  const inspectPickBtn = document.getElementById('inspectPickBtn');
  const inspectBodyEl = document.getElementById('inspectBody');
  let htmlSectionEl = null;

  function renderInspectResult(data) {
    if (!inspectBodyEl) return;
    inspectBodyEl.textContent = '';
    htmlSectionEl = null;

    const header = document.createElement('div');
    header.className = 'detail-url';
    header.style.padding = '0';
    const tag = `${data.tag}${data.id ? '#' + data.id : ''}${data.classes.length ? '.' + data.classes.join('.') : ''}`;
    header.textContent = `${tag}  ${data.rect.width}×${data.rect.height}`;
    inspectBodyEl.appendChild(header);

    const classesRow = document.createElement('div');
    classesRow.className = 'detail-actions';
    classesRow.style.padding = '0';
    classesRow.style.alignItems = 'center';
    if (data.classes.length) {
      const classesText = document.createElement('code');
      classesText.className = 'raw';
      classesText.style.flex = '1';
      classesText.style.minWidth = '0';
      classesText.style.overflow = 'hidden';
      classesText.style.textOverflow = 'ellipsis';
      classesText.style.whiteSpace = 'nowrap';
      classesText.textContent = data.classes.join(' ');
      classesRow.appendChild(classesText);
      addCopyButton(classesRow, data.classes.join(' '), 'Copy classes');
    } else {
      const note = document.createElement('div');
      note.className = 'note storage-empty';
      note.textContent = 'No classes.';
      classesRow.appendChild(note);
    }
    inspectBodyEl.appendChild(buildInspectSection('Classes', true, classesRow));

    const mainRule = [data.selector, collapseShorthands(sortCssProps(data.styles))];
    const pseudoRules = Object.entries(data.pseudos || {})
      .map(([pseudo, styles]) => [data.selector + pseudo, collapseShorthands(sortCssProps(styles))]);

    const cssWrap = document.createElement('div');
    cssWrap.style.position = 'relative';
    if (data.defaultsUnavailable) {
      const warn = document.createElement('div');
      warn.className = 'trunc-note';
      warn.textContent = '⚠ This page blocked the clean comparison frame, so every property is shown, not just authored ones.';
      cssWrap.appendChild(warn);
    }
    // Copy takes the pseudos along even though they are rendered separately —
    // pasting an ::after that styles an icon without its rule is a broken paste.
    const allRules = [mainRule, ...pseudoRules];
    addCopyButton(cssWrap, allRules.map(([sel, pairs]) => cssRuleText(sel, pairs)).join('\n\n'), 'Copy CSS');
    cssWrap.appendChild(buildCssRule(mainRule[0], mainRule[1]));
    inspectBodyEl.appendChild(buildInspectSection('CSS', true, cssWrap));

    if (pseudoRules.length) {
      const pseudoWrap = document.createElement('div');
      pseudoWrap.style.position = 'relative';
      addCopyButton(pseudoWrap, pseudoRules.map(([sel, pairs]) => cssRuleText(sel, pairs)).join('\n\n'), 'Copy CSS');
      for (const [sel, pairs] of pseudoRules) pseudoWrap.appendChild(buildCssRule(sel, pairs));
      const title = `Pseudo-elements (${pseudoRules.map(([sel]) => sel.slice(data.selector.length)).join(', ')})`;
      inspectBodyEl.appendChild(buildInspectSection(title, false, pseudoWrap));
    }

    if (!data.hasHtml) return;

    const htmlWrap = document.createElement('div');
    if (data.outerHTMLTruncated) {
      const trunc = document.createElement('div');
      trunc.className = 'trunc-note';
      trunc.textContent = '⚠ Truncated at 20KB';
      htmlWrap.appendChild(trunc);
    }
    const htmlBox = document.createElement('div');
    htmlBox.style.position = 'relative';
    addCopyButton(htmlBox, data.outerHTML, 'Copy HTML');

    const prettyPre = document.createElement('pre');
    prettyPre.className = 'raw';
    prettyPre.textContent = prettyHtml(data.outerHTML);

    const rawPre = document.createElement('pre');
    rawPre.className = 'raw';
    rawPre.textContent = data.outerHTML;
    rawPre.hidden = true;

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'copy-btn raw-toggle-btn';
    toggleBtn.textContent = 'Raw';
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const showingRaw = !rawPre.hidden;
      rawPre.hidden = showingRaw;
      prettyPre.hidden = !showingRaw;
      toggleBtn.textContent = showingRaw ? 'Raw' : 'Pretty';
    });

    htmlBox.append(toggleBtn, prettyPre, rawPre);
    htmlWrap.appendChild(htmlBox);
    htmlSectionEl = buildInspectSection('Outer HTML', false, htmlWrap);
    inspectBodyEl.appendChild(htmlSectionEl);
  }

  function prettyHtml(html) {
    const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
    const tokens = html.match(/<[^>]+>|[^<]+/g) || [];
    let depth = 0;
    const lines = [];
    for (const raw of tokens) {
      const token = raw.trim();
      if (!token) continue;
      if (token.startsWith('</')) {
        depth = Math.max(0, depth - 1);
        lines.push('  '.repeat(depth) + token);
      } else if (token.startsWith('<')) {
        lines.push('  '.repeat(depth) + token);
        const tagName = (token.match(/^<([a-zA-Z0-9-]+)/) || [])[1];
        const selfClosing = token.endsWith('/>') || (tagName && VOID_TAGS.has(tagName.toLowerCase()));
        if (!selfClosing) depth++;
      } else {
        lines.push('  '.repeat(depth) + token);
      }
    }
    return lines.join('\n');
  }

  // Formatting helpers (sortCssProps, collapseShorthands, cssRuleText) live in
  // css-format.js so they can be unit-tested outside the browser.

  const COLOR_VALUE = /^(#|rgba?\(|hsla?\(|hwb\(|lab\(|lch\(|oklab\(|oklch\(|color\()/i;

  function buildPropLine(prop, value) {
    const line = document.createElement('span');
    line.className = 'css-prop-line';
    const propEl = document.createElement('span');
    propEl.className = 'css-prop';
    propEl.textContent = prop;
    line.append(propEl, document.createTextNode(': '));
    if (COLOR_VALUE.test(value)) {
      const swatch = document.createElement('span');
      swatch.className = 'css-swatch';
      swatch.style.background = value;
      if (swatch.style.background) line.appendChild(swatch);
    }
    const valEl = document.createElement('span');
    valEl.className = 'css-val';
    valEl.textContent = value;
    line.append(valEl, document.createTextNode(';\n'));
    return line;
  }

  // DevTools-style: properties are grouped into collapsible categories instead
  // of one flat block. Pairs arrive pre-sorted by cssGroupIndex (sortCssProps),
  // so a group-index change is a category boundary — no re-bucketing needed.
  function buildCssRule(selector, pairs) {
    const wrap = document.createElement('div');
    wrap.className = 'css-rule';

    const selLine = document.createElement('div');
    selLine.className = 'css-sel-line';
    const sel = document.createElement('span');
    sel.className = 'css-sel';
    sel.textContent = selector;
    selLine.append(sel, document.createTextNode(' {'));
    wrap.appendChild(selLine);

    let groupIdx = null;
    let summary = null;
    let pre = null;
    let label = '';
    let count = 0;
    for (const pair of pairs) {
      const idx = cssGroupIndex(pair[0]);
      if (idx !== groupIdx) {
        groupIdx = idx;
        label = cssGroupLabel(pair[0]);
        count = 0;
        const bucket = document.createElement('details');
        bucket.className = 'css-group';
        bucket.open = true;
        summary = document.createElement('summary');
        bucket.appendChild(summary);
        pre = document.createElement('pre');
        pre.className = 'raw css-props';
        bucket.appendChild(pre);
        wrap.appendChild(bucket);
      }
      pre.appendChild(buildPropLine(pair[0], pair[1]));
      count++;
      summary.textContent = `${label} (${count})`;
    }

    const close = document.createElement('div');
    close.className = 'css-close';
    close.textContent = '}';
    wrap.appendChild(close);
    return wrap;
  }

  function stateRuleText(rule) {
    let text = cssRuleText(rule.selector, rule.declarations);
    for (let i = rule.conditions.length - 1; i >= 0; i--) {
      const indented = text.split('\n').map((line) => '  ' + line).join('\n');
      text = `${rule.conditions[i]} {\n${indented}\n}`;
    }
    return text;
  }

  function renderStateRules(payload) {
    if (!inspectBodyEl || !inspectBodyEl.firstChild) return;
    const rules = payload.rules || [];
    if (!rules.length && !payload.blocked) return;

    const wrap = document.createElement('div');
    wrap.style.position = 'relative';
    if (payload.blocked) {
      const note = document.createElement('div');
      note.className = 'trunc-note';
      note.textContent = `⚠ ${payload.blocked} stylesheet${payload.blocked === 1 ? '' : 's'} could not be read.`;
      wrap.appendChild(note);
    }
    if (rules.length) {
      addCopyButton(wrap, rules.map(stateRuleText).join('\n\n'), 'Copy CSS');
      for (const rule of rules) {
        if (rule.conditions.length) {
          const cond = document.createElement('div');
          cond.className = 'raw css-cond';
          cond.textContent = rule.conditions.join(' · ');
          wrap.appendChild(cond);
        }
        wrap.appendChild(buildCssRule(rule.selector, rule.declarations));
      }
    } else {
      const empty = document.createElement('div');
      empty.className = 'note storage-empty';
      empty.textContent = 'No state rules found.';
      wrap.appendChild(empty);
    }

    const states = [...new Set(rules.flatMap((r) => r.states))];
    const title = states.length ? `States (${states.join(', ')})` : 'States';
    const section = buildInspectSection(title, false, wrap);
    if (htmlSectionEl && htmlSectionEl.parentNode === inspectBodyEl) inspectBodyEl.insertBefore(section, htmlSectionEl);
    else inspectBodyEl.appendChild(section);
  }

  function buildInspectSection(title, open, contentEl) {
    const details = document.createElement('details');
    details.className = 'storage-section';
    details.open = open;
    const summary = document.createElement('summary');
    summary.textContent = title;
    details.appendChild(summary);
    details.appendChild(contentEl);
    return details;
  }

  // -------------------------------------------------- reveal API source
  const revealBtn = document.getElementById('revealBtn');
  const revealPanel = document.getElementById('revealPanel');
  const revealPanelClose = document.getElementById('revealPanelClose');
  const revealPickBtn = document.getElementById('revealPickBtn');
  const revealBodyEl = document.getElementById('revealBody');

  // Plain-language answer to "where did this value come from, and how did it
  // get here?", shown under each card's request line.
  function revealSourceNote({ entry, sourceType }, isSsr) {
    const note = document.createElement('div');
    note.className = 'reveal-source-note';
    let where;
    if (isSsr) {
      where = "Server-rendered: embedded as hydration data in the page's initial HTML. No request fetched it after load.";
    } else if (sourceType === 'websocket' || (entry && entry.kind === 'wsframe')) {
      where = 'WebSocket message the page received after load.';
    } else {
      const index = entry ? indexResponseBody(entry) : null;
      if (index && index.isRsc) {
        where = "Next.js Server Component payload: rendered on the server, then fetched by the browser's client router (this request).";
      } else if (index && !index.isJson) {
        where = 'Browser request after page load. Found as plain text in its response, so no exact field path.';
      } else {
        where = 'Browser request after page load (client-side fetch/XHR).';
      }
    }
    note.textContent = where;
    return note;
  }

  function renderCandidateCard(candidate, isPrimary, live) {
    const card = document.createElement('div');
    const isSsr = candidate.sourceType === 'ssr' || (candidate.entry && candidate.entry.kind === 'ssr');
    card.className = isPrimary
      ? (isSsr ? 'reveal-card primary ssr-card' : 'reveal-card primary')
      : (isSsr ? 'reveal-card alternate ssr-card' : 'reveal-card alternate');

    const head = document.createElement('div');
    head.className = 'reveal-card-head';

    const method = document.createElement('span');
    const mLower = (candidate.method || 'get').toLowerCase().replace(/\s+/g, '-');
    method.className = `method m-${mLower}`;
    method.textContent = candidate.method;

    const status = document.createElement('span');
    if (isSsr) {
      status.className = 'status status-ssr';
      status.textContent = 'HYDRATION';
    } else {
      status.className = `status ${statusClass(candidate.entry)}`;
      status.textContent = candidate.status ? String(candidate.status) : '';
    }

    const urlSpan = document.createElement('span');
    urlSpan.className = 'path reveal-url';
    urlSpan.textContent = candidate.url;
    urlSpan.title = candidate.url;

    head.append(method, status, urlSpan);
    addCopyButton(head, candidate.url, isSsr ? 'Copy source name' : 'Copy URL');
    card.appendChild(head);
    card.appendChild(revealSourceNote(candidate, isSsr));

    const metaRow = document.createElement('div');
    metaRow.className = 'reveal-meta-row';

    const confBadge = document.createElement('span');
    confBadge.className = `conf-badge conf-${candidate.confidence.toLowerCase()}`;
    confBadge.textContent = isSsr
      ? `${candidate.confidence.toUpperCase()} HYDRATION MATCH`
      : `${candidate.confidence.toUpperCase()} MATCH`;

    const reasonBadge = document.createElement('span');
    reasonBadge.className = 'conf-reason';
    reasonBadge.textContent = candidate.matchReason;

    metaRow.append(confBadge, reasonBadge);
    if (candidate.matchDetails) {
      const detailsText = document.createElement('span');
      detailsText.className = 'reveal-details-note';
      detailsText.textContent = candidate.matchDetails;
      metaRow.appendChild(detailsText);
    }
    card.appendChild(metaRow);

    if (candidate.jsonPath) {
      const pathRow = document.createElement('div');
      pathRow.className = 'reveal-field-row';
      const pathLabel = document.createElement('div');
      pathLabel.className = 'reveal-label';
      pathLabel.textContent = 'JSON PATH';
      const pathVal = document.createElement('div');
      pathVal.className = 'reveal-path-val';
      const code = document.createElement('code');
      code.className = 'raw';
      code.textContent = candidate.jsonPath;
      pathVal.appendChild(code);
      addCopyButton(pathVal, candidate.jsonPath, 'Copy path');
      pathRow.append(pathLabel, pathVal);
      card.appendChild(pathRow);
    }

    const diffRow = document.createElement('div');
    diffRow.className = 'reveal-val-diff';

    const dispBox = document.createElement('div');
    dispBox.className = 'reveal-val-box';
    const dispTitle = document.createElement('div');
    dispTitle.className = 'reveal-label';
    dispTitle.textContent = 'DISPLAYED VALUE';
    const dispVal = document.createElement('div');
    dispVal.className = 'reveal-val-text';
    dispVal.textContent = candidate.displayedValue || '(empty)';
    dispBox.append(dispTitle, dispVal);

    const apiBox = document.createElement('div');
    apiBox.className = 'reveal-val-box';
    const apiTitle = document.createElement('div');
    apiTitle.className = 'reveal-label';
    apiTitle.textContent = isSsr ? 'HYDRATION VALUE' : 'API VALUE';
    const apiVal = document.createElement('div');
    apiVal.className = 'reveal-val-text';
    apiVal.textContent = candidate.apiValue != null ? String(candidate.apiValue) : '(null)';
    apiBox.append(apiTitle, apiVal);

    diffRow.append(dispBox, apiBox);
    card.appendChild(diffRow);

    // Provenance visual flow banner
    const flow = document.createElement('div');
    flow.className = 'reveal-provenance-flow';

    const flowUi = document.createElement('div');
    flowUi.className = 'flow-step flow-ui';
    const flowUiTag = document.createElement('div');
    flowUiTag.className = 'flow-tag';
    flowUiTag.textContent = 'UI VALUE';
    const flowUiVal = document.createElement('div');
    flowUiVal.className = 'flow-val';
    flowUiVal.textContent = candidate.displayedValue || '(empty)';
    flowUi.append(flowUiTag, flowUiVal);

    const flowArrow = document.createElement('div');
    flowArrow.className = 'flow-arrow';
    flowArrow.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"></line><polyline points="12 5 19 12 12 19"></polyline></svg>';

    const flowApi = document.createElement('div');
    flowApi.className = 'flow-step flow-api';
    const flowApiTag = document.createElement('div');
    flowApiTag.className = 'flow-tag';
    flowApiTag.textContent = isSsr ? 'SSR HYDRATION' : 'API SOURCE';
    const flowApiVal = document.createElement('div');
    flowApiVal.className = 'flow-val';
    flowApiVal.textContent = candidate.apiValue != null ? String(candidate.apiValue) : '(null)';
    flowApi.append(flowApiTag, flowApiVal);
    if (candidate.jsonPath) {
      const flowPath = document.createElement('div');
      flowPath.className = 'flow-path';
      flowPath.textContent = candidate.jsonPath;
      flowApi.appendChild(flowPath);
    }

    flow.append(flowUi, flowArrow, flowApi);
    card.appendChild(flow);

    // Actions
    const actions = document.createElement('div');
    actions.className = 'reveal-actions';

    if (!isSsr) {
      const viewReqBtn = document.createElement('button');
      viewReqBtn.type = 'button';
      viewReqBtn.className = 'mini-btn';
      viewReqBtn.textContent = 'View in Request List';
      viewReqBtn.addEventListener('click', () => {
        jumpToEntry(candidate.entry, candidate.jsonPath);
      });
      actions.appendChild(viewReqBtn);
    }

    if (candidate.entry && candidate.entry.responseBody) {
      const copyResBtn = document.createElement('button');
      copyResBtn.type = 'button';
      copyResBtn.className = 'mini-btn';
      copyResBtn.textContent = isSsr ? 'Copy SSR Payload' : 'Copy Response';
      copyResBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(candidate.entry.responseBody).then(() => {
          copyResBtn.textContent = 'Copied';
          setTimeout(() => { copyResBtn.textContent = isSsr ? 'Copy SSR Payload' : 'Copy Response'; }, 1000);
        }).catch(() => {});
      });
      actions.appendChild(copyResBtn);
    }

    card.appendChild(actions);

    if (isPrimary && candidate.entry && candidate.entry.responseBody) {
      const parsed = parseBody(candidate.entry.responseBody);

      if (parsed !== null && typeof parsed === 'object') {
        const treeWrap = document.createElement('div');
        treeWrap.className = 'jtree reveal-jtree';
        const root = jsonNode(null, parsed, false, candidate.jsonPath, '');
        if (root.tagName === 'DETAILS') root.open = true;
        treeWrap.appendChild(root);
        const sectionTitle = isSsr ? 'Hydration State Preview (field highlighted)' : 'Response Preview (field highlighted)';
        card.appendChild(buildInspectSection(sectionTitle, true, treeWrap));

        requestAnimationFrame(() => {
          const matchEl = treeWrap.querySelector('.j-match');
          if (matchEl && !live) {
            matchEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
            matchEl.classList.add('j-match-flash');
            setTimeout(() => matchEl.classList.remove('j-match-flash'), 1500);
          }
        });
      }
    }

    return card;
  }

  function renderContainerCard(group) {
    const isSsr = group.sourceType === 'ssr' || (group.entry && group.entry.kind === 'ssr');
    const card = document.createElement('div');
    card.className = isSsr ? 'reveal-card primary ssr-card' : 'reveal-card primary';

    const head = document.createElement('div');
    head.className = 'reveal-card-head';

    const method = document.createElement('span');
    const mLower = (group.method || 'get').toLowerCase().replace(/\s+/g, '-');
    method.className = `method m-${mLower}`;
    method.textContent = group.method;

    const status = document.createElement('span');
    if (isSsr) {
      status.className = 'status status-ssr';
      status.textContent = 'HYDRATION';
    } else {
      status.className = `status ${statusClass(group.entry)}`;
      status.textContent = group.status ? String(group.status) : '';
    }

    const urlSpan = document.createElement('span');
    urlSpan.className = 'path reveal-url';
    urlSpan.textContent = group.url;
    urlSpan.title = group.url;

    head.append(method, status, urlSpan);
    addCopyButton(head, group.url, isSsr ? 'Copy source name' : 'Copy URL');
    card.appendChild(head);
    card.appendChild(revealSourceNote(group, isSsr));

    const metaRow = document.createElement('div');
    metaRow.className = 'reveal-meta-row';

    const confBadge = document.createElement('span');
    confBadge.className = `conf-badge conf-${group.confidence.toLowerCase()}`;
    confBadge.textContent = isSsr
      ? `${group.confidence.toUpperCase()} HYDRATION MATCH (${group.matchCount} field${group.matchCount > 1 ? 's' : ''})`
      : `${group.confidence.toUpperCase()} MATCH (${group.matchCount} field${group.matchCount > 1 ? 's' : ''})`;
    metaRow.appendChild(confBadge);
    card.appendChild(metaRow);

    const fieldList = document.createElement('div');
    fieldList.className = 'reveal-field-list';
    for (const field of group.matchedFields) {
      const item = document.createElement('div');
      item.className = 'reveal-matched-item';

      const left = document.createElement('div');
      left.className = 'reveal-matched-left';
      const dispVal = document.createElement('span');
      dispVal.className = 'reveal-matched-ui';
      dispVal.textContent = field.displayedValue || '(empty)';
      left.appendChild(dispVal);

      const arrow = document.createElement('span');
      arrow.className = 'reveal-matched-arrow';
      arrow.textContent = ' ──▶ ';

      const right = document.createElement('div');
      right.className = 'reveal-matched-right';
      const pathVal = document.createElement('code');
      pathVal.className = 'raw reveal-matched-path';
      pathVal.textContent = field.jsonPath || '(plain text, no field path)';
      right.appendChild(pathVal);

      item.append(left, arrow, right);
      if (!isSsr) {
        item.classList.add('reveal-matched-link');
        item.title = `API value: ${field.apiValue} (click to show it in the request list)`;
        item.addEventListener('click', () => jumpToEntry(group.entry, field.jsonPath));
      }
      fieldList.appendChild(item);
    }
    card.appendChild(fieldList);

    const actions = document.createElement('div');
    actions.className = 'reveal-actions';

    if (!isSsr) {
      const viewReqBtn = document.createElement('button');
      viewReqBtn.type = 'button';
      viewReqBtn.className = 'mini-btn';
      viewReqBtn.textContent = 'View in Request List';
      viewReqBtn.addEventListener('click', () => {
        jumpToEntry(group.entry, group.matchedFields?.[0]?.jsonPath);
      });
      actions.appendChild(viewReqBtn);
    }

    if (group.entry && group.entry.responseBody) {
      const copyResBtn = document.createElement('button');
      copyResBtn.type = 'button';
      copyResBtn.className = 'mini-btn';
      copyResBtn.textContent = isSsr ? 'Copy SSR Payload' : 'Copy Response';
      copyResBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(group.entry.responseBody).then(() => {
          copyResBtn.textContent = 'Copied';
          setTimeout(() => { copyResBtn.textContent = isSsr ? 'Copy SSR Payload' : 'Copy Response'; }, 1000);
        }).catch(() => {});
      });
      actions.appendChild(copyResBtn);
    }
    card.appendChild(actions);

    return card;
  }

  function revealSignature(result) {
    const list = result.isContainer ? (result.contributingRequests || []) : (result.candidates || []);
    return list.map((c) => `${c.requestId}|${c.jsonPath || ''}|${c.matchCount || ''}`).join(',') + `|${result.fallback || ''}`;
  }

  // live = re-run because new requests arrived. Busy pages (dev servers, polling)
  // send batches constantly, so a live re-run must not rebuild an unchanged
  // result (it collapses what the user expanded) or scroll to the match again.
  function renderRevealResult(context, live = false) {
    if (!revealBodyEl) return;
    const result = findDataSources(context, entries);
    const sig = revealSignature(result);
    if (live && context === currentRevealContext && sig === lastRevealSig) return;
    currentRevealContext = context;
    lastRevealSig = sig;
    if (live && revealPanel) {
      const keepScroll = revealPanel.scrollTop;
      requestAnimationFrame(() => { revealPanel.scrollTop = keepScroll; });
    }
    revealBodyEl.textContent = '';

    const header = document.createElement('div');
    header.className = 'reveal-elem-header';

    const tagBadge = document.createElement('span');
    tagBadge.className = 'reveal-elem-tag';
    const idStr = context.id ? `#${context.id}` : '';
    const clsStr = context.classes && context.classes.length ? `.${context.classes.slice(0, 2).join('.')}` : '';
    tagBadge.textContent = `<${context.tag}${idStr}${clsStr}>`;

    const textPreview = document.createElement('span');
    textPreview.className = 'reveal-elem-preview';
    textPreview.textContent = context.text ? `"${context.text.slice(0, 60)}${context.text.length > 60 ? '…' : ''}"` : '(no text)';

    header.append(tagBadge, textPreview);
    revealBodyEl.appendChild(header);

    if (result.isContainer) {
      if (result.contributingRequests && result.contributingRequests.length > 0) {
        const hasSsr = result.contributingRequests.some(r => r.sourceType === 'ssr');
        const banner = document.createElement('div');
        banner.className = hasSsr ? 'reveal-container-banner ssr-banner' : 'reveal-container-banner';
        const sourceWord = hasSsr ? 'source' : 'API request';
        banner.textContent = `${result.contributingRequests.length} ${sourceWord}${result.contributingRequests.length > 1 ? 's' : ''} contributed ${result.totalFieldsMatched} field${result.totalFieldsMatched > 1 ? 's' : ''} to this element`;
        revealBodyEl.appendChild(banner);

        for (const grp of result.contributingRequests) {
          revealBodyEl.appendChild(renderContainerCard(grp));
        }
      } else {
        const isSsrFallback = result.fallback && result.fallback.includes('Server-rendered');
        const emptyBox = document.createElement('div');
        emptyBox.className = isSsrFallback ? 'reveal-empty-box reveal-empty-ssr' : 'reveal-empty-box';
        const title = document.createElement('div');
        title.className = 'reveal-empty-title';
        title.textContent = isSsrFallback ? 'Server-rendered Container' : 'No matching network sources found';
        emptyBox.appendChild(title);
        const msg = document.createElement('pre');
        msg.className = 'reveal-empty-desc';
        msg.textContent = result.fallback || 'No API responses matched the fields inside this card/container.';
        emptyBox.appendChild(msg);
        revealBodyEl.appendChild(emptyBox);
      }
      return;
    }

    const { candidates, fallback } = result;

    if (candidates.length > 0) {
      revealBodyEl.appendChild(renderCandidateCard(candidates[0], true, live));

      if (candidates.length > 1) {
        const altWrap = document.createElement('div');
        altWrap.className = 'reveal-alt-list';
        for (let i = 1; i < candidates.length; i++) {
          altWrap.appendChild(renderCandidateCard(candidates[i], false));
        }
        revealBodyEl.appendChild(buildInspectSection(`Other potential matches (${candidates.length - 1})`, false, altWrap));
      }
    } else {
      const isSsrFallback = fallback && fallback.includes('Server-rendered');
      const emptyBox = document.createElement('div');
      emptyBox.className = isSsrFallback ? 'reveal-empty-box reveal-empty-ssr' : 'reveal-empty-box';

      const title = document.createElement('div');
      title.className = 'reveal-empty-title';
      title.textContent = isSsrFallback ? 'Server-rendered Document' : 'No matching network source found';
      emptyBox.appendChild(title);

      const msg = document.createElement('pre');
      msg.className = 'reveal-empty-desc';
      msg.textContent = fallback || 'No API response matched this value.';
      emptyBox.appendChild(msg);

      revealBodyEl.appendChild(emptyBox);
    }
  }

  if (revealBtn && revealPanel) {
    const setRevealPicking = (on) => {
      revealBtn.classList.toggle('active', on);
      revealPickBtn.textContent = on ? 'Hover to inspect, click to reveal (Esc)' : 'Pick value';
    };

    const showRevealError = (msg) => {
      if (!revealBodyEl) return;
      revealBodyEl.textContent = '';
      const note = document.createElement('div');
      note.className = 'manual-error';
      note.textContent = msg;
      revealBodyEl.appendChild(note);
    };

    const startRevealPicking = () => {
      if (currentTabId == null) return;
      setRevealPicking(true);
      chrome.tabs.sendMessage(currentTabId, { type: 'netlens:reveal:start' }, () => {
        if (!chrome.runtime.lastError) return;
        chrome.scripting.executeScript({
          target: { tabId: currentTabId },
          files: ['css-format.js', 'net-format.js', 'decoders.js', 'provenance.js', 'content.js']
        }, () => {
          if (chrome.runtime.lastError) {
            setRevealPicking(false);
            showRevealError('Could not reach this page — reload the tab and try again.');
            return;
          }
          chrome.tabs.sendMessage(currentTabId, { type: 'netlens:reveal:start' }, () => {
            if (chrome.runtime.lastError) {
              setRevealPicking(false);
              showRevealError('Could not reach this page — reload the tab and try again.');
            }
          });
        });
      });
    };

    const stopRevealPicking = () => {
      setRevealPicking(false);
      if (currentTabId != null) {
        chrome.tabs.sendMessage(currentTabId, { type: 'netlens:reveal:stop' }, () => { void chrome.runtime.lastError; });
      }
    };

    const openRevealPanel = () => { openSlidePanel(revealPanel); startRevealPicking(); };
    const closeRevealPanel = () => { stopRevealPicking(); currentRevealContext = null; closeSlidePanel(revealPanel); };
    slidePanels.push({ el: revealPanel, close: closeRevealPanel });

    revealBtn.addEventListener('click', () => {
      if (revealPanel.hidden) openRevealPanel(); else closeRevealPanel();
    });
    revealPanelClose.addEventListener('click', closeRevealPanel);
    revealPickBtn.addEventListener('click', startRevealPicking);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !revealPanel.hidden) stopRevealPicking();
    });

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || !sender.tab) return;
      if (sender.tab.id !== currentTabId) {
        if (msg.type !== 'netlens:reveal:result' || !isOwnWindow(sender.tab)) return;
        trackTab(sender.tab.id);
      }
      if (msg.type === 'netlens:reveal:result') {
        setRevealPicking(false);
        if (revealPanel.hidden) openSlidePanel(revealPanel);
        renderRevealResult(msg.context);
        sendResponse({ ok: true });
      } else if (msg.type === 'netlens:reveal:cancelled') {
        setRevealPicking(false);
        sendResponse({ ok: true });
      }
    });
  }

  if (inspectBtn && inspectPanel) {
    const setPicking = (on) => {
      inspectBtn.classList.toggle('active', on);
      inspectPickBtn.textContent = on ? 'Hover to inspect, click to lock (Esc)' : 'Pick element';
    };

    const showInspectError = (msg) => {
      if (!inspectBodyEl) return;
      inspectBodyEl.textContent = '';
      const note = document.createElement('div');
      note.className = 'manual-error';
      note.textContent = msg;
      inspectBodyEl.appendChild(note);
    };

    const startPicking = () => {
      if (currentTabId == null) return;
      setPicking(true);
      chrome.tabs.sendMessage(currentTabId, { type: 'netlens:inspect:start' }, () => {
        if (!chrome.runtime.lastError) return;
        // Stale content script (e.g. the extension was reloaded after this tab opened): reinject and retry once.
        chrome.scripting.executeScript({
          target: { tabId: currentTabId },
          files: ['css-format.js', 'net-format.js', 'decoders.js', 'provenance.js', 'content.js']
        }, () => {
          if (chrome.runtime.lastError) {
            setPicking(false);
            showInspectError('Could not reach this page — reload the tab and try again.');
            return;
          }
          chrome.tabs.sendMessage(currentTabId, { type: 'netlens:inspect:start' }, () => {
            if (chrome.runtime.lastError) {
              setPicking(false);
              showInspectError('Could not reach this page — reload the tab and try again.');
            }
          });
        });
      });
    };
    const stopPicking = () => {
      setPicking(false);
      if (currentTabId != null) {
        chrome.tabs.sendMessage(currentTabId, { type: 'netlens:inspect:stop' }, () => { void chrome.runtime.lastError; });
      }
    };

    const openInspectPanel = () => { openSlidePanel(inspectPanel); startPicking(); };
    const closeInspectPanel = () => { stopPicking(); closeSlidePanel(inspectPanel); };
    slidePanels.push({ el: inspectPanel, close: closeInspectPanel });

    inspectBtn.addEventListener('click', () => {
      if (inspectPanel.hidden) openInspectPanel(); else closeInspectPanel();
    });
    inspectPanelClose.addEventListener('click', closeInspectPanel);
    inspectPickBtn.addEventListener('click', startPicking);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !inspectPanel.hidden) stopPicking();
    });

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || !sender.tab) return;
      if (sender.tab.id !== currentTabId) {
        if (msg.type !== 'netlens:inspect:result' || !isOwnWindow(sender.tab)) return;
        trackTab(sender.tab.id);
      }
      if (msg.type === 'netlens:inspect:hover') {
        renderInspectResult(msg.data);
      } else if (msg.type === 'netlens:inspect:states') {
        renderStateRules(msg);
      } else if (msg.type === 'netlens:inspect:result') {
        setPicking(false);
        if (inspectPanel.hidden) openSlidePanel(inspectPanel);
        renderInspectResult(msg.data);
        sendResponse({ ok: true });
      } else if (msg.type === 'netlens:inspect:cancelled') {
        setPicking(false);
        sendResponse({ ok: true });
      } else if (msg.type === 'netlens:inspect:error') {
        setPicking(false);
        showInspectError(`Inspect failed: ${msg.message}`);
        sendResponse({ ok: true });
      }
    });
  }

  // Written by content.js only when no open panel accepted the pick, so it is
  // read once at startup. A storage.onChanged listener would let an open panel
  // in another window steal it. The age cap drops picks whose panel never opened
  // (sidePanel.open needs a user gesture the relay may not carry).
  const PENDING_ACTION_MAX_AGE_MS = 30000;

  function consumePendingAction(action) {
    if (!action || !action.type) return;
    chrome.storage.local.remove('netlensPendingAction');
    if (!action.at || Date.now() - action.at > PENDING_ACTION_MAX_AGE_MS) return;
    if (action.type === 'reveal' && action.context && revealPanel) {
      if (revealPanel.hidden) openSlidePanel(revealPanel);
      renderRevealResult(action.context);
    } else if (action.type === 'inspect' && action.data && inspectPanel) {
      if (inspectPanel.hidden) openSlidePanel(inspectPanel);
      renderInspectResult(action.data);
    }
  }

  try {
    chrome.storage.local.get(['netlensPendingAction'], (res) => {
      if (res && res.netlensPendingAction) consumePendingAction(res.netlensPendingAction);
    });
  } catch {}

  window.addEventListener('keydown', (e) => {
    if (resetDialog.open) return;
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
    if (typeof matchesShortcut === 'function') {
      if (matchesShortcut(e, shortcutSettings.reveal) && revealBtn) {
        e.preventDefault();
        revealBtn.click();
      } else if (matchesShortcut(e, shortcutSettings.inspect) && inspectBtn) {
        e.preventDefault();
        inspectBtn.click();
      }
    }
  });

  // ------------------------------------------------ custom decoder manager
  const decodersBtn = document.getElementById('openDecodersBtn');
  const decoderPanel = document.getElementById('decoderPanel');
  const decoderPanelClose = document.getElementById('decoderPanelClose');
  const decoderListEl = document.getElementById('decoderList');
  const decoderForm = document.getElementById('decoderForm');
  const decoderFormTitle = document.getElementById('decoderFormTitle');
  const decoderNameEl = document.getElementById('decoderName');
  const decoderMatchEl = document.getElementById('decoderMatch');
  const decoderChainGroup = document.getElementById('decoderChainGroup');
  const decoderChainStepsEl = document.getElementById('decoderChainSteps');
  const decoderCodeGroup = document.getElementById('decoderCodeGroup');
  const decoderCodeEl = document.getElementById('decoderCode');
  const decoderSampleEl = document.getElementById('decoderSample');
  const decoderTestOut = document.getElementById('decoderTestOut');
  const decoderCancelBtn = document.getElementById('decoderCancel');
  const decoderSubmitBtn = document.getElementById('decoderSubmit');
  const fnRulesSupported = typeof browser === 'undefined';

  let chainSteps = [];
  let chainPick = DECODER_STEPS[0].id;
  let editingRuleId = null;

  function ruleType() {
    return decoderForm.decoderType.value;
  }

  function setRuleType(type) {
    decoderForm.decoderType.value = type;
    const isFn = type === 'function';
    decoderChainGroup.classList.toggle('is-collapsed', isFn);
    decoderCodeGroup.classList.toggle('is-collapsed', !isFn);
  }

  function renderChainSteps() {
    if (!decoderChainStepsEl) return;
    decoderChainStepsEl.textContent = '';
    const list = document.createElement('div');
    list.className = 'decoder-chain-list';
    if (!chainSteps.length) {
      const empty = document.createElement('span');
      empty.className = 'decoder-hint';
      empty.textContent = 'No steps yet.';
      list.appendChild(empty);
    }
    chainSteps.forEach((ref, i) => {
      if (i) {
        const arrow = document.createElement('span');
        arrow.className = 'decoder-chain-arrow';
        arrow.textContent = '→';
        list.appendChild(arrow);
      }
      const label = stepLabel(ref) || `${ref} (unknown)`;
      const chip = document.createElement('span');
      chip.className = 'decoder-chain-chip';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '✕';
      remove.setAttribute('aria-label', `Remove step ${i + 1}, ${label}`);
      remove.addEventListener('click', () => {
        chainSteps.splice(i, 1);
        renderChainSteps();
        scheduleRuleTest();
      });
      chip.append(`${i + 1}. ${label}`, remove);
      list.appendChild(chip);
    });

    const addRow = document.createElement('div');
    addRow.className = 'decoder-chain-add';
    const select = document.createElement('select');
    select.className = 'manual-select';
    select.setAttribute('aria-label', 'Step to add');
    for (const step of DECODER_STEPS) select.add(new Option(step.label, step.id));
    select.value = chainPick;
    const argInput = document.createElement('input');
    argInput.type = 'number';
    argInput.className = 'decoder-arg';
    const syncArg = () => {
      const step = DECODER_STEP_MAP[select.value];
      argInput.hidden = !step.arg;
      if (step.arg) {
        argInput.min = step.arg.min;
        argInput.max = step.arg.max;
        argInput.value = step.arg.def;
        argInput.setAttribute('aria-label', step.arg.label);
        argInput.title = step.arg.label;
      }
    };
    syncArg();
    select.addEventListener('change', () => { chainPick = select.value; syncArg(); });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'mini-btn';
    add.textContent = 'Add step';
    add.addEventListener('click', () => {
      const step = DECODER_STEP_MAP[select.value];
      const ref = step.arg ? `${step.id}:${argInput.value}` : step.id;
      if (!parseStep(ref)) {
        argInput.classList.add('input-error');
        return;
      }
      argInput.classList.remove('input-error');
      chainSteps.push(ref);
      decoderChainStepsEl.classList.remove('input-error');
      renderChainSteps();
      scheduleRuleTest();
    });
    addRow.append(select, argInput, add);
    decoderChainStepsEl.append(list, addRow);
  }

  function renderDecoderList() {
    if (!decoderListEl) return;
    decoderListEl.textContent = '';
    if (!customDecoders.length) {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = 'No rules yet. Auto-detect still runs on every request.';
      decoderListEl.appendChild(note);
      return;
    }
    for (const cd of customDecoders) {
      const row = document.createElement('div');
      row.className = 'decoder-row';
      if (cd.id === editingRuleId) row.classList.add('is-editing');
      const info = document.createElement('div');
      info.className = 'decoder-row-info';
      const name = document.createElement('div');
      name.className = 'decoder-row-name';
      name.textContent = cd.name;
      const scope = document.createElement('div');
      scope.className = 'decoder-row-meta';
      scope.textContent = (cd.match || '').trim() ? `Applies to ${cd.match.trim()}` : 'Applies to every site';
      const how = document.createElement('div');
      how.className = 'decoder-row-meta';
      how.textContent = cd.type === 'function' ? 'JS function' : chainLabel(cd.steps || []);
      info.append(name, scope, how);

      const actions = document.createElement('div');
      actions.className = 'decoder-row-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'mini-btn';
      edit.textContent = 'Edit';
      edit.setAttribute('aria-label', `Edit rule ${cd.name}`);
      edit.addEventListener('click', () => loadRuleIntoForm(cd));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'mini-btn danger';
      del.textContent = 'Delete';
      del.setAttribute('aria-label', `Delete rule ${cd.name}`);
      del.addEventListener('click', () => {
        customDecoders = customDecoders.filter(x => x.id !== cd.id);
        saveCustomDecoders();
        if (editingRuleId === cd.id) resetRuleForm();
        renderDecoderList();
      });
      actions.append(edit, del);
      row.append(info, actions);
      decoderListEl.appendChild(row);
    }
  }

  function resetRuleForm() {
    editingRuleId = null;
    decoderForm.reset();
    chainSteps = [];
    setRuleType('chain');
    decoderFormTitle.textContent = 'New rule';
    decoderSubmitBtn.textContent = 'Save rule';
    decoderCancelBtn.hidden = true;
    decoderNameEl.classList.remove('input-error');
    decoderChainStepsEl.classList.remove('input-error');
    decoderCodeEl.classList.remove('input-error');
    decoderTestOut.textContent = '';
    renderChainSteps();
  }

  function loadRuleIntoForm(rule, { sample = '' } = {}) {
    resetRuleForm();
    editingRuleId = rule.id || null;
    decoderNameEl.value = rule.name || '';
    decoderMatchEl.value = rule.match || '';
    setRuleType(rule.type === 'function' && fnRulesSupported ? 'function' : 'chain');
    chainSteps = Array.isArray(rule.steps) ? rule.steps.slice() : [];
    decoderCodeEl.value = rule.code || '';
    decoderSampleEl.value = sample;
    if (editingRuleId) {
      decoderFormTitle.textContent = `Editing "${rule.name}"`;
      decoderSubmitBtn.textContent = 'Update rule';
      decoderCancelBtn.hidden = false;
    }
    renderChainSteps();
    renderDecoderList();
    runRuleTest();
  }

  function openRuleEditor(prefill, sample) {
    if (!decoderPanel) return;
    if (decoderPanel.hidden) openSlidePanel(decoderPanel);
    if (prefill) loadRuleIntoForm(prefill, { sample });
    else renderDecoderList();
    requestAnimationFrame(() => decoderNameEl.focus());
  }

  let ruleTestTimer = null;
  let ruleTestSeq = 0;
  function scheduleRuleTest() {
    clearTimeout(ruleTestTimer);
    ruleTestTimer = setTimeout(runRuleTest, 250);
  }

  async function runRuleTest() {
    const seq = ++ruleTestSeq;
    const raw = decoderSampleEl.value;
    decoderTestOut.textContent = '';
    if (!raw.trim()) return;
    const input = unwrapJsonString(raw);
    let result;
    try {
      if (ruleType() === 'function') {
        const code = decoderCodeEl.value.trim();
        if (!code) return showRuleTest('Write a function to test it.');
        result = await runCustomFunction(code, input);
      } else {
        if (!chainSteps.length) return showRuleTest('Add a step to test it.');
        result = runChainDecoder(chainSteps, input);
      }
    } catch (err) {
      if (seq === ruleTestSeq) showRuleTest(err.message || String(err));
      return;
    }
    if (seq !== ruleTestSeq) return;
    if (!isUsefulResult(result, input)) return showRuleTest('This rule produces nothing for the sample.');
    decoderTestOut.appendChild(renderValueNode(result));
  }

  function showRuleTest(msg) {
    const el = document.createElement('div');
    el.className = 'manual-error';
    el.textContent = msg;
    decoderTestOut.textContent = '';
    decoderTestOut.appendChild(el);
  }

  const settingsBtn = document.getElementById('settingsBtn');
  const settingsPanel = document.getElementById('settingsPanel');
  if (settingsBtn && settingsPanel) {
    const tabs = Array.from(settingsPanel.querySelectorAll('[role="tab"]'));
    const activateTab = (tab) => {
      for (const item of tabs) {
        const selected = item === tab;
        item.setAttribute('aria-selected', String(selected));
        item.tabIndex = selected ? 0 : -1;
        document.getElementById(item.getAttribute('aria-controls')).hidden = !selected;
      }
      showMcpToken(false);
      settingsBody.scrollTop = 0;
      tab.focus();
    };
    for (const [index, tab] of tabs.entries()) {
      tab.addEventListener('click', () => activateTab(tab));
      tab.addEventListener('keydown', (e) => {
        const next = {
          ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length,
          Home: 0,
          End: tabs.length - 1,
        }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        activateTab(tabs[next]);
      });
    }

    const markSettingsOpen = (open) => {
      settingsBtn.classList.toggle('active', open);
      settingsBtn.setAttribute('aria-expanded', String(open));
    };
    const closeSettings = () => {
      if (resetDialog.open) resetDialog.close();
      if (settingsPanel.contains(document.activeElement)) settingsBtn.focus();
      showMcpToken(false);
      markSettingsOpen(false);
      closeSlidePanel(settingsPanel);
    };
    slidePanels.push({ el: settingsPanel, close: closeSettings });
    settingsBtn.addEventListener('click', () => {
      if (settingsPanel.hidden) {
        openSlidePanel(settingsPanel);
        markSettingsOpen(true);
        tabs.find((tab) => tab.tabIndex === 0).focus();
      } else closeSettings();
    });
    document.getElementById('settingsPanelClose').addEventListener('click', closeSettings);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !settingsPanel.hidden && !resetDialog.open && !e.defaultPrevented) closeSettings();
    });
  }

  if (decodersBtn && decoderPanel) {
    renderChainSteps();

    const openPanel = () => {
      renderDecoderList();
      openSlidePanel(decoderPanel);
    };
    const closePanel = () => closeSlidePanel(decoderPanel);
    slidePanels.push({ el: decoderPanel, close: closePanel });

    decodersBtn.addEventListener('click', () => {
      if (decoderPanel.hidden) openPanel(); else closePanel();
    });
    decoderPanelClose.addEventListener('click', closePanel);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !decoderPanel.hidden) closePanel();
    });

    // Firefox (the only browser defining `browser`) ignores manifest sandbox
    // pages, so runCustomFunction has nowhere to eval.
    if (!fnRulesSupported) document.getElementById('decoderTypeFunction').hidden = true;

    decoderForm.querySelectorAll('input[name="decoderType"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        setRuleType(ruleType());
        scheduleRuleTest();
      });
    });
    decoderSampleEl.addEventListener('input', scheduleRuleTest);
    decoderCodeEl.addEventListener('input', scheduleRuleTest);
    decoderCancelBtn.addEventListener('click', () => {
      resetRuleForm();
      renderDecoderList();
    });

    decoderForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = decoderNameEl.value.trim();
      decoderNameEl.classList.toggle('input-error', !name);
      if (!name) return;
      const type = ruleType();
      const entry = {
        id: editingRuleId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        type,
        match: decoderMatchEl.value.trim(),
      };
      if (type === 'function') {
        const code = decoderCodeEl.value.trim();
        decoderCodeEl.classList.toggle('input-error', !code);
        if (!code) return;
        entry.code = code;
      } else {
        if (!chainSteps.length) {
          decoderChainStepsEl.classList.add('input-error');
          return;
        }
        decoderChainStepsEl.classList.remove('input-error');
        entry.steps = chainSteps.slice();
      }
      const idx = customDecoders.findIndex(x => x.id === entry.id);
      if (idx >= 0) customDecoders[idx] = entry; else customDecoders.push(entry);
      saveCustomDecoders();
      resetRuleForm();
      renderDecoderList();
    });
  }

  updateCount();
})();
