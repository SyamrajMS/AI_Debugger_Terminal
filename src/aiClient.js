/**
 * aiClient.js
 *
 * Calls the Google Gemini API directly.
 * Default: gemini-2.0-flash (free, 1M tokens/min, 1500 req/day)
 * Fallback: gemini-1.5-flash (same limits, slightly older)
 *
 * The user gets their free key from: https://aistudio.google.com/apikey
 * No credit card. No billing. Just sign in with Google and copy the key.
 *
 * Gemini's API format is different from OpenAI's — it uses:
 *   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={apiKey}
 * instead of a Bearer token in the header.
 */

const https = require('https');
const url   = require('url');

/**
 * callAI()
 *
 * @param {object} opts
 * @param {string} opts.command       - The command that crashed
 * @param {string} opts.previousCommand - The command run just before this one
 * @param {string} opts.stdoutContext - Last ~500 chars of stdout (context)
 * @param {string} opts.stderrContent - The stderr/error to analyze
 * @param {string} opts.apiKey        - Google AI Studio API key (AIza...)
 * @param {string} opts.model         - e.g. "gemini-2.0-flash"
 * @returns {Promise<Array>}          - [{shortSummary, fullFilePath, lineNumber}]
 */
async function callAI({ command, previousCommand, stdoutContext, stderrContent, apiKey, model }) {

  if (!apiKey || !apiKey.trim()) {
    throw new Error('No API key set. Open ⚙ Settings and paste your Google AI Studio key.');
  }

  // Clean the model name — strip "models/" prefix if the user pasted it
    const cleanModel = (model || 'gemini-2.5-flash-lite')
    .replace(/^models\//, '')
    .trim();

  // ── Build the prompt ────────────────────────────────────────────────────────
  // We use a single "user" turn with a very explicit instruction.
  // Gemini is excellent at following JSON-only instructions.
  const prompt = buildPrompt(command, previousCommand, stdoutContext, stderrContent);

  // ── Gemini request body ─────────────────────────────────────────────────────
  // Gemini uses "contents" with "parts" instead of OpenAI's "messages"
  const body = JSON.stringify({
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }]
      }
    ],
    generationConfig: {
      temperature:     0,      // deterministic — we want consistent JSON
      maxOutputTokens: 800,    // error summaries are short
      responseMimeType: 'application/json'
      // ↑ This is Gemini's killer feature for our use case:
      //   it FORCES the output to be valid JSON at the model level,
      //   not just by prompting. Zero chance of markdown fences or prose sneaking in.
    }
  });

  // ── Gemini API endpoint ─────────────────────────────────────────────────────
  // The key goes in the URL query string (not an Authorization header)
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent?key=${apiKey}`;

  const responseText = await httpPost(endpoint, body);

  // ── Parse Gemini's response structure ──────────────────────────────────────
  // Gemini returns: { candidates: [{ content: { parts: [{ text: "..." }] } }] }
  let content = '';
  try {
    const parsed = JSON.parse(responseText);

    // Check for API-level errors first (wrong key, quota exceeded, etc.)
    if (parsed.error) {
      throw new Error(`Gemini API error: ${parsed.error.message}`);
    }

    content = parsed.candidates?.[0]?.content?.parts?.[0]?.text || '';

    if (!content) {
      // Check if the response was blocked by Gemini's safety filters
      const reason = parsed.candidates?.[0]?.finishReason;
      if (reason && reason !== 'STOP') {
        throw new Error(`Gemini blocked the response (reason: ${reason}). Try a different error.`);
      }
      throw new Error('Gemini returned an empty response.');
    }

  } catch (err) {
    if (err.message.startsWith('Gemini')) throw err;
    throw new Error('Could not parse Gemini response: ' + responseText.slice(0, 300));
  }

  // ── Parse the JSON array from the response ──────────────────────────────────
  // With responseMimeType: 'application/json', Gemini skips markdown fences.
  // But we still sanitize defensively in case of edge cases.
  const cleaned = content
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  try {
    const errors = JSON.parse(cleaned);

    if (!Array.isArray(errors)) {
      throw new Error('Expected an array');
    }

    // Validate and sanitize each item so bad AI output doesn't crash the UI
    return errors
      .filter(e => e && typeof e === 'object')
      .map(e => ({
        shortSummary: String(e.shortSummary || 'Unknown error'),
        fullFilePath: String(e.fullFilePath || '').trim(),
        lineNumber:   Math.max(0, parseInt(e.lineNumber) || 0)
      }));

  } catch {
    throw new Error(
      'AI returned invalid JSON.\n' +
      'Raw response: ' + cleaned.slice(0, 200)
    );
  }
}

// ── Prompt builder ────────────────────────────────────────────────────────────
function buildPrompt(command, previousCommand, stdoutContext, stderrContent) {
  // We trim stderr to 2500 chars max — that's roughly 625 tokens.
  // A full Django or Node.js traceback is never longer than this.
  // This keeps us well within Gemini's limits and saves latency.
  const trimmedStderr = stderrContent.length > 2500
    ? '...(trimmed)\n' + stderrContent.slice(-2500)
    : stderrContent;

  return `You are an expert developer helping a user debug terminal errors. Analyze the error below and return a JSON array ONLY.

Each element must have:
- "shortSummary": Direct, conversational explanation of what went wrong and how to fix it. State the framework if applicable. Use an emoji for relation. Example: "Django error: you named the attribute \`decimal_place\` but it should be \`decimal_places\` 💡"
- "fullFilePath": exact file path from the error trace (empty string "" if not found)
- "lineNumber": integer line number (0 if not found)

Rules:
- Keep the summary extremely concise but DO NOT leave out the actual fix.
- Return ONLY the JSON array, nothing else.
- CRITICAL: If the stack trace contains multiple distinct errors, you MUST return a separate JSON object for EACH error. Do NOT merge them into one summary.
- Do not include framework internal files (site-packages, node_modules) unless they ARE the root cause.
- Prefer the user's own source files over library internals.

Command that was run:
${command}
${previousCommand ? `Previous command run:\n${previousCommand}\n` : ''}
${stdoutContext ? `\nLast stdout:\n${stdoutContext}\n` : ''}
Error output:
${trimmedStderr}`;
}

// ── Low-level HTTPS POST ──────────────────────────────────────────────────────
// Using Node's built-in https — no npm packages needed.
function httpPost(endpoint, body) {
  return new Promise((resolve, reject) => {
    const parsed = new url.URL(endpoint);

    const options = {
      hostname: parsed.hostname,
      port:     443,
      path:     parsed.pathname + parsed.search,
      method:   'POST',
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    };

    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        // Gemini returns errors as JSON with a 4xx status
        // We resolve anyway and let the caller check for parsed.error
        resolve(data);
      });
    });

    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error('Request timed out after 15 seconds'));
    });

    req.write(body);
    req.end();
  });
}

module.exports = { callAI };