---
name: verify
description: How to run Rewindarr and check a change in it, with mock data, a signed-in session, phone and desktop widths and before/after media. Use before calling a change done and before opening a pull request.
---

# Checking a change

Scale the check to the change:

- A statistic or a util: its tests (`pnpm test`).
- Anything a person sees: a browser as well, as the tests here don't render pages.
- The Dockerfile, the entrypoint, the proxy, `next.config.ts` or the service worker: `pnpm build`, and when the image itself changed, `docker build` plus `bash .github/scripts/smoke-test.sh <image>`.

## Run the app

1. `bash .github/scripts/worktree-setup.sh`, once per worktree. It installs the dependencies and writes the mock settings to `config/settings.json`. Without settings the proxy redirects every page to setup.
2. `node .github/scripts/mock-server.mjs`, unless something already listens on port 8787. One mock serves every worktree.
3. `pnpm dev`. When port 3000 is taken, Next uses the next free one and prints it.

The mock (15 made-up people, see "Mock data" in CONTRIBUTING.md) is the default because pull request media is public and the maintainer's own server is small and private. It stands in for Tautulli and Seerr only. For a change that needs Tracearr, Jellyfin or real data, ask before running `worktree-setup.sh --real` in a fresh worktree, which copies `config/` and `.env.local` from the main checkout.

## Sign in

Settings and Rewind need a signed-in user. `node .github/scripts/mint-session.mjs` prints a value for the `next-auth.session-token` cookie on `localhost`: the mock's admin by default, a regular user with `--user "Sam Rivera"`. It needs the app to have started once, so its secret exists.

For the maintainer to look themselves, give them the link from `mint-session.mjs --serve http://localhost:<port>/<path>` and tell them to open it in a private window. Cookies are not scoped by port, so never set that cookie in their own browser profile: it would replace their session on every localhost port.

Dashboard, activity and history also open signed out when the worktree's settings have `"isOutsideAccess": true` under `general`.

## Look

- Phone (about 390px) and desktop widths.
- The skeleton of whatever you changed, next to the real thing. Throttle the network, or open a page with nothing to show, such as `/history?q=zzzz`, where `SkeletonSized` keeps an invisible copy you can unhide. That copy is cut to `max-h-96`, so remove the class too to see all of a long list.
- In Rewind, step through stories with the player's Next and Previous buttons, since posters link out. The sound button only shows when Rewind has music: turn on "Theme songs" in the Rewind settings.
- If a page reloads in a loop under `pnpm dev` (seen on `/settings/*`), check it with `pnpm build` and `pnpm exec next start -p <port>` instead.
- When the browser tool is held by another session, headless Chrome over the DevTools protocol works: start it with `--headless=new --remote-debugging-port`, then `Emulation.setDeviceMetricsOverride` (390 wide, `mobile: true`) and `Page.captureScreenshot`. Its `--screenshot --window-size` flags can't go narrower than about 500px. Hide the dev badge with `nextjs-portal{display:none}`.
- The iOS Home Screen app has its own cookie jar and its own top inset. Test it in the simulator: add the page to the Home Screen with "Open as Web App" on. To sign in there, run a production build on a spare port behind a small proxy that adds the minted cookie to every request, and add the proxy's address.

## Show it

- Before and after screenshots of what changed, with the same URL, width and state, at phone and desktop widths where the layout differs. Take the before ones before you edit, or from a `develop` worktree on another port.
- A short video (MP4 or WebM under 10 MB) when the change moves or needs interaction. Record the before too when the difference is in the motion.
- Save the media outside the repository and give the file paths in your final message. Point out any real names or watch history in it.
- End with how to check the change: the URL paths to open, what to click and any settings it needs.
