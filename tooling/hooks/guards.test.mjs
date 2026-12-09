// Tests for git-guard (#1, #2), agent-guard (#3) and ignore-guard (#4), plus an end-to-end check
// that every hook script fails open on garbage input.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { evaluate as git, isProtectedBranch, evaluateCommand } from './git-guard.mjs'
import { evaluate as agent } from './agent-guard.mjs'
import { evaluate as ignore, ignoreLineToRegex, matchIgnored } from './ignore-guard.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const NAMES = ['main', 'master', 'qa', 'prod', 'production']
const ctxOn = branch => ({ protectedNames: NAMES, branchOf: () => branch })
const decision = (command, branch = 'feat/x') => {
  const f = evaluateCommand(command, ctxOn(branch))
  return f ? f.decision : null
}
const bash = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: HERE })

test('isProtectedBranch: exact names and env-prefixed first segment', () => {
  for (const n of ['main', 'Main', 'master', 'qa', 'prod', 'production', 'qa-windows', 'prod_hotfix', 'main-v2', 'origin/main', 'refs/heads/prod']) {
    assert.equal(isProtectedBranch(n, NAMES), true, n)
  }
  for (const n of ['product-page', 'producer', 'feat/prod-fix', 'feat/main', 'feat/qa-tests', 'release/1.2', 'feat/map-codebase-links', 'HEAD', '', 'domain']) {
    assert.equal(isProtectedBranch(n, NAMES), false, n)
  }
})

test('git-guard: force-push in every form is denied', () => {
  for (const c of ['git push --force origin feat/x', 'git push -f', 'git push origin feat/x --force-with-lease', 'git push --force-with-lease=feat/x',
    'git push origin +feat/x', 'git push -fu origin feat/x', 'git push --force-if-includes']) {
    assert.equal(decision(c), 'deny', c)
  }
})

test('git-guard: pushes landing on protected branches are denied', () => {
  for (const c of ['git push origin main', 'git push origin HEAD:main', 'git push origin HEAD:refs/heads/prod', 'git push origin qa-windows',
    'git push origin prod-hotfix', 'git push origin feat/x:production', 'git push origin :main', 'git push origin --delete main', 'git -C other push origin main']) {
    assert.equal(decision(c), 'deny', c)
  }
})

test('git-guard: pushes to ordinary branches ask, including look-alike names', () => {
  for (const c of ['git push origin feat/x', 'git push -u origin feat/x', 'git push origin product-page', 'git push origin feat/prod-fix', 'git push origin producer', 'git push origin --tags']) {
    assert.equal(decision(c), 'ask', c)
  }
})

test('git-guard: a bare push depends on the current branch', () => {
  assert.equal(decision('git push', 'main'), 'deny')
  assert.equal(decision('git push -u origin HEAD', 'prod'), 'deny')
  assert.equal(decision('git push origin HEAD', 'qa-windows'), 'deny')
  assert.equal(decision('git push', 'feat/x'), 'ask')
  assert.equal(decision('git push -u origin HEAD', 'feat/x'), 'ask')
})

test('git-guard: --all, --mirror, --no-verify are denied', () => {
  for (const c of ['git push --all', 'git push --mirror', 'git push --no-verify origin feat/x', 'git commit --no-verify -m x', 'git commit -nm x', 'git commit -n -m x']) {
    assert.equal(decision(c), 'deny', c)
  }
})

test('git-guard: commits ask; message text that merely mentions flags does not trip it', () => {
  assert.equal(decision('git commit -m "feat: add thing"'), 'ask')
  assert.equal(decision('git commit -am "docs: explain --no-verify and --force"'), 'ask')
  assert.equal(decision('git add -A && git commit -m x'), 'ask')
})

test('git-guard: strictest decision wins across a compound command', () => {
  assert.equal(decision('npm test && git push origin main'), 'deny')
  assert.equal(decision('git commit -m x && git push origin feat/x'), 'ask')
  assert.equal(decision('git add . ; git commit -m x | cat; git push --force'), 'deny')
})

test('git-guard: shell wrappers are looked through, quoted strings are not commands', () => {
  assert.equal(decision('bash -c "git push --force"'), 'deny')
  assert.equal(decision('powershell -Command "git push origin main"'), 'deny')
  assert.equal(decision('echo "git push --force"'), null)
  assert.equal(decision('git status'), null)
  assert.equal(decision('git log --oneline -n 5'), null)
  assert.equal(decision('git diff --stat'), null)
})

test('git-guard: tooling CLI commit and push are not invisible', () => {
  assert.equal(decision("node ~/.claude/skills/tooling/cli.mjs commit-composer.runCommit '[\"x\"]'"), 'ask')
  assert.equal(decision("node ~/.claude/skills/tooling/cli.mjs commit-composer.pushBranch '[\"x\"]'"), 'ask')
})

test('git-guard: evaluate() emits the PreToolUse shape and ignores other tools', () => {
  const out = git(bash('git push --force'), ctxOn('feat/x'))
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  assert.ok(out.hookSpecificOutput.permissionDecisionReason.length > 10)
  assert.equal(git({ tool_name: 'Read', tool_input: { file_path: 'x' } }), null)
  assert.equal(git(bash('ls -la'), ctxOn('feat/x')), null)
})

