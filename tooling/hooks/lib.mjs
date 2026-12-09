// lib.mjs — shared plumbing for the Claude Code hooks in this folder.
//
// Every hook script is a tiny entry point around a pure `evaluate(input, ...)` function so it can
// be unit-tested without spawning a process. The one rule all of them share: FAIL OPEN. A hook that
// throws, gets garbage on stdin or cannot find what it needs exits 0 with no output. A buggy
// guard must never be able to lock the user out of the tool that would fix it.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const HOOKS_DIR = path.dirname(fileURLToPath(import.meta.url))

export const norm = p => String(p == null ? '' : p).replace(/\\/g, '/')

// ------------------------------------------------------------------------------- config

const DEFAULT_CONFIG = {
  protectedBranches: ['main', 'master', 'qa', 'prod', 'production'],
  ceiling: { tokens: 350000, nearMargin: 40000 },
  handoff: {
    enforce: true,
    maxBlocks: 8,
    sections: [
      { name: 'pacing rule', pattern: 'pacing' },
      { name: 'task and goal', pattern: 'task|goal' },
      { name: 'key decisions', pattern: 'decision' },
      { name: 'files touched', pattern: 'files?' },
      { name: 'next steps', pattern: 'next steps?' }
    ]
  }
}

export function loadConfig (file = path.join(HOOKS_DIR, 'hooks.config.json')) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      protectedBranches: Array.isArray(c.protectedBranches) && c.protectedBranches.length
        ? c.protectedBranches.map(s => String(s).toLowerCase())
        : DEFAULT_CONFIG.protectedBranches,
      ceiling: { ...DEFAULT_CONFIG.ceiling, ...(c.ceiling || {}) },
      handoff: {
        ...DEFAULT_CONFIG.handoff,
        ...(c.handoff || {}),
        sections: Array.isArray(c.handoff && c.handoff.sections) && c.handoff.sections.length ? c.handoff.sections : DEFAULT_CONFIG.handoff.sections
      }
    }
  } catch { return DEFAULT_CONFIG }
}

// ------------------------------------------------------------------------------- process

export function readStdin () {
  try { return fs.readFileSync(0, 'utf8') } catch { return '' }
}

export function isMain (metaUrl) {
  if (!process.argv[1]) return false
  const self = path.resolve(fileURLToPath(metaUrl)).toLowerCase()
  return path.resolve(process.argv[1]).toLowerCase() === self
}

/** Reads stdin JSON, calls handler, prints its object result. Always exits 0 (fail open). */
export function runHook (handler) {
  try {
    const raw = readStdin()
    if (!raw.trim()) return
    const input = JSON.parse(raw)
    const out = handler(input)
    if (out) process.stdout.write(JSON.stringify(out))
  } catch (e) {
    process.stderr.write(`hook error (ignored, failing open): ${e && e.message}\n`)
  }
  process.exitCode = 0
}

// ------------------------------------------------------------------------------- outputs

export const preDecision = (decision, reason, context) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: decision,
    permissionDecisionReason: reason,
    ...(context ? { additionalContext: context } : {})
  }
})
export const preContext = context => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context } })
export const postContext = context => ({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } })
export const eventContext = (eventName, context) => ({ hookSpecificOutput: { hookEventName: eventName, additionalContext: context } })
export const stopBlock = reason => ({ decision: 'block', reason })

const RANK = { deny: 3, ask: 2, allow: 1 }
/** Picks the strictest of several {decision, reason} findings (deny > ask > allow). */
export function strictest (findings) {
  let best = null
  for (const f of findings.filter(Boolean)) if (!best || RANK[f.decision] > RANK[best.decision]) best = f
  return best
}

// ------------------------------------------------------------------------------- shell parsing

/** Splits a shell line on unquoted `&&`, `||`, `;`, `|`, `&` and newlines. */
export function splitCommands (line) {
  const out = []
  let cur = ''
  let q = null
  const s = String(line || '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      cur += c
      if (c === q) q = null
      else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]
      continue
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === '\\' && i + 1 < s.length && s[i + 1] !== '\n') { cur += c + s[++i]; continue }
    if (c === '\n' || c === ';' || c === '|' || c === '&') {
      if ((c === '|' || c === '&') && s[i + 1] === c) i++
      out.push(cur); cur = ''
      continue
    }
    cur += c
  }
  out.push(cur)
  return out.map(x => x.trim()).filter(Boolean)
}

/** Whitespace tokenizer with shell-style quotes removed. */
export function tokenize (seg) {
  const out = []
  let cur = ''
  let has = false
  let q = null
  const s = String(seg || '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === q) q = null
      else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]
      else cur += c
      continue
    }
    if (c === '"' || c === "'") { q = c; has = true; continue }
    if (/\s/.test(c)) { if (has || cur) { out.push(cur); cur = ''; has = false } continue }
    cur += c; has = true
  }
  if (has || cur) out.push(cur)
  return out
}

const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe', 'eval'])

/** Every simple command in a line, descending once into `bash -c "..."`-style wrappers. */
export function simpleCommands (line, depth = 0) {
  const out = []
  for (const seg of splitCommands(line)) {
    const toks = tokenize(seg)
    out.push({ seg, toks })
    if (depth < 2 && toks.length && SHELL_WRAPPERS.has(path.basename(toks[0]).toLowerCase())) {
      for (const t of toks.slice(1)) {
        if (/\s/.test(t) && /\bgit\b|\bnode\b/.test(t)) out.push(...simpleCommands(t, depth + 1))
      }
    }
  }
  return out
}

// ------------------------------------------------------------------------------- fs / git helpers

export function findUp (start, test) {
  let dir = path.resolve(start || process.cwd())
  for (let i = 0; i < 40; i++) {
    if (test(dir)) return dir
    const up = path.dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

export function currentBranch (dir) {
  try {
    const r = spawnSync('git', ['-C', dir || process.cwd(), 'rev-parse', '--abbrev-ref', 'HEAD'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true })
    return r.status === 0 ? r.stdout.trim() : null
  } catch { return null }
}

export function localDate (d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const a = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${sign}${p(Math.floor(a / 60))}${p(a % 60)}`
}

// ------------------------------------------------------------------------------- session state

export function stateDir () {
  return process.env.CLAUDE_HOOKS_STATE_DIR || path.join(os.tmpdir(), 'claude-skill-hooks')
}
const stateFile = id => path.join(stateDir(), String(id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '_') + '.json')

export function readState (id) {
  try { return JSON.parse(fs.readFileSync(stateFile(id), 'utf8')) } catch { return {} }
}
export function writeState (id, state) {
  try {
    fs.mkdirSync(stateDir(), { recursive: true })
    fs.writeFileSync(stateFile(id), JSON.stringify(state))
  } catch { /* fail open */ }
}

/** The file path a file-tool call targets, or null. */
export function targetPath (input) {
  const ti = (input && input.tool_input) || {}
  return ti.file_path || ti.notebook_path || null
}
