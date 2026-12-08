// Tests for handoff-ledger (#5), ceiling-guard (#6) and skill-scope (#9).
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appendOnlyViolation, evaluatePre, evaluatePost, evaluateStop, handoffInfo } from './handoff-ledger.mjs'
import { milestoneSpend, assess, evaluate as ceiling } from './ceiling-guard.mjs'
import { evaluatePrompt, evaluateTool, evaluateSessionStart, setActive } from './skill-scope.mjs'

process.env.CLAUDE_HOOKS_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-state-'))
let n = 0
const sid = () => `test-session-${++n}`
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-session-'))

// ---------------------------------------------------------------------- handoff ledger

const LEDGER = '| Date/time | File | Action | Summary |\n|---|---|---|---|\n| 2026-12-01 09:00:00 +0200 | a.md | Created | first |\n'

test('ledger: appends are fine, rewrites and deletions are denied', () => {
  const edit = (o, nw) => ({ tool_name: 'Edit', tool_input: { old_string: o, new_string: nw } })
  const last = '| 2026-12-01 09:00:00 +0200 | a.md | Created | first |'
  assert.equal(appendOnlyViolation(edit(last, last + '\n| 2026-12-02 | a.md | Updated | second |'), LEDGER), null)
  assert.match(appendOnlyViolation(edit(last, '| changed |'), LEDGER), /changes or removes/)
  assert.match(appendOnlyViolation(edit('| Date/time | File | Action | Summary |', 'x'), LEDGER), /not anchored at the end/)
  assert.match(appendOnlyViolation(edit('', 'x'), LEDGER), /no anchor/)
  assert.equal(appendOnlyViolation({ tool_name: 'Write', tool_input: { content: LEDGER + '| new |\n' } }, LEDGER), null)
  assert.match(appendOnlyViolation({ tool_name: 'Write', tool_input: { content: '| only one |\n' } }, LEDGER), /replaces/)
  assert.equal(appendOnlyViolation({ tool_name: 'Write', tool_input: { content: 'brand new' } }, null), null)
  const multi = { tool_name: 'MultiEdit', tool_input: { edits: [{ old_string: last, new_string: last + '\n| r2 |' }, { old_string: '| r2 |', new_string: '| r2 |\n| r3 |' }] } }
  assert.equal(appendOnlyViolation(multi, LEDGER), null)
})

