# Hub workflow tasks

| Task | Acceptance check |
| --- | --- |
| 1. Limit recent runs | With six or more runs, Overview shows the newest five, the total stays accurate, and All runs opens the full list. |
| 2. Show story history | Open a story and follow its cases, runs, retries, and defects. Each published Jira item links to its ticket. In a shared run, the story shows only its own cases and defects. |
| 3. Create a collection from a story | Choose cases, give the collection a name, and run it from Suites. A name collision must leave the existing collection intact. |
| 4. Add a manual story | With Jira disconnected, enter a story, review gaps, generate cases, create a runnable spec, and draft a bug from a failed run. |
| 5. Attach integration references | Choose a Figma frame, OpenAPI operation, or Postman request for one story. The selection is visible and removable, and only relevant reference details enter design prompts. |
| 6. Customize document templates | Preview a project's case and bug layouts, save them, and check the resulting documents. Another project retains its own settings. Assertions and reproduction evidence survive layout changes. |

Implementation is delegated to GPT-5.6 Luna. Verification covers the combined Hub workflow, existing project compatibility, code review, and desktop and mobile layouts.
