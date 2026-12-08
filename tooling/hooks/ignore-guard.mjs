#!/usr/bin/env node
// ignore-guard.mjs — PreToolUse on Read/Edit/Write/MultiEdit/NotebookEdit/Grep/Glob/Bash. Hook #4.
// Enforces the global ignore list from ~/.claude/CLAUDE.md plus the project's `.claudeignore`
// for every file tool AND for shell commands (shell tools never saw the list before).
// Decision is ASK, not deny: the global rule says "if accessing an ignored path is ever genuinely
// necessary, stop and ask first", and a hard deny would also lock the user out of editing their
// own settings. The older verify-command.sh hook still hard-blocks raw credential paths first.
import path from 'node:path'
import fs from 'node:fs'
import { isMain, runHook, preDecision, norm, simpleCommands, targetPath } from './lib.mjs'

// [label, regex tested against the lower-cased, slash-normalised path]
export const GLOBAL_PATTERNS = [
  ['.aws/', /(^|\/)\.aws(\/|$)/],
  ['.azure/', /(^|\/)\.azure(\/|$)/],
  ['.kube/', /(^|\/)\.kube(\/|$)/],
  ['kubeconfig*', /(^|\/)kubeconfig[^/]*$/],
  ['*.pem', /\.pem$/],
  ['*.key', /\.key$/],
  ['*.pub', /\.pub$/],
  ['*.pfx', /\.pfx$/],
  ['.env', /(^|\/)\.env(\.[^/]*)?$/],
  ['*.local', /\.local$/],
  ['secrets/', /(^|\/)secrets(\/|$)/],
  ['credentials*', /(^|\/)credentials[^/]*$/],
  // appsettings.* — config files only; a source file such as AppSettings.cs is not a secret store
  ['appsettings.*', /(^|\/)appsettings(\.[^./]+)*\.(json|ya?ml|xml|config)$/],
  ['application-*.yml', /(^|\/)application-[^/]*\.(ya?ml|properties)$/],
  ['config.json', /(^|\/)config\.json$/],
  ['web.config', /(^|\/)web\.config$/],
  ['.claude/settings.json', /(^|\/)\.claude\/settings\.json$/],
  ['.claude/hooks/', /(^|\/)\.claude\/hooks(\/|$)/]
]

// Secret stores that are not on the global list but are just as sensitive. Matched by NAME ONLY:
// the guard never opens a file, it only asks before a tool call touches one. Kept separate so the
// global list above stays an exact mirror of ~/.claude/CLAUDE.md.
export const SECRET_PATTERNS = [
  ['ssh private key', /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.[^/]*)?$/],
  ['.ssh/', /(^|\/)\.ssh(\/|$)/],
  ['*.p12 / *.jks / *.keystore / *.ppk', /\.(p12|jks|keystore|ppk)$/],
  ['*.kdbx', /\.kdbx$/],
  ['.npmrc / .netrc / .pgpass / .htpasswd', /(^|\/)\.(npmrc|netrc|pgpass|htpasswd)$/],
  ['.git-credentials', /(^|\/)\.git-credentials$/],
  ['.docker/config.json', /(^|\/)\.docker\/config\.json$/],
  ['.vault-token', /(^|\/)\.vault-token$/],
  ['*.tfvars / *.tfstate', /\.(tfvars|tfstate)(\.backup)?$/],
  ['secrets.* / secret.*', /(^|\/)secrets?\.(json|ya?ml|toml|xml|txt|properties|ini)$/],
  ['*.secret / *.secrets', /\.secrets?$/],
  ['local.settings.json', /(^|\/)local\.settings\.json$/],
  ['service-account*.json', /(^|\/)service[-_]?account[^/]*\.json$/],
  ['*_credentials.json / *-credentials.json', /[-_]credentials\.json$/]
]

/** Turns one .claudeignore line into a regex, or null for blanks and comments. */
export function ignoreLineToRegex (line) {
  let l = line.trim()
  if (!l || l.startsWith('#') || l.startsWith('!')) return null
  const dirOnly = l.endsWith('/')
  l = l.replace(/^\//, '').replace(/\/$/, '')
  const esc = l.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/]')
  return new RegExp(`(^|/)${esc}${dirOnly ? '(/|$)' : '(/.*)?$'}`, 'i')
}

export function loadProjectPatterns (cwd) {
  try {
    const text = fs.readFileSync(path.join(cwd, '.claudeignore'), 'utf8')
    return text.split(/\r?\n/).map(ignoreLineToRegex).filter(Boolean)
  } catch { return [] }
}

export function matchIgnored (p, projectRegexes = []) {
  const n = norm(p).toLowerCase()
  if (!n) return null
  for (const [label, re] of GLOBAL_PATTERNS) if (re.test(n)) return label
  for (const [label, re] of SECRET_PATTERNS) if (re.test(n)) return label
  for (const re of projectRegexes) if (re.test(n)) return '.claudeignore'
  return null
}

const looksLikePath = t => /[/\\.]/.test(t) && !/^-/.test(t) && !/^https?:/.test(t)

export function evaluate (input, projectRegexes) {
  if (!input) return null
  const tool = input.tool_name || ''
  const ti = input.tool_input || {}
  const cwd = input.cwd || process.cwd()
  const regs = projectRegexes || loadProjectPatterns(cwd)
  const candidates = []
  if (/^(Read|Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) candidates.push(targetPath(input))
  else if (tool === 'Grep') { candidates.push(ti.path); candidates.push(ti.glob) }
  else if (tool === 'Glob') { candidates.push(ti.path); candidates.push(ti.pattern) }
  else if (/^(Bash|PowerShell)$/.test(tool) && ti.command) {
    for (const { toks } of simpleCommands(ti.command)) for (const t of toks) if (looksLikePath(t)) candidates.push(t)
  } else return null
  for (const c of candidates.filter(Boolean)) {
    const label = matchIgnored(c, regs)
    if (label) {
      return preDecision('ask', `"${c}" matches the ignore list (${label}). The global rule is to stop and ask before touching it.`)
    }
  }
  return null
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
