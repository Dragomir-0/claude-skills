#!/usr/bin/env node
// handoff-required.mjs — Hook #15. Makes writing the handoff non-negotiable. One script, four events:
//   SessionStart     : stamps the session start (the freshness baseline for read-only sessions).
//   UserPromptSubmit : resets the per-turn block counter; DENIES `/clear` while the handoff is not valid
//                      (best-effort: a built-in slash command may never reach this hook).
//   PostToolUse      : stamps "last edit" after any file edit or mutating shell command (handoff files excluded).
//   Stop             : BLOCKS the end of the turn until the project's handoff is valid. Not once: until valid.
// Valid = (1) a non-LEDGER .md in <project>/.claude/handoff/ modified after max(session start, last edit),
//         (2) it has a heading for every required section (hooks.config.json -> handoff.sections),
//         (3) LEDGER.md names it and was written at or after it.
// Escape hatches (user-only, deliberately not the model's): CLAUDE_HANDOFF_SKIP=1 in the environment, or
// "handoff": {"enforce": false} in hooks.config.json. Failsafe: after handoff.maxBlocks consecutive blocks in
// one turn with no progress it stops blocking (the write is plainly failing) and says so. FAILS OPEN on error.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMain, runHook, loadConfig, norm, stopBlock, readState, writeState, targetPath, findUp } from './lib.mjs'
import { ledgerRow } from './handoff-ledger.mjs'

