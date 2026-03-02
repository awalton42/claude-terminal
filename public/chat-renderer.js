// Chat Renderer — Renders parsed messages as HTML in the chat panel

class ChatRenderer {
  constructor(container) {
    this.container = container;
    this.messageElements = new Map(); // msg.id -> DOM element
    this.autoScroll = true;
    this.scrollBtn = null;
    this.thinkingEl = null;
    this.onPermissionAction = null; // callback: (action) => void

    this.setupScrollTracking();
    this.createScrollButton();
  }

  setupScrollTracking() {
    // Listen on the scrolling parent (chat-messages), not the per-session container
    const scrollParent = document.getElementById('chat-messages') || this.container;
    this.scrollParent = scrollParent;
    scrollParent.addEventListener('scroll', () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollParent;
      const atBottom = scrollHeight - scrollTop - clientHeight < 80;
      this.autoScroll = atBottom;
      if (this.scrollBtn) {
        this.scrollBtn.classList.toggle('visible', !atBottom);
      }
    });
  }

  createScrollButton() {
    this.scrollBtn = document.createElement('button');
    this.scrollBtn.className = 'scroll-to-bottom';
    this.scrollBtn.textContent = '\u2193';
    this.scrollBtn.title = 'Scroll to bottom';
    this.scrollBtn.addEventListener('click', () => {
      this.scrollToBottom();
      this.autoScroll = true;
      this.scrollBtn.classList.remove('visible');
    });
    // Append to chat-panel for proper absolute positioning
    const chatPanel = document.getElementById('chat-panel');
    if (chatPanel) {
      chatPanel.appendChild(this.scrollBtn);
    } else {
      this.container.parentElement.appendChild(this.scrollBtn);
    }
  }

  scrollToBottom() {
    const el = this.scrollParent || this.container;
    el.scrollTop = el.scrollHeight;
  }

  // Render a new message
  addMessage(msg) {
    this.hideThinking();

    const el = this.createMessageElement(msg);
    this.messageElements.set(msg.id, el);
    this.container.appendChild(el);

    if (this.autoScroll) {
      requestAnimationFrame(() => this.scrollToBottom());
    }
  }

  // Update an existing message
  updateMessage(msg) {
    const el = this.messageElements.get(msg.id);
    if (!el) return;

    const contentEl = el.querySelector('.chat-bubble-content, .tool-card-body, .permission-content');
    if (contentEl) {
      if (msg.type === 'tool_call') {
        this.setToolContent(contentEl, msg.content);
      } else if (msg.type === 'user') {
        contentEl.textContent = msg.content;
      } else {
        this.setMarkdownContent(contentEl, msg.content);
      }
    }

    if (this.autoScroll) {
      requestAnimationFrame(() => this.scrollToBottom());
    }
  }

  // Show/hide thinking indicator
  showThinking() {
    if (this.thinkingEl) return;
    this.thinkingEl = document.createElement('div');
    this.thinkingEl.className = 'typing-indicator';
    for (let i = 0; i < 3; i++) {
      this.thinkingEl.appendChild(document.createElement('span'));
    }
    this.container.appendChild(this.thinkingEl);

    if (this.autoScroll) {
      requestAnimationFrame(() => this.scrollToBottom());
    }
  }

  hideThinking() {
    if (this.thinkingEl) {
      this.thinkingEl.remove();
      this.thinkingEl = null;
    }
  }

  // Create DOM element for a message
  createMessageElement(msg) {
    switch (msg.type) {
      case 'user':
        return this.createUserBubble(msg);
      case 'assistant':
        return this.createAssistantBubble(msg);
      case 'tool_call':
        return this.createToolCard(msg);
      case 'permission':
        return this.createPermissionCard(msg);
      case 'system':
        return this.createSystemMessage(msg);
      default:
        return this.createAssistantBubble(msg);
    }
  }

  createUserBubble(msg) {
    const wrapper = document.createElement('div');
    wrapper.className = 'chat-bubble-wrapper user';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble user';

    const content = document.createElement('div');
    content.className = 'chat-bubble-content';
    content.textContent = msg.content;

    bubble.appendChild(content);
    wrapper.appendChild(bubble);
    return wrapper;
  }

  createAssistantBubble(msg) {
    const wrapper = document.createElement('div');
    wrapper.className = 'chat-bubble-wrapper assistant';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble assistant';

    const content = document.createElement('div');
    content.className = 'chat-bubble-content';
    this.setMarkdownContent(content, msg.content);

    bubble.appendChild(content);
    wrapper.appendChild(bubble);
    return wrapper;
  }

  createToolCard(msg) {
    const card = document.createElement('div');
    card.className = 'tool-card';

    const header = document.createElement('div');
    header.className = 'tool-card-header';

    const icon = document.createElement('span');
    icon.className = 'tool-card-icon';
    icon.textContent = '\u2699'; // gear icon

    const name = document.createElement('span');
    name.className = 'tool-card-name';
    name.textContent = msg.toolName || 'Tool';

    const toggle = document.createElement('span');
    toggle.className = 'tool-card-toggle';
    toggle.textContent = '\u25B6'; // right-pointing triangle

    header.appendChild(icon);
    header.appendChild(name);
    header.appendChild(toggle);

    const body = document.createElement('div');
    body.className = 'tool-card-body';
    this.setToolContent(body, msg.content);

    // Collapsed by default
    body.style.display = 'none';

    header.addEventListener('click', () => {
      const isHidden = body.style.display === 'none';
      body.style.display = isHidden ? '' : 'none';
      toggle.textContent = isHidden ? '\u25BC' : '\u25B6'; // down or right triangle
      card.classList.toggle('expanded', isHidden);
    });

    card.appendChild(header);
    card.appendChild(body);
    return card;
  }

  createPermissionCard(msg) {
    const card = document.createElement('div');
    card.className = 'tool-card permission';

    const header = document.createElement('div');
    header.className = 'tool-card-header permission';

    const icon = document.createElement('span');
    icon.className = 'tool-card-icon';
    icon.textContent = '\u26A0'; // warning sign

    const name = document.createElement('span');
    name.className = 'tool-card-name';
    name.textContent = 'Permission Required';

    header.appendChild(icon);
    header.appendChild(name);

    const body = document.createElement('div');
    body.className = 'permission-content';
    this.setMarkdownContent(body, msg.content);

    // Action buttons
    const actions = document.createElement('div');
    actions.className = 'permission-actions';

    const allowBtn = document.createElement('button');
    allowBtn.className = 'permission-btn allow';
    allowBtn.textContent = 'Allow';

    const denyBtn = document.createElement('button');
    denyBtn.className = 'permission-btn deny';
    denyBtn.textContent = 'Deny';

    const disableBtns = () => {
      allowBtn.disabled = true;
      denyBtn.disabled = true;
    };

    allowBtn.addEventListener('click', () => {
      disableBtns();
      allowBtn.classList.add('selected');
      card.classList.add('resolved');
      if (this.onPermissionAction) this.onPermissionAction('allow');
    });

    denyBtn.addEventListener('click', () => {
      disableBtns();
      denyBtn.classList.add('selected');
      card.classList.add('resolved');
      if (this.onPermissionAction) this.onPermissionAction('deny');
    });

    actions.appendChild(allowBtn);
    actions.appendChild(denyBtn);

    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(actions);
    return card;
  }

  createSystemMessage(msg) {
    const el = document.createElement('div');
    el.className = 'chat-system';
    el.textContent = msg.content;
    return el;
  }

  // Safe markdown renderer using DOM methods only (no innerHTML)
  setMarkdownContent(container, text) {
    container.replaceChildren();
    if (!text) return;

    const lines = text.split('\n');
    for (const line of lines) {
      // Headers
      const h3Match = line.match(/^### (.+)/);
      if (h3Match) {
        const h = document.createElement('h4');
        this.appendInlineNodes(h, h3Match[1]);
        container.appendChild(h);
        continue;
      }
      const h2Match = line.match(/^## (.+)/);
      if (h2Match) {
        const h = document.createElement('h3');
        this.appendInlineNodes(h, h2Match[1]);
        container.appendChild(h);
        continue;
      }
      const h1Match = line.match(/^# (.+)/);
      if (h1Match) {
        const h = document.createElement('h2');
        this.appendInlineNodes(h, h1Match[1]);
        container.appendChild(h);
        continue;
      }

      // Unordered list items
      const ulMatch = line.match(/^[\s]*[-*] (.+)/);
      if (ulMatch) {
        const div = document.createElement('div');
        div.className = 'md-li';
        div.appendChild(document.createTextNode('\u2022 '));
        this.appendInlineNodes(div, ulMatch[1]);
        container.appendChild(div);
        continue;
      }

      // Ordered list items
      const olMatch = line.match(/^[\s]*(\d+)\. (.+)/);
      if (olMatch) {
        const div = document.createElement('div');
        div.className = 'md-li';
        div.appendChild(document.createTextNode(olMatch[1] + '. '));
        this.appendInlineNodes(div, olMatch[2]);
        container.appendChild(div);
        continue;
      }

      // Empty line
      if (line.trim() === '') {
        container.appendChild(document.createElement('br'));
        continue;
      }

      // Regular paragraph
      const p = document.createElement('p');
      this.appendInlineNodes(p, line);
      container.appendChild(p);
    }
  }

  // Parse inline markdown (bold, italic, code) into safe DOM nodes
  appendInlineNodes(parent, text) {
    const regex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
    let lastIndex = 0;
    let match;

    while ((match = regex.exec(text)) !== null) {
      // Text before match
      if (match.index > lastIndex) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }

      const token = match[0];
      if (token.startsWith('`')) {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        parent.appendChild(code);
      } else if (token.startsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        parent.appendChild(strong);
      } else if (token.startsWith('*')) {
        const em = document.createElement('em');
        em.textContent = token.slice(1, -1);
        parent.appendChild(em);
      }

      lastIndex = match.index + token.length;
    }

    // Remaining text
    if (lastIndex < text.length) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex)));
    }

    // If no content was added, add the raw text
    if (parent.childNodes.length === 0) {
      parent.appendChild(document.createTextNode(text));
    }
  }

  // Render tool content safely as preformatted text
  setToolContent(container, text) {
    container.replaceChildren();
    if (!text) {
      const empty = document.createElement('span');
      empty.className = 'tool-empty';
      empty.textContent = 'No output';
      container.appendChild(empty);
      return;
    }
    const pre = document.createElement('pre');
    pre.className = 'tool-pre';
    pre.textContent = text;
    container.appendChild(pre);
  }

  // Clear all messages (for session switch)
  clear() {
    this.container.replaceChildren();
    this.messageElements.clear();
    this.hideThinking();
    this.autoScroll = true;
  }
}
