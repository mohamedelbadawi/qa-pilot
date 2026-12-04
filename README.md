# QA Pilot

> **QA Pilot is a fork of [AgenTeX](https://github.com/MhmdElGazzar/agentex) by Mohamed Elgazzar** (MIT), adding `$agentex:story-to-test-command`: Jira story → gap review → your answers → test cases you pick → created on Jira → executed. Everything else below is AgenTeX and works the same.

## QA Pilot Hub — everything in one place (0.31)

New Hub workflows: [UAT review, test data, custom test collections, exploration, mobile readiness, and owner recommendations](./docs/hub-workflows.md).

Open it with `$agentex:hub` in Claude Code, from a terminal (`node <plugin>/scripts/hub/server.js`, from any folder), or by double-clicking the desktop launcher the hub can create for you. It runs at http://127.0.0.1:7380 — only reachable from your machine, protected by a per-launch token.

| Page | What you do there |
|---|---|
| **Projects** | See every QA project on this computer; **create a new one** (folder, git, starter files) or add an existing folder. Sign in to Claude with your plan, test the connection, update QA Pilot, add a desktop launcher. |
| **Setup** (per project) | Step by step: create project files · project settings (app URL, Jira site and project, link types) · **secrets** typed into a write-only form that saves to `.env` and only ever shows "set" · **Test Jira connection** · install the test browser · apply recommended Claude Code permissions · model settings · migrate after an update. |
| **Stories** | Search Jira, add a story, and take it through Context → Gap review → Your answers → Test cases → Pick & validate → Create on Jira → Spec → Execute, with live logs and token usage. |
| **Test runs** | Pass-rate trend, unstable (flip-flopping) scenarios, and every run report. **Explore platform** runs a charter-guided session using the [exploratory-testing skill](./skills/exploratory-testing/SKILL.md). Open a run to **re-run only its failures** or **file its defects on Jira**: Claude drafts the bugs, you edit them, a dry run shows the exact writes, and nothing is filed before **Approve and file**. |
| **Suites** | Run any `test/` folder with one click. |

While a run goes, the **Execute** step lists every test case of the spec — waiting, running, then passed / failed / blocked with a one-line note, its Jira key and duration — and the defects found hang under the test case that found them. Filing a defect on Jira also links the bug to that test case's issue.

Every Jira write — test cases or bugs — needs the explicit approval of the exact plan; a changed plan must be approved again. Background steps use **your own Claude Code login** (your Claude plan or API key) with a per-step budget; gap review, case and bug drafting run with no tools at all, and test runs use a tool allowlist that cannot read `.env`. Hub state lives in `.agentex/hub/` and `~/.qa-pilot/`.

## Story to test (new in QA Pilot)

```
$agentex:story-to-test-command PROJ-123 https://your-app.example.com
```

1. **Context** — reads the story, its parent **epic**, linked issues and sub-tasks (`story_context.js`, read-only).
2. **Gap review** — ambiguity, missing negative paths and states, data rules, conflicts with the epic, blocked dependencies, testability.
3. **Your answers** — all questions in **one** round; unanswered gaps stay open, never assumed.
4. **Draft test cases** — from the acceptance criteria plus your answers, each tagged with what it covers.
5. **You pick** which cases to create on Jira — one screen, one approval, nothing written before it.
6. **Spec** — the chosen cases become `test/<KEY>/<KEY>.md` (`cases_to_spec.js`), each scenario tagged with its Jira key.
7. **Execute** — `$agentex:execute-test <KEY>/`, with the usual checkpoints, evidence and report.

Needs a `jira` block in `config/project.json` and `JIRA_EMAIL` + `JIRA_API_TOKEN` in `.env` (the `$agentex:init-test` wizard sets both). Details: [skills/story-to-test/SKILL.md](./skills/story-to-test/SKILL.md).

---

# AgenTeX

**Agentic QA for Claude Code — an agent plans, runs, and reports your tests so you don't click through them by hand.**

[![Version](https://img.shields.io/badge/version-0.39.0-blue.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Claude Code Plugin](https://img.shields.io/badge/Claude%20Code-Plugin-8A2BE2.svg)](https://docs.anthropic.com/en/docs/claude-code)
[![Playwright](https://img.shields.io/badge/Playwright-CLI-2EAD33.svg?logo=playwright&logoColor=white)](https://www.npmjs.com/package/@playwright/cli)
[![Appium](https://img.shields.io/badge/Appium-Mobile-660198.svg?logo=appium&logoColor=white)](https://appium.io/docs/en/latest/)
[![Azure DevOps](https://img.shields.io/badge/Azure%20DevOps-integration-0078D7.svg?logo=azuredevops&logoColor=white)](https://azure.microsoft.com/en-us/products/devops)

AgenTeX (Agentic Test eXecution) takes manual test execution off your plate. Instead of clicking the
same scenarios by hand, an agent plans them, drives a **real browser** via
[`@playwright/cli`](https://www.npmjs.com/package/@playwright/cli) or a **real native mobile
app** via [Appium](https://appium.io/docs/en/latest/), captures screenshot/log evidence,
and produces a consolidated defect report — either **sequentially** (human-in-the-loop) or in
**parallel** (autonomous, one session per spec file). It **never modifies your application code**.

## [Getting Started](./docs/getting-started.md)

New here? **[Getting Started](./docs/getting-started.md)** walks you through install → browser driver
→ `$agentex:init-test` → permissions → first run. The short version:

```
/plugin marketplace add mohamedelbadawi/qa-pilot
/plugin install qa-pilot@qa-pilot
$agentex:init-test
$agentex:execute-test https://example.com
```

## Features — how each one works

| Feature | How it works | Docs |
|---------|--------------|------|
| **Test execution** | An agent plans scenarios and runs each step through its driver — a real `playwright-cli` browser, your APIs, or your database (API/DB-only specs need no browser) — capturing evidence and reporting defects, sequential (approve each step) or parallel (one `qa-executor` subagent per spec file). | [test-execution](./docs/test-execution.md) |
| **Define flow** | `$agentex:define-flow-command` builds a spec by doing it: an agent-led session proposes each step, executes it live the moment you agree, and you assert the real outcome before the next step — the saved spec follows the normal conventions and runs unmodified via `$agentex:execute-test`. Point it at an existing spec to walk it through and clarify it. | [define-flow](./docs/define-flow.md) |
| **Mobile testing** | Same flow for native Android/iOS apps, driven through a real [Appium](https://appium.io/docs/en/latest/) session (raw WebDriver REST or a bundled `webdriverio` wrapper) — sequential or parallel (one `mobile-qa-executor` subagent per spec file, per device/emulator). | [mobile-testing](./docs/mobile-testing.md) |
| **API & DB steps** | `api:` / `db:` scenario steps run **only** the named, parameterized requests/queries in your `integration/` catalog — the agent never composes its own SQL or HTTP; DDL is refused. | [api-db-steps](./docs/api-db-steps.md) |
| **Ask the KB** | `kb:` steps (or `$agentex:ask-kb-command`) query your project's KB Ask API for advisory context — informs testing, **never** used as PASS/FAIL evidence. | [ask-kb](./docs/ask-kb.md) |
| **UI check steps** | `ui-check:` scenario steps compare the live page against a design baseline — a Figma frame (identifier only; file + token configured once) or a screenshot — in `exact` or `reference` mode; verdicts, warnings, and view-mismatch errors land in the reports with both images as evidence. | [ui-check](./docs/ui-check.md) |
| **Optimize login** | Pay a web app's login once per session: drive it live, verify by landmark (never by URL), save the browser session, and reload it into a fresh browser to continue. | [optimize-login](./docs/optimize-login.md) |
| **Tracker planning (Azure DevOps or Jira Cloud)** | `$agentex:estimate-story <ids>` and `$agentex:estimate-sprint` create the `[Testing]` tasks your `config/estimation.json` defines (Jira: sub-tasks with time tracking), proposed on the first run from your team's own last closed sprints, with abnormal values asked about on the same screen; `$agentex:design-test` turns story acceptance criteria (ACs) into linked test cases (Jira has no native Test Case type — you choose what to create) — both through bundled scripts over the tracker REST API (no `az`, no `acli`), validated fail-closed first, with **one** consolidated approval per flow. Fail-closed means that if validation (the checks every task or test case must pass, run before any write) fails, nothing is written to the board. | [azure-devops](./docs/azure-devops.md) · [jira](./docs/jira.md) |
| **Tracker bug filing (Azure DevOps or Jira Cloud)** | After a run, `bug-report-azure` files found defects as tracker **Bugs** through the same bundled scripts — recommends severity/priority, validates every field against your project's real values, links each bug to its parent User Story, validates & attaches screenshots, optionally fails the related test case (ADO); all writes behind **one** approval, with an exact per-write ledger if anything fails partway. | [azure-devops](./docs/azure-devops.md) · [jira](./docs/jira.md) |
| **HTML report** | At the end of a run, generates a standalone, self-contained `extent-report.html` dashboard (donut chart, status cards, expandable per-test-case steps). | [extent-report](./docs/extent-report.md) |
| **Configuration** | Three homes, one each: `config/project.json` (project settings), `environments/<env>.json` (targets, users, integrations), and a secrets-only `.env` — legacy keys-only `.env` projects still work untouched. After a plugin update, `$agentex:update-agentex` migrates a project to the new conventions, carrying your values. | [configuration](./docs/configuration.md) |
| **Standalone API tests** | `$agentex:test-endpoints` runs every cataloged endpoint's test cases in one pass, dispatching an `api-executor` subagent and reporting pass/fail per case. `$agentex:test-endpoints --edit` opens a local editor to review, fix and re-run cases. | [skills/endpoint-testing/SKILL.md](./skills/endpoint-testing/SKILL.md) |
| **Swagger/OpenAPI import** | `$agentex:import-swagger <path-or-url>` generates the API catalog + suite from a Swagger 2.0 / OpenAPI 3.x spec — mapping fields, skipping what it can't infer, and picking an auth scheme. `$agentex:import-swagger --wizard` walks you through it with real test data and four basic checks per endpoint. | [skills/swagger-import/SKILL.md](./skills/swagger-import/SKILL.md) |

See [docs/](./docs/) for the full reference on any feature.

## How it fits together

<!-- agentex:architecture:begin (generated by scripts/dev/architecture.js --write; do not edit) -->

### What you run, and what it uses

13 commands, 19 skills and 3 subagents. Solid arrows: a command runs a skill. Dotted arrows: work handed to a subagent.

```mermaid
flowchart LR
  subgraph CMD["Commands you type"]
    c_ask_kb["$agentex:ask-kb-command"]
    c_define_flow["$agentex:define-flow-command"]
    c_design_test["$agentex:design-test"]
    c_estimate_sprint["$agentex:estimate-sprint"]
    c_estimate_story["$agentex:estimate-story"]
    c_execute_mobile_test["$agentex:execute-mobile-test"]
    c_execute_test["$agentex:execute-test"]
    c_hub["$agentex:hub"]
    c_import_swagger["$agentex:import-swagger"]
    c_init_test["$agentex:init-test"]
    c_story_to_test["$agentex:story-to-test-command"]
    c_test_endpoints["$agentex:test-endpoints"]
    c_update_agentex["$agentex:update-agentex"]
  end
  subgraph SK["Skills a command runs"]
    s_ask_kb["ask-kb"]
    s_browser_driver["browser-driver"]
    s_define_flow["define-flow"]
    s_endpoint_testing["endpoint-testing"]
    s_mobile_testing["mobile-testing"]
    s_story_to_test["story-to-test"]
    s_swagger_import["swagger-import"]
    s_task_estimation["task-estimation"]
    s_test_design["test-design"]
    s_test_execution["test-execution"]
  end
  subgraph SK2["Skills triggered by spec steps or other skills"]
    s_api_integration["api-integration"]
    s_azure_integration["azure-integration"]
    s_bug_report_azure["bug-report-azure"]
    s_db_integration["db-integration"]
    s_exploratory_testing["exploratory-testing"]
    s_extent_report["extent-report"]
    s_optimize_login["optimize-login"]
    s_tracker_ops["tracker-ops"]
    s_ui_check["ui-check"]
  end
  subgraph AG["Subagents (parallel runs)"]
    a_api_executor(["api-executor"])
    a_mobile_qa_executor(["mobile-qa-executor"])
    a_qa_executor(["qa-executor"])
  end
  c_ask_kb --> s_ask_kb
  c_define_flow --> s_define_flow
  c_design_test --> s_test_design
  c_estimate_sprint --> s_task_estimation
  c_estimate_story --> s_task_estimation
  c_execute_mobile_test --> s_mobile_testing
  c_execute_test --> s_browser_driver
  c_execute_test --> s_test_execution
  c_import_swagger --> s_swagger_import
  c_story_to_test --> s_story_to_test
  c_test_endpoints --> s_endpoint_testing
  s_endpoint_testing -.-> a_api_executor
  s_endpoint_testing -.-> a_qa_executor
  s_mobile_testing -.-> a_mobile_qa_executor
  s_swagger_import -.-> a_api_executor
  s_test_execution -.-> a_qa_executor
```

### Which skill relies on which

An arrow means the skill reads the other skill's instructions or runs its scripts. Arrows both ways mark two skills that depend on each other.

```mermaid
flowchart LR
  s_api_integration["api-integration"]
  s_ask_kb["ask-kb"]
  s_browser_driver["browser-driver"]
  s_bug_report_azure["bug-report-azure"]
  s_db_integration["db-integration"]
  s_define_flow["define-flow"]
  s_endpoint_testing["endpoint-testing"]
  s_exploratory_testing["exploratory-testing"]
  s_extent_report["extent-report"]
  s_mobile_testing["mobile-testing"]
  s_optimize_login["optimize-login"]
  s_story_to_test["story-to-test"]
  s_swagger_import["swagger-import"]
  s_test_design["test-design"]
  s_test_execution["test-execution"]
  s_tracker_ops["tracker-ops"]
  s_ui_check["ui-check"]
  s_browser_driver --> s_optimize_login
  s_browser_driver --> s_test_execution
  s_bug_report_azure --> s_test_design
  s_define_flow --> s_ask_kb
  s_define_flow --> s_browser_driver
  s_define_flow --> s_optimize_login
  s_define_flow --> s_test_execution
  s_endpoint_testing --> s_api_integration
  s_endpoint_testing --> s_swagger_import
  s_exploratory_testing --> s_browser_driver
  s_exploratory_testing --> s_endpoint_testing
  s_exploratory_testing --> s_mobile_testing
  s_mobile_testing --> s_ask_kb
  s_mobile_testing --> s_db_integration
  s_mobile_testing --> s_extent_report
  s_optimize_login --> s_browser_driver
  s_story_to_test --> s_bug_report_azure
  s_story_to_test --> s_test_design
  s_story_to_test --> s_test_execution
  s_story_to_test --> s_tracker_ops
  s_test_execution --> s_browser_driver
  s_test_execution --> s_extent_report
  s_test_execution --> s_ui_check
```

<!-- agentex:architecture:end -->

## Usage at a glance

```
# Sequential (human-in-the-loop) — natural language:
Test https://example.com — the signup form: happy path plus empty and bad-email cases.

# Parallel (autonomous) — one subagent per spec file:
Run a parallel regression against https://example.com from the specs in test/suite1/.

# Slash commands:
$agentex:execute-test https://example.com
$agentex:define-flow-command https://example.com     # build a spec step by step, executing each step live
$agentex:execute-mobile-test suite1          # runs ./test/mobile-suite1/ (not ./test/suite1/)
$agentex:test-endpoints
$agentex:import-swagger ./openapi.json --name acme-api
$agentex:import-swagger --wizard ./openapi.json   # guided: real test data, basic checks, one approval
$agentex:test-endpoints --edit                    # local suite editor
$agentex:estimate-story 12345 12346
$agentex:estimate-sprint         # every story in the current sprint
$agentex:design-test 12345
$agentex:ask-kb-command acme-store: how does the checkout flow work?
$agentex:update-agentex        # after a plugin update: migrate this project to the new conventions
```

Every run writes to a timestamped `executions/execu_<timestamp>/` folder — `report.md`,
`extent-report.html`, per-session logs/screenshots, and a merged bug list.

## Contributing

New to the codebase? **[docs/contributing/](./docs/contributing/README.md)** teaches Claude
Code concepts from zero, AgenTeX's architecture, and walks through adding a skill end to end.
Open issues and PRs on the [GitHub repository](https://github.com/MhmdElGazzar/agentex).

## Contributors

- **Mohamed Elgazzar** — creator & maintainer
- **Marwah Zain**
- [**@mabdel130**](https://github.com/mabdel130) — `extent-report` skill (PR #1)
- [**@YoussefAbdellah2023**](https://github.com/YoussefAbdellah2023) — `extent-report` v2/v3, Jira and Figma integration work (PRs #5, #6, #7, #8, #11, #13, #14)
- [**@Hager-Helmy**](https://github.com/Hager-Helmy) — the `bug-report-azure` skill (PR #2) and its rebuild as one context/prepare/execute operation with deterministic duplicate ranking (PR #19)
- [**@MahmoudElSharkawy**](https://github.com/MahmoudElSharkawy) — annotated screenshots on filed Azure bugs (PR #20)
- [**@abdo-mohamed-ezzat**](https://github.com/abdo-mohamed-ezzat) — session login reuse (PR #17), multi-context flows RFC (#18)
- [**@MohamedAbdella**](https://github.com/MohamedAbdella) — multi-runtime support: native Codex and Copilot execution, guarded project installation and parallel agent coordination (PRs #22, #27, #28, #29). The host branches are generated from `main` using his host knowledge.

## License

MIT — see [LICENSE](./LICENSE).
