# QA Pilot plugin process map

**Scope:** the QA Pilot source checkout, whose manifest identifies version 0.38.1, plus the local case-handoff and model-routing changes described below. Command names follow the Claude Code package. A QA project is the folder containing the team's settings, specs and results. The plugin supplies the code that operates on that folder. [Plugin manifest](../.claude-plugin/plugin.json) · [Host packaging](../hosts/)

## 1. Follow a Jira story through the Hub

```mermaid
flowchart TD
    A["Select project and complete setup"] --> B["Open a Jira story"]
    B --> C["Fetch story context"]
    C --> D["Claude identifies gaps and acceptance criteria"]
    D --> E["Reviewer answers or skips questions"]
    E --> F["Draft cases and check coverage"]
    F --> U["Optional UAT journey review"]
    U --> F2["Edit and select cases"]
    F --> F2
    F2 --> G{"Create work items in Jira?"}
    G -->|Yes| H["Validate project fields and preview the write plan"]
    H -->|Blocked| F2
    H -->|Reviewer approves| I["Create items and link to the story"]
    I --> J["Record Jira keys and individual write outcomes"]
    G -->|Document only| K["Generate the Markdown spec"]
    J --> K
    K --> L["Run the spec or save cases to a suite"]
    L --> M["Live progress, evidence and final report"]
    M --> N["Retry failures or start an ad hoc charter"]
    M --> O["Review defects and draft bugs"]
    O --> P["Validate, approve and file bugs"]
```

A tester can enter at several points. An existing spec can go straight to execution. An existing report can go straight to defect review. Platform exploration can start from **Test runs** without a Jira story. [Hub workflow guide](hub-workflows.md) · [Hub routes](../scripts/hub/server.js)

## 2. Choose an entry point

| Starting point | Entry | Process and result |
|---|---|---|
| Manage QA in the browser | `$agentex:hub` | Opens a local dashboard. Select a project, set it up, design cases, start jobs and review results. Hub AI jobs invoke Claude Code in the background. |
| Initialize a QA project | `$agentex:init-test` | Scaffolds missing config, environments, example catalogs and starter specs as appropriate. Existing projects can be registered in the Hub. |
| Take a Jira story from requirements to execution in chat | `$agentex:story-to-test-command` | Seven chat stages with three decisions: answer a bundled clarification round, select cases and approve Jira writes, then decide whether and how to run. |
| Design tracker cases without starting the full Hub workflow | `$agentex:design-test` | Reads stories and conventions, derives conditions and steps, validates a proposed write batch and creates approved tracker artifacts. Supports Jira and Azure DevOps. |
| Capture a workflow directly from a browser | `$agentex:define-flow-command` | Propose a step, perform it live, check the observation, then assemble a spec. An existing spec can be walked through and clarified. |
| Execute existing web or mixed-driver specs | `$agentex:execute-test` | Chat defaults to sequential testing with human checkpoints. Parallel runs use autonomous executors. |
| Execute native mobile specs | `$agentex:execute-mobile-test` | Uses Appium on Android or iOS. Sequential runs are interactive. Parallel execution needs an available device or emulator for each concurrent session. |
| Define and run standalone API coverage | `$agentex:import-swagger`, `$agentex:test-endpoints` | Import a Swagger/OpenAPI document into a catalog and case suite, review its inputs, then run enabled cases. The suite editor can be opened with `--edit`. |
| Consult project knowledge | `$agentex:ask-kb-command` | Returns an answer with sources. In a spec, a KB answer supplies advisory context. |
| Estimate QA work | `$agentex:estimate-story`, `$agentex:estimate-sprint` | Read named stories or the current sprint, apply project estimation rules, review a batch and approve creation of testing tasks. |
| Update a project | `$agentex:update-agentex` | Check the plugin version and migrate project conventions. Plugin update and project migration are distinct operations. |
| Gate a build | CI script `ci_gate.js` | Select spec files, a suite or all specs. Preflight the environment, run headlessly, apply retry and timeout policy, and return a machine-readable verdict. |

The Hub story pipeline targets Jira. The tracker-aware chat skills also cover Azure DevOps, including test design, estimation, bug filing and ad hoc tracker operations. The repository has build definitions for Claude Code, Codex, Copilot and Devin. Command exposure differs by host. The Hub's background runner specifically invokes the Claude CLI. [Commands](../commands/) · [Tracker operations](../skills/tracker-ops/SKILL.md) · [Host definitions](../hosts/) · [Claude runner](../scripts/hub/lib/claude_runner.js)

