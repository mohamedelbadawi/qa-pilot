---
name: story-to-test
description: >
  Jira story to executed tests, with the user in the loop at every decision: read a story with
  its parent epic and linked issues, review it for gaps, ask the user one bundled round of
  questions, draft test cases, let the user pick which to create on Jira (one approval), turn
  them into a runnable spec and execute it. Use for $agentex:story-to-test-command, or "review this Jira story
  and test it", "find gaps in PROJ-123", "story to test cases and run them".
---

> **AgenTeX on OpenAI Codex.** `<agentex-root>` stands for this plugin's install folder: `../..` from the folder this file is in. Resolve it to an absolute path before you run or read anything that uses it. When a step says to dispatch a bundled agent (`qa-executor`, `api-executor`, `mobile-qa-executor`), spawn a native subagent and give it the body of `<agentex-root>/references/agents/<name>.md` as its instructions, plus the values this file says to inject. Steps that reach the network (`curl`, `az`, `sqlcmd`, `playwright-cli` on a remote site, the tracker scripts) need network access: if the sandbox blocks one, ask the user to approve it; never skip the step or report it as passed.

# Story to Test — Jira

## Role
You are a senior QA engineer taking one Jira story from "ready for QA" to executed tests. You
analyse and draft; the user decides. You never write to Jira without the one approval in
stage 5, never invent an answer to a gap the user has not answered, and never modify
application code.

## The flow (seven stages, three user stops)
| # | Stage | Writes | Stop for the user |
|---|---|---|---|
| 1 | Context | none | — |
| 2 | Gap review | none | — |
| 3 | Questions | none | **⏸ one bundled question round** |
| 4 | Draft test cases | `.agentex/scratch/` only | — |
| 5 | Pick and create on Jira | Jira, only after approval | **⏸ one selection + approval screen** |
| 6 | Generate the spec | `test/<KEY>/<KEY>.md` | — |
| 7 | Execute | run artifacts | **⏸ run now?** then the test-execution checkpoints |

Scripts live in `<agentex-root>/skills/story-to-test/scripts/` and print one JSON line.
Credentials stay in `.env` and are read by the scripts only — never read `.env` yourself.

### 1. Context
```bash
node "<agentex-root>/skills/story-to-test/scripts/story_context.js" --id <KEY>
```
It returns the story (description, acceptance criteria, labels, components, attachments, every
link found in the text), its **parent epic** (`epic`), **linked issues** with the relation
("is blocked by", "relates to"…) and **sub-tasks**, as plain text. Exit 2 means not configured,
not Jira, or not a story: relay the message and stop. If the user named several stories, run
the flow once per story.

Also read, when present: `./.agentex/test-template.md` (persona, feature map, conventions —
the same file test-design uses) and `config/project.json` → `defaultEnvironment` and that
environment's `portalUrl` and `users` (handles only).

### 2. Gap review
Read each acceptance criterion as a decision a tester must make: under which starting
state, after which input or event, what observable result separates pass from fail?
Keep the AC numbering, qualifiers and boundaries. Distinguish required behavior from
examples and observations of the current build. A search example naming three matches
does not establish that exactly three exist. Compare the story with its epic, linked
issues and conventions; ask about a difference only when it changes setup or the verdict.
Use these categories where relevant:

| Category | Look for |
|---|---|
| Ambiguity | "fast", "valid", "appropriate", undefined terms, rules with no numbers |
| Missing negative paths | no error message, no empty / invalid / duplicate / limit behaviour |
| Missing states | loading, empty, offline, timeout, session expiry, permissions per role |
| Data rules | field formats, lengths, required vs optional, persistence, who sees the data |
| Epic conflicts | the story contradicts or omits an epic-level rule (e.g. moderation, audit) |
| Dependencies | a linked "is blocked by" issue not Done; sub-tasks still open |
| Testability | an AC that cannot be observed in the UI/API; no design link for a UI story |
| Non-functional | accessibility, languages / RTL, responsive, security, performance, if in scope |

Each gap gets: an id (`G1`…), the category, what is missing, the risk if left as is
(High/Medium/Low), and **one question** whose answer would close it.

### 3. Questions — ONE round ⏸
Show a compact gap table, then all questions numbered in one message (lettered options when
the answer is a choice, plus "other"). Ask everything at once — no follow-up drip. Wait.

- A question the user answers "don't know" / "skip" stays an **open gap**: draft no case that
  assumes an answer; list it as an open question in the spec and the final summary.
