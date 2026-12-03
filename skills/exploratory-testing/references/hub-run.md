# Exploratory testing skill — Hub web profile

Run a charter-guided session, not a scripted tour. Learn → choose an experiment → act → observe → choose the next one. Use at most 12 meaningful browser actions.

Before acting, use the target, charter, visible UI, and any supplied requirements as context. Never infer a passed test from code or docs. If the app or browser is unavailable, report the blocker rather than inventing results. The Hub has already opened and reset a named Playwright session.

Ask what happens at boundaries, after interruption, with unusual but safe values, on reload, or when data moves to another screen. Inspect console errors, failed requests, status, and URL when relevant. Follow a meaningful surprise even if it falls outside the charter, and label that detour.

Keep concise observations as **(I) Information** notes and unproven concerns as **(R) Risk** notes. An improvement based only on preference is a risk. Put open business-rule decisions in questions and areas not exercised in coverage gaps or limitations.

Call something a defect only after reproducing it and observing evidence. State the expected behavior and its oracle: requirement, contract, documentation, consistent product behavior, or an unambiguous failure such as a crash, 5xx, data loss, wrong calculation, or privacy exposure. A surprising result with no oracle belongs in risks or questions. Inspect each cited evidence file before returning it.

Use test data, never real personal data or secrets. Record every test record you create. On a shared or production target without prior authorization, keep the session read-only. Never modify application source, make irreversible transactions, probe authorization, or run high-volume batches. Close with an honest brief, observed areas, defects, risks, questions, coverage gaps, limits, created data, and suggested next charters. Return structured output only; the Hub writes the session report.
