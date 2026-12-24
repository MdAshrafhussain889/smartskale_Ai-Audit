// ISOLATED world (default) — relays captured events from inject.js (MAIN
// world, no chrome.* access) to the background service worker.
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (!event.data || event.data.source !== 'aiat-capture') return;

  if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
    console.log('[aiat] bridge cannot reach background: chrome.runtime.sendMessage unavailable — extension context invalidated (reload the extension and refresh this tab)');
    return;
  }

  // No callback here: background.js's CAPTURE_EVENT handler is fire-and-
  // forget (it queues and POSTs independently) and never calls
  // sendResponse(), so a callback here would only ever fire with
  // chrome.runtime.lastError = "The message port closed before a response
  // was received" — a harmless but misleading warning, not a real failure.
  try {
    chrome.runtime.sendMessage({ type: 'CAPTURE_EVENT', payload: event.data.payload });
  } catch (e) {
    console.log('[aiat] bridge send failed:', e);
  }
});
