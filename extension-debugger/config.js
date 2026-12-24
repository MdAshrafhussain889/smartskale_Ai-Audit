// Fixed backend — every install of this extension talks to the same shared
// deployment. Single source of truth: loaded by both background.js
// (importScripts) and popup.html (<script>) so the two can't drift apart.
const BACKEND_URL = 'https://ai-audit-trail.onrender.com';
