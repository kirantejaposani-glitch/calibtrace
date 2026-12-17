# CalibTrace privacy policy

Last updated: 17 December 2026

CalibTrace is an Atlassian Forge app for Jira. This policy explains what it does with data.

## What CalibTrace reads
When you open CalibTrace, it reads work items in the Jira space you are viewing: their
summary, labels, description, status and the CalibTrace data saved on them.

## What CalibTrace writes
Only when you press a button, CalibTrace writes inside your own Jira site:
- a label (for example `recheck-PG-12`, `instrument-PG-12`),
- a comment explaining why a test needs re-checking or what the review outcome was,
- a small Jira issue property named `calibtrace` (instrument, dates, review outcome),
- sample work items, only if you press "Add sample data".

## What CalibTrace does not do
- It has no servers of its own and runs entirely on Atlassian's platform (Forge).
- It does not send any data outside your Atlassian site.
- It does not copy, store or cache personal data anywhere outside Jira.
- It does not use analytics, tracking or advertising.

All actions run as the signed-in user, so Jira's own permissions decide what CalibTrace
can see and change.

## Deleting data
Everything CalibTrace writes is ordinary Jira data (labels, comments, issue properties)
and can be edited or deleted in Jira. Uninstalling the app stops all further reads and writes.

## Contact
Questions or problems: open an issue at https://github.com/kirantejaposani-glitch/calibtrace/issues
