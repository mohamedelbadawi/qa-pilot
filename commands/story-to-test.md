---
description: "Take a Jira story to executed tests — read it with its epic and linked issues, review it for gaps, ask you one round of questions, draft test cases, create the ones you pick on Jira (one approval), generate a runnable spec, then execute it. Usage: /story-to-test <KEY> [target url]"
---

> **AgenTeX on GitHub Copilot.** `<agentex-root>` stands for this plugin's install folder: `..` from the folder this file is in. Resolve it to an absolute path before you run or read anything that uses it. When a step says to dispatch a bundled agent (`qa-executor`, `api-executor`, `mobile-qa-executor`), start it as a subagent.

Use the **story-to-test** skill for the Jira story below.

Story / arguments: $ARGUMENTS

- The first token is the Jira issue key (e.g. `PROJ-123`). No key → ask for one and stop.
  An optional URL after it is the page under test (`--target` in stage 6).
- Jira must be configured (`jira` block in `config/project.json`, `JIRA_EMAIL` +
  `JIRA_API_TOKEN` in `.env`). If `story_context.js` reports it is not, say exactly which
  keys are missing and point to the `/init-test` wizard — never ask for the token in chat.
- Follow the skill's seven stages. Stop at its three user stops: the one question round,
  the one selection + approval screen before any Jira write, and "run now?" before executing.
