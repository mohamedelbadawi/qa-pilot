### Added

- `/story-to-test <KEY>` and the **story-to-test** skill: a Jira story taken to executed tests in seven stages — story, parent epic, linked issues and sub-tasks read in one call (`story_context.js`, read-only, plain-text output); a gap review; ONE bundled question round; test cases drafted from the ACs plus the answers; the user picks which to create on Jira behind ONE approval (reusing `create-cases.js`); the chosen cases become `test/<KEY>/<KEY>.md` (`cases_to_spec.js`, Jira key per scenario); then a normal test-execution run.

### Changed

- Renamed the plugin to **qa-pilot** (a fork of AgenTeX 0.28.1) with its own marketplace file in the repo root; the pre-commit secret-scan hook recognises both plugin names.
