#!/usr/bin/env node
// skill-scope.mjs — Hook #9. Enforces three skills' "writes only X" / "never reads source" rules.
//   plan-feature : may write only .claude/plans/ (the plan)
//   test-feature : may write only .claude/reports/ (the report)
//   kevin        : may write only .claude/reports/ + .claude/browser/, and may not read source files
// A hook cannot see which skill is active, so this script tracks it per session_id:
//   UserPromptSubmit : `/plan-feature ...` style prompts set the active skill; any other `/skill`
//                      clears it; the plain prompt `skill-scope off` clears it by hand.
//   PreToolUse(Skill): the Skill tool call sets it, UNLESS an orchestrator (pigeon, execute-plan,
//                      roadmap-loop, haiku-split) is active, because those legitimately chain
//                      sub-skills and then edit source in the same session.
//   SessionStart     : clears it on startup/clear (kept across resume/compact).
// Fail open everywhere: no marker, a stale marker (12h), or any error means no restriction.
// Not covered: writes made through Bash (`echo >`, `sed -i`). Only the file tools are guarded.
import os from 'node:os'
import { isMain, runHook, norm, preDecision, eventContext, readState, writeState, targetPath } from './lib.mjs'

const MAX_AGE_MS = 12 * 3600 * 1000
export const ORCHESTRATORS = new Set(['pigeon', 'execute-plan', 'roadmap-loop', 'haiku-split'])
export const SCOPED = {
  'plan-feature': { writes: [/(^|\/)\.claude\/plans\//], label: 'the plan under .claude/plans/' },
  'test-feature': { writes: [/(^|\/)\.claude\/reports\//], label: 'the report under .claude/reports/' },
  kevin: { writes: [/(^|\/)\.claude\/(reports|browser)\//], label: 'the report under .claude/reports/ and runner output under .claude/browser/', noSourceReads: true }
}
// Always writable whatever skill is active: scratch space, handoffs, auto-memory.
const ALWAYS_WRITABLE = [/(^|\/)\.claude\/handoff\//, /(^|\/)\.claude\/projects\//]
// Always readable for kevin: pipeline artifacts, installed skills, scratch space, screenshots.
const KEVIN_READABLE = [/(^|\/)\.claude\//, /\.(png|jpe?g|gif|webp|md|txt|log|ya?ml|json)$/i]
export const SOURCE_EXT = /\.(m?[jt]sx?|cjs|cs|vb|py|dart|java|kt|go|rb|php|rs|vue|svelte|razor|cshtml|html?|s?css|less|sql|swift|cpp|c|h)$/i

export const skillOf = name => String(name || '').replace(/^.*:/, '').toLowerCase()

const underTmp = p => {
  const t = norm(os.tmpdir()).toLowerCase().replace(/\/$/, '')
  return norm(p).toLowerCase().startsWith(t + '/')
}

export function setActive (sid, skill, source, now = Date.now()) {
  const st = readState(sid)
  const cur = st.skill
  const fresh = cur && now - cur.at < MAX_AGE_MS
  if (source === 'skill-tool' && fresh && cur.kind === 'orchestrator') return false
  const kind = ORCHESTRATORS.has(skill) ? 'orchestrator' : SCOPED[skill] ? 'scoped' : 'free'
  writeState(sid, { ...st, skill: { name: skill, kind, source, at: now } })
  return true
}

export function activeScope (sid, now = Date.now()) {
  const s = readState(sid).skill
  if (!s || now - s.at > MAX_AGE_MS || s.kind !== 'scoped') return null
  return { name: s.name, ...SCOPED[s.name] }
}

export function evaluatePrompt (input, now = Date.now()) {
  const prompt = String(input.prompt || '').trim()
  const sid = input.session_id
  if (/^skill-scope off$/i.test(prompt)) {
    const st = readState(sid); delete st.skill; writeState(sid, st)
    return eventContext('UserPromptSubmit', 'skill-scope guard cleared for this session by the user.')
  }
  // Either the raw `/kevin ...` or the expanded `<command-name>/kevin</command-name>` form.
  const m = prompt.match(/^\/([A-Za-z0-9:_-]+)/) || prompt.match(/<command-name>\s*\/?([A-Za-z0-9:_-]+)\s*<\/command-name>/)
  if (!m) return null
  setActive(sid, skillOf(m[1]), 'slash', now)
  return null
}

export function evaluateTool (input, now = Date.now()) {
  const tool = input.tool_name || ''
  const sid = input.session_id
  if (tool === 'Skill') {
    const name = skillOf(input.tool_input && (input.tool_input.skill || input.tool_input.name))
    if (name) setActive(sid, name, 'skill-tool', now)
    return null
  }
  const scope = activeScope(sid, now)
  if (!scope) return null
  const cwd = input.cwd || process.cwd()
  const ti = input.tool_input || {}

  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) {
    const f = targetPath(input)
    if (!f) return null
    const n = norm(f)
    if (scope.writes.some(r => r.test(n)) || ALWAYS_WRITABLE.some(r => r.test(n)) || underTmp(n)) return null
    return preDecision('deny', `/${scope.name} may write only ${scope.label}. "${f}" is outside that. If the skill has finished, type "skill-scope off".`)
  }

  if (scope.noSourceReads) {
    const reason = p => preDecision('deny', `/${scope.name} never reads source. "${p}" is source. Work from the plan and the maps. If the skill has finished, type "skill-scope off".`)
    if (tool === 'Read') {
      const f = targetPath(input)
      if (f && SOURCE_EXT.test(norm(f)) && !KEVIN_READABLE.some(r => r.test(norm(f))) && !underTmp(f)) return reason(f)
      return null
    }
    if (tool === 'Grep' || tool === 'Glob') {
      const p = norm(ti.path || cwd)
      const ok = /(^|\/)\.claude(\/|$)/.test(p) || underTmp(p)
      if (!ok) return reason(ti.path || cwd)
    }
  }
  return null
}

export function evaluateSessionStart (input) {
  if (input.source === 'startup' || input.source === 'clear' || !input.source) {
    const st = readState(input.session_id)
    if (st.skill) { delete st.skill; writeState(input.session_id, st) }
  }
  return null
}

export function evaluate (input) {
  switch (input && input.hook_event_name) {
    case 'UserPromptSubmit': return evaluatePrompt(input)
    case 'PreToolUse': return evaluateTool(input)
    case 'SessionStart': return evaluateSessionStart(input)
    default: return null
  }
}

if (isMain(import.meta.url)) runHook(evaluate)
