// Tests for map-hooks (#10-#14), skills-repo-check (#8) and install.mjs.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeVerify, evaluateMapWrite, publishViolations, evaluatePublish, isCommitCommand, evaluateCommit, evaluateSessionStart, featurePathLines } from './map-hooks.mjs'
import { lintSkillMd, evaluate as repoCheck, findSkillsRepo } from './skills-repo-check.mjs'
import { REGISTRY, stripOurs, withOurs, check } from './install.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-maps-'))
fs.mkdirSync(path.join(root, '.claude', 'maps'), { recursive: true })
const mapFile = path.join(root, '.claude', 'maps', 'orders.md')

test('maps: verify result is summarised to warn lines, clean result to none', () => {
  assert.deepEqual(summarizeVerify({ ok: true, drift: [], guardrail: [], interactionsMissing: [], interactionsDrift: [] }), [])
  assert.deepEqual(summarizeVerify(null), [])
  const lines = summarizeVerify({ ok: false, drift: [{ map: 'a.md', path: 'src/x.ts' }], interactionsMissing: ['b.md'], interactionsDrift: ['orders->billing'], linksStale: true, guardrail: ['g'] })
  assert.equal(lines.length, 5)
  assert.match(lines[0], /a\.md -> src\/x\.ts/)
  assert.match(lines.join('\n'), /one side only/)
  assert.match(lines.join('\n'), /links\.json is stale/)
})

test('maps #10: editing a map runs verify and reports; non-map files and map-less repos stay silent', () => {
  const run = () => ({ ok: true, interactionsDrift: ['orders->billing'] })
  const out = evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: mapFile } }, run)
  assert.match(out.hookSpecificOutput.additionalContext, /one side only/)
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'src', 'a.ts') } }, run), null)
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: path.join(root, '.claude', 'maps', 'links.json') } }, run), null)
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: mapFile } }, () => ({ ok: true })), null)
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-nomaps-'))
  fs.mkdirSync(path.join(bare, '.claude', 'maps'), { recursive: true })
  fs.rmSync(path.join(bare, '.claude', 'maps'), { recursive: true })
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: path.join(bare, '.claude', 'maps', 'x.md') } }, run), null)
})

test('maps #11: publishing links.json or non-markdown map files is denied', () => {
  const pub = files => ({ tool_name: 'mcp__claude-artifacts__publish_files', tool_input: { files } })
  const d = out => out && out.hookSpecificOutput.permissionDecision
  assert.equal(d(evaluatePublish(pub([{ as: 'links.json', path: 'C:/p/.claude/maps/links.json' }]))), 'deny')
  assert.equal(d(evaluatePublish(pub([{ as: 'index.html', path: 'C:\\p\\.claude\\maps\\data.json' }]))), 'deny')
  assert.equal(d(evaluatePublish(pub([{ as: 'x/links.json', path: 'C:/tmp/copy.json' }]))), 'deny')
  assert.equal(evaluatePublish(pub([{ as: 'index.html', path: 'C:/p/site/index.html' }])), null)
  assert.equal(evaluatePublish(pub([{ as: 'map.md', path: 'C:/p/.claude/maps/orders.md' }])), null)
  assert.equal(evaluatePublish({ tool_name: 'Bash', tool_input: { command: 'x' } }), null)
  assert.deepEqual(publishViolations({ content: 'text mentioning .claude/maps/links.json', title: 'links.json' }), [])
})

test('maps #12: commit detection covers git and the tooling CLI', () => {
  assert.equal(isCommitCommand('git commit -m x'), true)
  assert.equal(isCommitCommand('git -C /r commit -m x'), true)
  assert.equal(isCommitCommand('git add . && git commit -m x'), true)
  assert.equal(isCommitCommand("node cli.mjs commit-composer.runCommit '[]'"), true)
  assert.equal(isCommitCommand('git status'), false)
  assert.equal(isCommitCommand('echo "git commit"'), false)
})

test('maps #12/#14: commit injects warn-only context and regenerates a stale links.json', () => {
  fs.writeFileSync(path.join(root, '.claude', 'maps', 'links.json'), JSON.stringify({ featurePaths: [{ anchor: 'src/orders/orders.controller.ts', cluster: 'orders', reaches: ['orders', 'billing'] }] }))
  const calls = []
  const run = (r, args) => { calls.push(args[0]); return args[0] === 'verify' ? { ok: true, linksStale: true } : { ok: true } }
  const out = evaluateCommit({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: root }, run)
  assert.deepEqual(calls, ['verify', 'links'])
  assert.match(out.hookSpecificOutput.additionalContext, /regenerated/)
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined) // warn-only, never decides
  assert.equal(evaluateCommit({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: root }, run), null)
  assert.equal(evaluateCommit({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: root }, () => ({ ok: true })), null)
})

