#!/usr/bin/env node
// map-hooks.mjs — Hooks #10 to #14, all about `.claude/maps/` and `map.mjs`. One script, routed by
// event and tool; every route exits silently when the repo has no `.claude/maps/`.
//   #10 PostToolUse(Write|Edit|MultiEdit on .claude/maps/*.md): run `map.mjs verify`, report the
//       Interactions-format, one-sided-link and drift findings straight back to the model.
//   #11 PreToolUse(artifact publish tools): DENY publishing links.json or any non-.md file from
//       .claude/maps/. Only the .md maps publish.
//   #12 PreToolUse(Bash/PowerShell `git commit`, or the tooling CLI's runCommit): run `verify` and
//       inject its warnings. Never blocks: interactionsMissing/Drift and linksStale are warn-only.
//   #13 SessionStart: one short block with the top feature paths from links.json and whether it is stale.
//   #14 (part of #12) when links.json exists and verify says linksStale, regenerate it with
//       `map.mjs links --write` at commit time. links.json is gitignored derived data, so this is safe.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { isMain, runHook, HOOKS_DIR, norm, findUp, preContext, preDecision, postContext, eventContext, targetPath, simpleCommands } from './lib.mjs'
import { parseGit } from './git-guard.mjs'

export const MAP_SCRIPT = path.resolve(HOOKS_DIR, '..', '..', 'map-codebase', 'map.mjs')
const MAP_MD_RE = /(^|\/)\.claude\/maps\/[^/]+\.md$/i

export const findMapsRoot = cwd => findUp(cwd, d => fs.existsSync(path.join(d, '.claude', 'maps')))

