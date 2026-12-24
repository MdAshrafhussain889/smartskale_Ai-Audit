async function loadAuthUI() {
  const authSection = document.getElementById('auth-section');

  chrome.storage.local.get(['auth_token', 'auth_user'], (result) => {
    if (result.auth_token && result.auth_user) {
      showSignedIn(authSection, result.auth_user);
    } else {
      showLoginForm(authSection);
    }
  });
}

function showLoginForm(container) {
  container.innerHTML = '';

  const form = document.createElement('div');
  form.className = 'login-form';

  const userLabel = document.createElement('label');
  userLabel.textContent = 'Email';
  userLabel.className = 'form-label';

  const usernameInput = document.createElement('input');
  usernameInput.type = 'text';
  usernameInput.className = 'form-input';
  usernameInput.id = 'username';
  usernameInput.placeholder = 'you@company.com or priya';
  usernameInput.autocomplete = 'username';

  const passLabel = document.createElement('label');
  passLabel.textContent = 'Password';
  passLabel.className = 'form-label';

  const passwordInput = document.createElement('input');
  passwordInput.type = 'password';
  passwordInput.className = 'form-input';
  passwordInput.id = 'password';
  passwordInput.placeholder = '••••••••';
  passwordInput.autocomplete = 'current-password';

  // A masked field hides autofill substitution mistakes (Chrome silently
  // filling in a different saved credential than the one you typed) and
  // stray copy-paste characters equally well. This toggle exists purely
  // so you can visually confirm the exact value about to be submitted
  // before clicking Sign in — the web app's login page has the same
  // affordance (frontend/src/LoginPage.tsx's showPassword toggle).
  const showToggle = document.createElement('label');
  showToggle.className = 'show-password-toggle';
  const showCheckbox = document.createElement('input');
  showCheckbox.type = 'checkbox';
  showCheckbox.onchange = () => {
    passwordInput.type = showCheckbox.checked ? 'text' : 'password';
  };
  showToggle.appendChild(showCheckbox);
  showToggle.appendChild(document.createTextNode('Show password'));

  const button = document.createElement('button');
  button.textContent = 'Sign in';
  button.className = 'btn btn-primary';
  button.onclick = () =>
    handleLogin(usernameInput.value.trim(), passwordInput.value);

  const hint = document.createElement('p');
  hint.className = 'hint';
  hint.innerHTML =
    '<strong>Required:</strong> Use the same email/username and password as the web app.';

  form.appendChild(userLabel);
  form.appendChild(usernameInput);
  form.appendChild(passLabel);
  form.appendChild(passwordInput);
  form.appendChild(showToggle);
  form.appendChild(button);
  form.appendChild(hint);

  container.appendChild(form);
}

async function handleLogin(username, password) {
  if (!username || !password) {
    alert('Enter username and password');
    return;
  }

  try {
    const response = await fetch(`${BACKEND_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.detail || 'Login failed');
    }

    chrome.storage.local.set(
      {
        auth_token: data.token,
        auth_user: data.user,
      },
      () => {
        loadAuthUI();
        // Anything captured while signed out was queued, not dropped —
        // flush it now instead of waiting for the next alarm tick.
        chrome.runtime.sendMessage({ type: 'FLUSH_QUEUE' });
      }
    );
  } catch (error) {
    alert(`Login failed: ${error.message}`);
  }
}

function showSignedIn(container, user) {
  container.innerHTML = '';

  const section = document.createElement('div');
  section.className = 'signin-section';

  const message = document.createElement('p');
  message.className = 'signin-message';
  message.textContent = `Signed in as ${user.display_name}`;

  const button = document.createElement('button');
  button.textContent = 'Sign out';
  button.className = 'btn btn-secondary';
  button.onclick = () => {
    chrome.storage.local.remove(['auth_token', 'auth_user'], () => {
      loadAuthUI();
    });
  };

  section.appendChild(message);
  section.appendChild(button);

  container.appendChild(section);
}

// Renders the friendly, at-a-glance summary a normal user should see
// (one status pill + one plain-language activity sentence), and — inside
// the collapsed <details> — the same technical diagnostics used during
// development (capture-status breakdown, per-platform script heartbeat,
// backend URL/POST status), unchanged in substance, just no longer
// front-and-center. Reads exactly the same PING_CAPTURE response
// background.js already produced; no background.js changes needed.
function renderStatus() {
  const pill = document.getElementById('status-pill');
  const statusText = document.getElementById('status-text');
  const activityLine = document.getElementById('activity-line');
  const diagLine = document.getElementById('diag-line');
  const hbLine = document.getElementById('heartbeat-line');
  const backendLine = document.getElementById('backend-line');
  if (!pill || !statusText || !activityLine) return;

  chrome.runtime.sendMessage({ type: 'PING_CAPTURE' }, (response) => {
    if (chrome.runtime.lastError || !response) {
      pill.className = 'status-pill';
      statusText.textContent = 'Starting up…';
      activityLine.textContent = 'Open Claude or Copilot to begin monitoring.';
      return;
    }

    const hasProblem = !!response.lastError;
    pill.className = hasProblem ? 'status-pill status-warn' : 'status-pill';
    statusText.textContent = hasProblem ? 'Needs attention' : 'Active';

    const d = response.diag || { full: 0, input_only: 0, output_only: 0, failed: 0, duplicates_dropped: 0 };
    const totalLogged = d.full + d.input_only + d.output_only;

    if (hasProblem) {
      activityLine.textContent = response.queueLength
        ? `${response.queueLength} item(s) waiting to send — try signing in again.`
        : 'There was a problem sending recent activity.';
    } else if (totalLogged === 0) {
      activityLine.textContent = 'No activity logged yet this session.';
    } else {
      let when = '';
      if (response.lastCaptureAt) {
        const secs = Math.max(0, Math.round((Date.now() - response.lastCaptureAt) / 1000));
        when = ' · last one ' + (secs < 60 ? secs + 's ago' : Math.round(secs / 60) + 'm ago');
      }
      const pending = response.queueLength ? ` · ${response.queueLength} pending` : '';
      activityLine.textContent = `${totalLogged} interaction${totalLogged === 1 ? '' : 's'} logged${when}${pending}`;
    }

    if (diagLine) {
      diagLine.textContent =
        `full: ${d.full} · input_only: ${d.input_only} · output_only: ${d.output_only} · failed: ${d.failed}` +
        (d.duplicates_dropped ? ` · duplicates dropped: ${d.duplicates_dropped}` : '');
    }

    if (hbLine) {
      const hb = response.heartbeat || {};
      const describe = (platform, label) => {
        const seen = hb[platform];
        if (!seen) return `${label}: never seen this session`;
        const secs = Math.max(0, Math.round((Date.now() - seen.ts) / 1000));
        return `${label}: seen ${secs < 60 ? secs + 's ago' : Math.round(secs / 60) + 'm ago'}`;
      };
      hbLine.textContent = describe('claude', 'Claude script') + ' · ' + describe('copilot', 'Copilot script');
    }

    if (backendLine) {
      backendLine.textContent = `Backend: ${response.backendUrl || '—'} · Last POST: ${response.lastPostStatus || '—'}`;
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  loadAuthUI();
});
renderStatus();
window.setInterval(renderStatus, 2000);
