# Review instructions

Rewindarr is released automatically: a pull request merged into `develop` ships as a pre-release image that people run next to their media server. Look for what would go wrong for them, not for what could be nicer.

## What counts as important

- A statistic that comes out wrong: counts, durations, periods, timezones, the play threshold, a user seeing another library's or another user's numbers.
- Anything that gives a server's data to someone who shouldn't have it: API keys or tokens reaching the browser, a server action or API route that works signed out or for a non-admin when it shouldn't, a URL the server fetches on a visitor's say-so.
- An upgrade that breaks an existing install: a settings file from an older version that no longer loads, or saved plays that gain a field without `VERSION` in `playHistoryFile.ts` going up.
- The two statistics sources drifting apart: a statistic added to Tautulli or Tracearr but not both, or Plex and Jellyfin IDs compared other than as strings.
- In the UI: text hardcoded instead of in `messages/`, a layout that breaks at phone width, a loading skeleton that no longer matches what it stands in for, something pinned to the top without `--page-top`.
- A workflow change that renames or splits the jobs `Lint & test build` or `Publish image and pre-release`, which the branch rules require by name.

## Evidence

Every finding names the file and line and says which input or state makes it go wrong. When the answer is in a file the diff doesn't show, open the file before reporting.

## Skip

- What CI already checks: formatting, lint, types, failing tests, and locale files with missing keys or placeholders.
- `pnpm-lock.yaml` and generated files.
- Behaviour that looks like a defect and is intended:
  - Rewind's breakdowns list categories the viewer has 0 in. The zero row is the point: it shows what is on the server that they never played, or what others asked for.
  - Commit and branch scopes are areas of the app, not ticket numbers.
  - Docs and templates don't promise response times or fixes.
- Requests for more comments, renames or restructuring beyond what the change touches.

## Nits

At most five, in one list after the important findings.