test('agent-guard: asks for Agent/Task/Workflow, ignores the rest', () => {
  for (const t of ['Agent', 'Task', 'Workflow']) {
    assert.equal(agent({ tool_name: t, tool_input: { description: 'do a thing' } }).hookSpecificOutput.permissionDecision, 'ask')
  }
  assert.equal(agent({ tool_name: 'Bash', tool_input: {} }), null)
})

test('ignore-guard: global list across file tools', () => {
  const ask = (tool, ti) => ignore({ tool_name: tool, tool_input: ti, cwd: HERE }, [])
  for (const [tool, ti] of [
    ['Read', { file_path: '/x/.env' }], ['Read', { file_path: '/x/.env.production' }], ['Write', { file_path: 'C:\\Users\\a\\.claude\\settings.json' }],
    ['Edit', { file_path: 'src/appsettings.Production.json' }], ['Read', { file_path: 'k/server.pem' }], ['Read', { file_path: 'a/credentials.json' }],
    ['Read', { file_path: 'a/web.config' }], ['Read', { file_path: 'a/config.json' }], ['Read', { file_path: 'a/x.local' }],
    ['Grep', { path: '/home/u/.aws/' }], ['Glob', { pattern: '**/*.pfx' }], ['Read', { file_path: 'C:/Users/a/.claude/hooks/x.js' }]
  ]) assert.equal(ask(tool, ti).hookSpecificOutput.permissionDecision, 'ask', JSON.stringify(ti))
  for (const [tool, ti] of [
    ['Read', { file_path: 'src/AppSettings.cs' }], ['Read', { file_path: 'src/app.ts' }], ['Read', { file_path: 'tsconfig.json' }],
    ['Read', { file_path: 'package.json' }], ['Grep', { path: 'src', pattern: 'appsettings' }], ['Write', { file_path: 'docs/readme.md' }]
  ]) assert.equal(ask(tool, ti), null, JSON.stringify(ti))
})

test('ignore-guard: common secret stores beyond the global list ask too, by name only; look-alike source files do not', () => {
  const ask = p => ignore({ tool_name: 'Read', tool_input: { file_path: p }, cwd: HERE }, [])
  for (const p of ['/h/.ssh/id_ed25519', 'k/id_rsa.bak', '/h/.ssh/config', 'a/store.p12', 'a/app.jks', 'a/x.keystore', 'a/db.kdbx', '/h/.npmrc', '/h/.netrc', '/h/.pgpass',
    '/h/.git-credentials', '/h/.docker/config.json', '/h/.vault-token', 'infra/prod.tfvars', 'infra/terraform.tfstate', 'infra/terraform.tfstate.backup',
    'a/secrets.json', 'a/secret.yml', 'a/api.secret', 'a/api.secrets', 'fn/local.settings.json', 'a/service-account-prod.json', 'a/gcp_credentials.json']) {
    assert.equal(ask(p).hookSpecificOutput.permissionDecision, 'ask', p)
  }
  for (const p of ['src/secretsManager.ts', 'src/Secrets.cs', 'docs/secrets-policy.md', 'src/idempotent.ts', 'a/npmrc-notes.md', 'infra/main.tf', 'src/keystore-client.ts']) {
    assert.equal(ask(p), null, p)
  }
  assert.equal(matchIgnored('infra/prod.tfvars', []), '*.tfvars / *.tfstate')
})

test('ignore-guard: shell commands are covered too', () => {
  const run = command => ignore({ tool_name: 'Bash', tool_input: { command }, cwd: HERE }, [])
  assert.equal(run('cat config.json').hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(run('cp ~/.aws/credentials /tmp/x').hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(run('ls src && git status'), null)
  assert.equal(run('node cli.mjs complexity-scoring.scoreBand "[5]"'), null)
})

test('ignore-guard: .claudeignore lines become matchers', () => {
  const regs = ['# c', '', 'legacy/', '*.sql', '/build', 'docs/**/draft.md'].map(ignoreLineToRegex).filter(Boolean)
  assert.equal(regs.length, 4)
  assert.equal(matchIgnored('src/legacy/a.cs', regs), '.claudeignore')
  assert.equal(matchIgnored('db/x.sql', regs), '.claudeignore')
  assert.equal(matchIgnored('build/out.js', regs), '.claudeignore')
  assert.equal(matchIgnored('docs/a/b/draft.md', regs), '.claudeignore')
  assert.equal(matchIgnored('src/app.ts', regs), null)
  assert.equal(matchIgnored('rebuild/x.js', regs), null)
})

const SCRIPTS = ['git-guard', 'agent-guard', 'ignore-guard', 'handoff-ledger', 'ceiling-guard', 'skill-scope', 'map-hooks', 'skills-repo-check']

test('every hook script fails open: garbage, empty and unexpected input exit 0 with no output', () => {
  for (const s of SCRIPTS) {
    for (const input of ['not json', '', '{}', '{"tool_name":42,"tool_input":"x"}', 'null']) {
      const r = spawnSync(process.execPath, [path.join(HERE, `${s}.mjs`)], { input, encoding: 'utf8' })
      assert.equal(r.status, 0, `${s} exit on ${JSON.stringify(input)}: ${r.stderr}`)
      assert.equal(r.stdout, '', `${s} stdout on ${JSON.stringify(input)}`)
    }
  }
})

test('git-guard end to end: stdin in, PreToolUse JSON out', () => {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force origin feat/x' }, cwd: HERE, hook_event_name: 'PreToolUse' })
  const r = spawnSync(process.execPath, [path.join(HERE, 'git-guard.mjs')], { input, encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny')
})
