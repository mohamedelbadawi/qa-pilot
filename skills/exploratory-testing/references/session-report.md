# Session report fields

Record only actions and observations from the current session. Code, requirements, and prior reports can explain an oracle; they are not execution evidence.

1. **Charter and target:** scope, environment, focus, and any off-charter detour.
2. **Session facts:** start/end time, actual wall-clock duration, number of experiments or meaningful actions, driver, and test data created.
3. **(I) Information:** what was tried and learned, including successful behavior relevant to the next decision.
4. **Confirmed defects:** title, severity, exact steps and data, expected behavior and its source, actual behavior, reproduction result, and inspected evidence paths.
5. **(R) Risks and improvements:** unproven concerns, impact, and what would confirm or disprove them.
6. **Questions:** product decisions whose answers affect the verdict.
7. **Coverage gaps and limits:** areas not exercised, blocked conditions, and missing oracles.
8. **Next charters:** one to three focused follow-ups.

Keep evidence in the same run or session folder. Do not translate UI text or payloads in evidence. If a direct session creates a new report folder in a git repository, tell the user that it is not ignored by default.
