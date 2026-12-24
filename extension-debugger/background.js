importScripts('config.js');
importScripts('capture-lib.js');

const DOMAIN_MAP = {
  'claude.ai': 'Claude (Anthropic)',
  'www.claude.ai': 'Claude (Anthropic)'
};

const DIAG = { inputs: 0, captures: 0, lastPreview: '' };

let lastCaptureAt = 0;
let lastError = '';
let lastPostStatus = '';

const QUEUE_KEY = 'aiatQueue';
const QUEUE_MAX = 300;
const QUEUE_FLUSH_ALARM = 'aiat-queue-flush';
let queueLength = 0;
let flushInFlight = false;

function getDomainLabel(url) {
  try {
    return DOMAIN_MAP[new URL(url).hostname] || null;
  } catch (e) {}
  return null;
}

function setCaptureBadge(text) {
  if (text) {
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626' }, () => void chrome.runtime.lastError);
  }
  chrome.action.setBadgeText({ text: text || '' }, () => void chrome.runtime.lastError);
}

// Captures are never posted directly — they're pushed onto a
// chrome.storage.local-backed queue and drained by flushQueue(). This is
// what makes a transient backend outage, an expired token, or a brief
// network drop non-fatal: the event survives and gets retried instead of
// being lost the moment a single fetch() fails.
function enqueueCapture(payload) {
  chrome.storage.local.get([QUEUE_KEY], (data) => {
    const queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
    queue.push(payload);
    let dropped = false;
    while (queue.length > QUEUE_MAX) {
      queue.shift();
      dropped = true;
    }
    queueLength = queue.length;
    if (dropped) {
      lastError = 'queue full, oldest capture dropped';
    }
    chrome.storage.local.set({ [QUEUE_KEY]: queue }, () => {
      void chrome.runtime.lastError;
      flushQueue();
    });
  });
}

// Walks the queue in order, stopping (and leaving the rest queued) on the
// first failure so ordering is preserved and nothing is skipped. A 401
// clears the stored session so the popup falls back to the login form,
// but leaves the item queued for automatic retry after the user signs
// back in (see FLUSH_QUEUE handling on login).
function flushQueue() {
  if (flushInFlight) return;
  flushInFlight = true;

  const step = () => {
    chrome.storage.local.get([QUEUE_KEY, 'auth_token'], (data) => {
      const queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
      queueLength = queue.length;
      if (!queue.length) {
        flushInFlight = false;
        return;
      }
      if (!data.auth_token) {
        // Nothing to do until the user signs in; queue stays intact.
        flushInFlight = false;
        return;
      }

      const payload = queue[0];
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${data.auth_token}`,
      };

      fetch(`${BACKEND_URL}/api/detector/event`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      })
        .then(async (res) => {
          if (res.status === 401) {
            const text = await res.text().catch(() => '');
            lastError = `HTTP 401: ${text.slice(0, 200)} (signed out, will retry after re-login)`;
            lastPostStatus = 'HTTP 401';
            setCaptureBadge('!');
            chrome.storage.local.remove(['auth_token', 'auth_user'], () => {
              flushInFlight = false;
            });
            return;
          }
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            lastError = `HTTP ${res.status}: ${text.slice(0, 200)}`;
            lastPostStatus = `HTTP ${res.status}`;
            setCaptureBadge('!');
            console.error('Capture HTTP error:', res.status, text);
            flushInFlight = false;
            return;
          }

          lastError = '';
          lastCaptureAt = Date.now();
          lastPostStatus = 'OK 200';
          setCaptureBadge('');
          DIAG.captures += 1;
          console.log('Shadow detector captured:', {
            site: payload.matched_ai_system,
            model: payload.model_version,
            input_chars: payload.input_text.length,
            output_chars: payload.output_text.length,
          });

          chrome.storage.local.get([QUEUE_KEY], (cur) => {
            const remaining = (Array.isArray(cur[QUEUE_KEY]) ? cur[QUEUE_KEY] : []).slice(1);
            queueLength = remaining.length;
            chrome.storage.local.set({ [QUEUE_KEY]: remaining }, () => {
              void chrome.runtime.lastError;
              step();
            });
          });
        })
        .catch((err) => {
          lastError = String(err);
          lastPostStatus = 'err: ' + String(err);
          setCaptureBadge('!');
          console.error('Capture error:', err);
          flushInFlight = false;
        });
    });
  };

  step();
}

function handleCaptureEvent(tab, payload) {
  const { inputText, outputText, model } = payload || {};
  if (!inputText || !outputText) {
    lastError = 'incomplete capture: missing input or output';
    console.log('[audit-debug] capture aborted. input len:', inputText?.length || 0, 'output len:', outputText?.length || 0);
    return;
  }

  const domain = tab && tab.url ? new URL(tab.url).hostname : '';
  const matched_ai_system = (tab && tab.url && getDomainLabel(tab.url)) || 'Unknown';
  const tab_title = (payload && payload.tabTitle) || (tab && tab.title) || '';

  const inputTrunc = inputText.length > 60000;
  const outputTrunc = outputText.length > 100000;
  const captured = {
    domain,
    matched_ai_system,
    tab_title,
    timestamp_client: new Date().toISOString(),
    model_version: model || '',
    input_text: inputText.slice(0, 60000) + (inputTrunc ? '\n\n[...truncated by extension]' : ''),
    output_text: outputText.slice(0, 100000) + (outputTrunc ? '\n\n[...truncated by extension]' : ''),
  };

  DIAG.inputs += 1;
  console.log('[audit-debug] captured', {
    model: captured.model_version,
    input_chars: captured.input_text.length,
    output_chars: captured.output_text.length,
  });
  enqueueCapture(captured);
}

const QUEUE_FLUSH_PERIOD_MINUTES = 2;
chrome.alarms.create(QUEUE_FLUSH_ALARM, { periodInMinutes: QUEUE_FLUSH_PERIOD_MINUTES });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === QUEUE_FLUSH_ALARM) flushQueue();
});

chrome.runtime.onStartup.addListener(flushQueue);
chrome.runtime.onInstalled.addListener(flushQueue);
flushQueue();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'CAPTURE_EVENT') {
    handleCaptureEvent(sender.tab, message.payload);
    return false;
  }

  if (message?.type === 'PING_CAPTURE') {
    chrome.storage.local.get([QUEUE_KEY], (data) => {
      queueLength = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY].length : 0;
      sendResponse({
        active: true,
        lastCaptureAt,
        lastError,
        lastPostStatus,
        backendUrl: BACKEND_URL,
        diag: DIAG,
        queueLength,
      });
    });
    return true;
  }

  if (message?.type === 'FLUSH_QUEUE') {
    flushQueue();
    sendResponse({ ok: true });
    return true;
  }

  return false;
});
