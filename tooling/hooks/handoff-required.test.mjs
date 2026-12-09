// Tests for handoff-required (#15): the non-negotiable handoff gate.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluate, assess, isMutation, projectRoot, message } from './handoff-required.mjs'
import { loadConfig } from './lib.mjs'

process.env.CLAUDE_HOOKS_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-state-req-'))
delete process.env.CLAUDE_HANDOFF_SKIP
const cfg = loadConfig().handoff
let n = 0
const sid = () => `req-session-${++n}`
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-req-proj-'))
fs.mkdirSync(path.join(root, '.git'))
const dir = path.join(root, '.claude', 'handoff')
fs.mkdirSync(dir, { recursive: true })

const GOOD = '# Handoff\n## Pacing rule\nx\n## 1. Task and goal\nx\n## 2. Key decisions\nx\n## 3. Files touched\nx\n## 4. Exact next steps\nx\n'
const T0 = new Date(2026, 11, 8, 10, 0, 0)
const at = (min, sec = 0) => new Date(T0.getTime() + min * 60000 + sec * 1000)
const stamp = (f, d) => fs.utimesSync(f, d, d)
const write = (name, text, d) => { const f = path.join(dir, name); fs.writeFileSync(f, text); stamp(f, d); return f }
const clean = () => { for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f)) }
const ev = (id, name, extra = {}) => ({ session_id: id, hook_event_name: name, cwd: root, ...extra })

test('required: assess flags a missing handoff, stale mtime, missing sections and a missing ledger row', () => {
  clean()
  const none = assess({ root, baseline: T0.getTime(), sections: cfg.sections })
  assert.equal(none.ok, false)
  assert.match(none.problems[0], /no handoff file/)
  write('p.md', GOOD, at(-5))
  const stale = assess({ root, baseline: T0.getTime(), sections: cfg.sections })
  assert.ok(stale.problems.some(p => /not updated since/.test(p)))
  write('p.md', '# Handoff\n## Task and goal\nonly\n', at(1))
  const thin = assess({ root, baseline: T0.getTime(), sections: cfg.sections })
  assert.match(thin.problems.join('|'), /no heading for: pacing rule, key decisions, files touched, next steps/)
  assert.ok(thin.problems.some(p => /LEDGER\.md has no row/.test(p)))
})

test('required: a fresh, complete handoff with a ledger row after it is valid', () => {
  clean()
  write('p.md', GOOD, at(1))
  write('LEDGER.md', '| Date/time | File | Action | Summary |\n| x | p.md | Updated | s |\n', at(1, 5))
  assert.equal(assess({ root, baseline: T0.getTime(), sections: cfg.sections }).ok, true)
  write('LEDGER.md', '| x | other.md | Updated | s |\n', at(1, 5))
  assert.equal(assess({ root, baseline: T0.getTime(), sections: cfg.sections }).ok, false) // names the wrong file
  write('LEDGER.md', '| x | p.md | Updated | s |\n', at(-10))
  assert.equal(assess({ root, baseline: T0.getTime(), sections: cfg.sections }).ok, false) // row older than the handoff
})

test('required: LEDGER.md alone never counts as the handoff', () => {
  clean()
  write('LEDGER.md', '| x | p.md |\n', at(2))
  assert.match(assess({ root, baseline: 0, sections: cfg.sections }).problems[0], /no handoff file/)
})

test('required: Stop blocks until valid, every time, even in a read-only session', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  const first = evaluate(ev(id, 'Stop'), at(1))
  assert.equal(first.decision, 'block')
  assert.match(first.reason, /non-negotiable/)
  assert.match(first.reason, /Pacing/i)
  assert.match(first.reason, /\| p?[^|]*\.md \| Created \|/)
  assert.equal(evaluate(ev(id, 'Stop'), at(1, 30)).decision, 'block') // still blocked: not "once"
  write('p.md', GOOD, at(2))
  assert.equal(evaluate(ev(id, 'Stop'), at(2, 10)).decision, 'block') // handoff ok, ledger row missing
  write('LEDGER.md', '| t | p.md | Created | s |\n', at(2, 20))
  assert.equal(evaluate(ev(id, 'Stop'), at(2, 30)), null)
})

