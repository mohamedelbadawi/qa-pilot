---
name: exploratory-testing
description: Discovers an undocumented web platform or runs charter-guided exploratory testing, reporting observed functionality, verified defects, risks, questions, and coverage gaps. Use when the user asks to map a new website, understand its main journeys, hunt for bugs, or investigate a flow freely. The Hub's Discover platform action uses this skill's compact web run profile.
---

> **AgenTeX on OpenAI Codex.** `<agentex-root>` stands for this plugin's install folder: `../..` from the folder this file is in. Resolve it to an absolute path before you run or read anything that uses it. When a step says to dispatch a bundled agent (`qa-executor`, `api-executor`, `mobile-qa-executor`), spawn a native subagent and give it the body of `<agentex-root>/references/agents/<name>.md` as its instructions, plus the values this file says to inject. Steps that reach the network (`curl`, `az`, `sqlcmd`, `playwright-cli` on a remote site, the tracker scripts) need network access: if the sandbox blocks one, ask the user to approve it; never skip the step or report it as passed.

# Exploratory testing

Learn the product, design an experiment, run it, observe the result, then choose the next experiment. A charter gives the session purpose without making it a scripted test. Record what you learned as you go.

## Scope and driver

Find the target in the user's request, project configuration, or workspace. Read only the requirements, API contract, and test users needed to understand the charter. Treat code and documentation as context and possible oracles, never as proof that a test passed. Do not read `executions/` while gathering project context. If the target or a working driver is unavailable, report the blocker; never simulate a session.

Before a direct session, check `.qa-skills.yaml` in the project root, then in the home directory. Use `language` for the conversation and `report_language` (or `language`) for the report. An explicit user language request takes precedence. Keep UI text and payload evidence in its original language. The Hub reads these two settings before launching Claude.

- **Hub web run:** **Test runs → Discover a platform** runs the [Hub profile](references/hub-run.md) through `playwright-cli`. Leave the focus blank for a first-pass map of an undocumented website, or enter a focus for a narrower exploratory session. The Hub owns browser setup and writes the report under that run's `executions/` directory. Its 12-action limit is the session timebox.
- **Direct web session:** read `skills/browser-driver/SKILL.md` and drive a named browser session. Use the same safety and evidence rules as the Hub profile.
- **API or mobile target:** use `skills/endpoint-testing/SKILL.md` or `skills/mobile-testing/SKILL.md` for the driver and preflight, then apply the exploratory loop and report format here. A desktop target needs an available desktop driver; stop if there is none.

The Hub action currently supports web targets. Use a direct session with the appropriate driver for API, mobile, or desktop exploration.

## Prepare a charter

Confirm where the product is, how to reach it, the target environment, and what “correct” means. For an undocumented platform, first map visible navigation and main areas, then sample the most important reachable journeys. Use a supplied charter for a narrower session; otherwise state one as **Explore** the target **with** a focus or heuristic **to discover** a risk or behavior. Confirm the app is responsive before testing. Do not perform setup wizards or infrastructure changes on the user's behalf.

Use project requirements, contracts, documentation, controlled fixtures, and consistent product behavior as oracles. When the behavior has no authoritative oracle, record a risk or question instead of asserting a defect.

## Run the session

- Make each observation choose the next action. Prefer boundaries, interruptions, unusual data, role changes, persistence, and data moving to another screen or endpoint over repeated happy paths.
- Observe the UI, URL, console, failed network requests, response status, reload behavior, and dependent screens when the driver allows it.
- Record short **(I) Information** and **(R) Risk** notes during the session. A possible improvement without an authoritative contradiction is a risk, not a defect.
- Reproduce a surprising failure once before classifying it. Capture evidence that actually shows the failure; never cite an unread or missing screenshot.
- Name the source of the expected behavior. A reproducible crash, unhandled 5xx, data loss, wrong calculation, or privacy exposure is an unambiguous defect even without a written requirement.
- Keep the charter's boundary visible. Note an important detour as off-charter, and list untested areas and unanswered product questions.

Use test data only. Never expose secrets or real personal data. Never edit application source. For shared or production environments, seek authorization before changing state, bypassing UI controls, or probing authorization. Do not run load or stress tests.

## Report and hand back

Use [the report fields](references/session-report.md). Hub runs write `exploration.md`, `run-summary.json`, and the HTML report in their run folder. Discovery runs also write `platform-brief.md` with the observed purpose, roles, main areas, sampled journeys, confirmed bugs, unknowns, and suggested next tests. For a direct session, save `exploratory-sessions/<date>-<target>/session.md` in the project, with evidence beside it. Include the charter, actual duration, experiments, observations, confirmed defects with reproduction steps and oracles, risks, questions, coverage gaps, limitations, and next charters. State what was not tested. Never claim a result that was only inferred from code or docs.

Summarize the report location and the most important findings for the user. If test records were created, list them before discussing cleanup. Do not file tracker tickets without the user's authorization.
