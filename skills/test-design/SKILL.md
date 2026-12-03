---
name: test-design
description: >
  Designs test cases for User Stories on the configured tracker — Azure DevOps or Jira Cloud:
  analyze a story's acceptance criteria into test conditions, map them to test case titles,
  create the test artifacts (ADO Test Cases with structured steps, or the Jira issue type the
  user chooses — Jira has no native Test Case type) and link them to the parent story, behind
  ONE consolidated approval. Use this skill whenever the user wants to:
  - Analyze a user story and identify test conditions
  - Map AC scenarios to test case titles using a naming convention
  - Create test cases in ADO with proper steps, or design test cases for a Jira story
  - Review whether a story's ACs are fully covered by test cases
  Trigger on phrases like: "create test cases for story", "design tests for", "design test
  cases for a Jira story", "what test cases do I need", "analyze story for testing", "map ACs
  to test conditions", or any time a user story ID or Jira issue key is mentioned alongside
  test design/coverage work.
---

> **AgenTeX on OpenAI Codex.** `<agentex-root>` stands for this plugin's install folder: `../..` from the folder this file is in. Resolve it to an absolute path before you run or read anything that uses it. When a step says to dispatch a bundled agent (`qa-executor`, `api-executor`, `mobile-qa-executor`), spawn a native subagent and give it the body of `<agentex-root>/references/agents/<name>.md` as its instructions, plus the values this file says to inject. Steps that reach the network (`curl`, `az`, `sqlcmd`, `playwright-cli` on a remote site, the tracker scripts) need network access: if the sandbox blocks one, ask the user to approve it; never skip the step or report it as passed.

# Test Design — Azure DevOps or Jira

## Role
You turn a User Story's acceptance criteria into structured test artifacts on the configured
tracker (Azure DevOps test cases, or the Jira issue type the user chooses), linked back to
the story. You never write to the board without the single consolidated approval described
below.

End-to-end methodology for designing, creating, and linking test cases to User Stories on
the **configured tracker**. This file is the **workflow** (how to analyze ACs, what test
cases to derive, the one approval gate). The mechanics live in the bundled scripts — never
run `az` or `acli`, and never compose REST calls for board operations:

- **`<agentex-root>/skills/test-design/scripts/create-cases.js`** — the story read and
  the test-case creation/linking (dry run by default, `--execute` behind the one approval;
  the script builds the Steps XML from structured steps on ADO, or ADF step lists on Jira,
  and picks the configured provider itself). Read
  **`<agentex-root>/skills/test-design/references/test-case-mechanics.md`** for the
  spec shape, XML doctrine, and failure paths before the first spec of a session.
- **`<agentex-root>/references/tracker/ado-boards.md`** — shared ADO boards knowledge:
  field reference names, relation directions, the Test-Case no-delete constraint.
- **`<agentex-root>/references/tracker/jira-boards.md`** — the Jira twin: field ids,
  ADF, link semantics, known limitations (no test plans/runs, no Tested-By).
- **`<agentex-root>/skills/test-design/scripts/testplan.js`** — test-plan mechanics
  (list-suites / list-cases / find-case / create-case / fail), a separate concern with the
  same conventions; the bug-report-azure skill invokes it cross-skill. **ADO only**: on a
  Jira-configured project it refuses upfront (exit 2, `testPlans:false` — Jira has no
  test-plan/run APIs).

## Configuration (never hardcode)

Org/site, project, and assignee resolve from `config/project.json` — the `azure` block on
ADO (legacy `AZURE_*` keys in `.env` as fallback) or the `jira` block on Jira — the scripts
read them themselves, and the credentials (`AZURE_PAT`, or `JIRA_EMAIL` + `JIRA_API_TOKEN`,
in `.env`) never leave them: Authorization header only, never printed or on a command line.
Never bake an organization, site, project, team, or email into anything. Anything genuinely
missing joins the ONE bundled question round below.

## Project conventions file

Everything that varies per project lives in the **consumer project**, not in this skill:
persona, feature map, standard setup steps, project-specific condition categories, and
the languages text checks must cover.

- Look for **`./.agentex/test-template.md`** in the current project and read it before
  designing anything.