## 3. Project setup and configuration

| Decision | Where it lives | Where it takes effect |
|---|---|---|
| Which QA project is active? | Local project registry, normally `~/.qa-pilot/projects.json` | Each registered folder gets its own Hub state, specs and history. Opening a project selects the folder the Hub will operate on. |
| Which tracker, environment and login policy? | `config/project.json` | Supplies project defaults, Jira settings and developer mappings. Browser login can use a saved session or a fresh login according to the project policy. |
| Which application and test users? | `environments/<name>.json` | Provides the environment URL, named users and optional service or mobile settings. In the Hub browser runner, a target override takes precedence over a spec target, then the environment URL. |
| Which credentials? | Local secret environment variables or `.env` | Drivers and tracker scripts resolve credentials at use time. Setup displays whether configured secrets are present. Fixtures can refer to a secret using an `envSecret` handle. |
| Which test data applies? | `test/data.json` | Project fixtures define defaults. A story fixture with the same name overrides the project fixture. Execution selects fixtures whose handles occur in the selected case text. |
| Which design conventions or integrations apply? | `.agentex/test-template.md` and `integration/` | Case drafting uses project conventions and catalog entries. API and DB steps reference named operations. |
| Which model and execution settings? | `.agentex/hub/settings.json` | Configure model and effort by phase, run mode, environment override, target override and a run budget. For example, drafting bugs and running browser tests can use different models. |
| Which cases recur? | `test/suites.json` | Stores custom collection membership by spec path and scenario number. The Markdown spec contains the steps. |

**First-time sequence.** Register or create the project folder → initialize it if needed → choose environment and target → configure only the integrations you will use → check the relevant connections. A Hub browser job needs a working Claude connection and browser driver. Jira steps also need access to the selected project. Mobile setup collects platform, device and app details and checks readiness; native execution starts in chat. [Setup](../scripts/hub/lib/setup.js) · [Project registry](../scripts/hub/lib/registry.js) · [Configuration](configuration.md) · [Test data](../scripts/hub/lib/test_data.js)

## 4. The eight Hub story stages

The Hub stores the story under `.agentex/hub/stories/<KEY>/`. The eight names below are the actual stage keys, which makes them useful when reading a log or diagnosing a stuck workflow.

| Stage | Who acts and what happens | Output or decision |
|---|---|---|
| 1. Context | A script reads the Jira story, parent epic when available, linked items and subtasks. | `context.json` supplies the requirements for gap review. |
| 2. Gaps | Claude reads the supplied context and identifies acceptance criteria, ambiguities and clarification questions. | `gaps.json` records the questions and criteria. |
| 3. Answers | The reviewer answers or skips individual questions. Saving the round gives drafting an explicit set of decisions. | `answers.json`. Skipped questions can appear in the generated spec as open questions. |
| 4. Cases | The Hub builds a compact design brief. Claude drafts structured cases. Local checks flag uncovered criteria or answers, unknown references, duplicate titles and missing expected results. | `design-brief.json`, `cases.json`. The reviewer can edit cases. Optional UAT review starts here. |
| 5. Select | The reviewer picks cases. For Jira, select a project work item type, link relationship and assignee or Unassigned. The Hub dry-runs the selection. Document-only skips the Jira branch. | `selection.json` and `plan.json`. Fix a blocked choice and validate again, or review the proposed writes. |
| 6. Create | The reviewer approves the validated plan. The Hub verifies its hash, creates the selected items and records the create and link operations. Subtasks use their parent relationship. | `created.json` contains keys and write outcomes. If the item exists but the link failed, **Retry link** checks the existing relationship before adding it. |
| 7. Spec | A script turns the selected cases, criteria and clarifications into numbered scenarios, including available Jira keys. A document-only selection also works. The Hub can generate the spec after partial Jira creation using the available results. | `test/<KEY>/<KEY>.md`. Replacing an existing file requires the overwrite path. Existing Jira keys and local scenario numbers serve different purposes. |
| 8. Run | The reviewer chooses an execution mode. The Hub resolves the project settings, selected specs and cases, starts a background job, and streams progress. | Live case rows, a run summary, evidence, reports and available usage data. A completed spec can be rerun without repeating design or Jira creation. |

