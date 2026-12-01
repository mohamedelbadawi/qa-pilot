### Fixed

- Hub: opening it from a folder that is not a project yet (for example a new, empty `~/Qa-Pilot`) no longer leaves that folder out — the Projects page now offers **Use this folder as a project**. **New project** creates missing parent folders instead of failing with "the parent folder … does not exist", and suggests `~/QA-Projects/my-app`. Temp folders are recognised under both `/var` and `/private/var` on macOS.
