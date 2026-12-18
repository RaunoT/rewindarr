# Rewindarr

Self-hosted Next.js 16 app (App Router, React 19, Tailwind 4, TypeScript) that shows Plex and Jellyfin statistics from Tautulli or Tracearr (Jellyfin only through Tracearr). It ships as a Docker image (`ghcr.io/raunot/rewindarr`, `raunoot/rewindarr`, also published under the old `plex-rewind` names) that listens on port 8383.

Contributor setup is in [CONTRIBUTING.md](CONTRIBUTING.md). Use pnpm (pinned in `package.json`) and Node 26.

## Commands

- `pnpm dev`: dev server with Turbopack at `http://localhost:3000`. `.env.local` (from `.env.example`) is optional; without `NEXTAUTH_SECRET` a secret is created in `config/auth-secret`.
- `pnpm check`: `pnpm lint:all` and then `pnpm test`. Run it before every PR.
- `pnpm lint:all`: oxlint, `tsc --noEmit` (TypeScript 7), Stylelint and an oxfmt check. `pnpm lint:all:fix` fixes what it can.
- `pnpm test`: Vitest unit tests, kept next to the code they test as `*.test.ts`.
- `pnpm build`: `next build` followed by `serwist build`, which generates the service worker in `public/sw.js`.
- `pnpm commit`: guided Conventional Commits prompt (commitizen).

The same checks run on their own: lint-staged and commitlint on commit, the tests on push, and lint, tests and a build in CI on every PR.

## Checking changes

- A git worktree starts without dependencies and without `config/`, and the proxy redirects to the setup pages until it has settings. `bash .github/scripts/worktree-setup.sh` installs the dependencies and writes settings for the mock server; with `--real` it copies `config/` and `.env.local` from the main checkout instead.
- How to run the app, sign in to it without a Plex account and what to look at is in [.claude/skills/verify/SKILL.md](.claude/skills/verify/SKILL.md). Read it before checking a change in the browser.
- Check UI changes at phone (about 390px) and desktop widths.
- Loading skeletons copy the layout of what they stand in for, so nothing moves once the data arrives: `DashboardLoader.tsx`, `HistorySkeleton.tsx`, `ActivitiesSkeleton.tsx`, `OverviewSkeleton` in `Overview.tsx` and the `loading.tsx` files. When a change moves, adds or removes anything in a card, row or page that has a skeleton, update the skeleton in the same change and compare the two at both widths.
- Take before and after screenshots of what changed, with the same URL, width and state, and a short video when the change moves or needs interaction. Save them outside the repository and show them in your final message with the file paths. PR media is public, so take it with the mock server's data and point out any real names or watch history.
- End with how to check the change: the URL paths to open, what to click and any settings it needs.

## Branches, commits and PRs

- Open PRs against `develop`, never `main`. The steps from a finished change to a reviewed PR are in [.claude/skills/open-pr/SKILL.md](.claude/skills/open-pr/SKILL.md), and what a review should look for is in [REVIEW.md](REVIEW.md).
- Commits and PR titles follow Conventional Commits: `type(scope): description`, where the scope is an area of the app. Types are enforced by `commitlint.config.ts`: `feat`, `fix`, `ui` (custom, for UI changes), `perf`, `docs`, `revert`, `chore`, `refactor`, `build`, `ci`, `style`, `test`.
- Branch names follow `type(scope)/short-description`, for example `feat(dashboard)/new-widget` or `fix/null-pointer`.
- PR descriptions follow `.github/pull_request_template.md`: a summary, a test plan with the URL paths to check, and for UI changes a before/after table. `gh` can't upload files, so name each file in the table's cells; the maintainer drags them in on GitHub.
- Releases are automated by semantic-release: pre-releases from `develop`, releases from `main`, with a backmerge from `main` to `develop`. `feat` bumps minor; `fix`, `ui`, `perf`, `build`, `ci`, `revert` and `refactor` bump patch; `docs`, `chore`, `style` and `test` do not release. Never edit versions or changelogs by hand.
- The branch rules require the checks `Lint & test build` and `Publish image and pre-release` by job name. Renaming or splitting those jobs leaves every PR waiting, so keep the names when editing workflows.
- Merging is the maintainer's call. Merge only when asked and once the required checks have passed, as a squash with the subject `<PR title> (#N)`. The maintainer's account can merge past the branch rules, so a failing PR is not held back by them.