test('maps #13: SessionStart reports staleness and top feature paths; silent without maps', () => {
  const out = evaluateSessionStart({ cwd: root, source: 'startup' }, () => ({ ok: true, linksStale: true }))
  const ctx = out.hookSpecificOutput.additionalContext
  assert.match(ctx, /STALE/)
  assert.match(ctx, /orders\.controller\.ts -> orders -> billing/)
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart')
  const noLinks = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-nolinks-'))
  fs.mkdirSync(path.join(noLinks, '.claude', 'maps'), { recursive: true })
  assert.match(evaluateSessionStart({ cwd: noLinks }, () => null).hookSpecificOutput.additionalContext, /links\.json does not/)
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-empty-'))
  assert.equal(evaluateSessionStart({ cwd: none }, () => null), null)
  assert.deepEqual(featurePathLines({ featurePaths: [{ anchor: 'a', reaches: [{ name: 'x' }, 'y'] }] }), ['a -> x -> y'])
})

test('skills-repo #8: frontmatter lint', () => {
  assert.deepEqual(lintSkillMd('---\nname: kevin\ndescription: x\n---\nbody', 'kevin'), [])
  assert.match(lintSkillMd('---\nname: kev\ndescription: x\n---\n', 'kevin')[0], /does not match/)
  assert.match(lintSkillMd('---\nname: kevin\n---\n', 'kevin')[0], /description/)
  assert.match(lintSkillMd('no fence', 'kevin')[0], /fence/)
  assert.match(lintSkillMd('---\nname: kevin\n', 'kevin')[0], /closing/)
  assert.deepEqual(lintSkillMd('---\r\nname: kevin\r\ndescription: "x"\r\n---\r\n', 'kevin'), [])
})

test('skills-repo #8: every SKILL.md in this repo passes the lint', () => {
  const skip = new Set(['browser-runner', 'node_modules', '.git', '.claude'])
  const bad = []
  for (const d of fs.readdirSync(REPO)) {
    const f = path.join(REPO, d, 'SKILL.md')
    if (skip.has(d) || !fs.existsSync(f)) continue
    for (const p of lintSkillMd(fs.readFileSync(f, 'utf8'), d)) bad.push(`${d}: ${p}`)
  }
  assert.deepEqual(bad, [])
})

test('skills-repo #8: routes edits to the right test runner and reports only failures', () => {
  assert.equal(findSkillsRepo(HERE), REPO)
  const ran = []
  const pass = (r, runner) => { ran.push(path.basename(path.dirname(runner))); return { ok: true, lines: [] } }
  const fail = () => ({ ok: false, lines: ['FAIL  x', '3 passed, 1 failed'] })
  const edit = f => ({ tool_name: 'Edit', tool_input: { file_path: f }, cwd: REPO })
  assert.equal(repoCheck(edit(path.join(REPO, 'tooling', 'lib', 'ledger.mjs')), pass), null)
  assert.equal(repoCheck(edit(path.join(REPO, 'map-codebase', 'map.mjs')), pass), null)
  assert.deepEqual(ran, ['tooling', 'map-codebase'])
  assert.match(repoCheck(edit(path.join(REPO, 'tooling', 'lib', 'ledger.mjs')), fail).hookSpecificOutput.additionalContext, /tooling tests FAIL[\s\S]*FAIL  x/)
  assert.equal(repoCheck(edit(path.join(REPO, 'README.md')), fail), null)
  assert.equal(repoCheck(edit(path.join(os.tmpdir(), 'x', 'a.mjs')), fail), null)
})

// ---------------------------------------------------------------------- install

const BASE = { model: 'sonnet', hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'old.sh' }] }], SessionStart: [{ hooks: [{ type: 'command', command: 'resume.js' }] }] } }

test('install: registers every entry, keeps existing hooks, is idempotent and reversible', () => {
  const once = withOurs(BASE)
  assert.equal(once.model, 'sonnet')
  assert.equal(once.hooks.PreToolUse[0].hooks[0].command, 'old.sh')
  assert.equal(once.hooks.SessionStart[0].hooks[0].command, 'resume.js')
  let count = 0
  for (const groups of Object.values(once.hooks)) for (const g of groups) for (const h of g.hooks) if (h.command.includes('/tooling/hooks/')) count++
  assert.equal(count, REGISTRY.length)
  assert.deepEqual(withOurs(once), once)
  assert.deepEqual(stripOurs(once), BASE)
  assert.deepEqual(stripOurs(withOurs({})), {})
})

test('install: check() reports unregistered hooks and missing files, flags allowManagedHooksOnly', () => {
  assert.ok(check(BASE, HERE).some(p => p.startsWith('not registered')))
  const ok = withOurs(BASE)
  assert.deepEqual(check(ok, HERE), [])
  assert.ok(check(ok, path.join(HERE, 'nope')).some(p => p.startsWith('missing file')))
  assert.ok(check({ ...ok, allowManagedHooksOnly: true }, HERE).some(p => p.startsWith('note:')))
})

test('install: every registered script exists and has a matcher or is event-wide', () => {
  for (const [ev, matcher, script, timeout] of REGISTRY) {
    assert.ok(fs.existsSync(path.join(HERE, script)), script)
    assert.ok(timeout > 0 && timeout <= 120)
    assert.ok(['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'SessionStart', 'Stop'].includes(ev))
    if (ev === 'PreToolUse' || ev === 'PostToolUse') assert.ok(matcher, `${script} needs a matcher`)
  }
})
