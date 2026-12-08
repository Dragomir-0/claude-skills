#!/usr/bin/env node
// skills-repo-check.mjs — PostToolUse on Write/Edit/MultiEdit. Hook #8. Repo-specific.
// Only acts when the edited file sits inside a checkout of this skills repo (an ancestor holding
// both tooling/run-tests.mjs and map-codebase/run-tests.mjs); everywhere else it is silent.
//   <skill>/SKILL.md          -> frontmatter lint (fences, name == folder, description present)
//   tooling/** or _shared/**  -> node tooling/run-tests.mjs
//   map-codebase/**.mjs|json  -> node map-codebase/run-tests.mjs
// Passing runs stay silent; only failures are injected, trimmed to the failing lines.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { isMain, runHook, norm, findUp, postContext, targetPath } from './lib.mjs'

export const findSkillsRepo = from => findUp(from, d =>
  fs.existsSync(path.join(d, 'tooling', 'run-tests.mjs')) && fs.existsSync(path.join(d, 'map-codebase', 'run-tests.mjs')))

/** Problems with a SKILL.md's frontmatter; [] when it is fine. */
export function lintSkillMd (text, folderName) {
  const t = String(text || '').replace(/\r\n/g, '\n')
  if (!t.startsWith('---\n')) return ['SKILL.md must start with a `---` frontmatter fence']
  const end = t.indexOf('\n---', 4)
  if (end === -1) return ['frontmatter has no closing `---` fence']
  const fm = t.slice(4, end)
  const get = k => { const m = fm.match(new RegExp(`^${k}:\\s*(.*)$`, 'm')); return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : '' }
  const problems = []
  if (!get('name')) problems.push('frontmatter is missing `name:`')
  else if (get('name') !== folderName) problems.push(`frontmatter name "${get('name')}" does not match its folder "${folderName}"`)
  if (!get('description')) problems.push('frontmatter is missing `description:`')
  return problems
}

export function runTests (root, runner, timeout = 90000) {
  // map-codebase's older tests resolve map.mjs against the working directory, so that suite must
  // run from its own folder (`node run-tests.mjs` inside map-codebase/, as its README says).
  const cwd = path.basename(path.dirname(runner)) === 'map-codebase' ? path.dirname(runner) : root
  const r = spawnSync(process.execPath, [runner], { cwd, encoding: 'utf8', timeout, windowsHide: true })
  const out = `${r.stdout || ''}${r.stderr || ''}`
  if (r.error && r.error.code === 'ETIMEDOUT') return { ok: false, lines: [`tests timed out after ${timeout / 1000}s`] }
  if (r.status === 0) return { ok: true, lines: [] }
  const lines = out.split(/\r?\n/).filter(l => /^FAIL|passed,|^\s{6}\S/.test(l)).slice(0, 14)
  return { ok: false, lines: lines.length ? lines : out.split(/\r?\n/).slice(-8) }
}

export function evaluate (input, run = runTests) {
  if (!/^(Write|Edit|MultiEdit)$/.test(input.tool_name || '')) return null
  const f = targetPath(input)
  if (!f) return null
  const abs = path.resolve(input.cwd || process.cwd(), f)
  const root = findSkillsRepo(path.dirname(abs))
  if (!root) return null
  const rel = norm(path.relative(root, abs))
  if (rel.startsWith('..') || rel.startsWith('browser-runner/') || rel.includes('node_modules/')) return null
  const msgs = []
  if (/^[^/]+\/SKILL\.md$/.test(rel)) {
    let text = ''
    try { text = fs.readFileSync(abs, 'utf8') } catch { return null }
    for (const p of lintSkillMd(text, rel.split('/')[0])) msgs.push(`${rel}: ${p}`)
  } else if (/^(tooling|_shared)\//.test(rel) && /\.(mjs|json|md)$/.test(rel)) {
    const r = run(root, path.join(root, 'tooling', 'run-tests.mjs'))
    if (!r.ok) msgs.push('tooling tests FAIL after this edit:', ...r.lines)
  } else if (/^map-codebase\//.test(rel) && /\.(mjs|json)$/.test(rel)) {
    const r = run(root, path.join(root, 'map-codebase', 'run-tests.mjs'))
    if (!r.ok) msgs.push('map-codebase tests FAIL after this edit:', ...r.lines)
  }
  return msgs.length ? postContext(msgs.join('\n')) : null
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
