'use strict';
// QA Pilot Hub — turn raw errors into plain language plus a place to fix them.
//
// friendly(message) → { message, fix?: { label, href } } where href is a hub route.
// The original text is kept as `detail` by callers so nothing is hidden, only explained.

const RULES = [
  [/Insufficient balance|Invalid API key|Failed to authenticate/i, () => ({
    message: 'Claude could not sign in. Background steps need Claude Code to be signed in with your Claude plan (or an API key with credit).',
    fix: { label: 'Open Projects → Claude account', href: '#/projects' },
  })],
  [/Jira is not fully configured — missing: ([^(]+)\(/i, (m) => ({
    message: `Jira isn't fully set up yet — still missing: ${m[1].trim().replace(/jira\./g, '')}.`,
    fix: { label: 'Open Setup → Project settings', href: '#/setup' },
  })],
  [/No tracker is configured/i, () => ({
    message: 'No issue tracker is set up for this project yet. Enter your Jira site and project key.',
    fix: { label: 'Open Setup → Project settings', href: '#/setup' },
  })],
  [/credentials rejected|check that JIRA_EMAIL and JIRA_API_TOKEN|jira.*(401|unauthorized)/i, () => ({
    message: 'Jira refused the sign-in. Check that the email and API token belong to the same Atlassian account and that the token has not been revoked.',
    fix: { label: 'Open Setup → Secrets', href: '#/setup' },
  })],
  [/(missing|not set|no value)[^.]*(JIRA_EMAIL|JIRA_API_TOKEN)|(JIRA_EMAIL|JIRA_API_TOKEN)[^.]*(missing|not set)|found neither|only JIRA_/i, () => ({
    message: 'Your Jira email or API token is missing.',
    fix: { label: 'Open Setup → Secrets', href: '#/setup' },
  })],
  [/Not logged in|Please run \/login/i, () => ({
    message: 'Claude Code is not signed in on this computer.',
    fix: { label: 'Sign in on the Projects page', href: '#/projects' },
  })],
  [/claude.*not (installed|found)/i, () => ({
    message: 'The `claude` command is not installed, so background steps cannot run.',
  })],
  [/browser driver is not installed|playwright-cli is not installed/i, () => ({
    message: 'The test browser is not installed in this project yet.',
    fix: { label: 'Open Setup → Install browser', href: '#/setup' },
  })],
  [/session limit|usage limit|hit your limit|rate limit|too many requests/i, (m, text) => {
    const when = /resets\s+([^·\n]+?)(?:\s*·|$)/i.exec(text || '');
    return { message: `Your Claude usage limit was reached${when ? ` — it resets ${when[1].trim()}` : ''}. Run the step again after that.` };
  }],
  [/must be an? Story|not a "Story"/i, (m) => ({
    message: 'That key is not a Story in Jira. Pick a Story, or change the story issue type in Setup.',
    fix: { label: 'Open Setup → Project settings', href: '#/setup' },
  })],
  [/isn't explicitly granted|not granted/i, () => ({
    message: 'The Atlassian connection has no access to this Jira site.',
  })],
  [/ENOTFOUND|getaddrinfo|ECONNREFUSED|fetch failed|ETIMEDOUT/i, () => ({
    message: 'Could not reach the server. Check your internet connection and the Jira site name.',
  })],
];

function friendly(raw) {
  const text = String(raw == null ? '' : raw);
  for (const [re, make] of RULES) {
    const m = re.exec(text);
    if (m) return { ...make(m, text), detail: text };
  }
  return { message: text, detail: null };
}

module.exports = { friendly };
