importScripts('config.js');
importScripts('capture-lib.js');
importScripts('platform-adapters.js');

// In-memory, service-worker-lifetime dedup guard: if the same
// clientEventId (assigned by inject.js at capture time) arrives twice —
// e.g. because a page-level fetch retry caused the patched fetch to run
// twice for what the user experienced as one exchange — the second copy
// is dropped before it's ever queued.
//
// ACCEPTED MVP LIMITATION: this Set does not survive a service-worker
// restart (MV3 can suspend/restart the worker at any time), so a
// duplicate that happens to straddle a restart boundary would not be
// caught. This is a deliberate, documented trade-off, not an oversight —
// see docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md Section 7/12. A real
// guarantee would require either persisting seen-ids to
// chrome.storage.local (extra write on every single capture, for a rare
// edge case) or a server-side unique constraint on client_event_id (the
// "optional backend enhancement" the plan document describes and
// explicitly does not require for MVP). Revisit if duplicate rows are
// actually observed in production.
const recentClientEventIds = new Set();
const RECENT_IDS_MAX = 500;
function rememberClientEventId(id) {
  if (!id) return true; // no id to dedup on — let it through
  if (recentClientEventIds.has(id)) return false;
  recentClientEventIds.add(id);
  if (recentClientEventIds.size > RECENT_IDS_MAX) {
    const oldest = recentClientEventIds.values().next().value;
    recentClientEventIds.delete(oldest);
  }
  return true;
}

const DIAG = {
  full: 0,
  input_only: 0,
  output_only: 0,
  failed: 0,
  duplicates_dropped: 0,
};

let lastCaptureAt = 0;
let lastError = '';
let lastPostStatus = '';

// Per-platform liveness: updated the instant a content script's very
// first statement runs (see the 'aiat-heartbeat' postMessage in inject.js
// / copilot-dom-capture.js), independent of console.log visibility on the
// target page and independent of any DOM selector ever matching
// anything. This is the ground-truth answer to "is the script even
// running here" — see docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md's
// debugging notes for why the page's own console could not be trusted
// for this on a heavily-instrumented site.
const lastHeartbeat = {};

const QUEUE_KEY = 'aiatQueue';
const QUEUE_MAX = 300;
const QUEUE_FLUSH_ALARM = 'aiat-queue-flush';
let queueLength = 0;
let flushInFlight = false;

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
// being lost the moment a single fetch() fails. (Unchanged from the
// previous extension-client build — this part of the design was already
// sound.)
function enqueueCapture(item) {
  chrome.storage.local.get([QUEUE_KEY], (data) => {
    const queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
    queue.push(item);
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

// Builds the wire payload sent to POST /api/detector/event from a richer
// internal queue item. Only fields DetectorEventRequest already accepts
// are sent (backend/main.py:218-230) — client_event_id, platform,
// capture_status, capture_source, retry_count, enqueued_at stay internal-
// only, so this ships against the existing backend contract unchanged.
function toWirePayload(item) {
  return {
    domain: item.domain,
    matched_ai_system: item.matched_ai_system,
    timestamp_client: item.timestamp_client,
    tab_title: item.tab_title,
    model_version: item.model_version,
    conversation_id: item.conversation_id || undefined,
    input_text: item.input_text,
    output_text: item.output_text,
  };
}

// Walks the queue in order, stopping (and leaving the rest queued) on the
// first failure so ordering is preserved and nothing is skipped. A 401
// clears the stored session so the popup falls back to the login form,
// but leaves the item queued for automatic retry after the user signs
// back in (see FLUSH_QUEUE handling on login). Unchanged from the
// previous build.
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

      const item = queue[0];
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${data.auth_token}`,
      };

      fetch(`${BACKEND_URL}/api/detector/event`, {
        method: 'POST',
        headers,
        body: JSON.stringify(toWirePayload(item)),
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
          console.log('Shadow detector sent:', {
            platform: item.platform,
            site: item.matched_ai_system,
            model: item.model_version,
            capture_status: item.capture_status,
            capture_source: item.capture_source,
            input_chars: item.input_text.length,
            output_chars: item.output_text.length,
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

// Normalizes a raw capture message from bridge.js into a queue item and
// enqueues it. Unlike the previous build's handleCaptureEvent(), this
// function NEVER returns early just because input or output text is
// missing — that unconditional `if (!inputText || !outputText) return;`
// guard (which existed here too, independently of the one removed from
// inject.js — this file had its own copy of the same bug) is gone. Every
// detected capture now reaches the queue, tagged with capture_status, so
// a partial capture is sent (and lands in the backend's existing
// "visit"-record fallback per backend/main.py:797-823) instead of being
// discarded a second time after already surviving inject.js's own fix.
function handleCaptureEvent(tab, payload) {
  if (!payload) return;

  if (!rememberClientEventId(payload.clientEventId)) {
    DIAG.duplicates_dropped += 1;
    console.log('[aiat] duplicate clientEventId dropped:', payload.clientEventId);
    return;
  }

  const inputText = payload.inputText || '';
  const outputText = payload.outputText || '';
  const captureStatus = payload.captureStatus || (inputText && outputText ? 'full' : inputText ? 'input_only' : outputText ? 'output_only' : 'failed');

  const hostname = tab && tab.url ? (() => { try { return new URL(tab.url).hostname; } catch (e) { return ''; } })() : '';
  const adapter = AIAT_adapterForHostname(hostname);
  const matched_ai_system = (adapter && adapter.domainMap[hostname]) || 'Unknown';
  const tab_title = payload.tabTitle || (tab && tab.title) || '';

  const inputTrunc = inputText.length > 60000;
  const outputTrunc = outputText.length > 100000;

  const item = {
    client_event_id: payload.clientEventId || '',
    platform: payload.platform || (adapter && adapter.id) || 'unknown',
    capture_status: captureStatus,
    capture_source: payload.captureSource || 'network',
    retry_count: 0,
    enqueued_at: Date.now(),
    domain: hostname,
    matched_ai_system,
    tab_title,
    timestamp_client: new Date().toISOString(),
    model_version: payload.model || '',
    conversation_id: payload.conversationId || '',
    input_text: inputText.slice(0, 60000) + (inputTrunc ? '\n\n[...truncated by extension]' : ''),
    output_text: outputText.slice(0, 100000) + (outputTrunc ? '\n\n[...truncated by extension]' : ''),
  };

  if (DIAG[captureStatus] !== undefined) DIAG[captureStatus] += 1;

  console.log('[aiat] normalized capture', {
    platform: item.platform,
    capture_status: item.capture_status,
    capture_source: item.capture_source,
    input_chars: item.input_text.length,
    output_chars: item.output_text.length,
  });

  enqueueCapture(item);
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

  if (message?.type === 'HEARTBEAT') {
    const platform = message.payload && message.payload.platform;
    if (platform) {
      lastHeartbeat[platform] = { ts: Date.now(), url: message.payload.url || '' };
    }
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
        heartbeat: lastHeartbeat,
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