**UAT decision.** “Check UAT journeys” asks Claude to take the user's perspective, compare whole journeys with the case draft and identify missing coverage. A reviewer can add a missing journey before Jira creation. Adding it updates the case draft and requires a fresh selection and validation. A journey review is a design check; execution happens later. [Stage implementation](../scripts/hub/lib/stages.js) · [Design prompts](../scripts/hub/lib/prompts.js) · [Chat story flow](../skills/story-to-test/SKILL.md)

## 5. How a test actually runs

| Mode | Session boundary | What the tester experiences |
|---|---|---|
| Hub, one session per spec | Fixed routing uses one session for the selected spec. Local smart routing groups adjacent independent cases by model and effort. | Background execution with live rows. Independent cases reset browser state; a stateful chain keeps it. |
| Hub, one session per case | One browser for the run, with a short Claude session per independent case. A stateful spec stays together. | Each independent prompt contains its own case. Previously identified site-wide issues can be passed forward. |
| Hub, parallel | Invokes the full test-execution workflow. | Available for folder/spec runs. Custom collections and targeted case selections use the other two modes. |
| Chat, sequential | Human-guided session. | Confirm scope, approve the scenario plan, then pause after each scenario to review its evidence. This differs from the Hub's autonomous one-session-per-spec mode. |
| Chat, parallel or CI | Autonomous executors or a headless CI attempt. | The chat workflow consolidates executor findings. CI additionally emits a gate verdict and exit code. |

**Inside a prepared Hub run:**

