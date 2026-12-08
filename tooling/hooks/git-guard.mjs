#!/usr/bin/env node
// git-guard.mjs — PreToolUse on Bash/PowerShell. Hooks #1 and #2.
//   #1 DENY: force-push in any form, `--mirror`/`--all`, any push that lands on a protected branch
//      (main, master, qa, prod, production, plus env-prefixed names like qa-windows or prod-hotfix),
//      and `--no-verify` on commit or push.
//   #2 ASK : every other `git commit` and `git push`, so one approval never covers a second command.
// Also recognises the tooling CLI (`commit-composer.runCommit` / `.pushBranch`), which is how
// cleanup-crew commits, so those calls are not invisible to the guard.
import path from 'node:path'
import { isMain, runHook, loadConfig, preDecision, strictest, simpleCommands, currentBranch } from './lib.mjs'

/** Protected = exact name, or the FIRST path segment has an env word as a whole -_. token. */
export function isProtectedBranch (name, protectedNames) {
  let n = String(name || '').toLowerCase().replace(/^refs\/heads\//, '').replace(/^origin\//, '')
  if (!n || n === 'head') return false
  if (protectedNames.includes(n)) return true
  const first = n.split('/')[0]
  return first.split(/[-_.]/).some(t => protectedNames.includes(t))
}

const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec'])
const GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])
const WRAPPERS = new Set(['sudo', 'command', 'env', 'time', 'nohup'])

/** {sub, args, dir} for a `git ...` simple command, else null. */
export function parseGit (toks) {
  let i = 0
  while (i < toks.length && (/^\w+=/.test(toks[i]) || WRAPPERS.has(toks[i]))) i++
  const exe = path.basename(toks[i] || '').toLowerCase()
  if (exe !== 'git' && exe !== 'git.exe') return null
  i++
  let dir = null
  while (i < toks.length && toks[i].startsWith('-')) {
    const t = toks[i]
    if (t === '-C') { dir = toks[i + 1]; i += 2; continue }
    if (GLOBAL_VALUE_FLAGS.has(t)) { i += 2; continue }
    i++
  }
  if (i >= toks.length) return null
  return { sub: toks[i], args: toks.slice(i + 1), dir }
}

const shortCluster = (t, letter) => /^-[a-zA-Z]+$/.test(t) && t.includes(letter)

export function evaluateCommit (g, ctx) {
  const noVerify = g.args.some(t => t === '--no-verify' || shortCluster(t, 'n'))
  if (noVerify) return { decision: 'deny', reason: 'git commit --no-verify skips the hooks that guard this repo. Run the commit without it.' }
  const b = ctx.branchOf(g.dir)
  const where = b && isProtectedBranch(b, ctx.protectedNames) ? ` You are on protected branch "${b}".` : ''
  return { decision: 'ask', reason: `git commit needs your explicit approval.${where}` }
}

export function evaluatePush (g, ctx) {
  const names = ctx.protectedNames
  const flags = []
  const pos = []
  for (let i = 0; i < g.args.length; i++) {
    const t = g.args[i]
    if (t.startsWith('-') && t.length > 1) {
      flags.push(t)
      if (PUSH_VALUE_FLAGS.has(t)) i++
    } else pos.push(t)
  }
  const has = f => flags.includes(f)
  if (flags.some(t => /^--force(-with-lease|-if-includes)?(=.*)?$/.test(t) || shortCluster(t, 'f') && !t.startsWith('--'))) {
    return { decision: 'deny', reason: 'Force-pushing is never allowed from here. Push normally, or ask the user to do it.' }
  }
  if (has('--no-verify')) return { decision: 'deny', reason: 'git push --no-verify skips the pre-push hooks. Run the push without it.' }
  if (has('--mirror')) return { decision: 'deny', reason: 'git push --mirror overwrites every remote ref, including protected branches.' }
  if (has('--all')) return { decision: 'deny', reason: 'git push --all pushes every local branch, including protected ones. Name the branch.' }

  const refspecs = pos.slice(1) // pos[0] is the remote
  const cur = ctx.branchOf(g.dir)
  const dsts = []
  for (const raw of refspecs) {
    if (raw.startsWith('+')) return { decision: 'deny', reason: `Refspec "${raw}" force-pushes (leading +). Not allowed.` }
    const spec = raw
    let dst = spec.includes(':') ? spec.split(':').slice(1).join(':') : spec
    dst = dst.replace(/^refs\/heads\//, '')
    if (dst === 'HEAD' || dst === '') dst = cur || ''
    if (spec.startsWith('tag ') || /^refs\/tags\//.test(spec)) continue
    dsts.push(dst)
  }
  const hit = dsts.find(d => isProtectedBranch(d, names))
  if (hit) return { decision: 'deny', reason: `Pushing to protected branch "${hit}" is not allowed. Push a feature branch and open a PR.` }
  if (refspecs.length === 0 && !has('--tags')) {
    if (cur && isProtectedBranch(cur, names)) {
      return { decision: 'deny', reason: `The current branch "${cur}" is protected, so a bare git push would land on it. Switch to a feature branch.` }
    }
  }
  if (has('--delete') || has('-d')) {
    const target = pos.slice(1).find(d => isProtectedBranch(d, names))
    if (target) return { decision: 'deny', reason: `Deleting protected branch "${target}" is not allowed.` }
  }
  return { decision: 'ask', reason: 'git push needs your explicit approval.' }
}

const TOOLING_PUSH = /commit-composer\.pushBranch/
const TOOLING_COMMIT = /commit-composer\.runCommit/

/** @returns {{decision:string, reason:string}|null} */
export function evaluateCommand (command, ctx) {
  const findings = []
  for (const { seg, toks } of simpleCommands(command)) {
    const g = parseGit(toks)
    if (g) {
      if (g.sub === 'commit') findings.push(evaluateCommit(g, ctx))
      else if (g.sub === 'push') findings.push(evaluatePush(g, ctx))
      continue
    }
    if (/\bnode\b/.test(seg) || /cli\.mjs/.test(seg)) {
      if (TOOLING_PUSH.test(seg)) findings.push({ decision: 'ask', reason: 'tooling CLI push (commit-composer.pushBranch) needs your explicit approval.' })
      else if (TOOLING_COMMIT.test(seg)) findings.push({ decision: 'ask', reason: 'tooling CLI commit (commit-composer.runCommit) needs your explicit approval.' })
    }
  }
  return strictest(findings)
}

export function evaluate (input, ctx) {
  if (!input || !/^(Bash|PowerShell)$/.test(input.tool_name || '')) return null
  const command = input.tool_input && input.tool_input.command
  if (!command || !/\bgit\b|cli\.mjs/.test(command)) return null
  const cfg = ctx && ctx.protectedNames ? ctx : { protectedNames: loadConfig().protectedBranches }
  const c = {
    protectedNames: cfg.protectedNames,
    branchOf: (cfg.branchOf || (d => currentBranch(d ? path.resolve(input.cwd || process.cwd(), d) : (input.cwd || process.cwd()))))
  }
  const f = evaluateCommand(command, c)
  return f ? preDecision(f.decision, f.reason) : null
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
