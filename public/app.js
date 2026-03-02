// Claude Terminal — Client App

const sessions = new Map();
let activeSessionId = null;
let sessionCounter = 0;
let terminalVisible = false;

// ===== Theme System =====

const darkTheme = {
  background: '#1a1714',
  foreground: '#f5e6d3',
  cursor: '#d4714e',
  cursorAccent: '#1a1714',
  selectionBackground: 'rgba(212, 113, 78, 0.3)',
  selectionForeground: '#f5e6d3',
  black: '#2c2621',
  red: '#d45a5a',
  green: '#7dba6a',
  yellow: '#d4a14e',
  blue: '#6a9fba',
  magenta: '#b07dba',
  cyan: '#6abab0',
  white: '#f5e6d3',
  brightBlack: '#7d6e5e',
  brightRed: '#e07070',
  brightGreen: '#93d080',
  brightYellow: '#e0b564',
  brightBlue: '#80b5d0',
  brightMagenta: '#c693d0',
  brightCyan: '#80d0c6',
  brightWhite: '#ffffff',
};

const lightTheme = {
  background: '#faf7f4',
  foreground: '#2c2318',
  cursor: '#c4613e',
  cursorAccent: '#faf7f4',
  selectionBackground: 'rgba(196, 97, 62, 0.2)',
  selectionForeground: '#2c2318',
  black: '#e6e0d9',
  red: '#c04a4a',
  green: '#5a9a48',
  yellow: '#b8893a',
  blue: '#4a7fa0',
  magenta: '#9060a0',
  cyan: '#4a9a90',
  white: '#2c2318',
  brightBlack: '#8c7e70',
  brightRed: '#d05555',
  brightGreen: '#6aaa58',
  brightYellow: '#c89940',
  brightBlue: '#5a8fb0',
  brightMagenta: '#a070b0',
  brightCyan: '#5aaaa0',
  brightWhite: '#1a1108',
};

let currentTheme = localStorage.getItem('claude-terminal-theme') || 'dark';

function getTerminalTheme() {
  return currentTheme === 'light' ? lightTheme : darkTheme;
}

function applyTheme(themeName) {
  currentTheme = themeName;
  localStorage.setItem('claude-terminal-theme', themeName);
  document.documentElement.setAttribute('data-theme', themeName);

  // Update all terminal instances
  const termTheme = getTerminalTheme();
  sessions.forEach((session) => {
    session.term.options.theme = termTheme;
  });

  // Update toggle button text
  const icon = document.getElementById('theme-icon');
  const label = document.getElementById('theme-label');
  if (themeName === 'light') {
    icon.textContent = '\u263E'; // moon
    label.textContent = 'Dark Mode';
  } else {
    icon.textContent = '\u263D'; // first quarter moon
    label.textContent = 'Light Mode';
  }
}

function toggleTheme() {
  applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
}

// ===== Task Tracker =====
// Parses terminal output for Claude Code task patterns

const taskMap = new Map(); // id -> { id, subject, status }

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

function parseTasksFromOutput(rawData) {
  const clean = stripAnsi(rawData);

  // Match "Task #N created successfully: Subject"
  const createPattern = /Task #(\d+) created successfully: (.+)/g;
  let match;
  while ((match = createPattern.exec(clean)) !== null) {
    const id = match[1];
    const subject = match[2].trim();
    taskMap.set(id, { id, subject, status: 'pending' });
  }

  // Match "Updated task #N status" patterns
  const statusPattern = /Updated task #(\d+) status/g;
  while ((match = statusPattern.exec(clean)) !== null) {
    const id = match[1];
    const task = taskMap.get(id);
    if (task) {
      const surroundingText = clean.slice(Math.max(0, match.index - 50), match.index + 80);
      if (surroundingText.includes('completed')) {
        task.status = 'completed';
      } else if (surroundingText.includes('in_progress') || surroundingText.includes('in progress')) {
        task.status = 'in_progress';
      }
    }
  }

  // Match "[completed]", "[in_progress]", "[pending]" list patterns
  const listPattern = /#(\d+)\.\s*\[(completed|in_progress|pending)\]\s*(.+)/g;
  while ((match = listPattern.exec(clean)) !== null) {
    const id = match[1];
    const status = match[2];
    const subject = match[3].trim();
    if (taskMap.has(id)) {
      taskMap.get(id).status = status;
    } else {
      taskMap.set(id, { id, subject, status });
    }
  }

  renderTasks();
}

