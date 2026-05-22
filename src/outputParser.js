/**
 * outputParser.js
 *
 * Takes the raw captured terminal output (which may be thousands of lines)
 * and trims it down to just the parts that matter for error analysis.
 *
 * Why do we need this?
 *   LLM APIs charge per token. A Django server might print 500 lines of
 *   startup logs before the actual error. We don't want to pay to summarize
 *   "Watching for file changes with StatReloader" — we want the traceback.
 *
 * Strategy:
 *   1. Split into lines
 *   2. Find lines that look like errors/tracebacks
 *   3. Extract a focused window of context around those lines
 *   4. Cap at a sensible token limit
 */

// Keywords that strongly suggest a line is part of an error or stack trace
const ERROR_SIGNALS = [
  // Python / Django
  'traceback', 'error:', 'exception', 'syntaxerror', 'nameerror',
  'typeerror', 'valueerror', 'importerror', 'indentationerror',
  'attributeerror', 'keyerror', 'indexerror', 'file "',
  // Node.js / JavaScript
  'throw', 'uncaughtexception', 'unhandledpromiserejection',
  'referenceerror', 'cannot find module', 'err_',
  'at object.<anonymous>', 'at module.exports', 'at async',
  // General
  'failed', 'fatal', 'critical', 'stderr', 'stack trace',
  'line ', 'column '
];

/**
 * extractRelevantErrors()
 *
 * @param {string} rawOutput - The full terminal output string
 * @param {number} maxChars  - Cap the result at this many characters (~3000 = ~750 tokens)
 * @returns {string}         - A cleaned, focused error excerpt ready to send to the AI
 */
function extractRelevantErrors(rawOutput, maxChars = 3000) {
  if (!rawOutput || rawOutput.trim().length === 0) {
    return '';
  }

  // Split into individual lines for analysis
  const lines = rawOutput.split('\n');

  // Score each line: does it look like an error line?
  const scoredLines = lines.map((line, index) => {
    const lower = line.toLowerCase();
    const isError = ERROR_SIGNALS.some(signal => lower.includes(signal));
    return { line, index, isError };
  });

  // Find the indices of all error lines
  const errorIndices = scoredLines
    .filter(l => l.isError)
    .map(l => l.index);

  // If no error signals found at all, just return the last 50 lines
  // (the tail of output is usually where errors appear)
  if (errorIndices.length === 0) {
    const tail = lines.slice(-50).join('\n');
    return tail.slice(-maxChars);
  }

  // Expand each error line into a "context window" of ±5 surrounding lines
  // This captures the full traceback block, not just isolated error lines
  const contextRadius = 5;
  const indicesToInclude = new Set();

  errorIndices.forEach(idx => {
    const start = Math.max(0, idx - contextRadius);
    const end = Math.min(lines.length - 1, idx + contextRadius);
    for (let i = start; i <= end; i++) {
      indicesToInclude.add(i);
    }
  });

  // Reconstruct the relevant lines in order
  const relevantLines = [...indicesToInclude]
    .sort((a, b) => a - b)
    .map(i => lines[i]);

  // Strip ANSI color codes (e.g. \x1b[31m) — the AI doesn't need them
  const stripped = relevantLines
    .join('\n')
    .replace(/\x1b\[[0-9;]*m/g, '');

  // Cap at maxChars to control API costs
  if (stripped.length > maxChars) {
    // Take the END of the string — errors appear at the bottom
    return '...(truncated)\n' + stripped.slice(-maxChars);
  }

  return stripped;
}

module.exports = { extractRelevantErrors };