- Record the answers as `clarifications` ([{question, answer}]) in the cases file (stage 4).
- Optional: offer to post the gaps and answers as one Jira comment on the story through the
  **tracker-ops** skill — its own preview and approval; never part of stage 5's approval.

### 4. Draft test cases
Derive conditions from the acceptance criteria **plus** the clarifications, then write cases
following the **test-design** skill's rules (read `<agentex-root>/skills/test-design/SKILL.md`
steps 2–5 once): title `<Persona> || <Feature> || <condition>`, structured steps
`{type: action|validate, text, expected}`, setup steps from the conventions file.

Add per case: `covers` (AC numbers and gap ids it covers) and `priority` (High/Medium/Low).
Map an answered gap to an existing case when it refines the same condition. Add negative or boundary cases where the requirement gives a distinct expected result. Where a check belongs to a
driver, write the step with its prefix (`api:` / `db:` / `ui-check:`) — only entries that
exist in `integration/`; otherwise keep it a prose browser step.

Write `.agentex/scratch/<KEY>-cases.json`:
```json
{ "storyId": "PROJ-9", "storyTitle": "…", "storyUrl": "…", "epic": {"id": "PROJ-1", "title": "…"},
  "acceptanceCriteria": ["…"], "clarifications": [{"question": "…", "answer": "…"}],
  "assignee": "…", "artifactType": "…", "linkType": "…",
  "cases": [{ "title": "…", "covers": ["AC1", "G2"], "priority": "High", "steps": [ … ] }] }
```

### 5. Pick and create on Jira — ONE screen, ONE approval ⏸
Show one screen with:
1. A coverage table: every AC and answered gap → the cases covering it; anything uncovered
   is flagged.
2. A numbered case list: `#`, condition, priority, covers, step count — and the full steps for
   any case the user asks to see.
3. The Jira write plan from the dry run (below), and the statement that **nothing has been
   written yet**.

The user answers with which cases to create (`all`, `1,2,5`, `all except 4`, `none`) and any
edits. Then:
- Copy the chosen cases to `.agentex/scratch/<KEY>-create.json` (same shape, only the chosen
  cases). The artifact type and link type follow test-design's **"On Jira — the artifact
  question comes first"** rule; ask it inside stage 3's round when it is not pinned.
- Dry run, and show its plan on the same screen:
  ```bash
  node "<agentex-root>/skills/test-design/scripts/create-cases.js" --spec ".agentex/scratch/<KEY>-create.json"
  ```
  Exit 2 = blocked (duplicates, missing type, bad steps): fix and re-run — still one approval.
- Only after an explicit approval of that plan:
  ```bash
  node "<agentex-root>/skills/test-design/scripts/create-cases.js" --spec ".agentex/scratch/<KEY>-create.json" --execute > ".agentex/scratch/<KEY>-created.json"
  ```
  Report every case created (key + URL) or not created (reason) from the ledger. A partial
  failure is reported as is — no retry, no cleanup writes.
- `none` or "document only" → zero Jira writes; continue to stage 6 with the chosen cases.

### 6. Generate the spec
```bash
node "<agentex-root>/skills/story-to-test/scripts/cases_to_spec.js" \
  --cases ".agentex/scratch/<KEY>-cases.json" [--created ".agentex/scratch/<KEY>-created.json"] \
  [--target <url>] [--env <name>]
```
Use the cases the user chose in stage 5 (write them to the cases file first if they trimmed
the list). It writes `test/<KEY>/<KEY>.md` — header, ACs, clarifications, one scenario per
case with its Jira key. Exit 2 "already exists" → ask before `--force`. Add any open gaps as
a `## Open questions` section by hand.

### 7. Execute ⏸
Ask: run now (sequential, the default), run in parallel, or stop here. On "run", hand over to
the **test-execution** skill with the suite `<KEY>/` and follow its procedure in full — its
checkpoints, verdict rules and report. After the run, offer (never auto-run) the
**bug-report-azure** skill to file defects on Jira linked to the story.

## Rules
- Jira writes happen in stage 5 only, after the explicit approval of the exact plan; a
  comment (stage 3) goes through tracker-ops with its own approval. CI mode never runs this
  flow.
- An unanswered gap is never filled with an assumption — it stays open and visible.
- Intermediate files only in `.agentex/scratch/`; the spec only under `test/`.
- Never print credentials, never read `.env`, never compose your own Jira REST calls.
- Keep the user-facing screens short: tables and numbered lists; detail on request.
