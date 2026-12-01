### Added

- **QA Pilot Hub, all in one place**: a **Projects** home for every QA project on the machine (create a new project folder with git and starter files, or add an existing one); a guided per-project **Setup** (create files, quick project settings, a write-only **secrets** form that saves to `.env` with mode 0600 and reports only set/not set, **Test Jira connection**, one-click browser install, recommended permissions, migration); **Claude sign-in** and a connection test from the browser; **file a run's defects on Jira** (Claude drafts with no tools, only the run's own evidence may be attached, a dry run per bug, one explicit approval); **re-run only the failed specs** of a run; a pass-rate **trend** and **unstable scenarios** on Test runs; **Check for updates / Update now**; and a **desktop launcher** so the hub opens with a double-click. The hub can now be started from any folder.

### Fixed

- Bug filing from a process that is not running inside the project: attachments are now passed as absolute paths (`create-bug.js` opens them relative to the process folder).