export function runMap (root, args, timeout = 20000, script = MAP_SCRIPT) {
  try {
    if (!fs.existsSync(script)) return null
    const r = spawnSync(process.execPath, [script, ...args, '--root', root], { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
    if (r.error || !r.stdout) return null
    return JSON.parse(r.stdout)
  } catch { return null }
}

const list = (a, n = 4) => (a || []).slice(0, n).map(x => typeof x === 'string' ? x : (x.map || x.path || JSON.stringify(x))).join(', ') + ((a || []).length > n ? `, +${a.length - n} more` : '')

/** Short warning lines from a `verify` result, or [] when it is clean. */
export function summarizeVerify (v) {
  if (!v) return []
  const out = []
  if (v.ok === false || (v.drift && v.drift.length)) out.push(`drift: ${list((v.drift || []).map(d => d.path ? `${d.map} -> ${d.path}` : d))}`)
  if (v.guardrail && v.guardrail.length) out.push(`guardrail violations: ${list(v.guardrail)}`)
  if (v.interactionsMissing && v.interactionsMissing.length) out.push(`maps with no "## Interactions": ${list(v.interactionsMissing)}`)
  if (v.interactionsDrift && v.interactionsDrift.length) out.push(`link recorded on one side only: ${list(v.interactionsDrift)}`)
  if (v.linksStale) out.push('links.json is stale (source or a domain map changed since it was written)')
  return out
}

// ------------------------------------------------------------------------------- #10
export function evaluateMapWrite (input, run = runMap) {
  if (!/^(Write|Edit|MultiEdit)$/.test(input.tool_name || '')) return null
  const f = targetPath(input)
  if (!f || !MAP_MD_RE.test(norm(f))) return null
  const root = findMapsRoot(path.dirname(f))
  if (!root) return null
  const lines = summarizeVerify(run(root, ['verify']))
  return lines.length ? postContext(`map verify after editing ${path.basename(f)}:\n- ${lines.join('\n- ')}\nFix these in the maps (Interactions lines must be exactly \`- calls|called by <domain> via \`<seam>\` (<mechanism>) — <why>\`, recorded on both sides).`) : null
}

// ------------------------------------------------------------------------------- #11
const PATH_KEYS = new Set(['path', 'as', 'uri', 'file', 'source', 'src'])
export function publishViolations (obj, found = []) {
  if (Array.isArray(obj)) obj.forEach(x => publishViolations(x, found))
  else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && PATH_KEYS.has(k)) {
        const n = norm(v)
        if (path.posix.basename(n).toLowerCase() === 'links.json' || (/(^|\/)\.claude\/maps\//i.test(n) && !/\.md$/i.test(n))) found.push(v)
      } else if (v && typeof v === 'object') publishViolations(v, found)
    }
  }
  return found
}

export function evaluatePublish (input) {
  if (!/^mcp__claude-artifacts__(publish_files|publish_version|upload_asset|copy_file|create_from_type)$/.test(input.tool_name || '')) return null
  const bad = publishViolations(input.tool_input)
  return bad.length ? preDecision('deny', `Only .md maps publish. "${bad[0]}" is map data (links.json) or a non-markdown file from .claude/maps/. Remove it from the publish.`) : null
}

// ------------------------------------------------------------------------------- #12 / #14
export function isCommitCommand (command) {
  if (!command || !/\bgit\b|runCommit/.test(command)) return false
  return simpleCommands(command).some(({ seg, toks }) => {
    const g = parseGit(toks)
    return g ? g.sub === 'commit' : /commit-composer\.runCommit/.test(seg)
  })
}

export function evaluateCommit (input, run = runMap) {
  if (!/^(Bash|PowerShell)$/.test(input.tool_name || '')) return null
  const command = input.tool_input && input.tool_input.command
  if (!isCommitCommand(command)) return null
  const root = findMapsRoot(input.cwd || process.cwd())
  if (!root) return null
  let v = run(root, ['verify'], 30000)
  const notes = []
  if (v && v.linksStale && fs.existsSync(path.join(root, '.claude', 'maps', 'links.json'))) {
    const w = run(root, ['links', '--write'], 40000)
    if (w) { notes.push('links.json was stale; regenerated it with `map.mjs links --write` (gitignored, not part of the commit)'); v = { ...v, linksStale: false } }
  }
  const lines = [...notes, ...summarizeVerify(v)]
  return lines.length ? preContext(`Map check before commit (warn-only):\n- ${lines.join('\n- ')}`) : null
}

// ------------------------------------------------------------------------------- #13
export function featurePathLines (links, n = 5) {
  const fps = (links && links.featurePaths) || []
  return fps.slice(0, n).map(p => {
    const reach = (p.reaches || []).map(x => typeof x === 'string' ? x : (x.name || x.cluster || x.domain)).filter(Boolean)
    return `${p.anchor} -> ${reach.join(' -> ')}`
  })
}

export function evaluateSessionStart (input, run = runMap) {
  const root = findMapsRoot(input.cwd || process.cwd())
  if (!root) return null
  const linksFile = path.join(root, '.claude', 'maps', 'links.json')
  const lines = []
  if (fs.existsSync(linksFile)) {
    let links = null
    try { links = JSON.parse(fs.readFileSync(linksFile, 'utf8')) } catch { /* unreadable: say so */ }
    const v = run(root, ['verify'], 10000)
    lines.push(links ? `links.json present${v && v.linksStale ? ' but STALE: run /map-codebase --update' : ' and current'}.` : 'links.json is unreadable: rebuild it with `map.mjs links --write`.')
    const fp = featurePathLines(links)
    if (fp.length) lines.push('Top feature paths (anchor -> domains it reaches):', ...fp.map(l => '  ' + l))
    const w = summarizeVerify(v).filter(l => !l.startsWith('links.json is stale'))
    if (w.length) lines.push(...w.map(l => 'verify: ' + l))
  } else {
    lines.push('Maps exist but .claude/maps/links.json does not: run /map-codebase --update to add the domain interaction graph.')
  }
  return eventContext('SessionStart', `Codebase maps in ${norm(root)}/.claude/maps/. Read index.md before searching.\n${lines.join('\n')}`)
}

export function evaluate (input) {
  switch (input && input.hook_event_name) {
    case 'SessionStart': return evaluateSessionStart(input)
    case 'PostToolUse': return evaluateMapWrite(input)
    case 'PreToolUse': return evaluatePublish(input) || evaluateCommit(input)
    default: return null
  }
}

if (isMain(import.meta.url)) runHook(evaluate)
