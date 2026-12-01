---
description: "Open the QA Pilot Hub — one local dashboard for every QA project: create and set up projects, take Jira stories from gap review to executed tests, file defects as Jira bugs, and track runs and trends. Usage: /hub [--port=7380]"
---

Start the QA Pilot Hub for the current project.

Arguments: $ARGUMENTS

1. Run it in the background — it is a long-running local server. From a project folder it adds
   and opens that project; from anywhere else it opens the Projects page:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/hub/server.js" $ARGUMENTS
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
