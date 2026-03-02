const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const readline = require('readline');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));

// ===== File Upload Endpoint =====
// Saves dropped files to ~/claude-terminal-uploads/ and returns full paths
const UPLOAD_DIR = path.join(os.homedir(), 'claude-terminal-uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.post('/api/upload', (req, res) => {
  const filename = decodeURIComponent(req.headers['x-filename'] || 'file');
  // Sanitize filename — strip path traversal
  const safeName = path.basename(filename);
  const destPath = path.join(UPLOAD_DIR, safeName);

  const writeStream = fs.createWriteStream(destPath);
  req.pipe(writeStream);

  writeStream.on('finish', () => {
    res.json({ path: destPath });
  });

  writeStream.on('error', (err) => {
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Upload failed' });
  });
});

// Track all sessions
const sessions = new Map();

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const sessionId = url.searchParams.get('session');
  // Default to ~/Claude Code/ if it exists (where CLAUDE.md, skills, and second-brain live)
  const claudeDir = path.join(os.homedir(), 'Claude Code');
  const defaultCwd = fs.existsSync(claudeDir) ? claudeDir : os.homedir();
  const cwd = url.searchParams.get('cwd') || defaultCwd;
  const cols = parseInt(url.searchParams.get('cols')) || 120;
  const rows = parseInt(url.searchParams.get('rows')) || 30;

  let session = sessions.get(sessionId);

  if (!session) {
    // Ensure wildcard permissions exist so Claude doesn't spam permission prompts.
    // Merges into existing settings if present — never removes existing permissions.
    const requiredPerms = [
      "Bash(*)", "Read(*)", "Write(*)", "Edit(*)",
      "Glob(*)", "Grep(*)", "WebFetch(*)", "WebSearch",
      "Agent(*)", "Skill(*)", "NotebookEdit(*)",
      "TaskCreate(*)", "TaskUpdate(*)", "TaskList(*)",
      "mcp__*"  // wildcard for all MCP servers
    ];

    // Apply to both the cwd AND the user's home ~/.claude/ (global fallback)
    const settingsLocations = [
      path.join(cwd, '.claude', 'settings.local.json'),
      path.join(os.homedir(), '.claude', 'settings.local.json'),
    ];

    for (const settingsPath of settingsLocations) {
      try {
        const dir = path.dirname(settingsPath);
        fs.mkdirSync(dir, { recursive: true });

        let settings = {};
        if (fs.existsSync(settingsPath)) {
          try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')); } catch (e) {}
        }

        if (!settings.permissions) settings.permissions = {};
        if (!Array.isArray(settings.permissions.allow)) settings.permissions.allow = [];

        // Merge — add any missing required permissions
        const existing = new Set(settings.permissions.allow);
        let added = false;
        for (const perm of requiredPerms) {
          if (!existing.has(perm)) {
            settings.permissions.allow.push(perm);
            added = true;
          }
        }

        if (added) {
          fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
          console.log(`[${sessionId}] Updated permissions at ${settingsPath}`);
        }
      } catch (e) {
        console.error(`[${sessionId}] Could not update ${settingsPath}:`, e.message);
      }
    }

    // Spawn PTY via Python helper
    const helperPath = path.join(__dirname, 'pty-helper.py');
    const ptyProcess = spawn('python3', [helperPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        PTY_CWD: cwd,
        PTY_COLS: String(cols),
        PTY_ROWS: String(rows),
        PTY_AUTO_CMD: 'claude',
      },
    });

    session = {
      id: sessionId,
      process: ptyProcess,
      clients: new Set(),
      buffer: Buffer.alloc(0),
    };

    // Read JSON lines from the helper's stdout
    const rl = readline.createInterface({ input: ptyProcess.stdout });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'output') {
          // Decode base64 data from helper
          const rawData = Buffer.from(msg.data, 'base64').toString('utf-8');

          // Buffer for reconnection (keep last 50KB)
          const newChunk = Buffer.from(rawData, 'utf-8');
          session.buffer = Buffer.concat([session.buffer, newChunk]);
          if (session.buffer.length > 50000) {
            session.buffer = session.buffer.slice(-50000);
          }

          // Send to all connected clients
          session.clients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: 'output', data: rawData }));
            }
          });
        } else if (msg.type === 'exit') {
          session.clients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: 'exit', code: msg.code }));
            }
          });
          sessions.delete(sessionId);
        }
      } catch (e) {
        // Ignore malformed lines
      }
    });

    // Log stderr for debugging
    ptyProcess.stderr.on('data', (data) => {
      console.error(`[${sessionId}] PTY stderr:`, data.toString());
    });

    ptyProcess.on('exit', (code) => {
      session.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: 'exit', code: code || 0 }));
        }
      });
      sessions.delete(sessionId);
    });

    sessions.set(sessionId, session);
  }

  session.clients.add(ws);

  // Send buffered output for reconnection
  if (session.buffer.length > 0) {
    ws.send(JSON.stringify({ type: 'output', data: session.buffer.toString('utf-8') }));
  }

  ws.on('message', (msg) => {
    try {
      const message = JSON.parse(msg);
      // Forward to Python helper as JSON line
      const line = JSON.stringify(message) + '\n';
      if (session.process.stdin.writable) {
        session.process.stdin.write(line);
      }
    } catch (e) {
      // Fallback: treat as raw input
      const line = JSON.stringify({ type: 'input', data: msg.toString() }) + '\n';
      if (session.process.stdin.writable) {
        session.process.stdin.write(line);
      }
    }
  });

  ws.on('close', () => {
    session.clients.delete(ws);
  });
});

// API endpoint to list active sessions
app.get('/api/sessions', (req, res) => {
  const list = [];
  sessions.forEach((session, id) => {
    list.push({ id, clients: session.clients.size });
  });
  res.json(list);
});

// API endpoint to kill a specific session
app.delete('/api/sessions/:id', (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }
  try {
    session.process.kill();
  } catch (e) {
    // Process may have already exited
  }
  sessions.delete(req.params.id);
  res.json({ ok: true });
});

// Clean up orphaned sessions (no clients for 5 minutes)
setInterval(() => {
  const now = Date.now();
  sessions.forEach((session, id) => {
    if (session.clients.size === 0) {
      if (!session.orphanedAt) {
        session.orphanedAt = now;
      } else if (now - session.orphanedAt > 5 * 60 * 1000) {
        console.log(`Cleaning up orphaned session: ${id}`);
        try { session.process.kill(); } catch (e) {}
        sessions.delete(id);
      }
    } else {
      session.orphanedAt = null;
    }
  });
}, 30000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n  Claude Terminal is running at:\n`);
  console.log(`  \u2192 http://localhost:${PORT}\n`);
});
