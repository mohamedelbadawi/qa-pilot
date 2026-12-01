### Added

- Hub: a **Playwright dashboard ↗** button (sidebar, Suites, the Execute step and each run page) that starts Playwright's own dashboard for the project on a free port and opens it, so you can watch the test browsers live; a running dashboard is reused, **Stop** ends it (`playwright-cli show --kill`), and a blocked pop-up falls back to a clickable link.

### Fixed

- Hub: test-case drafting failed with "must have required property 'uncovered', /cases: must be array" when the model returned the case list as JSON text. The list may now arrive as text or only in the reply, `uncovered` is optional, malformed cases are dropped with a note, and the prompts state the exact shape. The gap review is hardened the same way.