test('required: an edit after the handoff makes it stale; handoff-folder writes do not', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  write('p.md', GOOD, at(1))
  write('LEDGER.md', '| t | p.md | Created | s |\n', at(1, 5))
  assert.equal(evaluate(ev(id, 'Stop'), at(1, 10)), null)
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), at(3))
  assert.equal(evaluate(ev(id, 'Stop'), at(3, 5)).decision, 'block')
  write('p.md', GOOD, at(4))
  write('LEDGER.md', '| t | p.md | Created | s |\n| t2 | p.md | Updated | s |\n', at(4, 3))
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(dir, 'p.md') } }), at(4, 1))
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'LEDGER.md') } }), at(4, 4))
  assert.equal(evaluate(ev(id, 'Stop'), at(4, 10)), null)
})

test('required: mutating shell commands count as edits; reads, redirects to /dev/null and handoff writes do not', () => {
  const sh = command => isMutation({ tool_name: 'Bash', tool_input: { command } })
  assert.equal(sh('git commit -m x'), true)
  assert.equal(sh('rm -rf build'), true)
  assert.equal(sh('echo hi > out.txt'), true)
  assert.equal(sh('sed -i s/a/b/ f'), true)
  assert.equal(sh('git status'), false)
  assert.equal(sh('ls -la 2>/dev/null'), false)
  assert.equal(sh('node build.js 2>&1'), false)
  assert.equal(sh('cat > .claude/handoff/p.md <<EOF'), false)
  assert.equal(isMutation({ tool_name: 'Read', tool_input: { file_path: 'a' } }), false)
  assert.equal(isMutation({ tool_name: 'Write', tool_input: { file_path: path.join(dir, 'p.md') } }), false)
})

test('required: /clear is refused while the handoff is invalid, once there has been work', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(0, 5)), null) // nothing happened yet
  evaluate(ev(id, 'UserPromptSubmit', { prompt: 'do the thing' }), at(1))
  const refused = evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(2))
  assert.equal(refused.decision, 'block')
  assert.match(refused.reason, /\/clear refused/)
  assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '<command-name>/clear</command-name>' }), at(2, 5)).decision, 'block')
  write('p.md', GOOD, at(3))
  write('LEDGER.md', '| t | p.md | Created | s |\n', at(3, 2))
  assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(3, 5)), null)
})

test('required: failsafe stops blocking after maxBlocks in one turn; a new prompt re-arms it', () => {
  clean()
  const id = sid()
  const small = { ...cfg, maxBlocks: 3 }
  evaluate(ev(id, 'SessionStart'), at(0), undefined, small)
  for (let i = 0; i < 3; i++) assert.equal(evaluate(ev(id, 'Stop'), at(1, i), undefined, small).decision, 'block')
  const out = evaluate(ev(id, 'Stop'), at(1, 10), undefined, small)
  assert.equal(out.decision, undefined)
  assert.match(out.systemMessage, /failsafe/)
  evaluate(ev(id, 'UserPromptSubmit', { prompt: 'again' }), at(2), undefined, small)
  assert.equal(evaluate(ev(id, 'Stop'), at(2, 5), undefined, small).decision, 'block')
})

test('required: escape hatches, home dir and garbage input all fail open', () => {
  clean()
  const id = sid()
  assert.equal(evaluate(ev(id, 'Stop'), at(1), undefined, { ...cfg, enforce: false }), null)
  process.env.CLAUDE_HANDOFF_SKIP = '1'
  assert.equal(evaluate(ev(id, 'Stop'), at(1)), null)
  delete process.env.CLAUDE_HANDOFF_SKIP
  assert.equal(evaluate({ session_id: id, hook_event_name: 'Stop', cwd: os.homedir() }, at(1)), null)
  assert.equal(projectRoot(os.homedir()), null)
  assert.equal(evaluate(null), null)
  assert.equal(evaluate({ hook_event_name: 'Bogus' }), null)
})

test('required: the handoff target is the project folder, found from a subfolder', () => {
  clean()
  const sub = path.join(root, 'a', 'b')
  fs.mkdirSync(sub, { recursive: true })
  assert.equal(path.resolve(projectRoot(sub)), path.resolve(root))
  const a = assess({ root, baseline: 0, sections: cfg.sections })
  assert.match(message(a), /\.claude\/handoff\//)
  assert.match(message(a), /never ~\/\.claude\/handoff/)
})