test('ledger: PreToolUse denies a rewrite of LEDGER.md and ignores other files', () => {
  const file = path.join(tmp, '.claude', 'handoff', 'LEDGER.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, LEDGER)
  const bad = evaluatePre({ tool_name: 'Write', tool_input: { file_path: file, content: 'x' } })
  assert.equal(bad.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(evaluatePre({ tool_name: 'Write', tool_input: { file_path: file, content: LEDGER + '| ok |\n' } }), null)
  assert.equal(evaluatePre({ tool_name: 'Write', tool_input: { file_path: path.join(tmp, '.claude', 'handoff', 'x.md'), content: 'x' } }), null)
})

test('ledger: handoffInfo tells ledger from handoff', () => {
  assert.deepEqual(handoffInfo('C:\\p\\.claude\\handoff\\LEDGER.md'), { name: 'LEDGER.md', isLedger: true })
  assert.deepEqual(handoffInfo('/p/.claude/handoff/C--p.md'), { name: 'C--p.md', isLedger: false })
  assert.equal(handoffInfo('/p/docs/handoff.md'), null)
})

test('ledger: a handoff write yields the exact row with a real timestamp; Stop blocks once if no row followed', () => {
  const id = sid()
  const file = '/proj/.claude/handoff/proj.md'
  const out = evaluatePost({ session_id: id, tool_name: 'Write', tool_input: { file_path: file }, tool_response: { type: 'create' } }, new Date(2026, 11, 8, 14, 5, 9))
  const ctx = out.hookSpecificOutput.additionalContext
  assert.match(ctx, /\| 2026-12-08 14:05:09 [+-]\d{4} \| proj\.md \| Created \|/)
  assert.equal(evaluatePost({ session_id: id, tool_name: 'Write', tool_input: { file_path: '/proj/.claude/handoff/LEDGER.md' } }), null)
  const blocked = evaluateStop({ session_id: id }, new Date(), () => null)
  assert.equal(blocked.decision, 'block')
  assert.match(blocked.reason, /proj\.md/)
  assert.equal(evaluateStop({ session_id: id }, new Date(), () => null), null) // pending was cleared
})

test('ledger: Stop stays quiet when the row was appended, and never loops', () => {
  const a = sid()
  evaluatePost({ session_id: a, tool_name: 'Edit', tool_input: { file_path: '/proj/.claude/handoff/proj.md' } })
  const stat = () => ({ mtimeMs: Date.now() + 1000, text: '| x | proj.md | Updated | s |' })
  assert.equal(evaluateStop({ session_id: a }, new Date(), stat), null)
  const b = sid()
  evaluatePost({ session_id: b, tool_name: 'Edit', tool_input: { file_path: '/proj/.claude/handoff/proj.md' } })
  assert.equal(evaluateStop({ session_id: b, stop_hook_active: true }, new Date(), () => null), null)
})

// ---------------------------------------------------------------------- ceiling

const stat = (task, tokens) => `STAT | task=${task} | score=3 | repo=api | round=1 | status=DONE | tokens=${tokens}`

test('ceiling: spend is counted since the last APPROVED line', () => {
  const text = [stat(1, 200000), stat(2, 100000), 'APPROVED | milestone=1 | by=user', stat(3, 50000)].join('\n')
  assert.deepEqual(milestoneSpend(text), { spent: 50000, approvedMilestones: 1 })
  assert.equal(milestoneSpend('').spent, 0)
})

test('ceiling: near, over and fine', () => {
  const cfg = { tokens: 350000, nearMargin: 40000 }
  assert.equal(assess(stat(1, 100000), cfg).near, false)
  const near = assess([stat(1, 200000), stat(2, 120000)].join('\n'), cfg)
  assert.equal(near.near, true); assert.equal(near.over, false); assert.equal(near.remaining, 30000)
  const over = assess([stat(1, 200000), stat(2, 160000)].join('\n'), cfg)
  assert.equal(over.over, true)
})

test('ceiling: evaluate() reads the ledger file the tool just wrote', () => {
  const file = path.join(tmp, '.claude', 'plans', 'X.ledger.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, [stat(1, 200000), stat(2, 130000)].join('\n'))
  const out = ceiling({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: tmp })
  assert.match(out.hookSpecificOutput.additionalContext, /CEILING NEAR/)
  fs.writeFileSync(file, [stat(1, 200000), stat(2, 200000)].join('\n'))
  assert.match(ceiling({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: tmp }).hookSpecificOutput.additionalContext, /EXCEEDED/)
  fs.writeFileSync(file, stat(1, 1000))
  assert.equal(ceiling({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: tmp }), null)
  assert.equal(ceiling({ tool_name: 'Edit', tool_input: { file_path: path.join(tmp, 'a.ts') }, cwd: tmp }), null)
  const viaBash = ceiling({ tool_name: 'Bash', tool_input: { command: `node cli.mjs ledger.appendLine '["${file.replace(/\\/g, '/')}","x"]'` }, cwd: tmp })
  assert.equal(viaBash, null) // 1000 tokens: fine
})

// ---------------------------------------------------------------------- skill scope

const write = (id, file) => evaluateTool({ session_id: id, tool_name: 'Write', tool_input: { file_path: file }, cwd: '/proj' })
const denied = out => out && out.hookSpecificOutput.permissionDecision === 'deny'

test('scope: plan-feature may write only the plan', () => {
  const id = sid()
  evaluatePrompt({ session_id: id, prompt: '/plan-feature 1234' })
  assert.ok(denied(write(id, '/proj/src/a.ts')))
  assert.equal(write(id, '/proj/.claude/plans/FEATURE_PLAN_1234.md'), null)
  assert.equal(write(id, '/proj/.claude/handoff/proj.md'), null)
  assert.equal(write(id, path.join(os.tmpdir(), 'scratch.txt')), null)
  assert.ok(denied(write(id, '/proj/.claude/reports/x.md')))
})

test('scope: the expanded <command-name> prompt form arms it too', () => {
  const id = sid()
  evaluatePrompt({ session_id: id, prompt: '<command-message>kevin is running</command-message>\n<command-name>/kevin</command-name>\n<command-args>x</command-args>' })
  assert.ok(denied(write(id, '/proj/src/a.ts')))
  const b = sid()
  evaluatePrompt({ session_id: b, prompt: '<command-name>plan-feature</command-name>' })
  assert.ok(denied(write(b, '/proj/src/a.ts')))
})

test('scope: test-feature may write only reports; kevin reports and runner output', () => {
  const a = sid()
  evaluatePrompt({ session_id: a, prompt: '/test-feature --optimism 3' })
  assert.equal(write(a, '/proj/.claude/reports/TEST_REPORT_x.md'), null)
  assert.ok(denied(write(a, '/proj/src/a.ts')))
  const b = sid()
  evaluatePrompt({ session_id: b, prompt: '/kevin' })
  assert.equal(write(b, '/proj/.claude/browser/001-snapshot.yml'), null)
  assert.ok(denied(write(b, '/proj/src/a.ts')))
})

test('scope: kevin never reads source but can read maps, plans, images', () => {
  const id = sid()
  evaluatePrompt({ session_id: id, prompt: '/kevin' })
  const read = f => evaluateTool({ session_id: id, tool_name: 'Read', tool_input: { file_path: f }, cwd: '/proj' })
  assert.ok(denied(read('/proj/src/orders/orders.service.ts')))
  assert.ok(denied(read('C:\\proj\\Controllers\\HomeController.cs')))
  assert.equal(read('/proj/.claude/maps/index.md'), null)
  assert.equal(read('/proj/.claude/plans/FEATURE_PLAN_x.md'), null)
  assert.equal(read('/proj/.claude/browser/001-screenshot.png'), null)
  const grep = p => evaluateTool({ session_id: id, tool_name: 'Grep', tool_input: p ? { path: p, pattern: 'x' } : { pattern: 'x' }, cwd: '/proj' })
  assert.ok(denied(grep(null)))
  assert.ok(denied(grep('/proj/src')))
  assert.equal(grep('/proj/.claude/maps'), null)
})

test('scope: orchestrators keep sub-skills from re-scoping the session', () => {
  const id = sid()
  evaluatePrompt({ session_id: id, prompt: '/execute-plan' })
  evaluateTool({ session_id: id, tool_name: 'Skill', tool_input: { skill: 'plan-feature' } })
  assert.equal(write(id, '/proj/src/a.ts'), null)
  const p = sid()
  evaluatePrompt({ session_id: p, prompt: '/pigeon' })
  evaluateTool({ session_id: p, tool_name: 'Skill', tool_input: { skill: 'kevin' } })
  assert.equal(write(p, '/proj/src/a.ts'), null)
})

test('scope: the Skill tool sets it when no orchestrator is active; another skill clears it', () => {
  const id = sid()
  evaluateTool({ session_id: id, tool_name: 'Skill', tool_input: { skill: 'plan-feature' } })
  assert.ok(denied(write(id, '/proj/src/a.ts')))
  evaluateTool({ session_id: id, tool_name: 'Skill', tool_input: { skill: 'map-codebase' } })
  assert.equal(write(id, '/proj/src/a.ts'), null)
  evaluateTool({ session_id: id, tool_name: 'Skill', tool_input: { skill: 'plugin:kevin' } })
  assert.ok(denied(write(id, '/proj/src/a.ts')))
})

test('scope: "skill-scope off", other slash commands, SessionStart and stale markers all release it', () => {
  const a = sid()
  evaluatePrompt({ session_id: a, prompt: '/plan-feature x' })
  evaluatePrompt({ session_id: a, prompt: 'skill-scope off' })
  assert.equal(write(a, '/proj/src/a.ts'), null)
  const b = sid()
  evaluatePrompt({ session_id: b, prompt: '/plan-feature x' })
  evaluatePrompt({ session_id: b, prompt: '/cleanup-crew' })
  assert.equal(write(b, '/proj/src/a.ts'), null)
  const c = sid()
  evaluatePrompt({ session_id: c, prompt: '/plan-feature x' })
  evaluateSessionStart({ session_id: c, source: 'resume' })
  assert.ok(denied(write(c, '/proj/src/a.ts'))) // resume keeps it
  evaluateSessionStart({ session_id: c, source: 'startup' })
  assert.equal(write(c, '/proj/src/a.ts'), null)
  const d = sid()
  setActive(d, 'plan-feature', 'slash', Date.now() - 13 * 3600 * 1000)
  assert.equal(write(d, '/proj/src/a.ts'), null) // stale: fail open
})

test('scope: no marker, plain prompts and other tools are never restricted', () => {
  const id = sid()
  assert.equal(write(id, '/proj/src/a.ts'), null)
  assert.equal(evaluatePrompt({ session_id: id, prompt: 'please fix the bug' }), null)
  evaluatePrompt({ session_id: id, prompt: '/plan-feature x' })
  assert.equal(evaluateTool({ session_id: id, tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/proj' }), null)
  assert.equal(evaluateTool({ session_id: id, tool_name: 'Read', tool_input: { file_path: '/proj/src/a.ts' }, cwd: '/proj' }), null)
})