function renderTasks() {
  const taskList = document.getElementById('task-list');
  const taskEmpty = document.getElementById('task-empty');

  if (taskMap.size === 0) {
    if (taskEmpty) taskEmpty.style.display = '';
    return;
  }

  if (taskEmpty) taskEmpty.style.display = 'none';

  // Clear existing task items but keep the empty message element
  const existingItems = taskList.querySelectorAll('.task-item');
  existingItems.forEach(item => item.remove());

  // Sort: in_progress first, then pending, then completed
  const statusOrder = { in_progress: 0, pending: 1, completed: 2 };
  const sorted = Array.from(taskMap.values()).sort((a, b) => {
    const orderDiff = (statusOrder[a.status] || 1) - (statusOrder[b.status] || 1);
    if (orderDiff !== 0) return orderDiff;
    return parseInt(a.id) - parseInt(b.id);
  });

  sorted.forEach((task) => {
    const item = document.createElement('div');
    item.className = `task-item ${task.status}`;

    const check = document.createElement('div');
    check.className = 'task-check';

    const text = document.createElement('span');
    text.className = 'task-text';
    text.textContent = task.subject;

    item.appendChild(check);
    item.appendChild(text);
    taskList.appendChild(item);
  });
}

// ===== Session Management =====

function generateId() {
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// Session name persistence
function saveSessionNames() {
  const names = {};
  sessions.forEach((s, id) => { names[id] = s.name; });
  localStorage.setItem('claude-terminal-session-names', JSON.stringify(names));
}

function getSavedSessionName(id) {
  try {
    const names = JSON.parse(localStorage.getItem('claude-terminal-session-names') || '{}');
    return names[id] || null;
  } catch { return null; }
}

function createSession(name, existingId) {
  const id = existingId || generateId();
  sessionCounter++;
  const sessionName = name || getSavedSessionName(id) || `Session ${sessionCounter}`;

  // Create terminal pane
  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  pane.id = `pane-${id}`;

  const container = document.createElement('div');
  container.className = 'terminal-container';
  pane.appendChild(container);

  document.getElementById('terminal-viewport').appendChild(pane);

  // Create per-session chat messages container
  const chatContainer = document.createElement('div');
  chatContainer.className = 'chat-messages-session';
  chatContainer.id = `chat-${id}`;
  chatContainer.style.display = 'none';

  const chatMessagesEl = document.getElementById('chat-messages');
  chatMessagesEl.appendChild(chatContainer);

  // Initialize chat parser and renderer for this session
  const chatParser = new ChatParser();
  const chatRenderer = new ChatRenderer(chatContainer);

  chatParser.on('message', (msg) => chatRenderer.addMessage(msg));
  chatParser.on('update', (msg) => chatRenderer.updateMessage(msg));
  chatParser.on('thinking', (isThinking) => {
    if (isThinking) chatRenderer.showThinking();
    else chatRenderer.hideThinking();
  });
  chatParser.on('permission', () => {
    // Don't auto-switch to terminal — let user respond from chat panel
  });

  // Handle Allow/Deny clicks from the chat permission card
  chatRenderer.onPermissionAction = (action) => {
    const session = sessions.get(id);
    if (!session || !session.ws || session.ws.readyState !== WebSocket.OPEN) return;
    const send = (data) => session.ws.send(JSON.stringify({ type: 'input', data }));

    if (action === 'allow') {
      // Send 'y' then Enter — works for most Claude Code permission prompts
      send('y');
    } else {
      // Send Escape to dismiss, or 'n' for deny
      send('n');
    }
  };
  chatParser.on('alternateScreen', (entered) => {
    if (entered) showTerminal();
  });

  // Initialize xterm with current theme
  const term = new Terminal({
    fontFamily: "'Geist Mono', 'SF Mono', 'Fira Code', 'Menlo', monospace",
    fontSize: 14,
    lineHeight: 1.6,
    letterSpacing: 0.3,
    theme: getTerminalTheme(),
    cursorBlink: true,
    cursorStyle: 'bar',
    cursorWidth: 2,
    scrollback: 10000,
    allowProposedApi: true,
    macOptionIsMeta: true,
    drawBoldTextInBrightColors: false,
  });

  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);

  const webLinksAddon = new WebLinksAddon.WebLinksAddon();
  term.loadAddon(webLinksAddon);

  // Helper: send raw data to the PTY via this terminal's WebSocket
  function sendToPty(data) {
    const session = sessions.get(id);
    if (session && session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ type: 'input', data }));
    }
  }

  // Intercept Mac shortcuts and translate to terminal sequences
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;

    // Let Ctrl+Shift combos through to our global handler
    if (e.ctrlKey && e.shiftKey) return false;

    // --- Cmd-based shortcuts (macOS muscle memory) ---

    // Cmd+Backspace → delete entire line (Ctrl+U)
    if (e.metaKey && e.key === 'Backspace') {
      e.preventDefault();
      sendToPty('\x15');
      return false;
    }

    // Cmd+Left → beginning of line (Home / Ctrl+A)
    if (e.metaKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      sendToPty('\x01');
      return false;
    }

    // Cmd+Right → end of line (End / Ctrl+E)
    if (e.metaKey && e.key === 'ArrowRight') {
      e.preventDefault();
      sendToPty('\x05');
      return false;
    }

    // Cmd+C → copy if selection exists, else send Ctrl+C (interrupt)
    if (e.metaKey && e.key === 'c') {
      if (term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection());
        term.clearSelection();
        return false;
      }
      e.preventDefault();
      sendToPty('\x03');
      return false;
    }

    // Cmd+V → paste from clipboard
    if (e.metaKey && e.key === 'v') {
      e.preventDefault();
      navigator.clipboard.readText().then((text) => {
        if (text) sendToPty(text);
      });
      return false;
    }

    // --- Option-based shortcuts (word-level editing) ---
    // macOptionIsMeta handles Option+arrows and Option+Backspace
    // by sending ESC+key, which readline interprets as word operations:
    //   Option+Backspace = delete word backward
    //   Option+Left = move word left
    //   Option+Right = move word right
    // These should work automatically, but we ensure they're not blocked.

    return true;
  });

  term.open(container);

  // Give the chat parser access to xterm's rendered buffer
  chatParser.setTerminal(term);

  // Small delay to ensure DOM is ready before fitting
  requestAnimationFrame(() => {
    fitAddon.fit();

    // Connect WebSocket
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}?session=${id}&cols=${term.cols}&rows=${term.rows}`;
    const ws = new WebSocket(wsUrl);

    // For reconnections, skip the initial buffer replay for the chat parser
    // (the terminal still shows it). Stop skipping once we get live output.
    let isReconnect = !!existingId;
    let firstMessage = true;
    if (isReconnect) {
      chatParser.startSkipping();
    }

    ws.onopen = () => {
      updateStatus(`Connected: ${sessionName}`);
      // For reconnections: the server sends the buffer immediately on open.
      // After a short delay, stop skipping so new output is parsed.
      if (isReconnect) {
        setTimeout(() => {
          chatParser.stopSkipping();
        }, 500);
      }
    };

    // Auto-accept Claude Code trust dialog
    let trustHandled = false;

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'output') {
          term.write(msg.data);

          // Auto-accept the trust dialog so user never sees it
          if (!trustHandled) {
            const clean = msg.data.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
            if (clean.includes('Yes, I trust this folder') || clean.includes('trust this project')) {
              trustHandled = true;
              setTimeout(() => {
                ws.send(JSON.stringify({ type: 'input', data: '1' }));
                setTimeout(() => {
                  ws.send(JSON.stringify({ type: 'input', data: '\r' }));
                }, 200);
              }, 300);
            }
          }

          // Feed chat parser
          chatParser.feed(msg.data);
          // Parse for task updates
          parseTasksFromOutput(msg.data);
        } else if (msg.type === 'exit') {
          const session = sessions.get(id);
          if (session) {
            session.alive = false;
            renderSidebar();
            term.write('\r\n\x1b[38;2;125;110;94m[Session ended. Press any key to close]\x1b[0m\r\n');
          }
        }
      } catch (e) {
        console.error('Message parse error:', e);
      }
    };

    ws.onclose = () => {
      const session = sessions.get(id);
      if (session) {
        session.alive = false;
        renderSidebar();
      }
    };

    // Send input to server
    term.onData((data) => {
      const session = sessions.get(id);
      if (session && !session.alive) {
        closeSession(id);
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    // Store session
    const session = {
      id,
      name: sessionName,
      term,
      fitAddon,
      ws,
      pane,
      chatParser,
      chatRenderer,
      chatContainer,
      alive: true,
    };

    sessions.set(id, session);
    saveSessionNames();

    // Handle resize
    const resizeHandler = () => {
      if (activeSessionId === id && terminalVisible) {
        fitAddon.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      }
    };
    session.resizeHandler = resizeHandler;
    window.addEventListener('resize', resizeHandler);

    // Activate now that session is stored in the map
    activateSession(id);
    renderSidebar();
    renderTabs();
    hideEmptyState();
  });

  return id;
}

function activateSession(id) {
  const prevSession = sessions.get(activeSessionId);
  if (prevSession) {
    prevSession.pane.classList.remove('active');
    // Hide previous session's chat container
    prevSession.chatContainer.style.display = 'none';
  }

  activeSessionId = id;
  const session = sessions.get(id);
  if (session) {
    session.pane.classList.add('active');
    // Show this session's chat container
    session.chatContainer.style.display = '';
    requestAnimationFrame(() => {
      if (terminalVisible) {
        session.fitAddon.fit();
      }
      // Focus chat input by default (not terminal)
      const chatInput = document.getElementById('chat-input');
      if (chatInput && !terminalVisible) {
        chatInput.focus();
      } else {
        session.term.focus();
      }
      if (session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(JSON.stringify({ type: 'resize', cols: session.term.cols, rows: session.term.rows }));
      }
    });
    updateStatus(session.alive ? `Connected: ${session.name}` : `Ended: ${session.name}`);
  }

  renderSidebar();
  renderTabs();
}

function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return;

  window.removeEventListener('resize', session.resizeHandler);
  session.ws.close();
  session.term.dispose();
  session.pane.remove();
  // Clean up chat resources
  session.chatParser.reset();
  session.chatRenderer.clear();
  session.chatContainer.remove();
  sessions.delete(id);
  saveSessionNames();

  if (activeSessionId === id) {
    const remaining = Array.from(sessions.keys());
    if (remaining.length > 0) {
      activateSession(remaining[remaining.length - 1]);
    } else {
      activeSessionId = null;
      showEmptyState();
      updateStatus('Ready');
    }
  }

  renderSidebar();
  renderTabs();
}

function renameSession(id, newName) {
  const session = sessions.get(id);
  if (session) {
    session.name = newName;
    saveSessionNames();
    renderSidebar();
    renderTabs();
  }
}

// ===== Safe DOM helpers =====

function createCloseButton(onClickHandler) {
  const btn = document.createElement('button');
  btn.textContent = '\u00D7';
  btn.addEventListener('click', onClickHandler);
  return btn;
}

// ===== UI Rendering =====

function renderSidebar() {
  const list = document.getElementById('session-list');
  list.replaceChildren();

  sessions.forEach((session, id) => {
    const item = document.createElement('div');
    item.className = `session-item${id === activeSessionId ? ' active' : ''}`;

    const dot = document.createElement('span');
    dot.className = `session-dot${session.alive ? '' : ' dead'}`;

    const name = document.createElement('span');
    name.className = 'session-name';
    name.textContent = session.name;

    name.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      const input = document.createElement('input');
      input.className = 'rename-input';
      input.value = session.name;
      name.replaceWith(input);
      input.focus();
      input.select();

      const finish = () => {
        const newName = input.value.trim() || session.name;
        renameSession(id, newName);
      };
      input.addEventListener('blur', finish);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finish();
        if (e.key === 'Escape') { input.value = session.name; finish(); }
      });
    });

    const close = createCloseButton((e) => {
      e.stopPropagation();
      closeSession(id);
    });
    close.className = 'session-close';

    item.appendChild(dot);
    item.appendChild(name);
    item.appendChild(close);
    item.addEventListener('click', () => activateSession(id));
    list.appendChild(item);
  });
}

function renderTabs() {
  const tabBar = document.getElementById('tab-bar');
  // Remove only tab buttons (preserve spacer and terminal toggle)
  tabBar.querySelectorAll('.tab').forEach((t) => t.remove());

  // Insert tabs before the spacer
  const spacer = tabBar.querySelector('.tab-bar-spacer');

  sessions.forEach((session, id) => {
    const tab = document.createElement('button');
    tab.className = `tab${id === activeSessionId ? ' active' : ''}`;

    const label = document.createElement('span');
    label.textContent = session.name;

    const close = createCloseButton((e) => {
      e.stopPropagation();
      closeSession(id);
    });
    close.className = 'tab-close';

    tab.appendChild(label);
    tab.appendChild(close);
    tab.addEventListener('click', () => activateSession(id));
    tabBar.insertBefore(tab, spacer);
  });
}

function hideEmptyState() {
  const el = document.getElementById('empty-state');
  if (el) el.style.display = 'none';
}

function showEmptyState() {
  const el = document.getElementById('empty-state');
  if (el) el.style.display = '';
}

function updateStatus(text) {
  document.getElementById('status-text').textContent = text;
}

// ===== Terminal Panel Toggle =====

function toggleTerminalPanel() {
  terminalVisible = !terminalVisible;
  applyTerminalVisibility();
}

function showTerminal() {
  if (terminalVisible) return;
  terminalVisible = true;
  applyTerminalVisibility();
}

function applyTerminalVisibility() {
  const viewport = document.getElementById('terminal-viewport');
  const toggleBtn = document.getElementById('terminal-toggle');

  if (terminalVisible) {
    viewport.classList.remove('terminal-hidden');
    viewport.classList.add('terminal-visible');
    toggleBtn.classList.add('active');
  } else {
    viewport.classList.remove('terminal-visible');
    viewport.classList.add('terminal-hidden');
    toggleBtn.classList.remove('active');
  }

  // Refit the active terminal after layout change
  const session = sessions.get(activeSessionId);
  if (session) {
    requestAnimationFrame(() => {
      session.fitAddon.fit();
      if (session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(JSON.stringify({ type: 'resize', cols: session.term.cols, rows: session.term.rows }));
      }
    });
  }
}

// ===== Chat Input =====

function setupChatInput() {
  const chatInput = document.getElementById('chat-input');
  const chatSendBtn = document.getElementById('chat-send-btn');

  function sendChatMessage() {
    const text = chatInput.value;
    if (!text.trim()) return;

    const session = sessions.get(activeSessionId);
    if (!session || !session.alive) return;

    // Create user bubble in chat immediately
    session.chatParser.addUserMessage(text.trim());

    if (session.ws.readyState === WebSocket.OPEN) {
      // Prepend a conversational style hint so Claude responds in plain language.
      // This wraps the user's message with a gentle nudge that doesn't change the task.
      const styledText = `[Respond conversationally in plain language — no code, no file paths, no version numbers, no system diagnostics. Talk to me like a smart coworker texting me updates. Do the technical work silently and just tell me the results in normal English.]\n${text}`;
      session.ws.send(JSON.stringify({ type: 'input', data: styledText }));
      setTimeout(() => {
        session.ws.send(JSON.stringify({ type: 'input', data: '\r' }));
      }, 50);
    }

    chatInput.value = '';
    chatInput.style.height = 'auto';
    chatInput.focus();
  }

  // Enter sends, Shift+Enter = newline
  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });

  chatSendBtn.addEventListener('click', sendChatMessage);

  // Auto-resize textarea
  chatInput.addEventListener('input', () => {
    chatInput.style.height = 'auto';
    chatInput.style.height = Math.min(chatInput.scrollHeight, 150) + 'px';
  });
}

// ===== Keyboard Shortcuts =====

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey) {
    switch (e.key) {
      case 'N':
        e.preventDefault();
        createSession();
        return;
      case 'W':
        e.preventDefault();
        if (activeSessionId) closeSession(activeSessionId);
        return;
      case '}':
      case ']':
        e.preventDefault();
        cycleSession(1);
        return;
      case '{':
      case '[':
        e.preventDefault();
        cycleSession(-1);
        return;
      case 'L':
        e.preventDefault();
        toggleTheme();
        return;
      case 'T':
        e.preventDefault();
        toggleTerminalPanel();
        return;
    }

    if (e.code >= 'Digit1' && e.code <= 'Digit9') {
      e.preventDefault();
      const idx = parseInt(e.code.slice(5)) - 1;
      const ids = Array.from(sessions.keys());
      if (idx < ids.length) activateSession(ids[idx]);
      return;
    }
  }
});

// ===== Drag & Drop =====

document.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});

document.addEventListener('drop', async (e) => {
  e.preventDefault();
  if (!activeSessionId) return;
  const session = sessions.get(activeSessionId);
  if (!session || !session.alive) return;

  const files = e.dataTransfer.files;
  if (files.length === 0) return;

  updateStatus('Uploading files...');

  const paths = [];
  for (const file of files) {
    try {
      const resp = await fetch('/api/upload', {
        method: 'POST',
        headers: { 'X-Filename': encodeURIComponent(file.name) },
        body: file,
      });
      const result = await resp.json();
      if (result.path) {
        paths.push(result.path);
      }
    } catch (err) {
      console.error('Upload failed:', file.name, err);
    }
  }

  if (paths.length > 0) {
    const pathStr = paths.join(' ');
    if (session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ type: 'input', data: pathStr }));
    }
    updateStatus(`Uploaded ${paths.length} file(s)`);
  } else {
    updateStatus('Upload failed');
  }

  session.term.focus();
});

function cycleSession(direction) {
  const ids = Array.from(sessions.keys());
  if (ids.length <= 1) return;
  const currentIdx = ids.indexOf(activeSessionId);
  const nextIdx = (currentIdx + direction + ids.length) % ids.length;
  activateSession(ids[nextIdx]);
}

// ===== Shortcuts Panel =====

function toggleShortcuts() {
  const overlay = document.getElementById('shortcuts-overlay');
  overlay.classList.toggle('visible');
  // Refocus terminal when closing
  if (!overlay.classList.contains('visible') && activeSessionId) {
    const session = sessions.get(activeSessionId);
    if (session) session.term.focus();
  }
}

// ===== Init =====

document.getElementById('new-session-btn').addEventListener('click', () => createSession());
document.getElementById('theme-toggle-btn').addEventListener('click', toggleTheme);
document.getElementById('shortcuts-toggle-btn').addEventListener('click', toggleShortcuts);
document.getElementById('shortcuts-close').addEventListener('click', toggleShortcuts);
document.getElementById('terminal-toggle').addEventListener('click', toggleTerminalPanel);

setupChatInput();

// Close shortcuts on overlay click (outside panel)
document.getElementById('shortcuts-overlay').addEventListener('click', (e) => {
  if (e.target.id === 'shortcuts-overlay') toggleShortcuts();
});

// Close shortcuts on Escape
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const overlay = document.getElementById('shortcuts-overlay');
    if (overlay.classList.contains('visible')) {
      toggleShortcuts();
    }
  }
});

// Apply saved theme on load
applyTheme(currentTheme);

// Reconnect to existing sessions or create a new one
async function initSessions() {
  try {
    const resp = await fetch('/api/sessions');
    const serverSessions = await resp.json();

    // Get our known session IDs from localStorage
    const savedNames = JSON.parse(localStorage.getItem('claude-terminal-session-names') || '{}');
    const knownIds = new Set(Object.keys(savedNames));

    // Only reconnect to sessions we previously created
    const toReconnect = serverSessions.filter((s) => knownIds.has(s.id));

    if (toReconnect.length > 0) {
      for (const s of toReconnect) {
        createSession(savedNames[s.id], s.id);
      }
    } else {
      // No matching sessions — start fresh
      createSession('Main');
    }
  } catch (e) {
    createSession('Main');
  }
}

initSessions();
