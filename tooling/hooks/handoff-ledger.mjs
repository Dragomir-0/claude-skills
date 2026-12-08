#!/usr/bin/env node
// handoff-ledger.mjs — Hook #5 (check mode + append-only guard). One script, three events:
//   PreToolUse  (Write|Edit|MultiEdit on .claude/handoff/LEDGER.md): DENY anything that is not a
//               pure append. The ledger is append-only by rule; rewriting a past row is the bug.
//   PostToolUse (Write|Edit|MultiEdit on .claude/handoff/<x>.md, not LEDGER.md): remember the write
//               and hand the model the exact row to append, stamped with the real local time.
//   Stop        : if a handoff was written this session and no matching LEDGER row followed, BLOCK the
//               stop once, repeating the row. `stop_hook_active` prevents any loop.
// Not covered: shell edits to LEDGER.md (`sed -i`, `>`). Only the Write/Edit/MultiEdit tools are seen.
import fs from 'node:fs'
import path from 'node:path'
import { isMain, runHook, norm, preDecision, postContext, stopBlock, readState, writeState, localDate, targetPath } from './lib.mjs'

const HANDOFF_RE = /(^|\/)\.claude\/handoff\/([^/]+\.md)$/i
const TOLERANCE_MS = 120000

export const handoffInfo = file => {
  const m = norm(file).match(HANDOFF_RE)
  return m ? { name: m[2], isLedger: m[2].toLowerCase() === 'ledger.md' } : null
}

const trimEnd = s => String(s || '').replace(/[\s]+$/, '')
const unCrlf = s => String(s || '').replace(/\r\n/g, '\n')

/** Is the proposed edit a pure append to `existing`? Returns an error string or null. */
export function appendOnlyViolation (input, existing) {
  const tool = input.tool_name
  const ti = input.tool_input || {}
  if (existing == null) return null // file does not exist yet: creating it is fine
  const cur = unCrlf(existing)
  if (tool === 'Write') {
    const next = unCrlf(ti.content)
    return next.startsWith(trimEnd(cur)) ? null : 'a Write that replaces LEDGER.md'
  }
  const edits = tool === 'MultiEdit' ? (ti.edits || []) : [{ old_string: ti.old_string, new_string: ti.new_string }]
  let content = trimEnd(cur)
  for (const e of edits) {
    const o = trimEnd(unCrlf(e.old_string))
    const n = unCrlf(e.new_string)
    if (!o) return 'an edit with no anchor text'
    if (!content.endsWith(o)) return 'an edit that is not anchored at the end of the file'
    if (!trimEnd(n).startsWith(o)) return 'an edit that changes or removes an existing row'
    content = content.slice(0, content.length - o.length) + trimEnd(n)
  }
  return null
}

export function evaluatePre (input, readFile = f => { try { return fs.readFileSync(f, 'utf8') } catch { return null } }) {
  if (!/^(Write|Edit|MultiEdit)$/.test(input.tool_name || '')) return null
  const file = targetPath(input)
  const info = file && handoffInfo(file)
  if (!info || !info.isLedger) return null
  const bad = appendOnlyViolation(input, readFile(file))
  return bad ? preDecision('deny', `LEDGER.md is append-only: ${bad} is not allowed. Add one new row after the last one and leave every past row untouched.`) : null
}

export function ledgerRow (name, action, now = new Date()) {
  return `| ${localDate(now)} | ${name} | ${action} | <one-line summary of what changed> |`
}

export function evaluatePost (input, now = new Date()) {
  if (!/^(Write|Edit|MultiEdit)$/.test(input.tool_name || '')) return null
  const file = targetPath(input)
  const info = file && handoffInfo(file)
  if (!info || info.isLedger) return null
  const action = input.tool_name === 'Write' && input.tool_response && input.tool_response.type === 'create' ? 'Created' : 'Updated'
  const sid = input.session_id
  const st = readState(sid)
  const pending = (st.handoffPending || []).filter(p => p.file !== norm(file))
  pending.push({ file: norm(file), name: info.name, action, ts: now.getTime() })
  writeState(sid, { ...st, handoffPending: pending })
  return postContext(`Handoff ${info.name} was written. Append this row to ${path.posix.dirname(norm(file))}/LEDGER.md in the same step (fill in the summary; the time is real):\n${ledgerRow(info.name, action, now)}\nIf LEDGER.md does not exist yet, create it with the header row \`| Date/time | File | Action | Summary |\` first.`)
}

export function evaluateStop (input, now = new Date(), stat = f => { try { const s = fs.statSync(f); return { mtimeMs: s.mtimeMs, text: fs.readFileSync(f, 'utf8') } } catch { return null } }) {
  const sid = input.session_id
  const st = readState(sid)
  const pending = st.handoffPending || []
  if (!pending.length) return null
  const unresolved = pending.filter(p => {
    const led = stat(path.posix.dirname(p.file) + '/LEDGER.md')
    return !(led && led.text.includes(p.name) && led.mtimeMs >= p.ts - TOLERANCE_MS)
  })
  writeState(sid, { ...st, handoffPending: [] })
  if (!unresolved.length || input.stop_hook_active) return null
  const rows = unresolved.map(p => ledgerRow(p.name, p.action, now)).join('\n')
  return stopBlock(`A handoff was written without a LEDGER row. Append before finishing (LEDGER.md is append-only):\n${rows}`)
}

export function evaluate (input) {
  switch (input && input.hook_event_name) {
    case 'PreToolUse': return evaluatePre(input)
    case 'PostToolUse': return evaluatePost(input)
    case 'Stop': return evaluateStop(input)
    default: return null
  }
}

if (isMain(import.meta.url)) runHook(evaluate)