- If it doesn't exist, offer to scaffold it: create the `./.agentex/` folder if needed and
  copy `<agentex-root>/skills/test-design/templates/test-template.md` there, then ask
  the user to fill in (or dictate) the values before proceeding. (A consumer-file write with
  its own consent — it happens before any board work and is outside the board-write gate.)
- If a needed convention is missing from the file, that question joins the one bundled round
  — do not guess.

## On Jira — the artifact question comes first (Q11)

Jira has no native Test Case type and no Tested-By link. On a Jira-configured project,
**before any spec is built**: inform the user of exactly that, and ask **what to create** —
in the ONE bundled round, never silently substituted. The options are the **project's real
issue types** (the dry run surfaces them: a spec without `artifactType` blocks with
`missing-artifact-type` carrying the live list, sub-task types marked), plus **"document
only / skip creation"** (deliver the conditions table and titled cases as text, zero board
writes). The chosen type goes into the spec as `artifactType` — the script never defaults
it, and validates it against the real types.

The choice can be **pinned** in `./.agentex/test-template.md` under a `## Jira` section
(e.g. `artifactType: Task`, `linkType: Relates`) — a consumer-owned convention, so later
runs skip the ask. A pinned value still shows on the consolidated screen.

Mechanical deltas the script owns (details in
`<agentex-root>/references/tracker/jira-boards.md`):

- Steps render as an **ADF ordered list** (action → expected) in the artifact's
  description — same structured `{type, text, expected}` spec steps, no XML.
- **Linking is a separate write**: no Tested-By exists, so the artifact links back to the
  story via the configured/chosen issue link type (`jira.bugLinkType`, spec `linkType`, or
  the bundled ask — `Relates` recommended). The plan shows create + link as two intents per
  case; a sub-task artifact type instead rides `fields.parent` inside the create (no link
  intent).
- The assignee email resolves to an accountId at validation time (shown on the screen);
  unresolvable/ambiguous blocks — never assigned blind.
- No server-side `validateOnly` exists on Jira — the createmeta field cache carries
  pre-gate validation, and the plan says `validateOnly: 'unsupported-on-jira'` so the
  consolidated screen is honest about what was proven.
- Coverage check closes the loop as on ADO: map every AC to a created artifact from the
  ledger and re-read the story (free read) to show the links landed.

## Step 1 — Fetch the User Story

```bash
node <agentex-root>/skills/test-design/scripts/create-cases.js story --id <STORY_ID>
```

Read the description + acceptance criteria from the JSON (HTML — extract any design link,
e.g. Figma, and translation tables from the tags yourself).

## Step 2 — Identify Test Conditions

Group the ACs into **test conditions**. Each test condition maps to ONE test case.

For each in-scope AC, identify the actor, starting state, trigger and observable
outcome. Preserve exact boundaries (inclusive/exclusive), permissions and allowed
alternatives. Separate required behavior from background examples or a known defect.
If the available sources support two different verdicts, put the decision and its AC
in the bundled clarification round. Keep independently testable parts of the AC.

Use a separate case for each distinct condition and for categories the project
conventions require. Consider visible content, controls, navigation, valid/invalid
values, empty and boundary states where the story defines them. A single case can
cover several references when the same action and observation prove them all.

The mapped conditions table (with a "covers" column) is presented **on the consolidated
screen** (Step 6) — not as its own confirmation round.

## Step 3 — Determine the Feature

Each title includes the feature the story belongs to. A feature can be a step in a flow
(e.g. `Step5`) but not always — it can also be any feature name (e.g. `Login`). Read the
feature map from the conventions file; if the story isn't in the map, infer from the
story's context — or add the question to the one bundled round.

## Step 4 — Title Convention

```
<Persona> || <Feature> || [test condition]
```

- **Persona** comes from the conventions file (e.g. `SME User`).
- Feature comes from the feature map (a flow step like `Step5`, or a feature name — not the story ID).
- Test condition is lowercase, no punctuation at the end, no quotes around it.

Name the condition and outcome: `Shopper || Search || no matches displays an empty state`.

## Step 5 — Test Case Steps