## Architecture

The layout is what you'd expect from the App Router: routes in `src/app` with their components and server actions next to them in `_components` and `_actions`, shared ones in `src/components` and `src/hooks`, and the data layer in `src/utils`. What the code doesn't say at a glance:

- `src/proxy.ts` is the Next 16 proxy (formerly middleware), wrapped in next-auth's `withAuth`. It sets the Content Security Policy with a script nonce (`src/utils/csp.ts`) and redirects to the setup pages while required settings (`REQUIRED_SETTINGS` in `src/utils/helpers.ts`) are missing.
- Settings live in `config/settings.json`, read and written by `src/utils/getSettings.ts`. The file is created from `DEFAULT_SETTINGS` in `src/utils/constants.ts` and merged with it when read, so a new setting needs a default there and settings files from older versions must keep loading. `config/` also holds everything else the app saves, and in Docker it is a volume at `/app/config`.
- Statistics come from Tautulli or Tracearr (`settings.connection.statisticsSource`). Both implement the `StatsSource` interface in `src/types/statsSource.d.ts`, and pages and data utils call `getStatsSource()` in `src/utils/statsSource.ts` instead of branching on the source. A new statistic goes into the interface and both implementations. The shared types keep Tautulli's field names, and Tracearr's data is mapped onto them; types for one source's own API stay in `src/types/tautulli.d.ts` and `src/types/tracearr.d.ts`.
- The media server is `settings.connection.mediaServerType` (`plex` or `jellyfin`). Tautulli only tracks Plex. Plex IDs are numbers in the shared types and Jellyfin IDs are hex strings, so compare IDs as strings.
- Most statistics are computed from the source's play history. `playHistory.ts` reads it page by page from server start (`src/instrumentation.ts`), keeps it topped up and saves it through `playHistoryFile.ts`: raise its `VERSION` when saved plays gain a field, so older files are read again. Pages wait for the read with `getHistoryProgress()`. `sourceSnapshot.ts` saves the source's other answers, so pages still work while the source is down.
- A Rewind story plays the first of its music sources that loads (`useStoryMusic.ts`): the library's own theme or track from Plex, then a 30-second preview from Deezer or iTunes (`musicPreview.ts`), then the admin's uploaded track.
- User-facing text lives in `messages/*.json`, one file per locale in `LOCALES` (`src/utils/constants.ts`). `en-GB` is the reference and `en-US` only changes the spelling. Add each new key to every locale: `messages/messages.test.ts` fails when keys or placeholders differ, and `react/jsx-no-literals` flags hardcoded strings in JSX.
- `next.config.ts` uses `output: 'standalone'`, which the `Dockerfile` relies on. The service worker source is `src/lib/sw.ts`, with a static offline fallback in `public/offline.html`.

## Code style

oxfmt (no semicolons, single quotes, sorted imports and Tailwind classes, `.oxfmtrc.json`) and oxlint (`.oxlintrc.json`) decide formatting; oxlint also requires blank lines around `return`, `if` and variable declarations, through `@stylistic/eslint-plugin` loaded as a JS plugin. Disable a rule for one line with `// oxlint-disable-next-line <rule>`. oxlint does not remove unused imports, it reports them. CSS classes are kebab-case. Run `pnpm lint:all:fix` instead of formatting by hand.

Pin anything at the top of the screen with `top-(--page-top)`, not `top-4`. iOS blurs the top of a Home Screen web app under the status bar, and `--page-top` clears it. Full-screen layers stay below the `.status-bar-fade` gradient (`z-40`).

## Rules

- Never commit secrets or user data: `.env*.local`, the files in `config/`, API keys, tokens or `NEXTAUTH_SECRET`. Do not paste them into issues, logs or PR text either.
- Do not add AI attribution to commits or PRs: no `Co-Authored-By` trailers and no "generated with" lines.
- Do not skip the commit and push hooks, and do not hand-edit `pnpm-lock.yaml`.
- Do not promise response times, support or fixes in docs, templates or replies. One person maintains the project in their free time.
- Keep commit messages, PR descriptions and docs plain and concise.

For Claude Code, `.claude/settings.json` backs these with permission rules and a hook (`.github/scripts/agent-guard.mjs`) that stops skipped hooks, attribution, pushes to `develop` or `main`, PRs against `main` and merges before the required checks have passed.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
