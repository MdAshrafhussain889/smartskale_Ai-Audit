# Privacy Policy

**AI Audit Trail — AI Usage Monitor**

**Last updated:** September 14, 2026
**Effective date:** September 14, 2026

## 1. Overview

AI Audit Trail is a browser extension that records employee visits to external
AI platforms (ChatGPT, Claude, Microsoft Copilot, GitHub Copilot) for
enterprise compliance auditing. Its sole purpose is to detect unsanctioned
("shadow") AI usage and maintain an audit trail for governance teams.

## 2. What data is collected

When monitoring is enabled and you visit a supported AI platform, the extension
records:

- The **website you visited** (the AI platform's hostname, e.g.
  `chat.openai.com`) — this is web browsing activity, restricted to the
  extension's single purpose.
- The **date and time** of the visit.
- The **name of the AI platform** (e.g. "ChatGPT", "Claude").
- Your **email address and username**, if you sign in to the extension, used to
  attribute visit records to your account.

The extension does **not** collect:

- Chat messages, prompts, questions, or AI responses.
- Keystrokes, page content, or anything you type on any website.
- WebSocket messages or clipboard data.

## 3. Authentication information

Signing in uses the same organization account (email and password) for both the
web application and this extension. The password is transmitted over HTTPS only
to your organization's sign-in service during authentication and is **never
stored by the extension or on your device**. After sign-in, the extension
stores only an authentication token locally in Chrome's protected `storage.local`
area to identify your visit records.

## 4. How data is collected

The extension uses the Chrome `tabs` API to observe navigation events. When a
navigation to a supported AI platform completes, it sends a small event to your
organization's compliance back end. The extension has no access to page content
and cannot read anything typed into any website. Monitoring starts only after
you affirmatively consent in the extension popup.

## 5. How data is used

Data is used solely to:

- Detect unsanctioned use of external AI platforms.
- Maintain a tamper-evident audit trail for governance and security teams.
- Generate aggregate compliance reports.

Data is not used for advertising, profiling, credit decisions, or any purpose
unrelated to compliance auditing, and no humans read individual records except
authorized compliance personnel or when you request support.

## 6. Storage and transmission

- **Transmission:** events are sent over HTTPS to your organization's back
  end, hosted on Render at `ai-audit-trail.onrender.com` (or another URL
  configured by your administrator).
- **At-rest storage:** records live in your organization's database as an
  append-only, hash-chained audit log.
- **Audit dashboard:** authorized personnel can view recorded events at
  `https://ai-audit-trail-ashy.vercel.app`.
- **Local storage:** your authentication token, consent status, and pause
  preference are stored locally in Chrome; no chat content is ever stored
  locally or transmitted.

## 7. Sharing and recipients

Data is shared only within your organization: authorized **compliance officers
and reviewers**, and **system administrators** who operate the back end. The
hosting provider (Render Inc.) processes data solely as a processor. Data is
never sold, rented, or shared with advertisers, data brokers, or any other
third party.

## 8. Limited Use disclosure

The use of information received from Google APIs will adhere to the Chrome Web
Store User Data Policy, including the Limited Use requirements.

## 9. Data retention

Records are retained as long as your organization's compliance policies
require. You may request earlier deletion via the contact in Section 12.

## 10. Your rights and choices

- **Consent:** monitoring begins only after you affirmatively consent in the
  popup.
- **Opt out:** pause or uninstall at any time; pausing stops all collection.
- **Access, export, deletion:** contact your organization's compliance
  administrator.
- **Changes:** if data practices change, you are notified in-app and consent is
  requested again.

## 11. Security

All transmission uses HTTPS/TLS. Access to the audit back end requires
authentication. The audit log is append-only and hash-chained. Your auth token
is stored in Chrome's protected local storage and never sent in URLs or query
parameters.

## 12. Contact

Questions or data-rights requests: **smartskale001@gmail.com** (privacy
requests are routed to your organization's compliance administrator).

## 13. Changes to this policy

Updated versions are posted at this URL with a new "Last updated" date.
Material changes are also disclosed in the extension and require re-consent.