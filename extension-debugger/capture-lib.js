// Pure JS, no chrome.* calls — shared verbatim between the background
// service worker (loaded via importScripts) and the MAIN-world content
// script (loaded as a plain content-script file), so request/response
// parsing behaves identically in both places.

function isChatRequest(url) {
  try {
    // `url` can be a bare relative string (Claude.ai calls fetch('/api/...')
    // directly, not with a Request object), and `new URL()` throws without a
    // base for those — so it must always be resolved against the current
    // location, not parsed standalone.
    const path = new URL(url, location.href).pathname;
    return path.includes('chat_conversations') && path.includes('completion');
  } catch (e) {}
  return false;
}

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

function extractInputAndModel(body) {
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  let inputText = '';
  if (typeof parsed.prompt === 'string' && parsed.prompt) {
    inputText = parsed.prompt;
  }

  const findUserMessage = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 6) return;
    if (Array.isArray(obj)) {
      for (const item of obj) findUserMessage(item, depth + 1);
      return;
    }
    const role = obj.role || (obj.author && obj.author.role);
    if (role === 'user' && obj.content) {
      if (Array.isArray(obj.content.parts)) {
        const text = obj.content.parts.map(p => typeof p === 'string' ? p : (p && p.text ? p.text : '')).join('\n').trim();
        if (text && !inputText) inputText = text;
      } else {
        const text = textFromContent(obj.content);
        if (text && !inputText) inputText = text;
      }
    } else {
      for (const val of Object.values(obj)) findUserMessage(val, depth + 1);
    }
  };

  if (!inputText) findUserMessage(parsed);

  return { inputText, model: typeof parsed.model === 'string' ? parsed.model : '' };
}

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

function parseClaudeSSE(body) {
  let outputText = '';
  let model = '';
  for (const evt of parseSSE(body)) {
    const json = evt.data.join('\n');
    if (!json) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(json);
    } catch (e) {
      continue;
    }
    if (parsed.completion && typeof parsed.completion === 'string') {
      outputText += parsed.completion;
    }
    if (parsed.delta && typeof parsed.delta.text === 'string') {
      outputText += parsed.delta.text;
    }
    if (parsed.message && parsed.message.model) {
      model = parsed.message.model;
    } else if (parsed.model) {
      model = parsed.model;
    }
  }
  return { outputText, model };
}

// Ported from the old CDP Runtime.evaluate probe — now just runs directly
// in-page since this file is already injected into the page's own JS
// context, no debugger round-trip needed.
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
