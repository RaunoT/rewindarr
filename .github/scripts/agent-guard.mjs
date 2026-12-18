#!/usr/bin/env node
// A PreToolUse hook for coding agents, set up in .claude/settings.json. It
// stops the few things AGENTS.md rules out that a reviewer can't undo after
// the fact: skipped git hooks, AI attribution, pushes to develop or main, pull
// requests against main and merges before the required checks have passed. It
// reads the command's text, so it catches mistakes, not someone working
// around it.
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const PROTECTED_BRANCHES = ['develop', 'main']
const ATTRIBUTION =
  /co-authored-by:[^\n]*(anthropic\.com|openai\.com|\bclaude\b|\bcodex\b|\bcopilot\b|\bgemini\b|cursoragent)|generated with \[?(claude|codex|copilot|gemini|cursor)\b/i
// `git commit -n`, alone or among other one-letter flags, as in -anm
const SHORT_NO_VERIFY = /^-[aepqsvz]*n[aemnpqsvz]*$/
// Options whose next word is their value, which must not be read as a flag or
// a branch
const VALUE_OPTIONS = {
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace'],
  commit: [
    '-m',
    '--message',
    '-F',
    '--file',
    '-C',
    '--reuse-message',
    '-c',
    '--reedit-message',
    '--author',
    '--date',
    '--fixup',
    '--squash',
    '--cleanup',
    '-t',
    '--template',
    '--trailer',
  ],
  push: ['-o', '--push-option', '--repo', '--receive-pack', '--exec'],
}

// A heredoc's body is text, such as a commit message, and not commands
function stripHeredocs(text) {
  const kept = []

  let delimiter = null

  for (const line of text.split('\n')) {
    if (delimiter !== null) {
      if (line.trim() === delimiter) {
        delimiter = null
      }

      continue
    }

    kept.push(line)

    const start = line
      .replaceAll('<<<', '   ')
      .match(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1/)

    if (start) {
      delimiter = start[2]
    }
  }

  return kept.join('\n')
}

// Splits a shell line into its commands, each a list of words with the quotes
// taken off. A quoted string stays one word, so a flag named in a commit
// message is never taken for a flag.
function splitCommands(text) {
  const commands = []

  let words = []
  let word = ''
  let hasWord = false
  let quote = ''

  function endWord() {
    if (hasWord) {
      words.push(word)
    }

    word = ''
    hasWord = false
  }

  function endCommand() {
    endWord()

    if (words.length) {
      commands.push(words)
    }

    words = []
  }

  for (let i = 0; i < text.length; i++) {
    const char = text[i]

    if (quote) {
      if (char === quote) {
        quote = ''
      } else if (char === '\\' && quote === '"' && i + 1 < text.length) {
        word += text[++i]
      } else {
        word += char
      }
    } else if (char === "'" || char === '"') {
      quote = char
      hasWord = true
    } else if (char === '\\' && i + 1 < text.length) {
      i++

      if (text[i] !== '\n') {
        word += text[i]
        hasWord = true
      }
    } else if (';&|()\n'.includes(char)) {
      endCommand()
    } else if (/\s/.test(char)) {
      endWord()
    } else {
      word += char
      hasWord = true
    }
  }

  endCommand()

  return commands
}

// Takes the options and their values off a command's words
function parseArgs(words, valueOptions) {
  const flags = []
  const values = {}
  const positional = []

  for (let i = 0; i < words.length; i++) {
    const word = words[i]

    if (!word.startsWith('-') || word === '-') {
      positional.push(word)
    } else if (word.startsWith('--') && word.includes('=')) {
      const [name, ...rest] = word.split('=')

      flags.push(name)
      values[name] = rest.join('=')
    } else {
      flags.push(word)

      if (valueOptions.includes(word)) {
        values[word] = words[++i] ?? ''
      }
    }
  }

  return { flags, values, positional }
}

function readCurrentBranch(cwd) {
  try {
    return execFileSync('git', ['branch', '--show-current'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

// The checks the branch rules require of a pull request, as { name, bucket }
// objects, or null when GitHub can't be asked
function readRequiredChecks(pullRequest, repository, cwd) {
  const args = ['pr', 'checks', '--required', '--json', 'name,bucket']

  let output

  if (pullRequest) {
    args.splice(2, 0, String(pullRequest))
  }

  if (repository) {
    args.push('--repo', repository)
  }

  try {
    output = execFileSync('gh', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
    })
  } catch (error) {
    // gh still prints the checks when it exits with an error because some
    // are pending or failing
    output = error.stdout
  }

  try {
    return JSON.parse(output)
  } catch {
    return null
  }
}

function checkPush(args, getBranch) {
  const { flags, positional } = parseArgs(args, VALUE_OPTIONS.push)
  const refspecs = positional.slice(1)

  if (flags.includes('--all') || flags.includes('--mirror')) {
    return 'This would push every branch, develop and main among them. Push your own branch by name.'
  }

  const targets = refspecs.length
    ? refspecs.map((refspec) => {
        const target = refspec.replace(/^\+/, '').split(':').pop() ?? ''

        return target === 'HEAD' ? getBranch() : target
      })
    : [getBranch()]
  const target = targets
    .map((name) => name.replace(/^refs\/heads\//, ''))
    .find((name) => PROTECTED_BRANCHES.includes(name))

  return target
    ? `Changes reach ${target} through a pull request (AGENTS.md), so don't push to it. Push a branch and open a pull request against develop.`
    : null
}

function checkGit(words, env, cwd, getBranch) {
  const subcommandAt = words.findIndex(
    (word, i) =>
      i > 0 &&
      !word.startsWith('-') &&
      !VALUE_OPTIONS.git.includes(words[i - 1]),
  )

  if (subcommandAt === -1) {
    return null
  }

  const globals = parseArgs(words.slice(1, subcommandAt), VALUE_OPTIONS.git)
  const subcommand = words[subcommandAt]
  const args = words.slice(subcommandAt + 1)
  const { flags } = parseArgs(args, VALUE_OPTIONS[subcommand] ?? [])
  const skipsHooks =
    flags.includes('--no-verify') ||
    (subcommand === 'commit' &&
      flags.some((flag) => SHORT_NO_VERIFY.test(flag))) ||
    globals.values['-c']?.startsWith('core.hooksPath') ||
    env.HUSKY === '0'

  if (
    skipsHooks &&
    ['commit', 'push', 'merge', 'rebase', 'am', 'cherry-pick'].includes(
      subcommand,
    )
  ) {
    return 'The commit and push hooks must run (AGENTS.md). Run the command without skipping them and fix what they report.'
  }

  if (subcommand === 'push') {
    const repo = globals.values['-C']

    return checkPush(args, () =>
      getBranch(repo ? path.resolve(cwd, repo) : cwd),
    )
  }

  return null
}

function checkPullRequest(base, head) {
  return base === 'main' && head.split(':').pop() !== 'develop'
    ? 'Pull requests go to develop (AGENTS.md). main only takes the release pull request from develop.'
    : null
}

// The maintainer can merge past the branch rules, and so can anything that
// merges in their name, so the rules alone don't hold a failing pull request
// back
function checkMerge(checks) {
  if (!checks?.length) {
    return "Couldn't read the pull request's required checks from GitHub, so it can't be merged from here. Look at `gh pr checks --required`, or leave the merge to the maintainer."
  }

  const notPassed = checks.filter((check) => check.bucket !== 'pass')

  return notPassed.length
    ? `Merge only once the required checks have passed (AGENTS.md). Not passed: ${notPassed.map((check) => `${check.name} (${check.bucket})`).join(', ')}. Wait for them, or fix what fails.`
    : null
}

function checkGh(words, cwd, getBranch, getChecks) {
  const [area, action, ...args] = words.slice(1)

  if (area === 'pr' && action === 'merge') {
    const { flags, values, positional } = parseArgs(args, [
      '--repo',
      '-R',
      '--body',
      '-b',
      '--body-file',
      '-F',
      '--subject',
      '-t',
      '--match-head-commit',
      '--author-email',
      '-A',
    ])

    // With --auto GitHub does the waiting, and merges once the checks pass
    return flags.includes('--auto') || flags.includes('--disable-auto')
      ? null
      : checkMerge(
          getChecks(positional[0], values['--repo'] ?? values['-R'], cwd),
        )
  }

  if (area !== 'pr' || !['create', 'edit'].includes(action)) {
    return null
  }

  const { values } = parseArgs(args, [
    '--base',
    '-B',
    '--head',
    '-H',
    '--title',
    '-t',
    '--body',
    '-b',
    '--body-file',
    '-F',
  ])
  const base = values['--base'] ?? values['-B']
  const head = values['--head'] ?? values['-H']

  return checkPullRequest(base, head ?? getBranch(cwd))
}

const ATTRIBUTION_REASON =
  'Commits and pull requests here carry no AI attribution (AGENTS.md). Take out the Co-Authored-By trailer or the "Generated with" line and try again.'

function checkBash(command, cwd, getBranch, getChecks) {
  const commands = splitCommands(stripHeredocs(command)).map((words) => {
    const env = {}

    let start = 0

    while (/^[A-Za-z_]\w*=/.test(words[start] ?? '')) {
      const [name, ...value] = words[start].split('=')

      env[name] = value.join('=')
      start++
    }

    return { env, words: words.slice(start) }
  })

  let writesToGit = false

  for (const { env, words } of commands) {
    const program = path.basename(words[0] ?? '')
    const reason =
      program === 'git'
        ? checkGit(words, env, cwd, getBranch)
        : program === 'gh'
          ? checkGh(words, cwd, getBranch, getChecks)
          : null

    if (reason) {
      return reason
    }

    writesToGit ||= program === 'git' || program === 'gh'
  }

  return writesToGit && ATTRIBUTION.test(command) ? ATTRIBUTION_REASON : null
}

// Returns why the tool call must not run, or null when it may. `input` is what
// a PreToolUse hook gets on stdin.
export function check(
  input,
  getBranch = readCurrentBranch,
  getChecks = readRequiredChecks,
) {
  const tool = input?.tool_name ?? ''
  const toolInput = input?.tool_input ?? {}
  const cwd = input?.cwd || process.cwd()

  if (tool === 'Bash') {
    return checkBash(String(toolInput.command ?? ''), cwd, getBranch, getChecks)
  }

  if (tool.endsWith('pull_request_merge')) {
    return toolInput.auto
      ? null
      : checkMerge(getChecks(toolInput.number, toolInput.repository, cwd))
  }

  if (/pull_request_(create|update)$/.test(tool)) {
    if (ATTRIBUTION.test(`${toolInput.title ?? ''}\n${toolInput.body ?? ''}`)) {
      return ATTRIBUTION_REASON
    }

    return tool.endsWith('create')
      ? checkPullRequest(toolInput.base, toolInput.head ?? getBranch(cwd))
      : null
  }

  return null
}

async function main() {
  let text = ''

  for await (const chunk of process.stdin) {
    text += chunk
  }

  let input

  try {
    input = JSON.parse(text)
  } catch {
    return
  }

  const reason = check(input)

  if (reason) {
    console.error(reason)
    // Exit code 2 is how a hook blocks the tool call and hands the agent the reason
    process.exitCode = 2
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main()
}
