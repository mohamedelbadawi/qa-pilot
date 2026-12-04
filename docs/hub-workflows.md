# QA Pilot Hub workflows

The Hub starts with `$agentex:hub`. It keeps story design, test runs, reports, and optional follow-up work in one project. Jira creation and bug filing still require review of the exact dry-run plan.

## Story design and UAT

Gap review reads the Jira story, epic, links, and subtasks. After you answer its questions, case drafting uses a compact design brief with every acceptance criterion, answered clarification, relevant project convention, integration entry, and named test-data fixture. The Hub checks AC and answered-gap coverage, unknown references, duplicate titles, and cases without an expected result. These checks appear with the draft before Jira validation.

**Check UAT journeys** is an optional second review on the Test cases step. It asks Claude to consider the story as an end-user journey, compares those journeys with the AC cases, and marks journeys with no complete match. Switch to **By acceptance criterion** to see cases and journeys together. Reviewers can add a missing journey to the case draft before creating anything on Jira. A UAT case cannot be added after Jira creation in the same story flow.

## Named test data

Use **Test data** in the sidebar to add project fixtures or story overrides. A fixture has a lowercase handle, a short description, and typed fields. Use **Edit bulk JSON** for nested data or pasting an existing fixture. A story fixture with the same handle takes precedence over the project fixture. Use `{ "envSecret": "NAME" }` for passwords, tokens, and other secrets; the Hub refuses literal password or token fields. A test case that mentions a fixture handle receives only that fixture in its execution prompt.

## Custom collections

The **Suites** page runs folders under `test/` and lets you create, rename, or delete collections with names you choose, such as **Smoke**, **Regression**, or **Checkout critical paths**. Select scenarios from existing specs, save the selection, and run it in grouped or per-case mode. Membership lives in `test/suites.json` as scenario IDs (`test/folder/file.md#N`), so the original specs stay authoritative. Existing smoke and regression selections remain available. Stateful specs must be selected as a whole. Deleting a collection leaves spec files and past runs in place.

## Reviewing Jira and run results

Review the selected cases before approving a Jira create. If a case was created but its story link failed, use **Retry link** on its result row. The Hub checks the existing relationship before sending a link request.

Run results group cases needing attention with their evidence. A targeted retest creates a separate run and includes the full chain for stateful cases. **Last comparable run** shows available previously recorded tokens and duration for matching settings and scope.

## Ad hoc and exploratory testing

On a finished run, **Ad hoc follow-up** starts a focused browser charter using failed, blocked, warning, or flaky cases as context. It does not feed passed cases back into the prompt. On **Test runs**, **Discover a platform** accepts an optional focus. Leave it blank to map a new undocumented website: the agent records visible areas, sampled journeys, verified bugs, unknowns, and next tests in `platform-brief.md`. Enter a focus to investigate one area instead. Both paths use the compact Hub profile of the [exploratory-testing skill](../skills/exploratory-testing/SKILL.md). The form shows the run model and action limit. The profile guides experiments, reproduction, evidence, (I) information and (R) risk notes, questions, and coverage gaps. Ad hoc and exploratory modes limit the agent to 12 meaningful browser actions and write `exploration.md` beside the usual run summary and report. Unconfirmed observations stay as risks rather than Jira-ready defects. The Hub action currently tests web targets; the skill routes direct API and mobile exploration to the plugin's existing drivers. Restart an older Hub process after updating the plugin so its background runner uses the new skill.

## Mobile simulator

The optional **Mobile simulator** setup card stores an Android or iOS target in the active environment's `mobile` block. **Check readiness** reports Appium, platform tools, device name, and app build or installed-app identifier. When ready, run mobile specs with `$agentex:execute-mobile-test` in Claude; the mobile skill retains its device reset safeguards and evidence rules. The Hub does not launch mobile runs in the background.

## Bug ownership and token use

Advanced project settings accept frontend and backend developer emails. Bug drafts use structured defect evidence, then make a conservative layer and owner recommendation. Unclear findings remain `unknown`; the reviewer can change the assignee before the Jira dry run.

Open **Test runs** to see each run’s execution tokens. A run’s total includes new input, cache reads, cache writes and output. Open a run for the breakdown and a link to the previous completed run with the same case content, environment and target. The comparison shows the token difference and percentage, including when execution modes differ. A first run establishes the baseline. Runs without usage telemetry display **Usage unavailable**.

## Smart model routing

Under **Setup → Claude → Model routing**, choose **Smart** (default) or **Fixed**. The model and effort for each role are editable under **Model for each step**. Smart routing uses the spec's explicit step syntax and makes no model call to classify a case.

| Case | Smart routing role |
|---|---|
| Up to three explicit API or DB steps, each with an inline expected result | Routine catalog checks (default Haiku, low effort) |
| Browser actions, mixed prose or a reference-mode visual check | Run test cases (default Sonnet, medium effort) |
| Exact visual comparison or an unspecified design-check mode | Design checks (default Opus, high effort) |

Grouped runs keep adjacent independent cases together when their model and effort match. A stateful chain stays in one session using the most demanding role it contains. Fixed routing keeps the previous per-spec or per-case phase selection. Parallel runs and exploratory charters retain their existing model selection.

For an explicitly uncertain reference-mode visual warning, the Hub can send the paired baseline and actual screenshots to the design-check model after primary testing finishes. It considers one eligible pair per run, requires a different model or effort and sufficient known remaining budget, and presents the review beside the original verdict. Review usage counts in the run total. In **Test runs → Token usage → Models used**, compare the cases, model, effort and usage of each session. The same suite can use more or fewer tokens depending on session boundaries and model behavior.
