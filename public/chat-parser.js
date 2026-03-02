// Chat Parser — Extracts chat messages from the xterm.js rendered buffer
//
// Strategy: Read the terminal's rendered text (not raw bytes) and search
// for the user's message to find where the response starts. This avoids
// all cursor positioning / line number tracking issues.
//
// Flow:
// 1. User sends message → record the text, start polling
// 2. Each poll: read last 200 lines from xterm buffer, search for user's
//    message line (❯ user text), extract everything after it
// 3. Filter TUI noise, display as chat bubble
// 4. Auto-finalize after 2s of no content changes

class ChatParser {
  constructor() {
    this.term = null;
    this.messages = [];
    this.msgIdCounter = 0;
    this.listeners = [];

    // State
    this.ready = false;
    this.waitingForResponse = false;
    this.currentAssistant = null;

    // Buffer polling
    this.lastUserText = '';
    this.pollTimer = null;
    this.finalizeTimer = null;
    this.lastExtracted = '';

    // Raw feed state (minimal)
    this.skipBuffer = false;
    this.inAlternateScreen = false;
    this._lastPermissionText = '';
  }

  setTerminal(term) {
    this.term = term;
  }

  on(event, callback) {
    this.listeners.push({ event, callback });
  }

  emit(event, data) {
    for (const l of this.listeners) {
      if (l.event === event) l.callback(data);
    }
  }

  nextId() {
    return `msg-${++this.msgIdCounter}`;
  }

  // === User sends a message from the chat input ===
  addUserMessage(text) {
    clearTimeout(this.finalizeTimer);
    this.stopPolling();
    this.finalizeAssistant();

    const msg = {
      id: this.nextId(),
      type: 'user',
      content: text,
      timestamp: Date.now(),
      isStreaming: false,
    };
    this.messages.push(msg);
    this.emit('message', msg);

    this.waitingForResponse = true;
    this.lastUserText = text.trim();
    this.lastExtracted = '';
    this.emit('thinking', true);

    // Start polling the rendered buffer for Claude's response
    if (this.term) {
      this.startPolling();
    }
  }

  // === Buffer polling ===
  startPolling() {
    this.stopPolling();
    this.pollTimer = setInterval(() => this.pollBuffer(), 300);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  pollBuffer() {
    if (!this.term || this.inAlternateScreen) return;
    if (!this.waitingForResponse && !this.currentAssistant) {
      this.stopPolling();
      return;
    }

    // Read last 200 lines from the rendered xterm buffer
    const buf = this.term.buffer.active;
    const totalLines = buf.baseY + this.term.rows;
    const startRead = Math.max(0, totalLines - 200);

    const lines = [];
    for (let i = startRead; i < totalLines; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }

    // Search bottom-up for the user's message
    // Try multiple prompt characters since Claude Code may use different ones
    const searchText = this.lastUserText.split('\n')[0].slice(0, 50);
    let msgIdx = -1;

    // First pass: look for prompt char + user text on same line
    const promptChars = ['❯', '\u276F', '›', '\u203A', '>'];
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line.includes(searchText)) {
        for (const ch of promptChars) {
          if (line.includes(ch)) {
            msgIdx = i;
            break;
          }
        }
        if (msgIdx >= 0) break;
      }
    }

