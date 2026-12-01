---
name: hub
description: "Open the QA Pilot Hub — one local dashboard for every QA project: create and set up projects, take Jira stories from gap review to executed tests, file defects as Jira bugs, and track runs and trends. Usage: $agentex:hub [--port=7380]"
disable-model-invocation: true
---

> **AgenTeX on OpenAI Codex.** `<agentex-root>` stands for this plugin's install folder: `../..` from the folder this file is in. Resolve it to an absolute path before you run or read anything that uses it. When a step says to dispatch a bundled agent (`qa-executor`, `api-executor`, `mobile-qa-executor`), spawn a native subagent and give it the body of `<agentex-root>/references/agents/<name>.md` as its instructions, plus the values this file says to inject. Steps that reach the network (`curl`, `az`, `sqlcmd`, `playwright-cli` on a remote site, the tracker scripts) need network access: if the sandbox blocks one, ask the user to approve it; never skip the step or report it as passed.

Start the QA Pilot Hub for the current project.

Arguments: (the argument text the user typed after the command's name)

1. Run it in the background — it is a long-running local server. From a project folder it adds
   and opens that project; from anywhere else it opens the Projects page:

   ```
   node "<agentex-root>/scripts/hub/server.js" (the argument text the user typed after the command's name)
   ```

   It prints `open: http://127.0.0.1:<port>/?t=<token>` and opens the browser itself. Relay that
   link to the user; the token in it is what lets their browser use the hub, so do not shorten it.
   `port … is in use` → the hub is probably already running: give the user the link it printed
   before, or offer `--port=7381`.
2. Tell the user, in one short paragraph:
   - everything happens in the browser: create or add projects, finish setup (settings, secrets,
     browser install, permissions), pick a Jira story, review gaps, answer questions, approve
     test cases for Jira, run the tests, file defects as Jira bugs, and follow the trends;
   - stages marked "runs Claude in the background" use their own Claude Code login and the
     per-stage budget set on the Setup page — they should press **Check** on that page once;
   - nothing is written to Jira until they press **Approve and create on Jira** on the plan.
3. Do not drive the hub yourself and do not poll it. The user stops it with Ctrl+C, or you stop
   the background process when they ask.
