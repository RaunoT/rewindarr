import { describe, expect, it } from 'vitest'
import { check } from './agent-guard.mjs'

function bash(command: string, branch = 'fix(rewind)/something') {
  return check({ tool_name: 'Bash', tool_input: { command } }, () => branch)
}

describe('agent guard', () => {
  it.each([
    'git status',
    'git commit -m "fix(rewind): count short plays"',
    'git commit -am "docs: say why --no-verify is not allowed"',
    'git commit -m "fix: a" && git push -u origin "fix(rewind)/something"',
    'git push',
    'git push --force-with-lease origin "fix(rewind)/something"',
    'git push origin HEAD',
    'git push -n origin feature',
    'git fetch origin develop && git rebase origin/develop',
    'git checkout -b "feat(dashboard)/main-widget" origin/develop',
    'gh pr create --base develop --title "fix: a" --body "Summary"',
    'gh pr create --title "fix: a" --body "Summary"',
    'gh pr view 12 --json state',
    'pnpm test -- --no-verify',
    'echo "Co-Authored-By: Claude <noreply@anthropic.com>" > notes.txt',
  ])('allows %s', (command) => {
    expect(bash(command)).toBeNull()
  })

  it.each([
    'git commit --no-verify -m "fix: a"',
    'git commit -n -m "fix: a"',
    'git commit -anm "fix: a"',
    'HUSKY=0 git commit -m "fix: a"',
    'git -c core.hooksPath=/dev/null commit -m "fix: a"',
    'git add . && git commit -m "fix: a" --no-verify',
    'git push --no-verify',
  ])('stops skipped hooks in %s', (command) => {
    expect(bash(command)).toMatch(/hooks must run/)
  })

  it.each([
    'git push origin develop',
    'git push origin main',
    'git push --force origin HEAD:develop',
    'git push origin +refs/heads/main',
    'git push origin :develop',
    'git push --all origin',
    'git -C ../rewindarr push origin fix:main',
  ])('stops the push in %s', (command) => {
    expect(bash(command)).toMatch(/develop|main/)
  })

  it('stops a bare push from develop', () => {
    expect(bash('git push', 'develop')).toMatch(/pull request/)
    expect(bash('git push origin HEAD', 'main')).toMatch(/pull request/)
  })

  it('stops pull requests against main, except the release one', () => {
    expect(bash('gh pr create --base main --title "fix: a"')).toMatch(
      /go to develop/,
    )
    expect(bash('gh pr create -B main --head fix/a')).toMatch(/go to develop/)
    expect(bash('gh pr edit 12 --base=main')).toMatch(/go to develop/)
    expect(bash('gh pr create --base main --head develop')).toBeNull()
    expect(bash('gh pr create --base main', 'develop')).toBeNull()
  })

  it('stops AI attribution in commits and pull requests', () => {
    const trailer = 'Co-Authored-By: Claude <noreply@anthropic.com>'

    expect(bash(`git commit -m "fix: a\n\n${trailer}"`)).toMatch(/attribution/)
    expect(bash(`git commit -F - <<'EOF'\nfix: a\n\n${trailer}\nEOF`)).toMatch(
      /attribution/,
    )
    expect(
      bash(
        'gh pr create --title "fix: a" --body "Summary\n\nGenerated with [Claude Code](https://claude.com/claude-code)"',
      ),
    ).toMatch(/attribution/)
    expect(
      bash('git commit -m "docs: no Co-Authored-By trailers from agents"'),
    ).toBeNull()
  })

  it('reads a commit message in a heredoc as text', () => {
    expect(
      bash(
        "git commit -F - <<'EOF'\nfix: a\n\ngit push origin main --no-verify\nEOF",
      ),
    ).toBeNull()
  })

  it('checks pull request tools the same way', () => {
    const create = (tool_input: Record<string, string>, branch = 'fix/a') =>
      check(
        { tool_name: 'mcp__host__pull_request_create', tool_input },
        () => branch,
      )

    expect(create({ title: 'fix: a', body: 'Summary' })).toBeNull()
    expect(create({ title: 'fix: a', body: 'Summary', base: 'main' })).toMatch(
      /go to develop/,
    )
    expect(
      create({ title: 'chore: release', body: '', base: 'main' }, 'develop'),
    ).toBeNull()
    expect(
      create({ title: 'fix: a', body: 'Generated with Claude Code' }),
    ).toMatch(/attribution/)
    expect(
      check({ tool_name: 'Read', tool_input: { file_path: 'a' } }),
    ).toBeNull()
  })
})
