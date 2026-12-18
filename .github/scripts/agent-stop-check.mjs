#!/usr/bin/env node
// A Stop hook for coding agents, set up in .claude/settings.json. In an
// unattended cloud session nobody is there to ask for the checks, so the
// agent can't finish while `pnpm check` fails: the failure goes back to it to
// fix. At a desk it does nothing, since the commit and push hooks and CI
// cover that and a check after every answer would only slow the work down.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_ATTEMPTS = 3
const TAIL_LINES = 80

function git(...args) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

function hasChanges() {
  const ahead = git('rev-list', '--count', 'origin/develop..HEAD')

  // Without origin/develop to compare with, check rather than assume
  return ahead === null || ahead !== '0' || git('status', '--porcelain') !== ''
}

function readAttempts(file) {
  try {
    return Number(fs.readFileSync(file, 'utf8').trim()) || 0
  } catch {
    return 0
  }
}

async function readInput() {
  let text = ''

  for await (const chunk of process.stdin) {
    text += chunk
  }

  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

async function main() {
  if (process.env.CLAUDE_CODE_REMOTE !== 'true' || !hasChanges()) {
    return
  }

  const { session_id: sessionId = 'session' } = await readInput()
  const attemptsFile = path.join(
    os.tmpdir(),
    `rewindarr-stop-check-${String(sessionId).replace(/[^\w-]/g, '')}`,
  )
  const attempts = readAttempts(attemptsFile)

  if (attempts >= MAX_ATTEMPTS) {
    console.error(
      `pnpm check still fails after ${MAX_ATTEMPTS} attempts, so the session may end. Say so in the summary.`,
    )

    return
  }

  const result = spawnSync('pnpm', ['check'], { encoding: 'utf8' })

  if (result.status === 0) {
    fs.rmSync(attemptsFile, { force: true })

    return
  }

  fs.writeFileSync(attemptsFile, String(attempts + 1))

  const output = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`
  const tail = output.trim().split('\n').slice(-TAIL_LINES).join('\n')

  console.error(
    `pnpm check fails (attempt ${attempts + 1} of ${MAX_ATTEMPTS}). Fix what it reports before finishing:\n\n${tail}`,
  )
  // Exit code 2 keeps the agent going and hands it the output
  process.exitCode = 2
}

await main()
