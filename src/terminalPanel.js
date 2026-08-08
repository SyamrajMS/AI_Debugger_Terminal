const vscode = require('vscode');
const { spawn } = require('child_process');
const path = require('path');
const { callAI } = require('./aiClient');

class TerminalPanelProvider {

  constructor(context) {
    this._context = context;
    this._view = null;
    this._child = null;
    this._cwd = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || require('os').homedir();
    this._venvDir = null;
    this._venvScripts = null;

    // Auto-detect Python virtual environments in workspace root
    try {
      const fs = require('fs');
      if (this._cwd) {
        const venvPaths = ['.venv', 'venv', 'env'];
        for (const v of venvPaths) {
          const p = path.join(this._cwd, v);
          if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
            const isWin = require('os').platform() === 'win32';
            const scriptsDir = path.join(p, isWin ? 'Scripts' : 'bin');
            if (fs.existsSync(scriptsDir)) {
              this._venvDir = p;
              this._venvScripts = scriptsDir;
              break;
            }
          }
        }
      }
    } catch (e) { }
    this._promptInfo = this._buildPromptInfo();
  }

  _buildPromptInfo() {
    const os = require('os');
    const path = require('path');
    const isWin = os.platform() === 'win32';

    // Windows: "(venv) PS C:\Project> ", Mac/Linux: "(venv) ~/Project $ "
    let promptStr = '';
    let venvPrefix = this._venvDir ? `(${path.basename(this._venvDir)}) ` : '';

    if (isWin) {
      promptStr = `${venvPrefix}PS ${this._cwd}> `;
    } else {
      const wsFolder = this._context ? vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath : null;
      const shortPath = wsFolder ? '~/' + path.basename(wsFolder) : '~';
      promptStr = `${venvPrefix}${shortPath} $ `;
    }

    const pathStr = promptStr.substring(venvPrefix.length);
    return { promptStr, venvPrefix, pathStr };
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this._context.extensionUri, 'media')
      ]
    };
    webviewView.webview.html = this._buildHtml(webviewView.webview);

    // Single message handler — first one registered handles all messages
    webviewView.webview.onDidReceiveMessage(msg => this._handleMessage(msg));
  }

  // ─── Message handler ───────────────────────────────────────────────────────
  _handleMessage(msg) {
    switch (msg.type) {
      case 'runCommand':
        this._runCommand(msg.command);
        break;

      case 'killProcess':
        this._killCurrentProcess();
        break;

      case 'openLink':
        vscode.env.openExternal(vscode.Uri.parse(msg.url));
        break;

      case 'jumpToError':
        this._jumpToFile(msg.filePath, msg.lineNumber);
        break;

      case 'requestCompletion':
        this._handleCompletion(msg.input, msg.cursor);
        break;

      case 'saveSettings':
        this._saveSettings(msg.apiKey, msg.model);
        break;

      case 'ready':
        // Send prompt info + saved settings as soon as webview reports ready
        this._post({ type: 'setPrompt', ...this._promptInfo });
        this._sendSettingsToWebview();
        break;
    }
  }

  // ─── Run a shell command ───────────────────────────────────────────────────
  _runCommand(command) {
    if (!command || !command.trim()) return;
    this._previousCommand = this._currentCommand || null;
    this._currentCommand = command;
    this._killCurrentProcess();

    let stderrBuffer = '';
    let stdoutTail = '';

    const os = require('os');
    const isWin = os.platform() === 'win32';

    this._post({
      type: 'commandStart',
      command,
      promptStr: this._promptInfo.promptStr
    });

    if (command.trim().startsWith('cd ') || command.trim() === 'cd') {
      const fs = require('fs');
      let target = command.trim().substring(3).trim();
      if (!target || target === '~') target = os.homedir();

      if (target.startsWith('"') && target.endsWith('"')) target = target.slice(1, -1);
      if (target.startsWith("'") && target.endsWith("'")) target = target.slice(1, -1);

      const resolved = path.resolve(this._cwd, target);
      try {
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
          this._cwd = resolved;
          this._promptInfo = this._buildPromptInfo();
          this._post({ type: 'setPrompt', ...this._promptInfo });
        } else {
          this._post({ type: 'stderr', text: `cd: ${target}: Not a directory\n` });
        }
      } catch (err) {
        this._post({ type: 'stderr', text: `cd: ${target}: No such file or directory\n` });
      }

      this._post({ type: 'commandEnd', exitCode: null });
      return;
    }

    // Handle venv activation natively
    const parts = command.trim().split(/\s+/);
    let maybeActivate = (parts[0] === 'source' || parts[0] === '.') ? parts[1] : parts[0];

    if (maybeActivate) {
      if (maybeActivate.toLowerCase() === 'deactivate') {
        this._venvDir = null;
        this._venvScripts = null;
        this._promptInfo = this._buildPromptInfo();
        this._post({ type: 'setPrompt', ...this._promptInfo });
        this._post({ type: 'commandEnd', exitCode: null });
        return;
      }

      if (maybeActivate.toLowerCase().includes('activate')) {
        const fs = require('fs');
        let resolved = path.resolve(this._cwd, maybeActivate);
        try {
          if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
            const scriptsDir = path.dirname(resolved);
            const venvDir = path.dirname(scriptsDir);
            this._venvDir = venvDir;
            this._venvScripts = scriptsDir;

            this._promptInfo = this._buildPromptInfo();
            this._post({ type: 'setPrompt', ...this._promptInfo });
            this._post({ type: 'commandEnd', exitCode: null });
            return;
          }
        } catch (e) { }
      }
    }

    // Set up environment for spawn
    const env = Object.assign({}, process.env);
    env.FORCE_COLOR = '1';
    env.PY_COLORS = '1';
    env.PYTHONUNBUFFERED = '1';

    if (this._venvDir) {
      env.VIRTUAL_ENV = this._venvDir;
      // Find existing Path/PATH key (Windows is case-insensitive but process.env preserves case)
      const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
      env[pathKey] = `${this._venvScripts}${path.delimiter}${env[pathKey] || ''}`;
    }

    this._child = spawn(command, [], {
      cwd: this._cwd,
      shell: isWin ? 'powershell.exe' : true,
      env: env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const cp = this._child;

    cp.stdout.on('data', data => {
      const text = data.toString();
      stdoutTail = (stdoutTail + text).slice(-500);
      this._post({ type: 'stdout', text });
    });

    cp.stderr.on('data', data => {
      const text = data.toString();
      stderrBuffer += text;
      this._post({ type: 'stderr', text });

      // Debounce logic to analyze active tracebacks while the process is still running (e.g., runserver)
      if (this._stderrTimeout) clearTimeout(this._stderrTimeout);
      this._stderrTimeout = setTimeout(() => {
        const lines = stderrBuffer.split('\n').filter(l => l.trim().length > 0);
        if (lines.length > 0) {
          const lowerBuf = stderrBuffer.toLowerCase();
          const isError = lowerBuf.includes('traceback') ||
            lowerBuf.includes('error:') ||
            lowerBuf.includes('exception:') ||
            lowerBuf.includes('command not found') ||
            lowerBuf.includes('no such file');
          if (isError) {
            this._analyzeErrors(command, stdoutTail, stderrBuffer);
            stderrBuffer = ''; // Clear to prevent double triggering on same error block
          }
        }
      }, 800);
    });

    cp.on('close', exitCode => {
      if (this._child !== cp) return;
      this._post({ type: 'commandEnd', exitCode });
      this._child = null;

      if (this._stderrTimeout) clearTimeout(this._stderrTimeout);

      if (stderrBuffer.trim().length > 0) {
        const lowerBuf = stderrBuffer.toLowerCase();
        const isError = (exitCode !== 0 && exitCode !== null) ||
          lowerBuf.includes('traceback') ||
          lowerBuf.includes('error:') ||
          lowerBuf.includes('exception:') ||
          lowerBuf.includes('command not found') ||
          lowerBuf.includes('no such file');
        if (isError) {
          this._analyzeErrors(command, stdoutTail, stderrBuffer);
        }
      }
    });

    cp.on('error', err => {
      if (this._child !== cp) return;
      const text = `[Error] ${err.message}\n`;
      stderrBuffer += text;
      this._post({ type: 'stderr', text });
      this._post({ type: 'commandEnd', exitCode: -1 });
      this._child = null;

      if (this._stderrTimeout) clearTimeout(this._stderrTimeout);

      const lines = stderrBuffer.split('\n').filter(l => l.trim().length > 0);
      if (lines.length > 4) {
        this._analyzeErrors(command, stdoutTail, stderrBuffer);
      }
    });
  }

  // ─── Kill the running process ──────────────────────────────────────────────
  _killCurrentProcess() {
    if (this._child) {
      if (this._stderrTimeout) clearTimeout(this._stderrTimeout);
      try {
        const isWin = require('os').platform() === 'win32';
        if (isWin) {
          // Force kill process tree on Windows so Django runserver dies properly
          require('child_process').spawn('taskkill', ['/pid', this._child.pid, '/f', '/t']);
        } else {
          this._child.kill('SIGKILL');
        }
      } catch (e) { }

      this._child = null;
      this._post({ type: 'stderr', text: '\n[Process killed]\n' });
      this._post({ type: 'commandEnd', exitCode: null }); // Force unfreeze UI
    }
  }

  // ─── Handle Tab Completion ─────────────────────────────────────────────────
  async _handleCompletion(inputStr, cursor) {
    const fs = require('fs');

    let start = cursor;
    while (start > 0 && inputStr[start - 1] !== ' ') {
      start--;
    }
    let word = inputStr.substring(start, cursor);

    let hasQuote = false;
    if (word.startsWith('"') || word.startsWith("'")) {
      hasQuote = word[0];
      word = word.substring(1);
    }
    if (!word) word = '';

    let dirToSearch = this._cwd;
    let filePrefix = word;

    const lastSlash = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\'));
    if (lastSlash >= 0) {
      const relDir = word.substring(0, lastSlash);
      filePrefix = word.substring(lastSlash + 1);
      dirToSearch = path.resolve(this._cwd, relDir);
    }

    try {
      const files = await fs.promises.readdir(dirToSearch);
      const matches = files.filter(f => f.toLowerCase().startsWith(filePrefix.toLowerCase()));

      if (matches.length === 1) {
        let match = matches[0];
        let isDir = false;
        try {
          isDir = fs.statSync(path.join(dirToSearch, match)).isDirectory();
          if (isDir) match += path.sep;
        } catch (e) { }

        let completion = match.substring(filePrefix.length);
        if (!isDir && hasQuote) completion += hasQuote;
        if (!isDir) completion += ' ';

        this._post({ type: 'completionResult', completion });
      } else if (matches.length > 1) {
        const commonPrefix = this._getCommonPrefix(matches);
        if (commonPrefix.length > filePrefix.length) {
          const completion = commonPrefix.substring(filePrefix.length);
          this._post({ type: 'completionResult', completion });
        } else {
          this._post({ type: 'completionMatches', matches });
        }
      }
    } catch (err) {
      // Ignore
    }
  }

  _getCommonPrefix(words) {
    if (!words || words.length === 0) return '';
    let prefix = words[0];
    for (let i = 1; i < words.length; i++) {
      let j = 0;
      while (j < prefix.length && j < words[i].length && prefix[j].toLowerCase() === words[i][j].toLowerCase()) {
        j++;
      }
      prefix = prefix.substring(0, j);
    }
    return prefix;
  }

  // ─── Send error to AI and display checklist ────────────────────────────────
  async _analyzeErrors(command, stdoutContext, stderrContent) {
    this._post({ type: 'analyzing' });

    const settings = this._loadSettings();

    if (!settings.apiKey) {
      this._post({
        type: 'analysisError',
        message: 'No API key set. Type "settings" to configure.'
      });
      return;
    }

    try {
      const errors = await callAI({
        command,
        previousCommand: this._previousCommand,
        stdoutContext,
        stderrContent,
        apiKey: settings.apiKey,
        model: settings.model || 'gemini-3.1-flash-lite'
      });

      this._post({ type: 'showErrors', errors });

    } catch (err) {
      this._post({
        type: 'analysisError',
        message: `AI call failed: ${err.message}`
      });
    }
  }

  // ─── Click-to-jump: open file and highlight line ───────────────────────────
  async _jumpToFile(filePath, lineNumber) {
    try {
      let resolvedPath = filePath;
      if (!path.isAbsolute(filePath)) {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
        if (root) resolvedPath = path.join(root, filePath);
      }

      const uri = vscode.Uri.file(resolvedPath);
      const doc = await vscode.workspace.openTextDocument(uri);

      const editor = await vscode.window.showTextDocument(doc, {
        preserveFocus: false,
        viewColumn: vscode.ViewColumn.One
      });

      const line = Math.max(0, lineNumber - 1);
      const range = new vscode.Range(line, 0, line, 9999);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);

      const decoration = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('diffEditor.removedLineBackground'),
        isWholeLine: true,
        borderWidth: '0 0 0 3px',
        borderStyle: 'solid',
        borderColor: new vscode.ThemeColor('errorForeground')
      });

      editor.setDecorations(decoration, [range]);
      setTimeout(() => decoration.dispose(), 5000);

    } catch (err) {
      vscode.window.showErrorMessage(
        `AI Error Checklist: Could not open file "${filePath}": ${err.message}`
      );
    }
  }

  // ─── Settings helpers ──────────────────────────────────────────────────────
  _saveSettings(apiKey, model) {
    this._context.globalState.update('aiec.apiKey', apiKey);
    this._context.globalState.update('aiec.model', model);
    this._post({ type: 'settingsSaved' });
  }

  _loadSettings() {
    return {
      apiKey: this._context.globalState.get('aiec.apiKey', ''),
      model: this._context.globalState.get('aiec.model', 'gemini-3.1-flash-lite')
    };
  }

  _sendSettingsToWebview() {
    const s = this._loadSettings();
    this._post({
      type: 'loadSettings',
      hasKey: !!s.apiKey,
      model: s.model
    });
  }

  // ─── Helper: post a message to the webview ─────────────────────────────────
  _post(message) {
    this._view?.webview.postMessage(message);
  }

  // ─── Build the full Webview HTML ───────────────────────────────────────────
  _buildHtml(webview) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  /* ── Full reset — we ARE the terminal ── */
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  html, body {
    width: 100%; height: 100vh;
    overflow: hidden;
    background: var(--vscode-terminal-background, var(--vscode-panel-background, #1e1e1e));
    color: var(--vscode-terminal-foreground, #cccccc);
    font-family: var(--vscode-editor-font-family,
                  'Cascadia Code', 'Cascadia Mono', Consolas,
                  'Courier New', monospace);
    font-size: var(--vscode-editor-font-size, 13px);
    line-height: 1.45;
    /* Cursor always text-style when hovering this "terminal" */
    cursor: text;
  }

  /* ── The hidden input that captures ALL keystrokes ── */
  /* It's real but invisible — positioned outside viewport */
  #capture {
    position: fixed;
    top: -9999px; left: -9999px;
    width: 1px; height: 1px;
    opacity: 0;
    pointer-events: none;
    /* Must NOT be display:none — hidden inputs don't receive focus */
  }

  /* ── Single scrollable output area — the whole terminal ── */
  #output {
    height: 100vh;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 4px 10px 4px 10px;
    /* Thin scrollbar matching VS Code terminal */
    scrollbar-width: thin;
    scrollbar-color: var(--vscode-scrollbarSlider-background, #424242) transparent;
  }
  #output::-webkit-scrollbar { width: 6px; }
  #output::-webkit-scrollbar-track { background: transparent; }
  #output::-webkit-scrollbar-thumb {
    background: var(--vscode-scrollbarSlider-background, #424242);
    border-radius: 3px;
  }

  /* ── Every output line ── */
  .line {
    display: block;
    white-space: pre-wrap;
    word-break: break-all;
    min-height: 1.45em;
  }
  .stdout { color: var(--vscode-terminal-foreground, #cccccc); }
  .stderr { color: var(--vscode-terminal-foreground, #cccccc); }
  .system {
    color: var(--vscode-terminal-ansiYellow, #dcdcaa);
    opacity: 0.75;
  }
  /* The echoed "$ command" line after pressing Enter */
  .cmd-echo {
    color: var(--vscode-terminal-ansiWhite, #ffffff);
  }
  .exit-ok  { color: var(--vscode-terminal-ansiGreen,  #89d185); opacity: 0.6; }
  .exit-err { color: var(--vscode-terminal-ansiRed,    #f48771); opacity: 0.6; }

  /* ── The live prompt line (always at the bottom of #output) ── */
  #prompt-line {
    display: block;
    min-height: 1.45em;
    padding-bottom: 4px;
    white-space: pre-wrap;
    word-break: break-all;
  }

  /* user@host:path$ — the coloured prefix */
  #prompt-prefix {
    font-weight: bold;
  }

  /* The typed text rendered inline */
  #typed-text {
    color: var(--vscode-terminal-ansiWhite, #ffffff);
  }

  /* Blinking block cursor — VS Code terminal style */
  #cursor {
    display: inline-block;
    width: 0.6ch;
    height: 1em;
    background: var(--vscode-terminalCursor-foreground,
                    var(--vscode-terminal-foreground, #aeafad));
    vertical-align: text-bottom;
    /* Blink just like a real terminal cursor */
    animation: blink-cursor 1s step-end infinite;
  }
  /* Cursor goes solid when process is running (input disabled) */
  #cursor.busy {
    animation: none;
    opacity: 0.4;
  }
  /* Cursor hidden in settings mode */
  #cursor.hidden { display: none; }

  @keyframes blink-cursor {
    0%, 100% { opacity: 1; }
    50%       { opacity: 0; }
  }

  /* ── AI error checklist block ── */
  .checklist-block {
    margin: 4px 0;
    border-left: 2px solid var(--vscode-terminal-ansiYellow, #dcdcaa);
    padding-left: 10px;
  }
  .checklist-title {
    color: var(--vscode-terminal-ansiYellow, #dcdcaa);
    font-weight: bold;
    margin-bottom: 2px;
    font-size: 0.92em;
  }
  .error-item {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 1px 0;
    cursor: pointer;
    border-radius: 2px;
  }
  .error-item:hover { background: rgba(255,255,255,0.06); }
  .error-bullet { color: var(--vscode-terminal-ansiRed, #f48771); flex-shrink: 0; user-select: none; }
  .error-summary { color: var(--vscode-terminal-foreground, #cccccc); flex: 1; }
  .error-loc {
    color: var(--vscode-terminal-ansiBrightBlack, #666);
    font-size: 0.88em;
    flex-shrink: 0;
    white-space: nowrap;
  }

  /* Analyzing spinner */
  .analyzing-line { color: var(--vscode-terminal-ansiCyan, #4ec9b0); opacity: 0.8; }
  @keyframes pulse { 0%,100%{opacity:0.8} 50%{opacity:0.3} }
  .pulse { animation: pulse 1s ease-in-out infinite; }

  /* ── Inline settings panel ── */
  .settings-block {
    margin: 4px 0;
    padding: 8px 10px;
    border: 1px solid rgba(255,255,255,0.1);
    border-radius: 3px;
    background: rgba(0,0,0,0.25);
    /* Cursor back to normal inside settings */
    cursor: default;
  }
  .settings-head {
    color: var(--vscode-terminal-ansiCyan, #4ec9b0);
    margin-bottom: 6px;
    font-weight: bold;
    user-select: none;
  }
  .settings-row { margin-bottom: 6px; }
  .settings-label {
    color: var(--vscode-terminal-ansiBrightBlack, #888);
    font-size: 0.85em;
    display: block;
    margin-bottom: 2px;
  }
  .settings-input {
    width: 100%;
    background: rgba(255,255,255,0.07);
    border: 1px solid rgba(255,255,255,0.15);
    color: var(--vscode-terminal-foreground, #ccc);
    padding: 3px 6px;
    border-radius: 2px;
    font-family: inherit;
    font-size: inherit;
    outline: none;
  }
  .settings-input:focus { border-color: var(--vscode-terminal-ansiCyan, #4ec9b0); }
  select.settings-input option { background: #1e1e1e; }
  .save-btn {
    background: transparent;
    border: 1px solid var(--vscode-terminal-ansiCyan, #4ec9b0);
    color: var(--vscode-terminal-ansiCyan, #4ec9b0);
    padding: 2px 10px;
    border-radius: 2px;
    cursor: pointer;
    font-family: inherit;
    font-size: inherit;
    margin-top: 2px;
  }
  .save-btn:hover { background: rgba(78,201,176,0.12); }
  .save-ok {
    color: var(--vscode-terminal-ansiGreen, #89d185);
    margin-left: 8px;
    display: none;
  }
</style>
</head>
<body>

<!-- Hidden input — the real keyboard capture target -->
<input id="capture" type="text" autocomplete="off" autocorrect="off"
       autocapitalize="off" spellcheck="false" aria-hidden="true" />

<!-- Single scrollable terminal surface -->
<div id="output">
  <span class="line system">AI Error Checklist  ·  smart compiler terminal
Type a command and press Enter. Type 'settings' to configure the AI key.
Type 'help' for a list of built-in commands.
</span>

  <!-- Live prompt line — always the LAST child of #output -->
  <div id="prompt-line"><span id="prompt-prefix">PS C:\\> </span><span id="typed-text"></span><span id="cursor"></span></div>
</div>

<script>
const vscode   = acquireVsCodeApi();
const output   = document.getElementById('output');
const capture  = document.getElementById('capture');
const typedEl  = document.getElementById('typed-text');
const cursorEl = document.getElementById('cursor');
const promptLine = document.getElementById('prompt-line');

// ── State ─────────────────────────────────────────────────────────────────────
let currentInput = '';   // what the user has typed on the current line
let cursorPos    = 0;    // caret position inside currentInput
let history      = [];
let histIdx      = -1;
let histDraft    = '';
let busy         = false; // true while a child process is running

// ── Re-render the prompt line to match currentInput + cursorPos ───────────────
function renderPromptLine() {
  const before = currentInput.slice(0, cursorPos);
  const atCursor = currentInput[cursorPos] || '';
  const after  = currentInput.slice(cursorPos + 1);

  // The cursor block sits ON the character at cursorPos (replace mode visual)
  // If at end of input, the cursor block is shown after the text (empty char below)
  typedEl.textContent = before;

  // Cursor character span: show the character under cursor (or space if at end)
  cursorEl.textContent = atCursor || ' ';
  cursorEl.style.color =
    atCursor
      ? 'var(--vscode-terminal-background, #1e1e1e)'  // character rendered dark on lit cursor
      : 'transparent';

  // The text that comes after cursor position
  // We need an extra span for the "after" text — reuse or create
  let afterEl = document.getElementById('after-cursor');
  if (!afterEl) {
    afterEl = document.createElement('span');
    afterEl.id = 'after-cursor';
    promptLine.appendChild(afterEl);
  }
  afterEl.textContent = after;
}

// ── Commit the current line (user pressed Enter) ──────────────────────────────
function commitLine() {
  if (busy) return;

  const cmd = currentInput;

  // Freeze the prompt line into a static output line
  const echo = document.createElement('span');
  echo.className = 'line cmd-echo';
  echo.innerHTML = document.getElementById('prompt-prefix').innerHTML + esc(cmd);

  // Replace the live prompt line with the frozen echo, then re-append the prompt
  output.insertBefore(echo, promptLine);

  // Reset live prompt
  currentInput = '';
  cursorPos    = 0;
  renderPromptLine();
  scrollToBottom();

  if (!cmd.trim()) return;

  // History
  if (history[history.length - 1] !== cmd) history.push(cmd);
  histIdx  = -1;
  histDraft = '';

  handleCommand(cmd);
}

// ── Built-in commands ─────────────────────────────────────────────────────────
function handleCommand(cmd) {
  const t = cmd.trim().toLowerCase();

  if (t === 'clear' || t === 'cls') {
    // Remove everything except the prompt line itself
    while (output.firstChild !== promptLine) {
      output.removeChild(output.firstChild);
    }
    return;
  }

  if (t === 'help') {
    appendLines([
      '  clear / cls     clear the terminal',
      '  settings        show / hide AI settings',
      '  help            show this message',
      '  Ctrl+C          kill running process',
      '  Ctrl+L          clear terminal',
      '  ↑ / ↓           command history',
      '  ← / →           move cursor within line',
      '  Home / End      jump to start / end of line',
      'Anything else is run as a real shell command.'
    ], 'system');
    return;
  }

  if (t === 'settings') {
    toggleSettings();
    return;
  }

  // Shell command
  setBusy(true);
  vscode.postMessage({ type: 'runCommand', command: cmd });
}

// ── Append multiple text lines to output ──────────────────────────────────────
function appendLines(lines, cls) {
  lines.forEach(text => {
    const span = document.createElement('span');
    span.className = 'line ' + cls;
    span.textContent = text;
    output.insertBefore(span, promptLine);
  });
  scrollToBottom();
}

// ── Write raw text (may contain \\n) to output ─────────────────────────────────
let inTraceback = false;

function write(text, cls) {
  // Split on actual newlines in the data
  const parts = text.split('\\n');
  parts.forEach((part, i) => {
    if (i === parts.length - 1 && part === '') return; // trailing newline
    const span = document.createElement('span');
    span.className = 'line ' + cls;
    
    // Heuristic: Color actual error lines and Python tracebacks red
    if (cls === 'stderr') {
      const lowerPart = part.toLowerCase();
      if (lowerPart.includes('traceback (most recent call last):')) {
        inTraceback = true;
      }
      
      if (inTraceback || lowerPart.includes('error:') || lowerPart.includes('exception:')) {
        span.style.color = 'var(--vscode-terminal-ansiRed, #f48771)';
      }
      
      // End of traceback (usually a non-indented line like 'RuntimeError: ...')
      if (inTraceback && part.match(/^[a-zA-Z]/) && !lowerPart.includes('traceback')) {
        inTraceback = false;
      }
    }

    // Parse links (http:// or https://)
    const urlRegex = /(https?:\\/\\/[^\\s<]+)/g;
    let html = ansiToHtml(part);
    if (urlRegex.test(part)) {
      html = html.replace(urlRegex, '<a href="#" style="color:var(--vscode-textLink-foreground,#3794ff);text-decoration:underline;" onclick="vscode.postMessage({type: \\'openLink\\', url: \\'$1\\'}); return false;">$1</a>');
    }
    span.innerHTML = html;
    
    output.insertBefore(span, promptLine);
  });
  
  // Keep terminal buffer from growing infinitely and slowing down VS Code
  while (output.childNodes.length > 1000) {
    if (output.firstChild === promptLine) break;
    output.removeChild(output.firstChild);
  }
  
  scrollToBottom();
}

// ── Toggle busy state (disables typing, shows solid cursor) ───────────────────
function setBusy(on) {
  busy = on;
  if (on) {
    cursorEl.classList.add('busy');
    document.getElementById('prompt-prefix').style.display = 'none';
    cursorEl.style.display = 'inline-block';
  } else {
    cursorEl.classList.remove('busy');
    document.getElementById('prompt-prefix').style.display = 'inline';
    cursorEl.style.display = 'inline-block';
    capture.focus();
  }
}

// ── Settings panel (inline, like a terminal block) ────────────────────────────
function toggleSettings() {
  const existing = document.getElementById('settings-block');
  if (existing) { existing.remove(); return; }

  const block = document.createElement('div');
  block.className = 'settings-block';
  block.id = 'settings-block';

  block.innerHTML = \`
    <div class="settings-head">⚙  AI settings  <span style="opacity:0.5;font-weight:normal;font-size:0.85em">(type 'settings' again to close)</span></div>
    <div class="settings-row">
      <label class="settings-label">Google AI Studio API key  <a href="https://aistudio.google.com/apikey" style="color:var(--vscode-terminal-ansiCyan,#4ec9b0);font-size:0.85em">↗ get free key</a></label>
      <input class="settings-input" id="inp-key" type="password" placeholder="AIza..." />
    </div>
    <div class="settings-row">
      <label class="settings-label">AI Model</label>
      <select class="settings-input" id="inp-model" style="padding: 2px;">
        <option value="gemini-3.1-flash-lite">Gemini 3.1 Flash Lite (Fastest)</option>
        <option value="gemini-2.5-flash">Gemini 2.5 Flash</option>
        <option value="gemini-2.0-flash">Gemini 2.0 Flash</option>
        <option value="gemini-1.5-flash">Gemini 1.5 Flash</option>
      </select>
    </div>
    <button class="save-btn" id="save-btn">save</button>
    <span class="save-ok" id="save-ok">✓ saved</span>
    <div style="color:var(--vscode-terminal-ansiBrightBlack,#666);font-size:0.82em;margin-top:6px">
      Key is stored locally on your machine only.
    </div>
  \`;

  output.insertBefore(block, promptLine);
  scrollToBottom();

  document.getElementById('save-btn').addEventListener('click', () => {
    vscode.postMessage({
      type:   'saveSettings',
      apiKey: document.getElementById('inp-key').value.trim(),
      model:  document.getElementById('inp-model').value
    });
  });

  // Pre-fill from saved settings
  vscode.postMessage({ type: 'ready' });
}

// ── Render AI error checklist inline ─────────────────────────────────────────
function renderChecklist(errors) {
  if (!errors || errors.length === 0) return;

  const block = document.createElement('div');
  block.className = 'checklist-block';

  const title = document.createElement('div');
  title.className = 'checklist-title';
  title.textContent =
    '⚠  AI found ' + errors.length + ' issue' + (errors.length > 1 ? 's' : '') +
    ' — click any item to jump to the line';
  block.appendChild(title);

  errors.forEach(err => {
    const item = document.createElement('div');
    item.className = 'error-item';
    item.innerHTML =
      '<span class="error-bullet">●</span>' +
      '<span class="error-summary">' + esc(err.shortSummary) + '</span>' +
      '<span class="error-loc">' +
        (err.fullFilePath
          ? esc(shortPath(err.fullFilePath)) + ':' + err.lineNumber
          : '') +
      '</span>';

    item.addEventListener('click', () => {
      vscode.postMessage({
        type:       'jumpToError',
        filePath:   err.fullFilePath,
        lineNumber: err.lineNumber
      });
    });
    block.appendChild(item);
  });

  output.insertBefore(block, promptLine);
  scrollToBottom();
}

// ── Keyboard handling ─────────────────────────────────────────────────────────
capture.addEventListener('keydown', e => {

  // Ctrl+C — kill process
  if (e.key === 'c' && e.ctrlKey) {
    if (window.getSelection().toString()) {
      return; // Let the browser copy the selected text!
    }

    e.preventDefault();
    if (busy) {
      vscode.postMessage({ type: 'killProcess' });
    } else {
      // Clear current line (Ctrl+C on empty prompt echoes ^C)
      write(
        document.getElementById('prompt-prefix').textContent + currentInput + '^C',
        'cmd-echo'
      );
      currentInput = ''; cursorPos = 0; renderPromptLine();
    }
    return;
  }

  // Ctrl+L — clear
  if (e.key === 'l' && e.ctrlKey) {
    e.preventDefault();
    while (output.firstChild !== promptLine) output.removeChild(output.firstChild);
    return;
  }

  if (e.key === 'Enter') {
    e.preventDefault();
    if (busy) {
      const echo = document.createElement('span');
      echo.className = 'line stdout';
      echo.innerHTML = '&nbsp;';
      output.insertBefore(echo, promptLine);
      scrollToBottom();
      return;
    }
    commitLine();
    return;
  }

  if (busy) return; // ignore typing while process is running

  switch (e.key) {

    case 'Backspace':
      e.preventDefault();
      if (cursorPos > 0) {
        currentInput = currentInput.slice(0, cursorPos - 1) + currentInput.slice(cursorPos);
        cursorPos--;
        renderPromptLine();
      }
      break;

    case 'Delete':
      e.preventDefault();
      if (cursorPos < currentInput.length) {
        currentInput = currentInput.slice(0, cursorPos) + currentInput.slice(cursorPos + 1);
        renderPromptLine();
      }
      break;

    case 'ArrowLeft':
      e.preventDefault();
      if (e.ctrlKey) {
        // Jump word left
        let p = cursorPos - 1;
        while (p > 0 && currentInput[p - 1] !== ' ') p--;
        cursorPos = Math.max(0, p);
      } else {
        cursorPos = Math.max(0, cursorPos - 1);
      }
      renderPromptLine();
      break;

    case 'ArrowRight':
      e.preventDefault();
      if (e.ctrlKey) {
        // Jump word right
        let p = cursorPos + 1;
        while (p < currentInput.length && currentInput[p] !== ' ') p++;
        cursorPos = Math.min(currentInput.length, p);
      } else {
        cursorPos = Math.min(currentInput.length, cursorPos + 1);
      }
      renderPromptLine();
      break;

    case 'Home':
      e.preventDefault();
      cursorPos = 0;
      renderPromptLine();
      break;

    case 'End':
      e.preventDefault();
      cursorPos = currentInput.length;
      renderPromptLine();
      break;

    case 'Tab':
      e.preventDefault();
      if (busy) return;
      vscode.postMessage({ type: 'requestCompletion', input: currentInput, cursor: cursorPos });
      break;

    case 'ArrowUp':
      e.preventDefault();
      if (history.length === 0) break;
      if (histIdx === -1) { histDraft = currentInput; histIdx = history.length - 1; }
      else if (histIdx > 0) histIdx--;
      currentInput = history[histIdx];
      cursorPos    = currentInput.length;
      renderPromptLine();
      break;

    case 'ArrowDown':
      e.preventDefault();
      if (histIdx === -1) break;
      if (histIdx < history.length - 1) {
        histIdx++;
        currentInput = history[histIdx];
      } else {
        histIdx = -1;
        currentInput = histDraft;
      }
      cursorPos = currentInput.length;
      renderPromptLine();
      break;

    default:
      // Printable characters — insert at cursorPos
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        currentInput = currentInput.slice(0, cursorPos) + e.key + currentInput.slice(cursorPos);
        cursorPos++;
        renderPromptLine();
      }
      break;
  }
});

// ── Handle pasting ────────────────────────────────────────────────────────────
window.addEventListener('paste', e => {
  if (busy) return;
  // Let the browser handle paste inside actual input fields (like the settings API key box)
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') && e.target.id !== 'capture') {
    return;
  }
  
  e.preventDefault();
  const text = (e.clipboardData || window.clipboardData).getData('text');
  if (text) {
    // Strip actual newlines to prevent multi-line executing prematurely, or replace with space
    const cleanText = text.replace(/\\r?\\n/g, ' ');
    currentInput = currentInput.slice(0, cursorPos) + cleanText + currentInput.slice(cursorPos);
    cursorPos += cleanText.length;
    renderPromptLine();
  }
});

// Prevent the hidden input from accumulating text (we handle everything in keydown)
capture.addEventListener('input', e => { capture.value = ''; });

// ── Messages from extension host ──────────────────────────────────────────────
window.addEventListener('message', e => {
  const msg = e.data;
  switch (msg.type) {

    case 'setPrompt': {
      const prefixEl = document.getElementById('prompt-prefix');
      prefixEl.innerHTML = '';
      if (msg.venvPrefix) {
        const venvSpan = document.createElement('span');
        venvSpan.style.color = 'var(--vscode-terminal-ansiMagenta, #c678dd)';
        venvSpan.textContent = msg.venvPrefix;
        prefixEl.appendChild(venvSpan);
      }
      const pathSpan = document.createElement('span');
      pathSpan.style.color = 'var(--vscode-terminal-ansiYellow, #dcdcaa)';
      pathSpan.textContent = msg.pathStr;
      prefixEl.appendChild(pathSpan);
      break;
    }

    case 'commandStart':
      // The echoed line is already written by commitLine(); just show busy state
      setBusy(true);
      break;

    case 'stdout':
      write(msg.text, 'stdout');
      break;

    case 'stderr':
      write(msg.text, 'stderr');
      break;

    case 'commandEnd':
      setBusy(false);
      if (msg.exitCode !== 0 && msg.exitCode !== null) {
        write('[exit ' + msg.exitCode + ']', 'exit-err');
      }
      scrollToBottom();
      break;

    case 'completionResult': {
      const comp = msg.completion;
      currentInput = currentInput.slice(0, cursorPos) + comp + currentInput.slice(cursorPos);
      cursorPos += comp.length;
      renderPromptLine();
      break;
    }

    case 'completionMatches': {
      const s = document.createElement('span');
      s.className = 'line system';
      s.textContent = msg.matches.join('  ');
      output.insertBefore(s, promptLine);
      scrollToBottom();
      break;
    }

    case 'analyzing': {
      const s = document.createElement('span');
      s.className = 'line analyzing-line pulse';
      s.id = 'analyzing-indicator';
      s.textContent = '⠿ analyzing errors with AI...';
      output.insertBefore(s, promptLine);
      scrollToBottom();
      break;
    }

    case 'showErrors': {
      const ind = document.getElementById('analyzing-indicator');
      if (ind) ind.remove();
      renderChecklist(msg.errors);
      break;
    }

    case 'analysisError': {
      const ind2 = document.getElementById('analyzing-indicator');
      if (ind2) ind2.remove();
      write('[AI] ' + msg.message, 'system');
      break;
    }

    case 'settingsSaved': {
      const ok = document.getElementById('save-ok');
      if (ok) { ok.style.display = 'inline'; setTimeout(() => ok.style.display = 'none', 2000); }
      // Auto-close settings and unblock terminal after saving
      setTimeout(() => {
        const existing = document.getElementById('settings-block');
        if (existing) existing.remove();
        if (busy) setBusy(false);
      }, 1000);
      break;
    }

    case 'loadSettings': {
      if (msg.hasKey) {
        const k = document.getElementById('inp-key');
        if (k) k.placeholder = '(key saved — paste to replace)';
      } else {
        // Force settings block open on startup if no key
        if (!document.getElementById('settings-block')) {
          toggleSettings();
          setBusy(true); // block the terminal until key is saved
        }
      }
      if (msg.model) {
        const m = document.getElementById('inp-model');
        if (m) m.value = msg.model;
      }
      break;
    }
  }
});

// ── Click anywhere → focus hidden capture input ───────────────────────────────
document.addEventListener('click', e => {
  // If user is selecting text, don't steal focus
  if (window.getSelection().toString()) return;

  // Don't steal focus from settings form elements
  if (e.target.closest('.settings-input') ||
      e.target.closest('.save-btn') ||
      e.target.closest('a') ||
      e.target.closest('.error-item')) return;
  capture.focus();
});

// ── Utilities ─────────────────────────────────────────────────────────────────
function scrollToBottom() {
  output.scrollTop = output.scrollHeight;
}

function shortPath(p) {
  const parts = p.replace(/\\\\/g, '/').split('/').filter(Boolean);
  return parts.length > 2 ? '.../' + parts.slice(-2).join('/') : p;
}

function esc(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function ansiToHtml(text) {
  const colors = {
    30: 'var(--vscode-terminal-ansiBlack)',
    31: 'var(--vscode-terminal-ansiRed)',
    32: 'var(--vscode-terminal-ansiGreen)',
    33: 'var(--vscode-terminal-ansiYellow)',
    34: 'var(--vscode-terminal-ansiBlue)',
    35: 'var(--vscode-terminal-ansiMagenta)',
    36: 'var(--vscode-terminal-ansiCyan)',
    37: 'var(--vscode-terminal-ansiWhite)',
    90: 'var(--vscode-terminal-ansiBrightBlack)',
    91: 'var(--vscode-terminal-ansiBrightRed)',
    92: 'var(--vscode-terminal-ansiBrightGreen)',
    93: 'var(--vscode-terminal-ansiBrightYellow)',
    94: 'var(--vscode-terminal-ansiBrightBlue)',
    95: 'var(--vscode-terminal-ansiBrightMagenta)',
    96: 'var(--vscode-terminal-ansiBrightCyan)',
    97: 'var(--vscode-terminal-ansiBrightWhite)'
  };
  
  let html = '';
  let opened = false;
  const regex = /\\x1b\\[([\\d;]*)m/g;
  let lastIdx = 0;
  let match;
  
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      html += esc(text.slice(lastIdx, match.index));
    }
    const codes = match[1] ? match[1].split(';') : ['0'];
    for (let c of codes) {
      c = parseInt(c, 10);
      if (isNaN(c) || c === 0 || c === 39) {
        if (opened) { html += '</span>'; opened = false; }
      } else if (colors[c]) {
        if (opened) { html += '</span>'; }
        html += '<span style="color:' + colors[c] + '">';
        opened = true;
      } else if (c === 1) {
        if (opened) { html += '</span>'; }
        html += '<span style="font-weight:bold">';
        opened = true;
      }
    }
    lastIdx = regex.lastIndex;
  }
  if (lastIdx < text.length) {
    html += esc(text.slice(lastIdx));
  }
  if (opened) html += '</span>';
  return html || esc(text);
}

// ── Boot ──────────────────────────────────────────────────────────────────────
renderPromptLine();
capture.focus();
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}

module.exports = { TerminalPanelProvider };