### Changed

- Hub, efficient runs: **one short Claude session per test case** (a spec marked "stateful" keeps its test cases in one session, in order). The hub opens one browser for the whole run, gives each session only its own scenario plus a ~5 KB card (the parts that are the same for every test case come first so the prompt cache reuses them), and gets the verdict back as structured output. Site-wide issues found by one session are passed to the next as known, so they are reported once. The budget applies to the whole run and the run stops between test cases when it is spent, on a sign-in or quota error, or on cancel; test cases not reached are "not run".
- Hub: **the hub writes `run-summary.json`, `report.md` and the HTML report itself** from the verdicts — no Claude tokens are spent on reporting — and records each test case's live status itself.
- Run card verdict rules: console errors present on every page load are one site-wide defect, not a reason to downgrade every test case; `warning` only for an Expect that is ambiguous or partly met; never `--force` or a JavaScript click.

### Fixed

- Hub: screenshots of a test case did not open — the run records them relative to its run folder and the hub linked them as if relative to the project. They are now resolved against the run folder, shown as thumbnails under each test case (click for full size), and appear while the run is going (files named `s<N>-…`).
- Hub: a direct link to a page inside a project (`#/p/<project>/run/<id>`) lost its last part when opened.
