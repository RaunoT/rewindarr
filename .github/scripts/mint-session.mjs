#!/usr/bin/env node
import { encode } from 'next-auth/jwt'
// Signs you in to a dev server that runs on the mock server's data, as one of
// the mock's users, without a Plex account. Settings and Rewind need a
// signed-in user, which is otherwise the one thing the mock can't give an
// automated check. It only works with the mock settings, and with the secret
// of the app it is run next to.
//
// Usage, from the folder the app runs in, after the app has started once:
//   node .github/scripts/mint-session.mjs [--user <name>] [--serve <app URL>]
//
// It prints the value for the `next-auth.session-token` cookie. With --serve
// it gives a link instead that sets the cookie and sends the browser on to
// the app. Cookies are not scoped by port, so open it in a private window to
// keep the session you have on another localhost port.
//
// --user takes a name from the mock, such as "Sam Rivera", for a session
// without admin rights. Without it the session is the mock's admin, which
// is MOCK_USER_* if you start the mock with those, as here.
import fs from 'node:fs'
import http from 'node:http'
import { parseArgs } from 'node:util'

const COOKIE = 'next-auth.session-token'
const SERVE_TIMEOUT_MS = 5 * 60 * 1000

function fail(message) {
  console.error(message)
  process.exit(1)
}

function readSecret() {
  const secret = process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET

  if (secret) {
    return secret
  }

  try {
    return fs.readFileSync('config/auth-secret', 'utf8').trim()
  } catch {
    return fail(
      'No secret found. Start the app once, so it saves one to config/auth-secret, or set NEXTAUTH_SECRET.',
    )
  }
}

function readMockUrl() {
  let connection

  try {
    connection = JSON.parse(
      fs.readFileSync('config/settings.json', 'utf8'),
    ).connection
  } catch {
    connection = null
  }

  if (connection?.tautulliApiKey !== 'mock') {
    fail(
      'config/settings.json is not the mock settings, and this only signs in to the mock. See "Mock data" in CONTRIBUTING.md.',
    )
  }

  return connection.tautulliUrl
}

// The app signs out anyone the source doesn't list under the same ID and
// email, so the user comes from the mock itself
async function findUser(mockUrl, name) {
  let users

  try {
    const response = await fetch(`${mockUrl}/api/v2?apikey=mock&cmd=get_users`)

    users = (await response.json()).response.data
  } catch {
    return fail(
      `The mock server doesn't answer at ${mockUrl}. Start it with: node .github/scripts/mock-server.mjs`,
    )
  }

  const user = name
    ? users.find(
        (user) => user.friendly_name?.toLowerCase() === name.toLowerCase(),
      )
    : users.find((user) => user.is_admin === 1)

  return (
    user ??
    fail(
      `The mock has no user named "${name}". It has: ${users.map((user) => user.friendly_name).join(', ')}.`,
    )
  )
}

const { values } = parseArgs({
  options: { user: { type: 'string' }, serve: { type: 'string' } },
})
const user = await findUser(readMockUrl(), values.user)
const token = await encode({
  secret: readSecret(),
  token: {
    sub: String(user.user_id),
    id: String(user.user_id),
    name: user.friendly_name,
    email: user.email,
    // The mock's own avatars are paths on the mock, not addresses
    picture: /^https?:/.test(user.thumb) ? user.thumb : undefined,
    isAdmin: user.is_admin === 1,
    checkedAt: Date.now(),
  },
})

if (!values.serve) {
  console.log(token)
  process.exit(0)
}

const server = http.createServer((_request, response) => {
  response.writeHead(302, {
    'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`,
    Location: values.serve,
  })
  response.end()
  server.close()
})

server.listen(0, 'localhost', () => {
  console.log(
    `Open http://localhost:${server.address().port} in a private window to sign in as ${user.friendly_name}.`,
  )
})
// One use, and it doesn't wait forever for it
setTimeout(() => process.exit(0), SERVE_TIMEOUT_MS).unref()