const LEDGER_TOLERANCE_MS = 10000
const MUTATING_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit)$/
const SHELL_TOOLS = /^(Bash|PowerShell)$/
const MUTATING_SHELL = /(^|[\s;&|(])(git\s+(commit|push|merge|rebase|reset|checkout|cherry-pick|stash|apply|am)|rm|mv|cp|mkdir|touch|tee|sed\s+-i|npm\s+(i|install|uninstall|version)|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item)\b|>>?\s*(?!\/dev\/null|&)[^\s&|]/i

const mentionsHandoff = s => /\.claude[\\/]+handoff/i.test(String(s || ''))
const safeName = p => (p || 'unknown').replace(/[^A-Za-z0-9]/g, '-')

/** Does this tool call change files (other than the handoff folder itself)? */
export function isMutation (input) {
  const tool = input.tool_name || ''
  if (MUTATING_TOOLS.test(tool)) { const f = targetPath(input); return !!f && !mentionsHandoff(f) }
  if (SHELL_TOOLS.test(tool)) {
    const c = (input.tool_input && input.tool_input.command) || ''
    return !mentionsHandoff(c) && MUTATING_SHELL.test(c)
  }
  return false
}

/** The project root: nearest .git ancestor, else cwd. Null for the home dir (never write ~/.claude/handoff). */
export function projectRoot (cwd, exists = fs.existsSync) {
  if (!cwd) return null
  const root = findUp(cwd, d => exists(path.join(d, '.git'))) || path.resolve(cwd)
  return path.resolve(root).toLowerCase() === path.resolve(os.homedir()).toLowerCase() ? null : root
}

const realFs = {
  list: dir => {
    try { return fs.readdirSync(dir).map(name => ({ name, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs })) } catch { return [] }
  },
  read: f => { try { return fs.readFileSync(f, 'utf8') } catch { return null } },
  mtime: f => { try { return fs.statSync(f).mtimeMs } catch { return null } }
}

/** Checks the handoff against the three rules. Pure given `fsx`. */
export function assess ({ root, baseline = 0, sections, fsx = realFs, now = new Date() }) {
  const dir = path.join(root, '.claude', 'handoff')
  const files = fsx.list(dir).filter(e => /\.md$/i.test(e.name) && e.name.toLowerCase() !== 'ledger.md')
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const newest = files[0]
  const name = newest ? newest.name : `${safeName(root)}.md`
  const problems = []
  if (!newest) problems.push('no handoff file exists yet')
  else {
    if (newest.mtimeMs < baseline) problems.push(`${name} was not updated since the last work in this session (it must be newer than your last edit, or than the session start if you edited nothing)`)
    const text = fsx.read(path.join(dir, name)) || ''
    const missing = sections.filter(s => !new RegExp(`^#{1,6}\\s.*(${s.pattern})`, 'im').test(text)).map(s => s.name)
    if (missing.length) problems.push(`${name} has no heading for: ${missing.join(', ')}`)
    const ledgerPath = path.join(dir, 'LEDGER.md')
    const ledger = fsx.read(ledgerPath)
    const lm = fsx.mtime(ledgerPath)
    if (ledger == null || !ledger.includes(name) || lm == null || lm < newest.mtimeMs - LEDGER_TOLERANCE_MS) {
      problems.push(`LEDGER.md has no row for ${name} written after it`)
    }
  }
  return { ok: problems.length === 0, problems, dir: norm(dir), name, existed: !!newest, row: ledgerRow(name, newest ? 'Updated' : 'Created', now), sections: sections.map(s => s.name) }
}

export function message (a) {
  return [
    `HANDOFF REQUIRED. Writing the handoff is non-negotiable: this session cannot finish, and /clear is not allowed, until it is valid. Do it now, before anything else.`,
    `Problems:\n${a.problems.map(p => `- ${p}`).join('\n')}`,
    `1. ${a.existed ? 'Update and OVERWRITE' : 'Create'} ${a.dir}/${a.name} (project folder only, never ~/.claude/handoff; never a second or dated copy). Headings required for: ${a.sections.join(', ')}. Restate the 30-minute milestone pacing rule in the Pacing section.`,
    `2. Then append this row to ${a.dir}/LEDGER.md (append-only; create it with the header \`| Date/time | File | Action | Summary |\` if missing; fill in the summary):\n${a.row}`
  ].join('\n')
}

/** Short label of the call that counted as work, kept for the block message. */
export function describe (input) {
  const ti = input.tool_input || {}
  const what = ti.command || ti.file_path || ti.notebook_path || ''
  return `${input.tool_name}: ${String(what).replace(/s+/g, ' ').slice(0, 120)}`
}

const isClear = prompt => /^\s*(\/clear\b|<command-name>\s*\/clear\s*<\/command-name>)/i.test(String(prompt || ''))

function baselineOf (st) { return Math.max(st.startedAt || 0, st.lastEdit || 0) }

export function evaluate (input, now = new Date(), fsx = realFs, cfg = loadConfig().handoff) {
  if (!input || cfg.enforce === false || process.env.CLAUDE_HANDOFF_SKIP === '1') return null
  const sid = input.session_id
  const st = readState(sid)
  const t = now.getTime()
  switch (input.hook_event_name) {
    case 'SessionStart':
      writeState(sid, { ...st, startedAt: t, blocks: 0, turns: 0, lastEdit: 0 })
      return null
    case 'PostToolUse':
      if (isMutation(input)) writeState(sid, { ...st, startedAt: st.startedAt || t, lastEdit: t, lastEditSrc: describe(input) })
      return null
    case 'UserPromptSubmit': {
      const root = projectRoot(input.cwd)
      const worked = (st.turns || 0) > 0 || (st.lastEdit || 0) > 0
      if (isClear(input.prompt) && root && worked) {
        const a = assess({ root, baseline: baselineOf(st), sections: cfg.sections, fsx, now })
        if (!a.ok) return { decision: 'block', reason: `/clear refused: the handoff is not valid yet.\n${a.problems.map(p => `- ${p}`).join('\n')}\nSend any message (e.g. "write the handoff") and Claude will write it; then /clear.` }
        return null
      }
      writeState(sid, { ...st, startedAt: st.startedAt || t, blocks: 0, turns: (st.turns || 0) + (isClear(input.prompt) ? 0 : 1) })
      return null
    }
    case 'Stop': {
      const root = projectRoot(input.cwd)
      if (!root) return null
      const a = assess({ root, baseline: baselineOf(st), sections: cfg.sections, fsx, now })
      if (a.ok) { if (st.blocks) writeState(sid, { ...st, blocks: 0 }); return null }
      const blocks = st.blocks || 0
      if (blocks >= (cfg.maxBlocks || 8)) {
        return { systemMessage: `Handoff still invalid after ${blocks} blocks; no longer blocking this turn (failsafe). Problems: ${a.problems.join('; ')}` }
      }
      writeState(sid, { ...st, startedAt: st.startedAt || t, blocks: blocks + 1 })
      return stopBlock(message(a) + (st.lastEditSrc ? `
(Last counted work: ${st.lastEditSrc} at ${new Date(st.lastEdit).toISOString()}. The handoff must be written after it.)` : ''))
    }
    default: return null
  }
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
