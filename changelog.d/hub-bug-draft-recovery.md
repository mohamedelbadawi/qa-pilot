### Fixed

- Hub: a bug draft interrupted by a hub restart stayed "drafting" for good, and the run page kept **Draft bug reports** disabled. On start the hub now marks such drafts as interrupted; the button is disabled only while a draft is actually running, and says "Draft again" after a failure.
- Hub: a Claude usage-limit stop ("You've hit your session limit · resets 5:10am") now reads in plain language with the reset time, on the run page and everywhere else.
