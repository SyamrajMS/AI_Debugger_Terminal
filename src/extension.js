const vscode = require('vscode');
const { TerminalPanelProvider } = require('./terminalPanel');

function activate(context) {
  console.log('[AI Error Checklist] Activated.');

  // Register our single unified panel as a sidebar webview view.
  // This one provider handles EVERYTHING: the terminal UI, the
  // command runner, and the error checklist — all in one panel.
  const provider = new TerminalPanelProvider(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'aiErrorChecklist.checklistView',
      provider,
      {
        // Keep the webview alive even when the sidebar is hidden.
        // Without this, the terminal output would be wiped every time
        // the user clicks away to a different sidebar tab.
        webviewOptions: { retainContextWhenHidden: true }
      }
    )
  );

  // A command to focus our panel (so users can bind a keyboard shortcut)
  context.subscriptions.push(
    vscode.commands.registerCommand('aiErrorChecklist.focus', () => {
      vscode.commands.executeCommand('aiErrorChecklist.checklistView.focus');
    })
  );
}

function deactivate() {}
module.exports = { activate, deactivate };