    // Fallback: just find the user's text (no prompt char required)
    if (msgIdx < 0 && searchText.length >= 3) {
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].includes(searchText)) {
          msgIdx = i;
          break;
        }
      }
    }

    if (msgIdx < 0) {
      // Debug: log what we're seeing so we can diagnose
      if (!this._debugLogged) {
        this._debugLogged = true;
        const nonEmpty = lines.filter(l => l.trim()).slice(-20);
        console.log('[ChatParser] Could not find user text:', JSON.stringify(searchText));
        console.log('[ChatParser] Last 20 non-empty buffer lines:', nonEmpty);
      }
      return;
    }
    this._debugLogged = false;

    // Everything after the user's message line is the response area.
    // (User echo detection is handled in filterNoise for robustness)
    const responseLines = lines.slice(msgIdx + 1);
    const rawText = responseLines.join('\n');

    // No change since last poll
    if (rawText === this.lastExtracted) return;
    this.lastExtracted = rawText;

    // Check for permission prompts in the rendered buffer (more reliable than raw feed)
    const permCheck = rawText.toLowerCase();
    const hasPermission = (permCheck.includes('do you want to proceed') ||
                           (permCheck.includes('allow') && permCheck.includes('deny')) ||
                           permCheck.includes('(y/n)') ||
                           permCheck.includes('command substitution') ||
                           permCheck.includes('wants to run') ||
                           permCheck.includes('wants to execute'));
    if (hasPermission && this._lastPermissionText !== rawText) {
      this._lastPermissionText = rawText;

      // Extract a clean description: find the command and the warning
      const meaningful = responseLines
        .map(l => l.trim())
        .filter(l => l && !/^[❯›]/.test(l) && !/^[✻✢·✳✶✽•✱]/.test(l))
        .slice(0, 8);
      const description = meaningful.join('\n');

      const msg = {
        id: this.nextId(),
        type: 'permission',
        content: description,
        timestamp: Date.now(),
        isStreaming: false,
      };
      this.messages.push(msg);
      this.emit('message', msg);
      this.emit('permission', msg);
    }

    // Filter TUI noise from rendered text (pass user text for echo detection)
    const cleaned = this.filterNoise(rawText, this.lastUserText);

    // Debug: log what filterNoise is doing
    if (!cleaned && rawText.trim()) {
      const nonEmptyResponse = responseLines.filter(l => l.trim()).slice(0, 10);
      console.log('[ChatParser] filterNoise returned empty! Response lines:', nonEmptyResponse);
    }

    if (!cleaned) return; // All noise (thinking indicator) — keep waiting

    // Guard against content regression: if we already have substantial content
    // and the new "content" is much shorter, it's likely a thinking indicator
    // for a NEW interaction leaking into our response area. Finalize instead.
    if (this.currentAssistant && this.currentAssistant.content.length > 50
        && cleaned.length < this.currentAssistant.content.length * 0.3) {
      console.log('[ChatParser] Content regressed, finalizing:', cleaned.slice(0, 60));
      this.finalizeAssistant();
      this.waitingForResponse = false;
      this.stopPolling();
      this.emit('thinking', false);
      return;
    }

    this.emit('thinking', false);

    // Replace full content each poll (buffer gives complete text, not chunks)
    if (this.currentAssistant) {
      this.currentAssistant.content = cleaned;
      this.emit('update', this.currentAssistant);
    } else {
      this.currentAssistant = {
        id: this.nextId(),
        type: 'assistant',
        content: cleaned,
        timestamp: Date.now(),
        isStreaming: true,
      };
      this.messages.push(this.currentAssistant);
      this.emit('message', this.currentAssistant);
    }

    // Auto-finalize after 2s of no content changes
    clearTimeout(this.finalizeTimer);
    this.finalizeTimer = setTimeout(() => {
      this.finalizeAssistant();
      this.waitingForResponse = false;
      this.stopPolling();
      this.emit('thinking', false);
    }, 2000);
  }

  // === Raw data feed — minimal state detection only ===
  feed(rawData) {
    if (rawData.includes('\x1b[?1049h')) {
      this.inAlternateScreen = true;
      this.emit('alternateScreen', true);
      return;
    }
    if (rawData.includes('\x1b[?1049l')) {
      this.inAlternateScreen = false;
      this.emit('alternateScreen', false);
      return;
    }

    if (!this.ready) {
      const hasPrompt = rawData.includes('\u276F') || rawData.includes('❯');
      if (hasPrompt) {
        this.ready = true;
        this.emit('ready', true);
      }
    }

    if (this.skipBuffer) return;
    const clean = rawData.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
    const hasPermission = /allow.*deny|deny.*allow/i.test(clean) ||
                          /\(y\/n\)/i.test(clean) ||
                          /Do you want to proceed/i.test(clean) ||
                          /wants to (run|execute|read|write|edit|delete)/i.test(clean);
    if (hasPermission) {
      // Extract a clean description of what's being requested
      let description = clean.trim()
        .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')  // extra ANSI cleanup
        .split('\n')
        .filter(l => l.trim())
        .slice(0, 5)  // limit to first 5 meaningful lines
        .join('\n');

      const msg = {
        id: this.nextId(),
        type: 'permission',
        content: description,
        timestamp: Date.now(),
        isStreaming: false,
      };
      this.messages.push(msg);
      this.emit('message', msg);
      this.emit('permission', msg);
    }
  }

  finalizeAssistant() {
    if (this.currentAssistant && this.currentAssistant.isStreaming) {
      this.currentAssistant.isStreaming = false;
      this.emit('update', this.currentAssistant);
    }
    this.currentAssistant = null;
  }

  // === Filter TUI noise from rendered buffer text ===
  // Text is already clean (proper spacing, no ANSI) from xterm.js
  filterNoise(text, userText) {
    if (!text) return '';

    // Build user text fragments for echo detection.
    // Split the user's message into chunks that could appear as wrapped lines.
    const userLower = (userText || '').toLowerCase();
    // Also split into words and build sliding windows of 4+ consecutive words
    const userWords = userLower.split(/\s+/).filter(w => w.length > 0);
    const userChunks = new Set();
    // Add the full text and any substring of 5+ words
    if (userLower.length >= 5) userChunks.add(userLower);
    for (let i = 0; i < userWords.length; i++) {
      for (let len = 4; len <= Math.min(userWords.length - i, 12); len++) {
        userChunks.add(userWords.slice(i, i + len).join(' '));
      }
    }

    return text
      .split('\n')
      .map((line) => {
        // Strip Claude Code output markers but KEEP the text after them
        // ⎿ = output continuation marker, ⏺/● = response start marker
        return line.replace(/^(\s*)[⎿]\s?/, '$1').replace(/^(\s*)[⏺●]\s*/, '$1');
      })
      .filter((line) => {
        const t = line.trim();
        if (!t) return false;

        // User message echo detection — if this line is a fragment of what the
        // user typed (terminal line wrapping causes partial echoes)
        if (userChunks.size > 0) {
          const tLower = t.toLowerCase();
          // Exact match or the line is a substring of user text
          if (tLower.length >= 5 && userLower.includes(tLower)) return false;
          // Or user text contains this line's content (wrapped continuation)
          for (const chunk of userChunks) {
            if (chunk === tLower) return false;
          }
        }

        // Very short fragments (rendering artifacts, garbled partial lines)
        // 3 chars or less that aren't meaningful punctuation or words
        if (t.length <= 3 && !/^(yes|no|ok|hi|hey|i|a|do)$/i.test(t)) return false;

        // Prompt lines
        if (/^[❯›\u276F]/.test(t)) return false;

        // Style hint prefix injected by app.js (should never appear in chat)
        if (/^\[Respond conversationally/i.test(t)) return false;
        if (/Talk to me like a smart coworker/i.test(t)) return false;
        if (/Do the technical work silently/i.test(t)) return false;

        // "Esc to interrupt" and partial renders like "sc to interrupt"
        if (/sc to interrupt/i.test(t)) return false;
        if (/to interrupt/i.test(t) && t.length < 25) return false;

        // Thinking / spinner indicators — match spinner chars (with or without text)
        // ✱ Sublimating... / · Thinking... / + Fermenting… etc.
        if (/^[✻✢·✳✶✽✷✸✹✺•✱✲✴✵✶✷✸✹✺⊹⋆×☆★◆◇○◎]+\s/i.test(t) && t.length < 80) return false;
        if (/^[✻✢·✳✶✽✷✸✹✺•✱✲✴✵✶✷✸✹✺⊹⋆×☆★◆◇○◎+]+(\s*\.{0,3})?$/.test(t)) return false;
        if (/\(thinking\)/i.test(t)) return false;
        if (/^(Cogitated|Thought|Pondered|Reasoned) for /i.test(t)) return false;
        // Partial renders of "(thought for Xs)" like "u hought for 1s)"
        if (/hought for \d/i.test(t)) return false;
        if (/thought for \d/i.test(t)) return false;
        // Claude Code uses many creative "thinking" words — catch the pattern:
        // A single capitalized word optionally followed by ... or …
        if (/^[A-Z][a-z]{3,20}(ing|ting|ling|ning|ping|zing|sing)(…|\.{2,3})?$/i.test(t)) return false;
        // Also catch "+ Sublimating..." format (+ is used as spinner in some contexts)
        if (/^[+]\s+[A-Z][a-z]+(…|\.{2,3})?$/.test(t)) return false;
        // Standalone "Running…" / "Searching…" etc. that survived ⎿ prefix strip
        if (/^(Running|Searching|Loading|Fetching|Thinking|Processing|Checking|Scanning|Resolving|Installing)(…|\.{2,3})?$/i.test(t)) return false;

        // Tool activity lines
        if (/^(Read|Searched|Loaded|Updated|Created|Wrote|Deleted) \d/i.test(t)) return false;
        if (/^Loaded .+\.(md|json|js|ts|py|css|html)/i.test(t)) return false;
        if (/^(Added|Removed) \d+ line/i.test(t)) return false;
        if (/ctrl\+o/i.test(t)) return false;
        if (/^\+\d+ lines?/i.test(t)) return false; // "+2 lines (ctrl+o to expand)"
        if (/\(thought for \d+s?\)/i.test(t)) return false;
        // Box-drawing / tool output frames / horizontal rules
        if (/^[╭╮╰╯│─┌┐└┘├┤┬┴┼┃━╋⌐¬]/.test(t)) return false;
        if (/^[─━═]+$/.test(t)) return false; // solid horizontal lines
        // Garbled lines that are mostly special chars / box-drawing (rendering artifacts)
        if (/[─━═╭╮╰╯│┃┌┐└┘├┤┬┴┼]/.test(t) && t.replace(/[a-zA-Z0-9\s]/g, '').length > t.length * 0.5) return false;
        if (/^Update\s*\(/.test(t)) return false;
        // Diff lines: "21 ---", "23 +## text"
        if (/^\d+\s+[-+]/.test(t)) return false;
        // Bare line numbers from diffs
        if (/^\d+$/.test(t) && t.length <= 5) return false;
        if (/^\[Image\s*#?\d+\]/i.test(t)) return false;

        // MCP / tool call noise
        if (/\(MCP\)/.test(t)) return false;
        if (/^(clickup|github|slack|supabase|vercel|gmail|linear)\s*[-–]\s/i.test(t)) return false;
        if (/^(Running|Loading|Searching|Fetching|Connecting|Executing)\.{2,3}$/i.test(t)) return false;

        // Tool invocations: Bash(...), Read(...), Write(...), etc.
        if (/^(Bash|Read|Write|Edit|Glob|Grep|Agent|Skill|WebFetch|WebSearch|TodoWrite|NotebookEdit|TaskCreate|TaskUpdate|TaskList)\s*\(/i.test(t)) return false;
        if (/^(Bash|Read|Write|Edit|Glob|Grep|Agent|Skill)\s+(command|file|tool|operation)/i.test(t)) return false;

        // Shell commands (from tool output or inline in response)
        if (/^(cd|ls|cat|git|npm|yarn|pip|python3?|node|curl|wget|mkdir|rm|cp|mv|chmod|echo|export|source|brew)\s/i.test(t)) return false;
        // Shell syntax fragments: &&, $(...), pipes, --flags
        if (/\$\(/.test(t) && /\)/.test(t)) return false;  // $(command substitution)
        if (/&&/.test(t) && /(echo|git|node|npm|curl|ls|cat|cd)\b/.test(t)) return false;
        if (/--version/.test(t)) return false;
        if (/^esc\s/i.test(t)) return false;  // "esc " prefix from garbled "Esc to interrupt"

        // Permission prompts and system warnings
        if (/^Do you want to (proceed|continue|allow)/i.test(t)) return false;
        if (/^\d+\.\s*(Yes|No|Allow|Deny|Skip|Cancel)$/i.test(t)) return false;
        if (/^Command contains/i.test(t)) return false;
        if (/backslash.escaped/i.test(t)) return false;
        if (/alter command parsing/i.test(t)) return false;
        if (/^Pull latest/i.test(t)) return false;
        if (/^Already up to date/i.test(t)) return false;

        // JSON / API response data
        if (/^\{.*"[\w_]+":\s*/.test(t)) return false;
        if (/^\{$/.test(t) || /^\},?$/.test(t)) return false;
        if (/^\[$/.test(t) || /^\],?$/.test(t)) return false;
        // Any JSON key-value line: "some_key": value
        if (/^"[\w_]+":\s/.test(t)) return false;
        if (/^\|\s*[\{"\[]/.test(t)) return false;

        // File paths and directory references
        if (/^[.~\/].*\.(md|json|js|ts|py|css|html|yml|yaml|txt|sh|cfg|toml|lock)\b/i.test(t)) return false;
        if (/^\.\.\//.test(t)) return false;
        if (/^(Code|shared-brain|second-brain|comms|skills|inbox|outbox|logs|public|src|node_modules|archive)\//i.test(t)) return false;
        // Paths with {old => new} git rename syntax
        if (/^(comms|shared-brain|second-brain)\//.test(t)) return false;
        if (/^create mode \d+/i.test(t)) return false;
        if (/^(Enumerating|Counting|Compressing|Writing|Delta|Total) objects/i.test(t)) return false;

        // Git commands and output
        if (/^commit -m/i.test(t)) return false;
        if (/^\[(main|master|develop|HEAD|[\w/-]+)\s+[a-f0-9]{6,}\]/i.test(t)) return false;
        if (/^[a-f0-9]{7}\.\.[a-f0-9]{7}/.test(t)) return false;
        if (/^To (https:\/\/|git@)/i.test(t)) return false;
        if (/^(pushed|pulled|merged|rebased)/i.test(t) && t.length < 30) return false;
        // Git diff stats: "1 file changed, 0 insertions(+), 0 deletions(-)"
        if (/files? changed/i.test(t) && /(insertion|deletion)/i.test(t)) return false;
        // Garbled version: "1pfileichanged" etc.
        if (/\d+p?file.?i?changed/i.test(t)) return false;
        if (/insertions?\(\+\)/i.test(t)) return false;
        if (/deletions?\(-\)/i.test(t)) return false;
        // Git rename output
        if (/^rename\s+/i.test(t)) return false;
        // Git branch/path references with => arrow
        if (/\{.*=>.*\}/.test(t)) return false;

        // Numbered file content (Read tool showing file contents)
        if (/^\d+\s+(From|Date|Type|Priority|Subject|To|Needs response|Author|Message):\s/i.test(t)) return false;

        // Tool narration (Claude describing process, not giving final answer)
        if (/^(Let me|I'll|I will) (sync|load|search|check|look up|find|query|fetch|pull|get|connect|use|read|write|run|execute|call|invoke|open|access|grab|scan|start|try|switch) /i.test(t)) return false;
        if (/Let me (search|try|check|look for|find|query|use a different|switch)/i.test(t) && t.length < 100) return false;
        if (/^That (only|just) (returned|gave|found|showed)/i.test(t)) return false;
        if (/only returned (a |no |\d)/i.test(t)) return false;
        if (/tools? (are |is )?(loaded|available|connected|ready)/i.test(t)) return false;
        if (/^(Searching|Checking|Looking|Fetching|Loading|Querying|Connecting|Scanning|Reading|Pulling|Syncing|Processing|Parsing|Resolving|Compiling|Building|Installing|Deploying|Migrating)/i.test(t) && t.length < 60) return false;

        // More process narration
        if (/^(I found|I see|I notice|I can see|I'm seeing|Looking at|Based on the) /i.test(t) && /\.(md|json|js|ts|py|css|html|log|yml|yaml)/.test(t)) return false;
        if (/^(The file|This file|That file|The output|The error|The log|The response) (shows?|contains?|says?|indicates?|has) /i.test(t)) return false;
        if (/^(Here'?s|Here is) (the|what I) (output|result|error|log|file|content|diff|response)/i.test(t)) return false;
        if (/^Now (let me|I'll|I will|I need to|running|checking)/i.test(t)) return false;

        // Technical fragments
        if (/^count:\s*\d+/i.test(t)) return false;
        if (/^(mode|index|blob|tree):\s/i.test(t)) return false;
        // "pushed." / "pushed to origin" but keep "Done. Message sent and pushed."
        if (/^(pushed|committed|staged|rebased)\b/i.test(t) && t.length < 40) return false;

        // Supabase / API / DB output
        if (/^(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE)\s/i.test(t)) return false;
        if (/^\d+ rows? (affected|returned|selected|inserted|updated|deleted)/i.test(t)) return false;
        if (/^(Error|Warning|Notice):\s/i.test(t) && t.length < 80) return false;

        // URLs and technical references (standalone URLs, not inline in sentences)
        if (/^https?:\/\/\S+$/i.test(t)) return false;

        // Co-authored-by / commit metadata
        if (/^Co-Authored-By:/i.test(t)) return false;
        if (/^Merge (branch|pull request|remote)/i.test(t)) return false;

        // File listings and directory output
        if (/^\s*(├|└|│|──|─)/.test(t)) return false;
        if (/^\d+\s+(files? changed|insertion|deletion)/i.test(t)) return false;

        // Claude Code status line and cost info
        if (/^[\d,]+\s*tokens?/i.test(t)) return false;
        if (/^\$[\d.]+/i.test(t)) return false;
        if (/^API (cost|usage|calls?)/i.test(t)) return false;

        // ===== SYSTEM DIAGNOSTICS / STATUS CHECKS =====
        // Version numbers: v2.39.5, v25.4.0, zsh 5.9, etc.
        if (/\bv\d+\.\d+\.\d+\b/.test(t) && t.length < 80) return false;
        if (/\b(zsh|bash|sh|fish)\s+\d+\.\d+/i.test(t)) return false;
        // System check lines with ✅/❌/✓/✗
        if (/[✅❌✓✗☑☒⬜🟢🔴]/.test(t) && /(version|connected|working|installed|available|running|active|enabled|disabled|found|missing|ok|fail)/i.test(t)) return false;
        // Bullet-point status lists: "• Git — v2.39.5", "• ClickUp — connected"
        if (/^[•●○▪▸-]\s*(Filesystem|Git|Node|Disk|Shell|NPM|Yarn|Python|Ruby|Docker|Homebrew|Supabase|ClickUp|Gmail|Vercel|Slack|GitHub|API|MCP|Server|Database|DB|Redis|Port|Memory|CPU)\b/i.test(t)) return false;
        // Status words at end of line after dash/colon: "Git — v2.39.5", "ClickUp — connected"
        if (/\s[—–-]\s*(connected|working|operational|active|running|installed|ready|ok|enabled|v\d)/i.test(t)) return false;
        // "X GB free", "X MB used", disk/memory stats
        if (/\d+(\.\d+)?\s*(GB|MB|KB|TB)\s*(free|used|available|remaining|total)/i.test(t)) return false;
        // "Everything's operational" / "All systems go" / "Systems check complete"
        if (/^(Everything'?s?\s+(operational|working|good|ready|connected|green))/i.test(t)) return false;
        if (/^All (systems?|services?|tools?)\s+(go|ready|connected|operational|working|green)/i.test(t)) return false;
        if (/^(Systems?|Services?|Tools?) check/i.test(t)) return false;
        // "quick systems check" / "running diagnostics" / "health check"
        if (/^(quick|running|doing|starting)?\s*(systems?|health|status|diagnostic)\s*(check|scan|test)/i.test(t)) return false;
        if (/^(Alright|OK|Okay),?\s*(quick|running|doing)?\s*(systems?|health|status)/i.test(t)) return false;

        // Garbled partial renders (cursor overwrites causing nonsense fragments)
        // e.g. 'es":lling…──' or 'u hought for 1s)'
        // Detect: short lines with unusual char distribution
        if (t.length < 20 && /[─━═╭╮╰╯│┃…]/.test(t) && !/[.!?]$/.test(t)) return false;

        // Action bar
        if (/^[▶►⏵]{1,2}/.test(t)) return false;
        if (/accept edits? on/i.test(t)) return false;
        if (/shift\+tab to cycle/i.test(t)) return false;
        if (/esc to (interrupt|cancel)/i.test(t)) return false;
        if (/^(accept|reject|allow|deny|yes|no|cancel|skip|retry)$/i.test(t)) return false;

        // Boot / system
        if (/^Claude Code/i.test(t)) return false;
        if (/^Welcome back/i.test(t)) return false;
        if (/^Tips for getting/i.test(t)) return false;
        if (/^Recent activity/i.test(t)) return false;
        if (/^No recent activity/i.test(t)) return false;
        if (/^(Opus|Sonnet|Haiku) \d/i.test(t)) return false;
        if (/Claude Max/i.test(t)) return false;
        if (/@\S+\.com.*Organization/i.test(t)) return false;
        if (/^\/Users\//i.test(t)) return false;
        if (/skills? available/i.test(t)) return false;
        if (/^(Cost|Token|Duration|Model):/i.test(t)) return false;
        if (/^Session /i.test(t)) return false;
        if (/MCP server/i.test(t)) return false;
        if (/trust this (folder|project)/i.test(t)) return false;
        if (/^Yes, I trust/i.test(t)) return false;
        if (/^No, exit/i.test(t)) return false;
        if (/Safety check/i.test(t)) return false;
        if (/^Run \/init/i.test(t)) return false;
        if (/^Note: You have/i.test(t)) return false;
        if (/^\? for shortcuts/i.test(t)) return false;
        if (/^Try "/i.test(t)) return false;
        if (/needs? auth/i.test(t)) return false;
        if (/^\d+ MCP/i.test(t)) return false;

        return true;
      })
      .join('\n')
      .trim();
  }

  startSkipping() { this.skipBuffer = true; }
  stopSkipping() { this.skipBuffer = false; }

  reset() {
    clearTimeout(this.finalizeTimer);
    this.stopPolling();
    this.finalizeAssistant();
    this.messages = [];
    this.lastExtracted = '';
    this.lastUserText = '';
    this.ready = false;
    this.waitingForResponse = false;
    this.currentAssistant = null;
    this.skipBuffer = false;
    this.inAlternateScreen = false;
    this._lastPermissionText = '';
    this.emit('thinking', false);
  }
}
