### Changed

- Hub runs, cost fixes measured on a real 12-case run (0.34.0: 191 tool calls, 13.9M cache-read tokens, $7.11):
  - New `scripts/hub/find.js <snapshot> "<text>"` prints the matching elements and their refs in a few lines; card runs may no longer Read snapshot files (~10k tokens each — 14 such reads were the biggest leak) or open screenshots as images (design checks still can).
  - Every hub Claude session uses a short system prompt with no skills and no MCP servers (measured: 16.7k → 8.3k starting tokens, re-sent on every turn).
  - The hub resets the browser before every test case — opens the target, clears cookies and storage, reloads — so one test case's cart no longer leaks into the next (it caused two false warnings).
  - Each session logs its largest tool outputs, so the next measurement shows where tokens go.
- Run card: refs that start with `f` are inside a frame; before marking a test case failed because an action had no effect, find the element again and act once more (a missed click caused a false failure).
- New run mode **Single session per spec**, with the same fixes, to compare against one session per test case.
- **One session per spec is now the default run mode** — measured on the same 12-case spec it was the cheapest ($1.25), fastest (6.1 min) and most accurate (9 passed, 2 warnings, 1 blocked — matching a manual check). One session per test case stays available ($1.47, 9.8 min, two false failures on that run). An older saved "sequential" run mode now means one session per spec.
- `find.js` also matches element types ("textbox", "link"…), and "no element" is a hint (exit 0), not a failed command.
