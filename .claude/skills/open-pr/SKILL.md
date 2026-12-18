---
name: open-pr
description: Takes a finished change in Rewindarr to a reviewed pull request, through the checks, the commit, the pull request against develop, an independent review, and the fixes from that review and from CI. Use when asked to open, send or ship a pull request, or to bring one through review or a failing check.
---

# From a finished change to a reviewed pull request

Being asked for a pull request covers every step here, so carry on through them without asking again. Merging is separate and waits for the maintainer to ask.

1. **Check.** Run `pnpm check`, and follow the `verify` skill for anything a person sees. Fix what fails before going on.
2. **Branch and commit.** Branch from `origin/develop` as `type(scope)/short-description`, where the scope is an area of the app such as `rewind` or `dashboard`. The commit hook lints and type-checks the staged files and checks the message. When it fails, fix the cause and commit again.
3. **Push and open the pull request** against `develop`. The title is a Conventional Commit, as it becomes the squash commit and decides the release. The body follows `.github/pull_request_template.md`. Nothing can upload files from here, so name each media file in the before/after table for the maintainer to drag in.
4. **Start an independent review at once.** CI takes minutes, so don't wait for it first. The reviewer is an agent that did not write the change: another model if the setup has one, otherwise a fresh session running `/code-review`. Give it the pull request, the branch and `REVIEW.md`, and not your own summary: a reviewer that is handed the author's reasoning tends to agree with it.
5. **Fix what comes back.** Check each review finding against the code. Fix the ones that hold up and note why the others don't. For a failed check, read the job's log, fix the cause and push. The required check is the job `Lint & test build`. When the same failure comes back three times, stop and report instead of trying variations.
6. **Report.** The pull request link, what the review found (fixed or dismissed, with the reason), where CI stands, how to check the change and the media file paths.

## Merging

Only when the maintainer asks, and only once `Lint & test build` has passed. Squash, with the subject `<pull request title> (#N)` and an empty body, which is how every commit on `develop` reads. Pull requests into `main` are the release ones and stay with the maintainer.
