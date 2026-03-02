# Claude Terminal

Browser-based wrapper for Claude Code — clean chat on the left, raw terminal on the right.

## Setup

```bash
git clone https://github.com/awalton42/claude-terminal.git
cd claude-terminal
npm install
node server.js
```

Open **http://localhost:3000** in your browser. That's it.

**Prerequisite:** [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) installed and authenticated.

## What it does

- **Chat panel (left):** Conversational responses — no code, no file paths, no terminal noise
- **Terminal panel (right):** Full raw terminal, click the terminal icon to toggle
- **Permissions:** Allow/Deny buttons appear in chat when Claude needs approval
- **Sessions:** Persist across page refreshes

## Port

Default is 3000. Override with: `PORT=3333 node server.js`
