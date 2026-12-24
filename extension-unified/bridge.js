// ISOLATED world (default) — relays captured events from inject.js (MAIN
// world, no chrome.* access) to the background service worker. This is
// the one-directional boundary between the untrusted page realm (MAIN
// world code runs in the same JS context as claude.ai's own scripts) and
// the extension's privileged background worker, so the message shape is
// validated here before anything is forwarded — a compromised or
// adversarial page script could otherwise post arbitrary data through the
// same channel inject.js uses.
function isValidCapturePayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (typeof payload.platform !== 'string') return false;
  if (typeof payload.inputText !== 'string') return false;
  if (typeof payload.outputText !== 'string') return false;
  if (typeof payload.captureStatus !== 'string') return false;
  if (typeof payload.clientEventId !== 'string' || !payload.clientEventId) return false;
  return true;
}

function isValidHeartbeatPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (typeof payload.platform !== 'string') return false;
  if (typeof payload.ts !== 'number') return false;
  return true;
}

function sendToBackground(message) {
  if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
    console.log('[aiat] bridge cannot reach background: chrome.runtime.sendMessage unavailable — extension context invalidated (reload the extension and refresh this tab)');
    return;
  }
  // No callback here: background.js's handlers for these message types are
  // fire-and-forget and never call sendResponse(), so a callback here
  // would only ever fire with chrome.runtime.lastError = "The message
  // port closed before a response was received" — a harmless but
  // misleading warning, not a real failure.
  try {
    chrome.runtime.sendMessage(message);
  } catch (e) {
    console.log('[aiat] bridge send failed:', e);
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (!event.data) return;

  if (event.data.source === 'aiat-heartbeat') {
    if (!isValidHeartbeatPayload(event.data.payload)) return;
    sendToBackground({ type: 'HEARTBEAT', payload: event.data.payload });
    return;
  }

  if (event.data.source !== 'aiat-capture') return;
  if (!isValidCapturePayload(event.data.payload)) {
    console.log('[aiat] bridge rejected malformed capture payload');
    return;
  }
  sendToBackground({ type: 'CAPTURE_EVENT', payload: event.data.payload });
});