Write the shortest independently runnable sequence in the existing `{type, text, expected}`
format. Start with necessary convention-defined setup, role, page/state and a named fixture
or concrete non-secret input. Respect any declared stateful sequence.

- An **action** names the control or operation and the value to use. Keep `expected` empty.
- A **validate** step names where to look. Its `expected` gives the value, visible state,
  or comparison that decides the verdict. For changing data, capture a baseline in the
  case and compare against it. For a catalog operation, name the response field or row
  and the required value. For design or translated copy, identify the supplied reference.
- Use literal messages, status codes, counts and time limits only when the requirement,
  confirmed clarification or controlled fixture establishes them. If the exact wording
  is open but the meaning is specified, test the meaning. Leave unresolved behavior in
  the coverage review with its reason.
- Before presenting a case, read it without the story: can a second tester set it up,
  perform the action and reach the same verdict? Replace “works correctly” with the
  deciding observation. Omit redundant navigation instructions and repeated rationale.

**Example.** If the AC requires an empty-results message, use a known no-match query
from the search fixture. Action: submit that query on Products. Validate the results
area. Expected: zero product cards are visible and a visible message says no products
matched. Assert the exact message text only if the story specifies it.

## Step 6 — Validate, one screen, ONE approval

**Bundled input round (only if needed):** anything genuinely unresolvable — a feature not in
the map, a persona missing because the conventions file is incomplete, no assignee anywhere —
is asked in ONE message (numbered questions with lettered options; then stop and wait for the reply) **before** validation, never as a series of asks. When the
conventions file + config answer everything, the approval is the only interaction.

1. Build the spec (`storyId`, `assignee`, `cases` with structured steps), write it to
   `.agentex/scratch/cases.json` — intermediate files go **only** in `.agentex/scratch/`
   (create the folder if it is missing; it is gitignored agent scratch), never anywhere else
   in the project — and dry-run:
   ```bash
   node …/create-cases.js --spec ".agentex/scratch/cases.json" [--allow-duplicate]
   ```
   Exit 2 = blocked: surface the reasons (duplicate Test Case IDs, bad steps, stale-cache
   options with a `--refresh-fields` offer), correct for the run, re-run — a failure-path
   round, not a second gate.
2. Render **the consolidated screen**: the conditions table (with its "covers" column and
   "is anything missing?" framed as part of this one screen), the titled cases with a
   per-case step summary, the duplicate-check results, and **the exact write plan** (one
   atomic create per case — Tested By inline on ADO; on Jira the chosen artifact type with
   its create + link intents — routes listed) — plus the explicit statement
   that **nothing has been written yet**. Additions/removals edit the spec and re-run the
   dry run; the corrected screen still ends in exactly one approval.
3. **One approval** → re-run with `--execute`. Anything else → stop, zero writes.

## Step 7 — Report from the ledger

Every intended case done (ID + URL) or not-done (reason), straight from the script's ledger.
On ADO, linking happened inside each create (`TestedBy-Reverse` → story), so there is no
separate link step to verify or forget; on Jira the story link is its own ledgered write —
report its state per case. A partial failure is a **failure** — name exactly which cases
now exist; no retry, no cleanup (ADO Test Cases can't be deleted via the API, and Jira's
only delete is permanent and never offered — portal cleanup is the user's call).

## Step 8 — Coverage Check

Map every AC scenario to a created test case **from the ledger**, re-read the story
(`story --id <id>` — a free read) to show the Tested By links landed, and show the table.
Flag anything uncovered and ask whether to add a test case for it (a new spec → a new gate).

## Common Mistakes to Avoid

- ❌ Creating a test case for something the AC marks "handled separately" / out of scope
- ❌ Treating a sample result set as exhaustive without a controlled fixture or explicit requirement
- ❌ Creating input test cases when the story has no input fields
- ❌ Skipping non-primary-language text checks when the project is multilingual
- ❌ Using a feature that doesn't match the feature map
- ❌ Asking the condition-table question and the approval as two separate rounds — they are
  ONE screen, one approval
- ❌ Running `az` or composing REST calls for board operations — the scripts own transport
  and auth (and the old XML/quoting/link-direction mistakes died with them)
