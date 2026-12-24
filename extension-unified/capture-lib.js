// Pure JS, no chrome.* calls — shared verbatim between the background
// service worker (loaded via importScripts) and the MAIN-world content
// script (loaded as a plain content-script file). Holds only the parsing
// primitives that are NOT specific to a single platform; platform-specific
// logic (URL matching, request/response shape parsing, domain labels)
// lives in platform-adapters.js instead, one object per platform, so that
// adding a new platform never means editing a shared, hardcoded parser.

function textFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (!part) continue;
      if (typeof part === 'string') parts.push(part);
      else if (typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join(' ').trim();
  }
  return '';
}

// Generic SSE tokenizer: splits a raw response body into {name, data[]}
// blocks on blank-line boundaries. `name` comes from an `event:` line (if
// present); `data` collects every `data:` line's payload for that block,
// joined with '\n' before JSON.parse by the caller. Platform-specific
// parsers (platform-adapters.js) decide what each block's JSON shape means.
function parseSSE(body) {
  const events = [];
  let current = null;
  const lines = body.split('\n');
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (line === '') {
      if (current) {
        events.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith('event:')) {
      if (!current) current = { name: '', data: [] };
      current.name = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      if (!current) current = { name: '', data: [] };
      current.data.push(line.slice(5).trim());
      continue;
    }
  }
  if (current) events.push(current);
  return events;
}

// Ported from the old CDP Runtime.evaluate probe — now just runs directly
// in-page since this file is already injected into the page's own JS
// context, no debugger round-trip needed. Used by every adapter as a
// last-resort model-name guess when the request/response payload didn't
// carry a model field.
function guessModelFromPageText() {
  const specific = [
    /gpt-4o-mini/gi, /gpt-4o/gi, /gpt-4\.1/gi, /gpt-3\.5-turbo/gi,
    /o4-mini/gi, /o3-mini/gi, /\bo1\b/gi, /\bo3\b/gi, /\bo4\b/gi,
    /claude\s*(4|3\.7|3\.5)/gi,
    /deepseek-v3/gi, /deepseek-r1/gi, /llama-3/gi, /llama-4/gi,
    /mistral-large/gi, /mistral-small/gi, /gemini-(1|2|3)\.[0-9]/gi, /grok-(1|2|3|4)/gi
  ];
  const generic = [/gpt-4/gi, /claude/gi, /gemini/gi, /deepseek/gi, /llama/gi, /mistral/gi, /grok/gi, /copilot/gi];
  const scan = (patterns, text) => {
    const counts = {};
    for (const p of patterns) {
      let m;
      while ((m = p.exec(text)) !== null) {
        const key = m[0].toLowerCase().replace(/\s+/g, ' ');
        counts[key] = (counts[key] || 0) + 1;
      }
    }
    let best = '';
    let bestN = 0;
    for (const [k, n] of Object.entries(counts)) {
      if (n > bestN || (n === bestN && n > 0 && k.length > best.length)) {
        bestN = n;
        best = k;
      }
    }
    return best;
  };
  const text = (document.body ? document.body.innerText : '').slice(0, 200000);
  return scan(specific, text) || scan(generic, text);
}
