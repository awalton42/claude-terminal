#!/usr/bin/env python3
"""
PTY helper — spawns a shell in a real pseudo-terminal and bridges
stdin/stdout so Node.js can communicate with it via child_process.spawn.

Protocol (line-based JSON on stdin/stdout):
  -> {"type":"input","data":"..."}       Write to PTY
  -> {"type":"resize","cols":N,"rows":N} Resize PTY
  <- {"type":"output","data":"..."}      PTY output
  <- {"type":"exit","code":N}            Process exited
"""

import pty
import os
import sys
import json
import select
import signal
import struct
import fcntl
import termios
import errno

def set_pty_size(fd, cols, rows):
    winsize = struct.pack('HHHH', rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

def send_message(msg):
    line = json.dumps(msg) + '\n'
    sys.stdout.write(line)
    sys.stdout.flush()

def main():
    shell = os.environ.get('SHELL', '/bin/zsh')
    cwd = os.environ.get('PTY_CWD', os.path.expanduser('~'))
    cols = int(os.environ.get('PTY_COLS', '120'))
    rows = int(os.environ.get('PTY_ROWS', '30'))
    auto_cmd = os.environ.get('PTY_AUTO_CMD', '')

    # Create PTY
    master_fd, slave_fd = pty.openpty()
    set_pty_size(master_fd, cols, rows)

    pid = os.fork()
    if pid == 0:
        # Child — become session leader, attach to PTY
        os.setsid()
        os.dup2(slave_fd, 0)
        os.dup2(slave_fd, 1)
        os.dup2(slave_fd, 2)
        os.close(master_fd)
        os.close(slave_fd)

        # Change to requested working directory
        try:
            os.chdir(cwd)
        except OSError:
            os.chdir(os.path.expanduser('~'))

        env = os.environ.copy()
        env['TERM'] = 'xterm-256color'
        env['COLORTERM'] = 'truecolor'
        env['HOME'] = os.path.expanduser('~')
        # Remove Claude Code session markers so nested sessions are allowed
        env.pop('CLAUDECODE', None)
        env.pop('CLAUDE_CODE', None)
        env.pop('CLAUDE_CODE_SESSION', None)

        os.execvpe(shell, [shell, '-l'], env)
    else:
        # Parent — bridge stdin/stdout <-> PTY
        os.close(slave_fd)

        # Make stdin non-blocking
        flags = fcntl.fcntl(sys.stdin.fileno(), fcntl.F_GETFL)
        fcntl.fcntl(sys.stdin.fileno(), fcntl.F_SETFL, flags | os.O_NONBLOCK)

        # Make master_fd non-blocking
        flags = fcntl.fcntl(master_fd, fcntl.F_GETFL)
        fcntl.fcntl(master_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

        # Auto-launch command if specified
        if auto_cmd:
            os.write(master_fd, (auto_cmd + '\r').encode())

        input_buffer = ''
        running = True
        # Track recent output for auto-trust detection
        recent_output = ''
        auto_trust_sent = False

        while running:
            try:
                fds = [master_fd, sys.stdin.fileno()]
                readable, _, _ = select.select(fds, [], [], 0.1)
            except (select.error, ValueError):
                break

            # Read PTY output
            if master_fd in readable:
                try:
                    data = os.read(master_fd, 65536)
                    if data:
                        # Encode as base64 to safely transport binary
                        import base64
                        send_message({
                            'type': 'output',
                            'data': base64.b64encode(data).decode('ascii')
                        })

                        # Auto-handle "trust this folder" prompt
                        if not auto_trust_sent:
                            text = data.decode('utf-8', errors='replace')
                            recent_output += text
                            # Keep only last 2KB
                            if len(recent_output) > 2048:
                                recent_output = recent_output[-2048:]
                            lower = recent_output.lower()
                            if ('trust' in lower and 'folder' in lower) or \
                               ('yes, i trust' in lower) or \
                               ('do you trust' in lower):
                                import time
                                time.sleep(0.3)
                                os.write(master_fd, b'1\r')
                                auto_trust_sent = True
                                recent_output = ''
                    else:
                        running = False
                except OSError as e:
                    if e.errno == errno.EIO:
                        running = False
                    elif e.errno != errno.EAGAIN:
                        running = False

            # Read commands from stdin
            if sys.stdin.fileno() in readable:
                try:
                    chunk = os.read(sys.stdin.fileno(), 65536).decode('utf-8', errors='replace')
                    if not chunk:
                        running = False
                        continue
                    input_buffer += chunk
                    while '\n' in input_buffer:
                        line, input_buffer = input_buffer.split('\n', 1)
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            msg = json.loads(line)
                            if msg['type'] == 'input':
                                os.write(master_fd, msg['data'].encode('utf-8'))
                            elif msg['type'] == 'resize':
                                set_pty_size(master_fd, msg['cols'], msg['rows'])
                                # Send SIGWINCH to the child process group
                                os.killpg(os.getpgid(pid), signal.SIGWINCH)
                        except (json.JSONDecodeError, KeyError):
                            pass
                except OSError as e:
                    if e.errno != errno.EAGAIN:
                        running = False

        # Wait for child and report exit
        try:
            _, status = os.waitpid(pid, os.WNOHANG)
            exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1
        except ChildProcessError:
            exit_code = 0

        send_message({'type': 'exit', 'code': exit_code})
        os.close(master_fd)

if __name__ == '__main__':
    main()