1. **Resolve scope.** Parse the selected spec blocks, retain scenario IDs, detect stateful chains and choose drivers. Create a fresh run directory and publish pending rows so the tester can see the workload before execution.
2. **Prepare the session.** The Hub checks the browser tooling when required, opens the browser for its prepared execution path, and supplies the target, session, selected case text and relevant fixtures. Local smart routing uses the run model for reference-mode visual checks and the design-check profile for exact or unspecified modes. Short catalog-only checks can use the routine profile. See [smart model routing](hub-workflows.md#smart-model-routing).
3. **Drive and observe.** Claude uses the allowed tools to perform steps and compare observations with expectations. Browser state, the actual response or the visible UI supplies evidence. A screenshot, a click or a successful API call alone does not prove the assertion.
4. **Publish progress.** Progress records identify the active case and its outcome. The Hub watches the progress file and emits server-sent events to the UI. When that connection drops, the UI displays reconnecting and polls every five seconds until the stream recovers.
5. **Finalize.** Collect verdicts, notes, evidence paths and defects. Close the browser, write the summary and reports, and attach available usage to the run. The final summary supplies the recorded case verdicts in the results view.

**Version detail.** Published v0.38.1 instructs Claude to issue separate progress and reset commands inside shared sessions and apportions session time evenly across their cases. The local checkout adds one handoff between cases: record the completed verdict, reset independent browser state or preserve a chain, then start the next case. The report uses observed case timestamps when available. Token and speed improvements for that change have yet to be measured in a controlled provider run. [Runner](../scripts/hub/lib/stages.js) · [Local handoff](../scripts/hub/advance.js) · [Live results](../scripts/hub/lib/live.js) · [Dashboard](../scripts/hub/ui/index.html)

### Step routing

| Step or workload | Executor | Result used by the test |
|---|---|---|
| Browser prose | Browser driver via Playwright CLI | Navigate, act, observe, compare and capture evidence. Login handling follows project policy. |
| `api:` | API integration runner | Invoke the cataloged operation in the active environment and check its response. |
| `db:` | DB integration runner | Run the cataloged database operation and check the returned data. |
| `kb:` | Knowledge-base runner | Supplies advisory context. Product verdicts require supporting observations. |
| `ui-check:` | UI-check skill on the live browser page | Compare the rendered state with the declared design baseline. |
| Native mobile spec | Mobile testing skill and Appium | Resolve the target, check device/app readiness, drive interactions and collect device evidence. |
| Standalone API suite | Endpoint-testing runner | Execute enabled catalog cases and record API evidence independently of browser specs. |

The full test-execution skill can run API-only specs without a browser. The Hub's prepared single/per-case path currently opens a browser at the start of the run. Choose the dedicated endpoint workflow when the goal is the standalone API suite. [Driver rules](../skills/test-execution/SKILL.md) · [Endpoint testing](../skills/endpoint-testing/SKILL.md) · [Mobile testing](mobile-testing.md)

## 6. What happens after execution

| Reviewer’s question | Action | Result |
|---|---|---|
| What happened? | Open the run, expand a case, inspect the expected and actual results, steps, notes and evidence. | The case can be passed, failed, blocked, warning, flaky or not run. A recovered infrastructure failure can be flaky. Investigate a product failure separately from a runner or environment problem. |
| Does the failure still reproduce? | Choose **Rerun failed**. The Hub matches failed cases against current specs and expands stateful matches to the whole chain. | A separate retry run references the original. Stale or ambiguous matches require review. |
| Should this become recurring coverage? | Select existing case IDs in **Suites** and save them in a named collection. | Future collection runs resolve the current spec text. Stateful specs must be selected in full. Review membership if scenarios are renumbered. |
| What else might fail nearby? | Start **Ad hoc follow-up** from the run. The charter receives up to eight cases needing attention as context. | A new browser run investigates related behavior and writes its own brief and findings. |
| What does an undocumented platform do? | Start **Discover a platform** from Test runs with the focus blank, or enter a focus for one area. | The exploratory-testing skill's compact Hub profile guides a bounded browser session. Discovery writes `platform-brief.md` with observed areas and journeys, confirmed bugs, unknowns, and suggested next tests. `exploration.md` records the full session. The prompts allow at most 12 meaningful browser actions. |
| Should a defect go to a developer? | Select confirmed defects and open bug drafting. | Reviewable bug drafts lead to a separate Jira write approval. |
| Can the build proceed? | For a CI run, consume its verdict JSON and exit code. | `0` pass, `1` product failure under the configured gate policy, `2` blocked or indeterminate. |

### Bug filing and ownership

1. Select defects from the run. Claude receives their structured observations and evidence references and drafts one bug per selected defect. The Hub restricts draft attachments to that defect's evidence.
2. Local rules inspect the defect title and actual behavior. Server or API signals can suggest **backend**. Visual or interface signals can suggest **frontend**. Otherwise the badge reads **unknown**. The badge is a routing suggestion.
3. The Hub proposes the configured developer for that layer, falls back to the configured Jira assignee, and uses **Unassigned** when neither is available. The reviewer can change the assignee, relationship, parent story, linked test case, priority, text and evidence.
4. Validate the included drafts against Jira. Bug priority is checked against the project's Bug create metadata. A failed priority lookup in cached metadata triggers a refresh before validation blocks. A priority visible elsewhere in Jira can still be unavailable for this creation operation.
5. Approve the exact plan. Edits invalidate it. The Hub records the Jira key and the outcome of each write. If filing is partial, inspect the ledger before another attempt. The test-case **Retry link** action belongs to the story creation flow.

[Run follow-ups](hub-workflows.md) · [Bug pipeline](../scripts/hub/lib/bugs.js) · [Owner rules](../scripts/hub/lib/triage.js) · [Jira bug validation](../skills/bug-report-azure/scripts/create-bug.js) · [CI contract](ci-quality-gate.md)

### Which component owns each handoff?

| Component | Responsibility |
|---|---|
| Browser dashboard → local Hub server | The UI calls the project-scoped API for actions. A token protects local API access. The server sends stage, log and live-update events back to the browser. |
| Hub pipeline → story store | The pipeline checks stage prerequisites, starts jobs, records outputs, and invalidates dependent stages when upstream inputs change. It checks for an active job under the same story or run key. |
| Hub → Claude CLI | The runner selects the phase model and effort, starts a headless process, receives streamed events and parses its final structured result and usage. A setup or API error can interrupt this handoff before a test action. |
| Tracker scripts → Jira or Azure DevOps | Tracker adapters implement service-specific reads, field discovery, validation and writes. A reviewable plan precedes the external write batch. |
| Chat orchestrator → bundled executors | The web/mixed executor handles one spec in an isolated session. The native mobile executor handles one spec on its assigned device. The standalone API executor handles a cataloged endpoint pass. |
| Optional specialist skills | Login optimization captures and verifies a reusable web login session. Azure integration uses the Azure CLI to inspect configured resources and asks for confirmation before changes. Azure resource access and Azure DevOps work-item tracking are separate integrations. |

[Hub server](../scripts/hub/server.js) · [Tracker adapters](../scripts/lib/tracker/) · [Bundled executors](../agents/) · [Login optimization](optimize-login.md) · [Azure resource integration](../skills/azure-integration/SKILL.md)

## 7. Where tokens go and how comparisons work

| Operation | Model use |
|---|---|
| Hub project setup, story fetch, saving answers, local coverage checks, Jira choice lookup, validation and approved writes, spec generation, suite selection | Local code or tracker APIs perform these operations. A deliberately requested Claude connection check makes a small model call. |
| Gap analysis, case drafting and optional UAT review | Separate model requests with structured output. The case draft uses the saved design brief. These stages have their own usage and do not belong to the later execution total. |
| Test execution | Model input, tool responses and repeated session context accumulate during browser or other driver actions. The runner counts tool calls and reads usage from the provider result. |
| Optional exploration or bug drafting | Each starts a separate model job. Bug drafting uses selected defect data. Ad hoc testing uses focused context from the source run. |
| Reports and comparison display | In the prepared Hub path, scripts assemble the reports and calculate comparisons from recorded data. |

**Execution tokens** = new input + cache creation + cache reads + output. Repeated cache reads can dominate the total. Tool calls, turns and elapsed time answer separate questions. If a prepared run lacks usage for a participating session, the Hub can show usage as unavailable.

**Two different comparisons appear in the Hub.** Before launch, *last comparable run* matches the saved scope and settings, including the execution mode. In run history, *previous usage* matches a fingerprint of selected case content, environment and target, so it can compare two execution modes. The history filter requires recorded usage, a nonempty workload and zero cases marked not run. A historical attempt recorded entirely as blocked can satisfy that filter. Check executed cases and verdicts before interpreting the delta. Dedicated failed-launch exclusion, verdict-by-verdict comparison and batching browser actions were discussed as enhancements. [Usage collection](../scripts/hub/lib/claude_runner.js) · [Scope and history matching](../scripts/hub/lib/stages.js)

## 8. Trace a problem back to its source

Paths below are relative to the QA project, except for the linked implementation files.

| Symptom or question | First place to look | How to interpret it |
|---|---|---|
| Wrong target, user or model | `config/project.json`, `environments/<name>.json`, `.agentex/hub/settings.json` | Compare project defaults with the active Hub overrides, then the spec header. |
| A story stops advancing | `.agentex/hub/stories/<KEY>/state.json` and `logs/<stage>.log` | Identify the failed stage, pending user decision or active job. A stage can finish while individual cases fail. |
| A requirement disappeared | Story artifacts `context.json`, `gaps.json`, `answers.json`, `design-brief.json`, `cases.json`; optional `uat.json` | Trace the criterion through clarification, draft coverage and final selection. |
| Jira shows an unexpected item or missing link | Story artifacts `selection.json`, `plan.json`, `created.json` | Compare what the reviewer selected, what Jira validated and which individual writes succeeded. |
| A spec appears twice or differs from the draft | `spec-input.json`, `test/<KEY>/<KEY>.md`, `test/suites.json` | A generated spec contains numbered cases. Suite membership references those cases; a Jira key identifies a remote work item. |
| Live results disagree with a completed run | Story artifacts `live.json` and `progress.json`; run's `run-summary.json` | Live files track work in progress. Compare them with the final recorded scenario ID and verdict. |
| Need the evidence or a shareable report | `executions/<run>/run-summary.json`, `report.md`, `extent-report.html`, and session evidence under that run | The JSON provides structured results, Markdown gives the narrative, and HTML is the interactive dashboard. |
| A Jira bug batch only partly succeeded | `.agentex/hub/runs/<run-id>/` and the filing ledger | Match each draft to its validated plan, returned key and individual write results. |
| Model startup failed | Setup's Claude check and the run-stage log | Look for the provider error and first tool action. A zero-token attempt can mean the model never started testing. |

For a concrete trace, take a hypothetical story `SHOP-42`. Its fourth generated case is `test/SHOP-42/SHOP-42.md#4`. Add that ID to a collection named **Checkout**; the next Checkout run executes the selected scenario. If it fails, the **run ID + scenario ID** identify that observation. The Jira key for the test work item identifies the designed case, and the Jira bug key identifies the filed defect. Keeping those identifiers distinct lets a reviewer follow one requirement through design, repeated runs and developer assignment. [Story store](../scripts/hub/lib/store.js) · [Collection membership and retries](../scripts/hub/lib/suites.js) · [Reports](extent-report.md)
