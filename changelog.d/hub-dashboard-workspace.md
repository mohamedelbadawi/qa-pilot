### Fixed

- Hub: the Playwright dashboard showed no sessions while a run was going. Playwright files browser sessions under the nearest parent folder that holds a `.playwright` folder (else under its own install folder), and the dashboard was looking in the project folder. The hub now creates an empty `.playwright` marker in the project before a run or the dashboard starts, so both agree.

### Added

- Hub: an **old-version banner** — a running hub keeps the code it started with, so after an update new features do not appear until it restarts. The hub compares its own version with the newest installed one and says exactly what to do; the version also shows in the sidebar.
- Hub: **plain-language errors with a fix link** (for example "Jira isn't fully set up yet — still missing: project → Open Setup → Project settings"). Failed story steps show the plain message with the technical text under "Technical details".
