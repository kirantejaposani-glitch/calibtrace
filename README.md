# CalibTrace

**When a lab instrument fails calibration, find every Jira test that used it since it last passed.**

Calibration labs, hardware and medical-device teams work under rules like ISO/IEC 17025:
when an instrument is found *out of tolerance*, every result measured with it since its
last good calibration must be reviewed. Today that means digging through spreadsheets and
tickets by hand. CalibTrace does it in seconds, inside Jira.

## What it does

1. **Trace.** Pick the instrument (for example `PG-12`) and the day the failure was found.
   CalibTrace lists every test that used it on or after its last passing calibration.
2. **Triage.** Tests already *Done* (released) are marked **Released: high risk** and shown
   first; the rest are **Still in lab**.
3. **Flag.** One click adds a `recheck-<ID>` label and an explanatory comment to each
   suspect test (no duplicates).
4. **Review.** On each flagged work item, the CalibTrace panel shows
   **Out of tolerance: review required** with three outcomes: *Cleared: no impact*,
   *Retest passed*, *Quarantine*. Each outcome is saved and commented for the audit trail.
5. **Close the loop.** The space page shows progress, e.g. *1 of 2 suspect tests still needs review*,
   and one click posts the full investigation summary on the instrument's calibration record.
6. **Prevent.** Linking a new test to an instrument that is under review, or has no passing
   calibration on record, shows a warning first.

## Try it in 30 seconds

1. Install CalibTrace with the installation link.
2. Open any Jira space → **More → CalibTrace**. If it isn't listed yet, add it once:
   **+** (next to the space's tabs) → **Apps** → **CalibTrace** → **Add to navigation**.
   On a work item, the CalibTrace panel opens from the app button under the title.
3. In an empty space, press **Add sample data** (creates instrument PG-90 with one
   calibration record and four tests, one of them already shipped).
4. Choose **PG-90** → **Trace affected tests** → **Flag** → open a flagged work item →
   record an outcome in its **CalibTrace** panel.

## How data is entered

On any work item, open the **CalibTrace** panel and choose either
*This is a test that used an instrument* (instrument + test date) or
*This is a calibration record* (instrument + date it passed). No special syntax to type.

Older items can also use labels (`instrument-<ID>`, `calibration-<ID>`) with
`Test date: YYYY-MM-DD` / `last passed calibration on YYYY-MM-DD` in the description.

## Built on Atlassian

- Atlassian Forge, UI Kit, `jira:projectPage` + `jira:issuePanel`
- **No backend and no external servers.** Everything runs in Jira through `requestJira`
  as the signed-in user, so Jira's permissions apply. Eligible for *Runs on Atlassian*.
- Scopes: `read:jira-work`, `write:jira-work` only.
- Data lives in Jira itself: labels, comments and an issue property (`calibtrace`).

## Develop

```
npm install
forge deploy
forge install
```

Privacy: see [PRIVACY.md](PRIVACY.md). Licence: MIT.
