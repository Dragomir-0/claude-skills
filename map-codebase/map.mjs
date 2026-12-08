#!/usr/bin/env node
// map.mjs — deterministic repository scanning for the map-codebase skill.
// Does every part of mapping that can be answered without a model, at zero token cost.
// No dependencies: node: builtins only. Runs on Node 16+.

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { planClaudeMd, applyClaudeMd, claudeMdHealth, CLAUDE_MD_LIMIT } from './claudemd.mjs'

// Directories that are build output, dependency caches, or tool state. Anything gitignored is
// already excluded by listFiles(); this list is the fallback for trees git cannot answer for,
// and a second belt for repos that never ignored their own build output.
export const PRUNE = new Set([
  'node_modules', '.git', 'bin', 'obj', 'dist', 'build', '.vs', 'packages', 'coverage',
  // Added after a real scan walked 12 gitignored files out of 14: language and framework
  // caches no repo wants mapped, which discoverEdges would otherwise read in full.
  '.venv', 'venv', '.tox', '__pycache__', '.pytest_cache', '.mypy_cache',
  'vendor', 'target', '.next', '.nuxt', '.svelte-kit', 'out', '.output',
  '.gradle', '.idea', '.dart_tool', '.terraform', '.angular', '.parcel-cache',
  'Pods', 'DerivedData', '.cache', '.turbo', 'TestResults'
])

/** Absolute path of the nearest ancestor containing .git, or null. */
export function findRepoRoot (startDir) {
  let dir = path.resolve(startDir)
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** Repo-relative, POSIX-separated paths of every file under root, minus the prune list. */
export function walk (root) {
  const out = []
  const rec = (abs, rel) => {
    let entries
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (PRUNE.has(e.name)) continue
        rec(path.join(abs, e.name), rel ? `${rel}/${e.name}` : e.name)
      } else if (e.isFile()) {
        out.push(rel ? `${rel}/${e.name}` : e.name)
      }
    }
  }
  rec(path.resolve(root), '')
  return out.sort()
}

/**
 * A directory's canonical absolute path.
 *
 * On Windows a path may arrive in 8.3 short form (C:\Users\JASON_~1\...) while git and realpath
 * return the long form. Comparing or subtracting the two forms without canonicalising produces
 * "different directory" for the same directory, and a path.relative() full of `../..`.
 */
function realDir (p) {
  try { return fs.realpathSync.native(p) } catch { return path.resolve(p) }
}

function sameDir (a, b) {
  const x = realDir(a)
  const y = realDir(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

function git (root, args, maxBuffer = 64 * 1024 * 1024) {
  try {
    return execFileSync('git', args, {
      cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer
    }).toString()
  } catch { return null }
}

/**
 * Tracked and untracked-but-not-ignored files, repo-relative and POSIX-separated.
 *
 * git is the authority on what belongs to a repo. A hardcoded prune list cannot know that this
 * particular repo keeps its dependencies in vendor/, its build in target/, or its virtualenv in
 * .venv/ — and walking those inflates fileCount, invents stacks (a vendored Go module adds "go"),
 * and makes discoverEdges read tens of thousands of files it should never open.
 *
 * Falls back to walk() when git cannot answer: a fixture with a fake .git, an empty repo, or git
 * missing from PATH.
 */
export function listFiles (root) {
  const top = git(root, ['rev-parse', '--show-toplevel'], 1 << 20)
  // Refuse a parent repo's answer: if root is not itself the repo root, git would list files
  // belonging to an enclosing repository.
  if (top && sameDir(top.trim(), root)) {
    const out = git(root, ['ls-files', '-co', '--exclude-standard', '--full-name', '-z'])
    if (out !== null) {
      const files = out.split('\0').filter(Boolean).map(f => f.replace(/\\/g, '/'))
        .filter(f => !f.split('/').some(seg => PRUNE.has(seg)))
        .sort()
      if (files.length) return files
    }
  }
  return walk(root)
}

const base = f => path.posix.basename(f)

const STACK_MARKERS = [
  ['dotnet', f => f.endsWith('.csproj') || f.endsWith('.sln') || f.endsWith('.fsproj')],
  ['flutter', f => base(f) === 'pubspec.yaml'],
  ['node', f => base(f) === 'package.json'],
  ['deno', f => ['deno.json', 'deno.jsonc'].includes(base(f))],
  ['python', f => ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.py',
                   'setup.cfg', 'Pipfile'].includes(base(f))],
  ['go', f => base(f) === 'go.mod'],
  ['rust', f => base(f) === 'Cargo.toml'],
  ['ruby', f => ['Gemfile', 'Rakefile'].includes(base(f)) || f.endsWith('.gemspec')],
  ['php', f => base(f) === 'composer.json'],
  ['cpp', f => ['CMakeLists.txt', 'meson.build'].includes(base(f)) || f.endsWith('.vcxproj')],
  ['swift', f => base(f) === 'Package.swift' || f.includes('.xcodeproj/')],
  ['elixir', f => base(f) === 'mix.exs'],
  // Android and JVM share Gradle. The manifest is what makes it Android; resolved below.
  ['android', f => base(f) === 'AndroidManifest.xml'],
  ['jvm', f => ['pom.xml', 'build.sbt', 'build.gradle', 'build.gradle.kts',
                'settings.gradle', 'settings.gradle.kts'].includes(base(f))]
]

// Infrastructure is reported separately from application stacks. Folding "docker" into stacks
// would make a .NET service claim two stacks and confuse downstream build-command inference;
// omitting it entirely made a pure-Terraform repo look unrecognised.
const INFRA_MARKERS = [
  ['docker', f => base(f) === 'Dockerfile' || /^Dockerfile\./.test(base(f)) ||
                  /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(base(f))],
  ['terraform', f => f.endsWith('.tf') || f.endsWith('.tfvars')],
  ['bicep', f => f.endsWith('.bicep')],
  ['kubernetes', f => base(f) === 'Chart.yaml' || /(^|\/)(k8s|kubernetes|helm|charts)\//i.test(f)]
]

export const UNKNOWN_STACK_HINT =
  'Unrecognised stack: no known build manifest was found. Say so in the map rather than ' +
  'guessing — name the file extensions actually present, and ask the user for the build and ' +
  'test commands instead of inferring them.'

const ENTRY_NAMES = new Set([
  'Program.cs', 'Startup.cs', 'Program.fs', 'main.dart', 'main.rs', 'manage.py', 'wsgi.py',
  'asgi.py', '__main__.py', 'config.ru', 'artisan', 'main.swift', 'main.cpp', 'main.go'
])
const ENTRY_STEMS = new Set(['index', 'server', 'main', 'app'])
// .tsx/.jsx were missing, so every React and modern-Angular frontend reported no entry point at
// all — in a skill whose workspace story is frontend-to-backend.
const ENTRY_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.php', '.rb', '.rs'
])
// Frameworks that name their entry class rather than their file.
const ENTRY_PATTERNS = [/Application\.(java|kt|scala)$/, /(^|\/)Main\.(java|kt|scala)$/]

/** Sorted unique stack names present in the file list. */
export function detectStacks (files) {
  const hit = new Set()
  for (const f of files) {
    for (const [name, match] of STACK_MARKERS) if (match(f)) hit.add(name)
  }
  // Gradle is used by both Android and plain JVM projects. An AndroidManifest.xml is what
  // distinguishes them; without it, a Gradle build is a JVM build. Reporting a Spring Boot
  // service as "android" is worse than reporting nothing.
  if (hit.has('android')) hit.delete('jvm')
  return [...hit].sort()
}

/** Sorted unique infrastructure technologies present in the file list. */
export function detectInfra (files) {
  const hit = new Set()
  for (const f of files) {
    for (const [name, match] of INFRA_MARKERS) if (match(f)) hit.add(name)
  }
  return [...hit].sort()
}

/**
 * Files that look like application entry points, shallowest first.
 *
 * When `root` is supplied, package.json's declared `main` (and `scripts.start` target) wins over
 * filename guessing — Node services routinely name their entry `app.js`, which no heuristic
 * would rank above any other file.
 *
 * Depth ordering matters because callers cap the list: src/main.tsx is a likelier entry than
 * src/features/orders/components/index.ts, and alphabetical order cannot tell them apart.
 */
export function findEntryPoints (files, root) {
  const out = new Set()

  if (root) {
    const present = new Set(files)
    for (const f of files) {
      if (path.posix.basename(f) !== 'package.json') continue
      let pkg
      try { pkg = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')) } catch { continue }
      const dir = path.posix.dirname(f)
      const declared = [pkg.main, extractStartTarget(pkg.scripts?.start)]
      for (const d of declared) {
        if (!d) continue
        const rel = (dir === '.' ? d : `${dir}/${d}`).replace(/^\.\//, '')
        if (present.has(rel)) out.add(rel)
      }
    }
  }

  for (const f of files) {
    const name = path.posix.basename(f)
    if (ENTRY_NAMES.has(name)) { out.add(f); continue }
    if (ENTRY_PATTERNS.some(re => re.test(f))) { out.add(f); continue }
    const ext = path.posix.extname(name)
    // Case-insensitive stem: App.tsx, Index.js and Main.ts are entry points too.
    if (ENTRY_EXTS.has(ext) && ENTRY_STEMS.has(name.slice(0, -ext.length).toLowerCase())) out.add(f)
  }

  return [...out].sort((a, b) =>
    a.split('/').length - b.split('/').length || a.localeCompare(b))
}

/** Pull a script path out of an npm start command, e.g. "node app.js --port 3000" -> "app.js". */
function extractStartTarget (start) {
  if (typeof start !== 'string') return null
  const m = start.match(/(?:^|\s)([\w./-]+\.(?:js|mjs|cjs|ts))(?:\s|$)/)
  return m ? m[1] : null
}

// Docs a repo writes about itself. The first group is addressed to coding agents and is
// authoritative where it disagrees with anything inferred from file structure.
const AGENT_DOCS = ['claude.md', 'agents.md', 'gemini.md', 'onboarding.md']
const HUMAN_DOCS = ['readme.md', 'architecture.md', 'contributing.md', 'development.md', 'setup.md']
const MAX_DOC_DEPTH = 3

/**
 * Project documentation, agent-directed files first.
 *
 * A repo that documents itself is the authority on its own architecture — reading these before
 * inferring anything from directory names avoids confidently-wrong maps.
 */
export function findProjectDocs (files) {
  const rank = f => {
    const b = path.posix.basename(f).toLowerCase()
    const depth = f.split('/').length
    if (depth > MAX_DOC_DEPTH) return null
    if (AGENT_DOCS.includes(b)) return 0
    if (HUMAN_DOCS.includes(b)) return 1
    if (/^docs?\//i.test(f) && b.endsWith('.md')) return 2
    return null
  }
  return files
    .map(f => ({ f, r: rank(f) }))
    .filter(x => x.r !== null)
    .sort((a, b) => a.r - b.r || a.f.split('/').length - b.f.split('/').length ||
                    a.f.localeCompare(b.f))
    .map(x => x.f)
}

/** Split the file list into test files and CI/pipeline definitions. */
export function findTestAndCi (files) {
  const tests = files.filter(f =>
    /(^|\/)(tests?|spec)\//i.test(f) || /\.(tests?|spec)\.[a-z]+$/i.test(f) ||
    /(Tests?|Spec)\.csproj$/.test(f) || /_test\.(dart|go|py|exs?)$/.test(f) ||
    // xUnit and JUnit name the class, not the directory: OrderServiceTests.cs, FooTest.java.
    /(^|\/)[A-Z][\w]*Tests?\.(cs|java|kt|scala|fs)$/.test(f) ||
    // pytest's other convention, and RSpec.
    /(^|\/)test_[^/]+\.py$/.test(f) || /_spec\.rb$/.test(f)
  ).sort()
  const ci = files.filter(f =>
    /(^|\/)azure-pipelines[^/]*\.ya?ml$/i.test(f) ||
    /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f) ||
    /(^|\/)\.gitlab-ci\.ya?ml$/i.test(f) ||
    /(^|\/)Jenkinsfile[^/]*$/.test(f) ||
    /(^|\/)\.circleci\/config\.ya?ml$/i.test(f) ||
    /(^|\/)bitbucket-pipelines\.ya?ml$/i.test(f) ||
    /(^|\/)\.(travis|drone|appveyor)\.ya?ml$/i.test(f) ||
    /(^|\/)appveyor\.ya?ml$/i.test(f)
  ).sort()
  return { tests, ci }
}

/**
 * Directory shape: the top levels of the tree with file counts and dominant extensions.
 *
 * Without this the model has no structural data at all — it is told not to re-walk the tree, then
 * asked to carve the repo into domains. This is the deterministic half of that judgement.
 */
export function buildTree (files, { depth = 2, limit = 40 } = {}) {
  const dirs = new Map()
  for (const f of files) {
    const parts = f.split('/')
    const key = parts.length === 1
      ? '.'
      : parts.slice(0, Math.min(depth, parts.length - 1)).join('/')
    if (!dirs.has(key)) dirs.set(key, { dir: key, files: 0, ext: new Map() })
    const e = dirs.get(key)
    e.files++
    const x = path.posix.extname(f).toLowerCase() || '(none)'
    e.ext.set(x, (e.ext.get(x) ?? 0) + 1)
  }
  const all = [...dirs.values()]
    .sort((a, b) => b.files - a.files || a.dir.localeCompare(b.dir))
    .map(e => ({
      dir: e.dir,
      files: e.files,
      exts: [...e.ext.entries()]
        .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => k + ' ' + v)
    }))
  return limit && all.length > limit
    ? { dirs: all.slice(0, limit), omitted: all.length - limit }
    : { dirs: all, omitted: 0 }
}

// ------------------------------------------------------------------- citations

// A scheme prefix ("https:") or a Windows drive letter ("C:") means the token is not a
// repo-relative path. Left unfiltered, a URL in a map resolved to nothing and reported permanent
// drift — which gates cleanup-crew's commits until someone finds it by hand.
const NOT_A_REPO_PATH = /^[A-Za-z][A-Za-z0-9+.-]*:/

/**
 * Repo-relative paths cited in backticks in a map file.
 *
 * A token counts only if it contains a slash, has a file extension, is glob-free, and is neither
 * a URL nor an absolute path — which excludes prose, globs, and bare command names, keeping
 * --verify free of false positives. cleanup-crew gates on this exit code, so precision beats
 * recall here.
 *
 * Tokens containing spaces are returned only under `withSpaces`: a real path may contain a space
 * (src/My Project/Program.cs), but so does every shell command, and no rule separates them
 * reliably. verifyMaps reports those separately and never fails the build on one.
 */
export function citedPaths (mapText, { withSpaces = false } = {}) {
  const out = new Set()
  for (const m of mapText.matchAll(/`([^`\n]+)`/g)) {
    const t = m[1].trim()
    if (!t.includes('/')) continue
    // Globs and placeholders describe a shape, not a file: src/**/*.cs, services/<area>.ts,
    // api/{id}/thing.ts. None of them can be resolved, so none of them are citations.
    if (/[*<>{}]/.test(t)) continue
    if (t.includes(' ') !== withSpaces) continue
    // Shell metacharacters and flag arguments mean this is a command, not a path.
    if (/[|;&$"']/.test(t) || /(^|\s)-{1,2}\w/.test(t)) continue
    // Parent-relative paths cannot be resolved against a repo root — a map that needs to point
    // outside its own repo should name the other repo explicitly instead.
    if (t.startsWith('../') || t.includes('/../')) continue
    if (t.startsWith('/') || NOT_A_REPO_PATH.test(t)) continue
    if (!/\.[A-Za-z0-9]+$/.test(t)) continue
    out.add(t.replace(/^\.\//, ''))
  }
  return [...out].sort()
}

// ---------------------------------------------------------- read-only guardrail

const SHELL_LANGS = new Set([
  'sh', 'bash', 'zsh', 'shell', 'console', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch',
  'dos', 'terminal'
])

const SECRET_PATTERNS = [
  [/\b(?:sk|rk)-[A-Za-z0-9]{16,}\b/, 'api key'],
  [/\bghp_[A-Za-z0-9]{20,}\b/, 'github token'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, 'slack token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'aws access key id'],
  [/\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/, 'jwt'],
  [/(?:Server|Data Source|Host)\s*=[^\n]{0,120}?(?:Password|Pwd)\s*=/i, 'connection string'],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s`/@:]+:[^\s`/@]+@/i, 'secret embedded in a url']
]

// The one region of a map allowed to carry commands. See the read-only guardrail in
// pipeline-contract.md: build and test commands are recorded as DATA for downstream stages
// (/test-feature needs the command, and guessing it is worse than recording it), never as an
// instruction the reading run should execute.
const COMMANDS_SECTION = /^##+\s*Build (?:&|and) test commands\s*$/i

/**
 * Read-only guardrail violations in a map: shell blocks and secret-shaped strings.
 *
 * Returns [{ line, kind, detail }]. Purely deterministic. The model was the only enforcement
 * before this, and a model cannot enforce a rule against a map it has not read.
 */
export function lintMapText (text) {
  const hits = []
  const lines = text.split('\n')
  let fence = null
  let exempt = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fenceMatch = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)/)
    if (fenceMatch) {
      if (fence === null) {
        fence = fenceMatch[1][0]
        const lang = fenceMatch[2].toLowerCase()
        if (!exempt && SHELL_LANGS.has(lang)) {
          hits.push({ line: i + 1, kind: 'command', detail: lang + ' code block' })
        }
      } else if (line.trim().startsWith(fence)) {
        fence = null
      }
      continue
    }
    if (fence === null && /^##+\s/.test(line)) exempt = COMMANDS_SECTION.test(line)
    if (exempt) continue
    for (const [re, kind] of SECRET_PATTERNS) {
      if (re.test(line)) { hits.push({ line: i + 1, kind: 'secret', detail: kind }); break }
    }
  }
  return hits
}

// -------------------------------------------------------------------- map state

/** The `Generated:` header of a map — its date and, when present, the commit it described. */
export function mapHeader (text) {
  const head = text.split('\n').slice(0, 30).join('\n')
  const m = head.match(
    /^[\s>*-]*(?:\*\*)?Generated:?(?:\*\*)?[:\s]*(\d{4}-\d{2}-\d{2}(?:[T ][\d:.Z+-]+)?)\s*(?:\(([0-9a-fA-F]{7,40})\))?/im
  )
  if (!m) return { generated: null, sha: null }
  return { generated: m[1], sha: m[2] ? m[2].toLowerCase() : null }
}

function ageInDays (iso, now) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  return Math.floor((now - t) / 86400000)
}

// Sections that cite files in OTHER domains: the seam files a domain calls into, the domains a
// feature path crosses, the hotspots every domain shares. Citing a file there is a reference, not
// a claim of ownership — counting it would let a domain's Interactions list steal another
// domain's changes on --update and pull its files into the wrong cluster in `links`.
const CROSS_DOMAIN_SECTIONS =
  /^##+\s*(?:Interactions|Interaction matrix|Shared hotspots|Feature paths)\b.*$/i

/** Map text with its cross-domain sections removed: what the map OWNS rather than references. */
export function ownedText (text) {
  const out = []
  let skip = false
  let fence = false
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    if (!fence && /^##+\s/.test(line)) skip = CROSS_DOMAIN_SECTIONS.test(line)
    if (!skip) out.push(line)
  }
  return out.join('\n')
}

// Maps that describe the whole repo rather than one domain. They cite everything, so they own
// nothing that a domain map also claims, and they are never a cluster in `links`.
const ROOT_MAPS = new Set(['index.md', 'architecture_map.md', 'workspace_map.md'])
export const isDomainMap = map => !ROOT_MAPS.has(path.posix.basename(map).toLowerCase())

/** Every map file under .claude/maps, with its citations, ownership prefixes and header. */
export function mapOwnership (root) {
  const mapsDir = path.join(root, '.claude', 'maps')
  if (!fs.existsSync(mapsDir)) return []
  return walk(mapsDir).filter(f => f.endsWith('.md') && !f.includes('/')).map(rel => {
    let text = ''
    try { text = fs.readFileSync(path.join(mapsDir, rel), 'utf8') } catch { /* unreadable */ }
    const cited = citedPaths(text)
    const owned = citedPaths(ownedText(text))
    // A map citing src/Orders/Foo.cs owns src/Orders/ — otherwise a NEW file in an already-mapped
    // domain belongs to no map, and --update silently skips the domain it changed.
    const prefixes = [...new Set(owned.map(c => {
      const d = path.posix.dirname(c)
      return d === '.' ? '' : d + '/'
    }))].filter(Boolean).sort((a, b) => b.length - a.length)
    return {
      map: '.claude/maps/' + rel.replace(/\\/g, '/'),
      cited,
      owned,
      prefixes,
      text,
      ...mapHeader(text)
    }
  })
}

/**
 * Assign changed files to the map that owns them: exact citation first, then longest prefix.
 * Domain maps are asked before root maps (index, ARCHITECTURE_MAP), which cite files from every
 * domain and would otherwise claim them by sorting first.
 */
export function assignChanges (owners, changed) {
  const byMap = new Map(owners.map(o => [o.map, []]))
  const unowned = []
  const ordered = [...owners.filter(o => isDomainMap(o.map)), ...owners.filter(o => !isDomainMap(o.map))]
  for (const f of changed) {
    let hit = ordered.find(o => (o.owned ?? o.cited).includes(f))
    if (!hit) {
      let best = null
      for (const o of ordered) {
        for (const p of o.prefixes) {
          if (f.startsWith(p) && (!best || p.length > best.len)) best = { o, len: p.length }
        }
      }
      hit = best?.o
    }
    if (hit) byMap.get(hit.map).push(f)
    else unowned.push(f)
  }
  return { byMap, unowned }
}

/**
 * Resolve every path cited by every map; any that no longer resolves is drift.
 *
 * Three failure modes this catches that a plain existsSync did not:
 *  - case drift — src/program.cs for src/Program.cs passes existsSync on Windows and macOS, then
 *    breaks every Linux consumer of the map;
 *  - a map with no citations at all, which passed trivially while documenting nothing;
 *  - commands and secrets in a map, which the guardrail forbade and nothing detected.
 */
export function verifyMaps (root, { maxAgeDays = 14, now = Date.now() } = {}) {
  const drift = []
  const unverified = []
  const guardrail = []
  const maps = []
  const mapsDir = path.join(root, '.claude', 'maps')
  if (!fs.existsSync(mapsDir)) {
    return { ok: true, drift, unverified, guardrail, maps, emptyMaps: [], staleMaps: [] }
  }

  // Canonicalised, so path.relative() below subtracts like-for-like on Windows short paths.
  const realRoot = realDir(root)
  // Indexed by lowercase name, and used ONLY to give a wrong-case citation a better message on a
  // case-sensitive filesystem. It is never used to decide that a path exists: git ls-files reads
  // the index, so a file deleted from the working tree is still listed, and trusting it would let
  // the commonest drift of all — someone deleted the file — pass as clean.
  // Built lazily: a clean run never needs it, and listFiles() is a full git ls-files.
  let byLower = null
  const lowerIndex = () => {
    if (!byLower) {
      byLower = new Map()
      for (const f of listFiles(root)) byLower.set(f.toLowerCase(), f)
    }
    return byLower
  }

  const resolve = cited => {
    const abs = path.join(root, cited)
    if (!fs.existsSync(abs)) {
      const match = lowerIndex().get(cited.toLowerCase())
      if (match && match !== cited) return { ok: false, reason: 'case mismatch', actual: match }
      return { ok: false, reason: 'missing' }
    }
    // On a case-insensitive filesystem existsSync says yes to the wrong case, so ask the OS what
    // the file is really called. Only a pure case difference is drift — a symlink resolving
    // elsewhere is not.
    let real = null
    try { real = fs.realpathSync.native(abs) } catch { /* fall through */ }
    if (real) {
      const rel = path.relative(realRoot, real).split(path.sep).join('/')
      if (rel && rel !== cited && rel.toLowerCase() === cited.toLowerCase()) {
        return { ok: false, reason: 'case mismatch', actual: rel }
      }
    }
    return { ok: true }
  }

  const owners = mapOwnership(root)
  for (const o of owners) {
    let missing = 0
    for (const cited of o.cited) {
      const r = resolve(cited)
      if (!r.ok) {
        const entry = { map: o.map, missing: cited, reason: r.reason }
        if (r.actual) entry.actual = r.actual
        drift.push(entry)
        missing++
      }
    }
    for (const spaced of citedPaths(o.text, { withSpaces: true })) {
      if (!resolve(spaced).ok) {
        unverified.push({ map: o.map, path: spaced })
      }
    }
    for (const hit of lintMapText(o.text)) guardrail.push({ map: o.map, ...hit })
    const age = o.generated ? ageInDays(o.generated, now) : null
    maps.push({
      map: o.map,
      cited: o.cited.length,
      missing,
      generated: o.generated,
      sha: o.sha,
      ageDays: age,
      stale: age === null || age > maxAgeDays
    })
  }

  return {
    ok: drift.length === 0 && guardrail.length === 0,
    drift,
    unverified,
    ...(unverified.length && { unverifiedNote: 'paths contain a space; not treated as drift' }),
    guardrail,
    maps,
    emptyMaps: maps.filter(m => m.cited === 0 && !m.map.endsWith('/index.md')).map(m => m.map),
    staleMaps: maps.filter(m => m.stale).map(m => m.map),
    // Warn-only: reported, never folded into `ok`.
    ...interactionsCheck(root, owners),
    ...claudeMdHealth(root, listFiles(root), { domainMaps: owners.filter(o => isDomainMap(o.map)).length })
  }
}

/**
 * Files changed vs a baseline: unstaged, staged, and untracked-but-not-ignored.
 *
 * `since` is the commit a map was generated against. Without it the comparison is against HEAD,
 * which meant /map-codebase --update did nothing at all once the work was committed — the single
 * commonest moment to refresh a map.
 *
 * Returns [] when git is unavailable or the directory is not a repo.
 */
export function changedFiles (root, since) {
  const run = args => {
    const out = git(root, args)
    return out === null ? null : out.split('\n').map(s => s.trim()).filter(Boolean)
  }
  const usable = Boolean(since) && git(root, ['cat-file', '-e', since + '^{commit}'], 65536) !== null
  const parts = usable
    ? [run(['diff', '--name-only', since]), run(['ls-files', '--others', '--exclude-standard'])]
    : [
        run(['diff', '--name-only', 'HEAD']),
        run(['diff', '--name-only', '--staged']),
        run(['ls-files', '--others', '--exclude-standard'])
      ]
  if (parts.every(p => p === null)) return []
  return [...new Set(parts.filter(Boolean).flat())].sort()
}

// --------------------------------------------------------------------- ignores

export const GITIGNORE_ENTRIES = ['.claude/maps/', '.claude/plans/', '.claude/reports/']

/** Which pipeline artifact directories the repo's .gitignore does not yet cover. */
export function gitignoreStatus (root) {
  const p = path.join(root, '.gitignore')
  const exists = fs.existsSync(p)
  let lines = []
  if (exists) {
    lines = fs.readFileSync(p, 'utf8').split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .map(l => l.replace(/^\//, '').replace(/\/+$/, ''))
  }
  const covers = e => {
    const t = e.replace(/\/+$/, '')
    return lines.some(l => l === t || l === '.claude' || l === t + '/**' || l === t + '/*')
  }
  return { path: '.gitignore', exists, missing: GITIGNORE_ENTRIES.filter(e => !covers(e)) }
}

/**
 * Append the missing artifact directories, creating .gitignore if absent.
 *
 * Appends only — never rewrites, never reorders, and preserves the file's existing line endings.
 * This is the one mutation the skill performs, so it stays narrow and auditable.
 */
export function ensureGitignore (root) {
  const st = gitignoreStatus(root)
  if (st.missing.length === 0) return { ...st, written: false }
  const p = path.join(root, '.gitignore')
  const prev = st.exists ? fs.readFileSync(p, 'utf8') : ''
  const eol = /\r\n/.test(prev) ? '\r\n' : '\n'
  const lead = prev === '' ? '' : (prev.endsWith('\n') ? eol : eol + eol)
  fs.appendFileSync(
    p,
    lead + '# Claude Code pipeline artifacts' + eol + st.missing.map(e => e + eol).join('')
  )
  return { ...st, written: true }
}

// ------------------------------------------------------------------- workspace

export const WORKSPACE_CONFIG = '.claude-workspace.json'

/** Names of immediate subdirectories that are git repos, sorted. */
export function childRepos (dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  return entries
    .filter(e => e.isDirectory() && !PRUNE.has(e.name))
    .filter(e => fs.existsSync(path.join(dir, e.name, '.git')))
    .map(e => e.name)
    .sort()
}

function readWorkspaceConfig (dir) {
  const p = path.join(dir, WORKSPACE_CONFIG)
  if (!fs.existsSync(p)) return null
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

/**
 * True when dir holds at least one subdirectory that is itself a container of 2+ repos.
 * Such a directory is a *collection* of workspaces, not a workspace: e.g. a Projects folder
 * holding several products plus a couple of loose clones. Pairing those loose clones as one
 * system would be wrong.
 */
function holdsSubWorkspaces (dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return false }
  return entries.some(e =>
    e.isDirectory() && !PRUNE.has(e.name) &&
    !fs.existsSync(path.join(dir, e.name, '.git')) &&
    childRepos(path.join(dir, e.name)).length >= 2)
}

function buildWorkspace (dir) {
  const config = readWorkspaceConfig(dir)
  const exclude = new Set(config?.exclude ?? [])
  const names = childRepos(dir).filter(n => !exclude.has(n))
  if (names.length < 2) return null
  // An explicit config is an override: the user has declared this set deliberately.
  if (!config && holdsSubWorkspaces(dir)) return null
  return {
    root: path.resolve(dir),
    name: config?.name ?? path.basename(path.resolve(dir)),
    config,
    repos: names.map(name => ({
      name,
      path: path.join(dir, name),
      role: config?.repos?.[name]?.role
    }))
  }
}

/**
 * The workspace containing startDir, or null.
 * A workspace is a directory holding 2+ git repos. A lone repo with no sibling repos is not a
 * workspace — single-repo behaviour is unchanged, which is the whole point.
 */
export function findWorkspace (startDir) {
  const dir = path.resolve(startDir)

  // 1. startDir is itself the container.
  const here = buildWorkspace(dir)
  if (here) return here

  // 2. startDir is inside a repo — the container can only be that repo's parent.
  //
  // Deliberately bounded to exactly one level. An unbounded walk keeps climbing until it finds
  // any directory with 2+ repos, which will eventually be a home or temp directory full of
  // unrelated checkouts. That is not a workspace, and treating it as one would map unrelated
  // systems together.
  const repo = findRepoRoot(dir)
  if (repo) {
    const parent = path.dirname(repo)
    if (parent !== repo) return buildWorkspace(parent)
  }

  return null
}

// -------------------------------------------------------------- edge discovery

// php and ruby were declared stacks whose source was never scanned for edges; template-first
// frameworks keep their HTTP calls in .vue/.svelte/.razor/.cshtml files.
const SOURCE_EXTS = new Set([
  '.cs', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.java', '.kt', '.dart', '.py', '.go',
  '.php', '.rb', '.rs', '.scala', '.swift', '.vue', '.svelte', '.razor', '.cshtml'
])
const MAX_SOURCE_BYTES = 512 * 1024
// A frontend/backend pair yields ~100 route edges. At 20 sites each that is 2,000 records handed
// to the model *before* it is told to summarise — the opposite of this script's purpose.
const DEFAULT_MAX_SITES = 3

// Each matcher yields the identifier two repos would have in common. Values are never captured
// from configuration files — the global ignore list bars reading them — so an HTTP target is
// recorded as its config KEY and the value stays unread.
const EDGE_MATCHERS = [
  { kind: 'queue', re: /\b(?:Queue|Topic|Subscription)Name\b\s*[:=]\s*["'`]([\w.\-/]+)["'`]/g },
  { kind: 'queue', re: /\b(?:CreateQueue|GetQueue|SendMessage|ReceiveMessage)\w*\s*\(\s*["'`]([\w.\-/]+)["'`]/g },
  { kind: 'socket', re: /\b(?:socket|io|hub|connection)\s*\.\s*(?:on|emit|to|invoke|send)\s*\(\s*["'`]([\w.\-]+)["'`]/gi },
  { kind: 'httpConfigKey', re: /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:URL|URI|ENDPOINT|BASEURL|HOST))\b/g },
  // Server-side route declarations and client-side call paths reduce to the same segments,
  // so a route declared in one repo and called from another matches on the segment name.
  // This is the commonest cross-repo coupling of all (frontend to backend) and was invisible
  // until it was added.
  { kind: 'httpRoute', re: /\[(?:Http(?:Get|Post|Put|Delete|Patch)|Route)\("([^"]+)"\)\]/g, segments: true, decl: true },
  // Anywhere in a string, not anchored to its start: client code routinely interpolates a base
  // URL first, e.g. `${environment.api}/api/v1/Thing/Action`.
  { kind: 'httpRoute', re: /(\/(?:api|API)\/[\w{}$.\-/]{2,120})/g, segments: true },
  { kind: 'httpRoute', re: /["'`](\/?[A-Za-z][\w-]{3,}(?:\/[\w{}$-]+){1,6})["'`]/g, segments: true }
]

// Path pieces that carry no contract meaning — matching on these would pair every repo with
// every other repo that happens to serve HTTP.
const GENERIC_SEGMENTS = new Set([
  'api', 'v1', 'v2', 'v3', 'v1.0', 'v2.0', 'get', 'post', 'put', 'delete', 'patch', 'id',
  'index', 'list', 'all', 'new', 'edit', 'create', 'update', 'remove', 'http', 'https',
  'localhost', 'assets', 'static', 'public', 'src', 'app', 'com', 'net', 'org', 'www',
  // MIME types split on '/' exactly like routes do, so "application/json" and
  // "application/x-www-form-urlencoded" would otherwise pair every repo that sets a header.
  'application', 'json', 'text', 'xml', 'html', 'plain', 'octet-stream', 'form-data',
  'x-www-form-urlencoded', 'multipart', 'image', 'audio', 'video', 'pdf', 'csv', 'zip'
])

/** Split a route or path into the segments that could be a shared contract name. */
function routeSegments (raw) {
  return raw.split('/')
    .map(s => s.trim())
    .filter(s => s.length >= 4)
    .filter(s => !s.includes('{') && !s.includes('}') && !s.includes(':') && !s.includes('$'))
    .filter(s => !GENERIC_SEGMENTS.has(s.toLowerCase()))
    .filter(s => /^[A-Za-z][\w-]*$/.test(s))
}

/** Every contract-shaped identifier in a source text: [{ kind, name, index }]. */
export function edgeNames (text) {
  const out = []
  // A route declaration's string also matches the generic string-path matchers; without this a
  // declaration would count as a call of itself.
  const declSpans = []
  for (const { kind, re, segments, decl } of EDGE_MATCHERS) {
    for (const m of text.matchAll(re)) {
      if (!m[1]) continue
      if (decl) declSpans.push([m.index, m.index + m[0].length])
      else if (kind === 'httpRoute' && declSpans.some(([a, b]) => m.index >= a && m.index < b)) continue
      const names = segments ? routeSegments(m[1]) : [m[1]]
      for (const name of names) {
        if (name.length >= 3) out.push({ kind, name, index: m.index, ...(decl && { decl: true }) })
      }
    }
  }
  return out
}

/**
 * Cross-repo integration candidates, found deterministically over pruned source only.
 *
 * Returns { edges, internal }: `edges` are identifiers seen in 2+ repos (a real cross-repo
 * coupling); `internal` are seen in exactly one. These are CANDIDATES for a model to confirm
 * and describe — the script asserts only that the same string appears in both places.
 */
export function discoverEdges (repos, { maxSites = DEFAULT_MAX_SITES } = {}) {
  const seen = new Map()

  for (const repo of repos) {
    if (!fs.existsSync(repo.path)) continue
    // listFiles() honours .gitignore and PRUNE, so node_modules / vendor / .venv / target never
    // reach the matchers.
    for (const rel of listFiles(repo.path)) {
      if (!SOURCE_EXTS.has(path.posix.extname(rel))) continue
      const abs = path.join(repo.path, rel)
      let text
      try {
        if (fs.statSync(abs).size > MAX_SOURCE_BYTES) continue
        text = fs.readFileSync(abs, 'utf8')
      } catch { continue }

      // Newline offsets, built on first need: re-splitting the file prefix per match was
      // quadratic in file size for route-heavy files.
      let nl = null
      const lineAt = idx => {
        if (!nl) {
          nl = []
          for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) nl.push(i)
        }
        let lo = 0
        let hi = nl.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (nl[mid] < idx) lo = mid + 1
          else hi = mid
        }
        return lo + 1
      }

      for (const { kind, name, index } of edgeNames(text)) {
        const key = kind + ' ' + name
        if (!seen.has(key)) {
          seen.set(key, { kind, name, repos: new Set(), sites: [], siteCount: 0 })
        }
        const entry = seen.get(key)
        entry.repos.add(repo.name)
        entry.siteCount++
        if (entry.sites.length < maxSites) {
          entry.sites.push({
            repo: repo.name,
            file: rel,
            line: lineAt(index)
          })
        }
      }
    }
  }

  const all = [...seen.values()]
    .map(e => ({
      kind: e.kind,
      name: e.name,
      repos: [...e.repos].sort(),
      sites: e.sites,
      siteCount: e.siteCount
    }))
    .sort((a, b) => b.repos.length - a.repos.length || a.name.localeCompare(b.name))

  return {
    edges: all.filter(e => e.repos.length >= 2),
    internal: all.filter(e => e.repos.length === 1)
  }
}

// --------------------------------------------------------- links (in-repo graph)
//
// Domain maps used to be written in isolation: nothing recorded where one feature calls into
// another, so an agent following a flow hit a domain boundary and had to grep its way across.
// `links` builds a file-level import graph for TS/JS, C#, Python and Dart, folds it onto the
// domains the maps declare (or onto directories, before any map exists), and reports the seams.

// Files the global ignore list bars. A script reading them on the model's behalf is still a read.
const BARRED_SOURCE = [
  /(^|\/)credentials[^/]*$/i, /(^|\/)secrets\//i, /\.local$/i, /(^|\/)\.env(\.[^/]*)?$/i,
  /(^|\/)appsettings\.[^/]*$/i, /(^|\/)application-[^/]*\.(yml|properties)$/i,
  /(^|\/)config\.json$/i, /(^|\/)web\.config$/i, /\.(pem|key|pub|pfx)$/i, /(^|\/)kubeconfig/i,
  /(^|\/)\.(aws|azure|kube)\//i
]
export const isBarred = f => BARRED_SOURCE.some(re => re.test(f))

const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte']
const LANG_OF = new Map([
  ...JS_EXTS.map(e => [e, 'js']), ['.cs', 'cs'], ['.py', 'py'], ['.dart', 'dart']
])
export const langOf = f => {
  if (f.endsWith('.d.ts')) return null
  return LANG_OF.get(path.posix.extname(f).toLowerCase()) ?? null
}

/**
 * JSONC to JSON: comments and trailing commas removed, string contents untouched.
 * tsconfig path aliases look like "@/*" and "src/*": a regex comment stripper reads the slash-star
 * inside them as a comment opener and eats the rest of the file.
 */
export function stripJsonc (s) {
  // Two string-aware passes: comments first, so a trailing comma followed by a comment is seen.
  const pass = (src, onCode) => {
    let out = ''
    let inStr = false
    for (let i = 0; i < src.length; i++) {
      const c = src[i]
      if (inStr) {
        out += c
        if (c === '\\') { out += src[i + 1] ?? ''; i++ } else if (c === '"') inStr = false
        continue
      }
      if (c === '"') { inStr = true; out += c; continue }
      const skip = onCode(src, i)
      if (skip === null) { out += c; continue }
      i = skip.to
      out += skip.emit
    }
    return out
  }
  const noComments = pass(s, (src, i) => {
    if (src[i] === '/' && src[i + 1] === '/') {
      let j = i; while (j < src.length && src[j] !== '\n') j++
      return { to: j - 1, emit: '' }
    }
    if (src[i] === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2)
      return { to: e < 0 ? src.length : e + 1, emit: ' ' }
    }
    return null
  })
  return pass(noComments, (src, i) => {
    if (src[i] !== ',') return null
    let j = i + 1
    while (j < src.length && /\s/.test(src[j])) j++
    return src[j] === '}' || src[j] === ']' ? { to: i, emit: '' } : null
  })
}

function readText (root, rel) {
  try {
    const abs = path.join(root, rel)
    if (fs.statSync(abs).size > MAX_SOURCE_BYTES) return null
    return fs.readFileSync(abs, 'utf8')
  } catch { return null }
}

const joinRel = (dir, spec) => path.posix.normalize(dir === '.' || dir === '' ? spec : dir + '/' + spec)
  .replace(/^\.\//, '')

// ---- TS / JS

const JS_IMPORT_RES = [
  /\b(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"'\n]+)["']/g,
  /\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']\s*\)/g
]

/** Effective { baseDir, paths } of one tsconfig, following relative `extends` chains. */
function loadTsconfig (root, rel, seen = new Set()) {
  if (seen.has(rel)) return null
  seen.add(rel)
  const text = readText(root, rel)
  if (text === null) return null
  let cfg
  try { cfg = JSON.parse(stripJsonc(text)) } catch { return null }
  const dir = path.posix.dirname(rel)
  let base = { baseDir: null, pathsDir: null, paths: null }
  const ext = typeof cfg.extends === 'string' ? cfg.extends : null
  if (ext && ext.startsWith('.')) {
    let target = joinRel(dir, ext)
    if (!target.endsWith('.json')) target += '.json'
    base = loadTsconfig(root, target, seen) ?? base
  }
  const co = cfg.compilerOptions ?? {}
  const baseDir = typeof co.baseUrl === 'string' ? joinRel(dir, co.baseUrl) : base.baseDir
  // TS resolves `paths` against baseUrl when set, else against the tsconfig declaring them.
  const paths = co.paths ?? base.paths
  const pathsDir = co.paths
    ? (typeof co.baseUrl === 'string' ? baseDir : dir)
    : (typeof co.baseUrl === 'string' ? baseDir : base.pathsDir)
  return { baseDir, pathsDir, paths }
}

function jsResolver (root, files) {
  const present = new Set(files)
  const configs = new Map()
  for (const f of files) {
    const b = path.posix.basename(f)
    if (b === 'tsconfig.json' || b === 'jsconfig.json') {
      const c = loadTsconfig(root, f)
      if (c) configs.set(path.posix.dirname(f), c)
    }
  }
  const nearest = new Map()
  const configFor = file => {
    let dir = path.posix.dirname(file)
    const start = dir
    if (nearest.has(start)) return nearest.get(start)
    for (;;) {
      if (configs.has(dir)) { nearest.set(start, configs.get(dir)); return configs.get(dir) }
      if (dir === '.' || dir === '') { nearest.set(start, null); return null }
      dir = path.posix.dirname(dir)
    }
  }
  const tryFile = p => {
    p = p.replace(/^\.\//, '')
    if (present.has(p) && langOf(p)) return p
    const stem = p.replace(/\.(m|c)?js$/, '') // ESM TypeScript imports './x.js' meaning './x.ts'
    for (const e of JS_EXTS) if (present.has(stem + e)) return stem + e
    for (const e of JS_EXTS) if (present.has(p + '/index' + e)) return p + '/index' + e
    return null
  }
  return (from, spec) => {
    if (spec.startsWith('.')) {
      return tryFile(joinRel(path.posix.dirname(from), spec)) ?? 'unresolved'
    }
    const cfg = configFor(from)
    if (cfg?.paths) {
      for (const [pattern, targets] of Object.entries(cfg.paths)) {
        const star = pattern.indexOf('*')
        let rest = null
        if (star < 0) { if (spec === pattern) rest = '' } else {
          const pre = pattern.slice(0, star)
          const suf = pattern.slice(star + 1)
          if (spec.startsWith(pre) && spec.endsWith(suf) && spec.length >= pre.length + suf.length) {
            rest = spec.slice(pre.length, spec.length - suf.length)
          }
        }
        if (rest === null || !Array.isArray(targets)) continue
        for (const t of targets) {
          const hit = tryFile(joinRel(cfg.pathsDir ?? '.', t.replace('*', rest)))
          if (hit) return hit
        }
      }
    }
    if (cfg?.baseDir !== null && cfg?.baseDir !== undefined) {
      const hit = tryFile(joinRel(cfg.baseDir, spec))
      if (hit) return hit
    }
    return 'external'
  }
}

/** True when a JS/TS module only re-exports others (a barrel): it would dominate the hotspots. */
function isBarrel (text) {
  const body = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  if (!/\bexport\b[^;\n]*\bfrom\b/.test(body)) return false
  const rest = body.replace(/\b(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["'][^"'\n]+["']\s*;?/g, '')
  return /^[\s;]*$/.test(rest)
}

// ---- C#

/** C# source with comments, strings and char literals blanked: identifiers only remain. */
function stripCs (s) {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; out += '\n'; continue }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 1; out += ' '; continue }
    if (c === '"' && s.startsWith('"""', i)) { const e = s.indexOf('"""', i + 3); i = e < 0 ? s.length : e + 2; out += ' '; continue }
    const verbatim = (c === '@' || c === '$') && (s[i + 1] === '"' || ((s[i + 1] === '@' || s[i + 1] === '$') && s[i + 2] === '"'))
    if (c === '"' || verbatim) {
      const isVerbatim = verbatim && s.slice(i, i + 3).includes('@')
      i = s.indexOf('"', i)
      for (i++; i < s.length; i++) {
        if (!isVerbatim && s[i] === '\\') { i++; continue }
        if (s[i] === '"') { if (isVerbatim && s[i + 1] === '"') { i++; continue } break }
        if (!isVerbatim && s[i] === '\n') break
      }
      out += ' '
      continue
    }
    if (c === '\'') {
      const m = s.slice(i, i + 12).match(/^'(?:\\.[^']*|[^'\\\n])'/)
      if (m) { i += m[0].length - 1; out += ' '; continue }
    }
    out += c
  }
  return out
}

const CS_TYPE_RE = /\b(?:class|interface|record|struct|enum)\s+(?:class\s+|struct\s+)?([A-Z_]\w*)/g
const CS_NS_RE = /\bnamespace\s+([\w.]+)\s*[;{]/g

function csIndex (root, files) {
  const types = new Map() // name -> [{ file, ns }]
  const parsed = new Map() // file -> { ns, usings, text }
  const globalUsings = new Set()
  for (const f of files) {
    const raw = readText(root, f)
    if (raw === null) continue
    const text = stripCs(raw)
    const nsDecls = [...text.matchAll(CS_NS_RE)].map(m => ({ ns: m[1], at: m.index }))
    const nsAt = idx => { let ns = ''; for (const d of nsDecls) if (d.at < idx) ns = d.ns; return ns }
    const usings = new Set()
    const aliases = []
    for (const m of text.matchAll(/^\s*(global\s+)?using\s+(?!static\b)(?:(\w+)\s*=\s*)?([\w.]+)\s*;/gm)) {
      if (m[2]) {
        const dot = m[3].lastIndexOf('.')
        if (dot > 0) { usings.add(m[3].slice(0, dot)); aliases.push(m[3].slice(dot + 1)) }
      } else if (m[1]) globalUsings.add(m[3])
      else usings.add(m[3])
    }
    for (const m of text.matchAll(CS_TYPE_RE)) {
      const ns = nsAt(m.index)
      if (!types.has(m[1])) types.set(m[1], [])
      types.get(m[1]).push({ file: f, ns })
    }
    parsed.set(f, { ns: nsDecls.map(d => d.ns), usings, aliases, text })
  }
  return { types, parsed, globalUsings }
}

function csEdges (idx) {
  const out = new Map()
  for (const [file, p] of idx.parsed) {
    const visible = new Set(['', ...p.usings, ...idx.globalUsings])
    for (const ns of p.ns) {
      const parts = ns.split('.')
      for (let i = parts.length; i > 0; i--) visible.add(parts.slice(0, i).join('.'))
    }
    const targets = new Set()
    const names = new Set([...p.text.matchAll(/\b[A-Z_]\w*\b/g)].map(m => m[0]).concat(p.aliases))
    for (const name of names) {
      const cands = idx.types.get(name)
      if (!cands) continue
      for (const c of cands) {
        if (c.file !== file && visible.has(c.ns)) targets.add(c.file)
      }
    }
    out.set(file, targets)
  }
  return out
}

// ---- Python

function pyResolver (files) {
  const present = new Set(files)
  const roots = new Set(['', 'src/'])
  for (const f of files) {
    const b = path.posix.basename(f)
    if (b === 'pyproject.toml' || b === 'setup.py' || b === 'setup.cfg') {
      const d = path.posix.dirname(f)
      if (d !== '.') { roots.add(d + '/'); roots.add(d + '/src/') }
    }
  }
  const modFile = p => present.has(p + '.py') ? p + '.py' : present.has(p + '/__init__.py') ? p + '/__init__.py' : null
  const absolute = mod => {
    const parts = mod.split('.')
    for (let n = parts.length; n > 0; n--) {
      for (const r of roots) {
        const hit = modFile(r + parts.slice(0, n).join('/'))
        if (hit) return hit
      }
    }
    return null
  }
  return { modFile, absolute }
}

function pyImports (text) {
  const out = []
  const body = text.replace(/("""|''')[\s\S]*?\1/g, '').replace(/#.*$/gm, '')
  for (const m of body.matchAll(/^\s*import\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)/gm)) {
    for (const part of m[1].split(',')) out.push({ dots: 0, mod: part.trim().split(/\s+/)[0], names: [] })
  }
  for (const m of body.matchAll(/^\s*from\s+(\.*)([\w.]*)\s+import\s+(\([^)]*\)|[^\n]+)/gm)) {
    const names = m[3].replace(/[()\\]/g, ' ').split(',').map(s => s.trim().split(/\s+/)[0]).filter(n => n && n !== '*')
    out.push({ dots: m[1].length, mod: m[2], names })
  }
  return out
}

// ---- Dart

function dartResolver (root, files) {
  const present = new Set(files)
  const packages = new Map()
  for (const f of files) {
    if (path.posix.basename(f) !== 'pubspec.yaml') continue
    const m = (readText(root, f) ?? '').match(/^name:\s*["']?([\w]+)/m)
    if (m) packages.set(m[1], path.posix.dirname(f))
  }
  return (from, spec) => {
    if (spec.startsWith('dart:')) return 'external'
    const pm = spec.match(/^package:([\w]+)\/(.+)$/)
    if (pm) {
      if (!packages.has(pm[1])) return 'external'
      const p = joinRel(packages.get(pm[1]), 'lib/' + pm[2])
      return present.has(p) ? p : 'unresolved'
    }
    const p = joinRel(path.posix.dirname(from), spec)
    return present.has(p) ? p : 'unresolved'
  }
}

const DART_IMPORT_RE = /^\s*(?:import|export|part)\s+["']([^"']+)["']/gm

/**
 * File-level dependency graph over the repo's TS/JS, C#, Python and Dart source.
 * Returns { edges: Map<file, Set<file>>, coverage, barrels: Set<file>, texts: Map<file, text> }.
 */
export function buildImportGraph (root, files) {
  const src = files.filter(f => langOf(f) && !isBarred(f))
  const edges = new Map()
  const texts = new Map()
  const barrels = new Set()
  const cov = {}
  const tally = (lang, k) => {
    cov[lang] = cov[lang] ?? { files: 0, resolved: 0, external: 0, unresolved: 0 }
    cov[lang][k]++
  }
  const add = (a, b) => { if (a !== b) { if (!edges.has(a)) edges.set(a, new Set()); edges.get(a).add(b) } }

  const byLang = { js: [], cs: [], py: [], dart: [] }
  for (const f of src) byLang[langOf(f)].push(f)

  if (byLang.js.length) {
    const resolve = jsResolver(root, files)
    for (const f of byLang.js) {
      const text = readText(root, f)
      if (text === null) continue
      texts.set(f, text)
      tally('js', 'files')
      if (isBarrel(text)) barrels.add(f)
      for (const re of JS_IMPORT_RES) {
        for (const m of text.matchAll(re)) {
          const r = resolve(f, m[1])
          if (r === 'external' || r === 'unresolved') tally('js', r)
          else { tally('js', 'resolved'); add(f, r) }
        }
      }
    }
  }

  if (byLang.cs.length) {
    const idx = csIndex(root, byLang.cs)
    for (const [f, targets] of csEdges(idx)) {
      tally('cs', 'files')
      for (const t of targets) { tally('cs', 'resolved'); add(f, t) }
    }
    for (const f of byLang.cs) { const t = readText(root, f); if (t !== null) texts.set(f, t) }
    cov.cs && (cov.cs.typesIndexed = idx.types.size)
  }

  if (byLang.py.length) {
    const { modFile, absolute } = pyResolver(files)
    for (const f of byLang.py) {
      const text = readText(root, f)
      if (text === null) continue
      texts.set(f, text)
      tally('py', 'files')
      for (const imp of pyImports(text)) {
        const hits = []
        if (imp.dots > 0) {
          let dir = path.posix.dirname(f)
          for (let i = 1; i < imp.dots; i++) dir = path.posix.dirname(dir)
          const pkg = imp.mod ? joinRel(dir, imp.mod.replace(/\./g, '/')) : (dir === '.' ? '' : dir)
          for (const n of imp.names) { const h = modFile(joinRel(pkg || '.', n)); if (h) hits.push(h) }
          if (!hits.length) { const h = pkg ? modFile(pkg) : null; if (h) hits.push(h) }
          if (hits.length) { tally('py', 'resolved'); hits.forEach(h => add(f, h)) } else tally('py', 'unresolved')
        } else {
          for (const n of imp.names) { const h = absolute(imp.mod + '.' + n); if (h) hits.push(h) }
          if (!hits.length) { const h = absolute(imp.mod); if (h) hits.push(h) }
          if (hits.length) { tally('py', 'resolved'); hits.forEach(h => add(f, h)) } else tally('py', 'external')
        }
      }
    }
  }

  if (byLang.dart.length) {
    const resolve = dartResolver(root, files)
    for (const f of byLang.dart) {
      const text = readText(root, f)
      if (text === null) continue
      texts.set(f, text)
      tally('dart', 'files')
      for (const m of text.matchAll(DART_IMPORT_RE)) {
        const r = resolve(f, m[1])
        if (r === 'external' || r === 'unresolved') tally('dart', r)
        else { tally('dart', 'resolved'); add(f, r) }
      }
    }
  }

  // Source the graph cannot read (.razor, .java, .go...): without this count a Blazor or mixed
  // repo looked fully covered while half its features were invisible to `links`.
  const uncovered = {}
  for (const f of files) {
    const ext = path.posix.extname(f).toLowerCase()
    if (!SOURCE_EXTS.has(ext) || langOf(f) || f.endsWith('.d.ts') || isBarred(f)) continue
    uncovered[ext] = (uncovered[ext] ?? 0) + 1
  }
  if (Object.keys(uncovered).length) cov.uncovered = uncovered

  return { edges, coverage: cov, barrels, texts }
}

/**
 * Directory clusters for a repo with no maps yet: the shallowest depth (1-4) at which no single
 * cluster holds more than half the source. A fixed depth of 2 folds all of src/app/** into one
 * cluster in the commonest frontend layout, which tells the model nothing.
 */
export function dirClusters (files) {
  const src = files.filter(f => langOf(f) && !isBarred(f))
  const keyAt = (f, d) => {
    const parts = f.split('/').slice(0, -1)
    return parts.length ? parts.slice(0, d).join('/') : '.'
  }
  let chosen = 4
  for (let d = 1; d <= 4; d++) {
    const counts = new Map()
    for (const f of src) counts.set(keyAt(f, d), (counts.get(keyAt(f, d)) ?? 0) + 1)
    const max = Math.max(0, ...counts.values())
    if (counts.size >= 2 && max <= src.length / 2) { chosen = d; break }
  }
  const of = new Map(src.map(f => [f, keyAt(f, chosen)]))
  return { depth: chosen, of }
}

/**
 * Domain clusters from the maps' owned citations: exact citation, then longest prefix.
 *
 * A file two domains claim equally (both cite it, or both cite siblings in a flat Models/ or
 * Services/ folder) is a tie. Taking the first map's claim let one domain swallow every shared
 * model in the repo, so a tie is settled by the domains that import the file (a majority among
 * the tied domains), and stays unmapped when that vote ties too or `edges` is not given.
 */
export function domainClusters (root, files, edges = null) {
  const owners = mapOwnership(root).filter(o => isDomainMap(o.map))
  if (!owners.length) return null
  const name = o => path.posix.basename(o.map, '.md')
  const src = files.filter(f => langOf(f) && !isBarred(f))
  const of = new Map()
  const tied = new Map() // file -> candidate domain names
  for (const f of src) {
    let cands = owners.filter(o => (o.owned ?? o.cited).includes(f))
    if (!cands.length) {
      let len = 0
      for (const o of owners) {
        for (const p of o.prefixes) {
          if (!f.startsWith(p)) continue
          if (p.length > len) { len = p.length; cands = [o] } else if (p.length === len && !cands.includes(o)) cands.push(o)
        }
      }
    }
    if (cands.length === 1) of.set(f, name(cands[0]))
    else if (cands.length > 1) tied.set(f, cands.map(name))
  }
  if (tied.size && edges) {
    const votes = new Map()
    for (const [from, targets] of edges) {
      const c = of.get(from)
      if (!c) continue
      for (const t of targets) {
        if (!tied.get(t)?.includes(c)) continue
        if (!votes.has(t)) votes.set(t, new Map())
        votes.get(t).set(c, (votes.get(t).get(c) ?? 0) + 1)
      }
    }
    for (const [f, v] of votes) {
      const ranked = [...v.entries()].sort((a, b) => b[1] - a[1])
      if (ranked.length === 1 || ranked[0][1] > ranked[1][1]) { of.set(f, ranked[0][0]); tied.delete(f) }
    }
  }
  const unowned = src.filter(f => !of.has(f))
  return { of, unowned, ambiguous: [...tied.keys()].sort(), domains: owners.map(name) }
}

// Files a feature starts from: what a request, a message, or a user lands on first.
const ANCHOR_RE = new RegExp([
  /Controller\.(cs|ts|js|py)$/.source, /(^|\/)(?:\w+\.)?routes?\.(ts|js|py)$/.source,
  /\.routes\.ts$/.source, /(Handler|Consumer|Endpoint|Endpoints|Function|Job|Worker|Hub)\.cs$/.source,
  /(^|\/)(views|urls|api|endpoints|tasks)\.py$/.source, /(_screen|_page)\.dart$/.source,
  /(Page|Screen|Route)\.(tsx|jsx|vue|svelte)$/.source, /\.(page|component)\.ts$/.source,
  /(^|\/)(page|route)\.(tsx|ts|js)$/.source
].join('|'), 'i') // Angular/Nest name them orders.controller.ts, .NET OrdersController.cs

const MAX_HOPS = 4

/**
 * Clusters reachable from a file within MAX_HOPS imports, in first-reached order.
 *
 * Hotspots (a User model, a DbContext) are counted but never walked through: every feature
 * imports them, so walking through them made every controller "reach" every domain — true of the
 * type graph, and useless as a feature path.
 */
function reach (start, edges, of, hot) {
  const order = []
  const seenC = new Set()
  const seenF = new Set([start])
  const shared = new Set()
  let frontier = [start]
  for (let hop = 0; hop <= MAX_HOPS && frontier.length; hop++) {
    const next = []
    for (const f of frontier) {
      if (hot.has(f)) { shared.add(f); continue }
      const c = of.get(f)
      if (c && !seenC.has(c)) { seenC.add(c); order.push(c) }
      for (const t of edges.get(f) ?? []) if (!seenF.has(t)) { seenF.add(t); next.push(t) }
    }
    frontier = next.sort()
  }
  return { reaches: order, viaHotspots: shared.size }
}

/** Blank import/require/export-from specifier strings so mechanism matchers cannot read them. */
function blankImportSpecifiers (text) {
  const blank = s => s.replace(/["'][^"'\n]+["']/, q => q[0] + ' '.repeat(q.length - 2) + q[0])
  let t = text
  for (const re of JS_IMPORT_RES) t = t.replace(re, blank)
  return t.replace(DART_IMPORT_RE, blank)
}

const HOTSPOT_MIN = 3

/**
 * Seams between clusters. `mode` is 'domains' when maps exist, else 'dirs'.
 * Every list is complete here; the CLI caps what it prints.
 */
export function computeLinks (root, { files = listFiles(root), maxSites = DEFAULT_MAX_SITES } = {}) {
  const graph = buildImportGraph(root, files)
  const dom = domainClusters(root, files, graph.edges)
  const mode = dom ? 'domains' : 'dirs'
  const dir = dom ? null : dirClusters(files)
  const of = dom ? dom.of : dir.of

  // Cluster sizes.
  const sizes = new Map()
  for (const c of of.values()) sizes.set(c, (sizes.get(c) ?? 0) + 1)
  if (dom) for (const d of dom.domains) if (!sizes.has(d)) sizes.set(d, 0)

  const importers = new Map() // target file -> Set(cluster of importer)
  for (const [from, targets] of graph.edges) {
    const cf = of.get(from)
    if (!cf) continue
    for (const to of targets) {
      if (!importers.has(to)) importers.set(to, new Set())
      importers.get(to).add(cf)
    }
  }

  // Hotspot: imported by HOTSPOT_MIN+ clusters other than its own. Computed before the links,
  // because an import of a shared User model is not a seam between two features: counted as one,
  // it made every domain "call" the domain that happens to own the model.
  const hotspots = [...importers.entries()]
    .map(([file, cs]) => [file, [...cs].filter(c => c !== of.get(file))])
    .filter(([, cs]) => cs.length >= HOTSPOT_MIN)
    .map(([file, cs]) => {
      const h = { file, cluster: of.get(file) ?? null, importedBy: cs.sort() }
      if (graph.barrels.has(file)) h.barrel = true
      return h
    })
    .sort((a, b) => b.importedBy.length - a.importedBy.length || a.file.localeCompare(b.file))
  const hot = new Set(hotspots.map(h => h.file))

  // Cluster-to-cluster import edges, with the file pairs that carry them.
  const pairs = new Map()
  const unmappedImported = new Map()
  for (const [from, targets] of graph.edges) {
    const cf = of.get(from)
    for (const to of targets) {
      const ct = of.get(to)
      if (cf && !ct && dom) unmappedImported.set(to, (unmappedImported.get(to) ?? 0) + 1)
      if (!cf || !ct || cf === ct || hot.has(to)) continue
      const key = cf + '\0' + ct
      if (!pairs.has(key)) pairs.set(key, { from: cf, to: ct, imports: 0, seams: new Map() })
      const p = pairs.get(key)
      p.imports++
      const s = from + ' -> ' + to
      p.seams.set(s, (p.seams.get(s) ?? 0) + 1)
    }
  }
  const links = [...pairs.values()]
    .map(p => ({
      from: p.from,
      to: p.to,
      imports: p.imports,
      seams: [...p.seams.keys()].sort((a, b) => {
        // Prefer the seam whose target is imported most from this cluster: that is the API.
        const ta = a.split(' -> ')[1]
        const tb = b.split(' -> ')[1]
        return (importers.get(tb)?.size ?? 0) - (importers.get(ta)?.size ?? 0) || a.localeCompare(b)
      }).slice(0, maxSites)
    }))
    .sort((a, b) => b.imports - a.imports || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))

  // Mechanisms: queue / socket / route / config-key names shared by 2+ clusters. Route names are
  // case-folded, and a route only counts when one cluster declares it and ANOTHER calls it: in one
  // repo every controller declaring its own "details" action is a convention, not a coupling.
  const mech = new Map()
  for (const [f, text] of graph.texts) {
    const c = of.get(f)
    if (!c) continue
    for (const { kind, name, decl } of edgeNames(blankImportSpecifiers(text))) {
      const key = kind + ' ' + (kind === 'httpRoute' ? name.toLowerCase() : name)
      if (!mech.has(key)) {
        mech.set(key, { kind, name, clusters: new Set(), decl: new Set(), call: new Set(), sites: [] })
      }
      const e = mech.get(key)
      if (!e.clusters.has(c) && e.sites.length < maxSites + 2) e.sites.push(c + ':' + f)
      e.clusters.add(c)
      ;(decl ? e.decl : e.call).add(c)
    }
  }
  const crossesClusters = e => {
    if (e.clusters.size < 2) return false
    if (e.kind !== 'httpRoute') return true
    return [...e.call].some(c => [...e.decl].some(d => d !== c))
  }
  const mechanisms = [...mech.values()]
    .filter(crossesClusters)
    .map(e => ({ kind: e.kind, name: e.name, clusters: [...e.clusters].sort(), sites: e.sites }))
    .sort((a, b) => b.clusters.length - a.clusters.length || a.kind.localeCompare(b.kind) ||
                    a.name.localeCompare(b.name))

  const anchors = [...of.keys()].filter(f => ANCHOR_RE.test(f) && !/(^|\/)(tests?|spec|__tests__)\//i.test(f) &&
    !/\.(spec|test)\.\w+$/.test(f))
  const featurePaths = anchors
    .map(f => ({ anchor: f, cluster: of.get(f), ...reach(f, graph.edges, of, hot) }))
    .filter(p => p.reaches.length >= 2)
    .sort((a, b) => a.cluster.localeCompare(b.cluster) || a.anchor.localeCompare(b.anchor))

  const out = {
    mode,
    clusters: [...sizes.entries()].map(([name, files]) => ({ name, files }))
      .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name)),
    links,
    hotspots,
    mechanisms,
    featurePaths,
    coverage: graph.coverage
  }
  if (dir) out.depth = dir.depth
  if (dom) {
    out.unmapped = {
      count: dom.unowned.length,
      ambiguous: dom.ambiguous,
      imported: [...unmappedImported.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([f]) => f)
    }
  }
  return out
}

export const LINKS_FILE = 'links.json'

/** Expected Interactions lines per domain, from a links.json written by `links --write`. */
function readLinksFile (root) {
  const p = path.join(root, '.claude', 'maps', LINKS_FILE)
  if (!fs.existsSync(p)) return null
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

/** Parsed `## Interactions` lines: [{ dir: 'calls'|'called by', domain }]. */
export function interactionLines (text) {
  const out = []
  let inside = false
  for (const line of text.split('\n')) {
    if (/^##+\s/.test(line)) { inside = /^##+\s*Interactions\b/i.test(line); continue }
    if (!inside) continue
    const m = line.match(/^\s*[-*]\s*(?:\*\*)?(calls|called by)(?:\*\*)?\s+`?([\w.-]+)`?/i)
    if (m) out.push({ dir: m[1].toLowerCase(), domain: m[2] })
  }
  return out
}

/**
 * Interactions health, warn-only: never changes verify's `ok`, because cleanup-crew gates every
 * commit on it and maps written before this section existed must keep passing.
 * Reads links.json rather than rebuilding the graph, so verify stays one cheap call.
 */
function interactionsCheck (root, owners) {
  const domainMaps = owners.filter(o => isDomainMap(o.map))
  const missing = domainMaps.filter(o => !/^##+\s*Interactions\b/im.test(o.text)).map(o => o.map)
  const links = readLinksFile(root)
  const result = { interactionsMissing: missing }
  if (!links) return result
  const head = git(root, ['rev-parse', 'HEAD'], 65536)
  const headShort = head ? head.trim().slice(0, 7) : null
  if (links.headSha && headShort && !links.headSha.startsWith(headShort) && !headShort.startsWith(links.headSha)) {
    // A new HEAD alone is not staleness: a docs-only or config commit leaves the graph as it was.
    // Stale when graphed source or a domain map (which moves cluster boundaries) changed since, or
    // when the stored commit is gone (rebased away) and nothing can be compared.
    // Diff from the commit that last stored links.json when there is one: a build commits its new
    // maps together with links.json, and diffing from headSha would read those maps as changes.
    const stored = (git(root, ['log', '-1', '--format=%H', '--', '.claude/maps/' + LINKS_FILE]) ?? '').trim()
    const diff = git(root, ['diff', '--name-only', stored || links.headSha, '--'])
    const changed = diff === null ? null : diff.split('\n').map(s => s.trim()).filter(Boolean).filter(f =>
      (langOf(f) && !isBarred(f)) || (/^\.claude\/maps\/.+\.md$/.test(f) && isDomainMap(f)))
    if (changed === null || changed.length) result.linksStale = true
  }
  const byName = new Map(domainMaps.map(o => [path.posix.basename(o.map, '.md'), o]))
  const drift = []
  for (const l of links.links ?? []) {
    const a = byName.get(l.from)
    const b = byName.get(l.to)
    if (a && !interactionLines(a.text).some(x => x.dir === 'calls' && x.domain === l.to)) {
      drift.push({ map: a.map, expected: 'calls ' + l.to })
    }
    if (b && !interactionLines(b.text).some(x => x.dir === 'called by' && x.domain === l.from)) {
      drift.push({ map: b.map, expected: 'called by ' + l.from })
    }
  }
  result.interactionsDrift = drift
  return result
}

// ------------------------------------------------------------------------- cli

const VALUE_FLAGS = {
  '--root': 'root', '--max-age': 'maxAge', '--sites': 'sites', '--limit': 'limit'
}
const NUMERIC_FLAGS = new Set(['maxAge', 'sites', 'limit'])
const BOOL_FLAGS = { '--full': 'full', '--workspace': 'workspace', '--write': 'write' }

export function parseArgs (argv) {
  const flags = {
    root: null, full: false, workspace: false, write: false,
    maxAge: 14, sites: DEFAULT_MAX_SITES, limit: 0
  }
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a in VALUE_FLAGS) {
      const v = argv[i + 1]
      // `--root` with no value used to crash with a raw ERR_INVALID_ARG_TYPE stack trace.
      if (v === undefined || v.startsWith('--')) return { error: a + ' requires a value' }
      i++
      const key = VALUE_FLAGS[a]
      if (NUMERIC_FLAGS.has(key)) {
        const n = Number(v)
        if (!Number.isFinite(n) || n < 0) return { error: a + ' requires a non-negative number' }
        flags[key] = n
      } else flags[key] = v
    } else if (a in BOOL_FLAGS) flags[BOOL_FLAGS[a]] = true
    else if (a.startsWith('-')) return { error: 'unknown flag ' + a }
    else rest.push(a)
  }
  return { flags, rest }
}

const USAGE =
  'usage: map.mjs <scan|links|update|verify|gitignore|workspace|edges> [--root <dir>] [options]\n' +
  '  scan [--full]                  inventory one repo (lists capped unless --full)\n' +
  '  links [--full] [--write]       in-repo seams: domain/dir import edges, hotspots, feature paths\n' +
  '  update [--full]                files changed since each map was generated, by owning map\n' +
  '  verify [--max-age <days>]      drift, case drift, empty maps, guardrail violations\n' +
  '  gitignore [--write]            report or add the pipeline artifact ignore entries\n' +
  '  claudemd [--write] [--limit n] plan or write per-folder CLAUDE.md files (default limit 150 lines)\n' +
  '  workspace                      repo inventory for a container of 2+ repos\n' +
  '  edges [--sites n] [--limit n]  cross-repo integration candidates\n' +
  '  verify --workspace             drift across every repo in the workspace\n'

const DOC_CAP = 12
const ENTRY_CAP = 15
const TEST_CAP = 15
const CI_CAP = 20
const CHANGE_CAP = 200

// Compact, not indented: this output is read by a model, and indentation is pure token cost.
function say (obj) { process.stdout.write(JSON.stringify(obj) + '\n') }

/** Whether maps already exist, and how many search hints the ledger holds. */
function mapsState (root) {
  const mapsDir = path.join(root, '.claude', 'maps')
  if (!fs.existsSync(mapsDir)) {
    return { exist: false, note: 'No maps yet - this is a full build.' }
  }
  const files = walk(mapsDir).filter(f => f.endsWith('.md') && !f.includes('/'))
  const indexPath = path.join(mapsDir, 'index.md')
  let searchHints = 0
  if (fs.existsSync(indexPath)) {
    const t = fs.readFileSync(indexPath, 'utf8')
    const after = t.split(/^##\s+Search hints\s*$/im)[1]
    if (after) {
      searchHints = after.split(/^##\s/m)[0].split('\n').filter(l => l.includes('->')).length
    }
  }
  const state = {
    exist: true,
    count: files.length,
    files: files.map(f => '.claude/maps/' + f),
    searchHints
  }
  if (searchHints > 0) {
    state.readFirst = '.claude/maps/index.md carries ' + searchHints + ' search hints. Read them ' +
      'before searching the filesystem - the ledger exists to make this run cheaper than the last.'
  }
  return state
}

function scanCmd (root, flags) {
  const files = listFiles(root)
  const { tests, ci } = findTestAndCi(files)
  const stacks = detectStacks(files)
  const infra = detectInfra(files)
  const docs = findProjectDocs(files)
  const entries = findEntryPoints(files, root)
  const cap = (arr, n) => (flags.full ? arr : arr.slice(0, n))
  const out = {
    root,
    fileCount: files.length,
    stacks,
    infra,
    // Listed before everything else: read these before inferring anything.
    projectDocs: cap(docs, DOC_CAP),
    projectDocsTotal: docs.length,
    tree: buildTree(files),
    entryPoints: cap(entries, ENTRY_CAP),
    entryPointsTotal: entries.length,
    tests: cap(tests, TEST_CAP),
    testsTotal: tests.length,
    ci: cap(ci, CI_CAP),
    ciTotal: ci.length,
    gitignore: gitignoreStatus(root),
    maps: mapsState(root)
  }
  if (stacks.length === 0 && infra.length === 0) out.stackHint = UNKNOWN_STACK_HINT
  const truncated = docs.length > out.projectDocs.length ||
    entries.length > out.entryPoints.length ||
    tests.length > out.tests.length ||
    ci.length > out.ci.length ||
    out.tree.omitted > 0
  if (truncated) {
    out.truncated =
      'Lists are capped so this payload stays small. Re-run with --full for complete lists.'
  }
  say(out)
  return 0
}

function updateCmd (root, flags) {
  const owners = mapOwnership(root)
  const head = git(root, ['rev-parse', 'HEAD'], 65536)
  // Maps generated together share a baseline; diff each distinct one once.
  const bySha = new Map()
  const diff = sha => {
    if (!bySha.has(sha)) bySha.set(sha, changedFiles(root, sha))
    return bySha.get(sha)
  }
  const union = [...new Set([...diff(null), ...owners.flatMap(o => diff(o.sha))])].sort()
  const { byMap, unowned } = assignChanges(owners, union)
  const cap = arr => (flags.full ? arr : arr.slice(0, CHANGE_CAP))
  const now = Date.now()
  const out = {
    root,
    headSha: head ? head.trim().slice(0, 12) : null,
    // The union itself is not listed: it is exactly maps[].changed plus unowned.
    changedTotal: union.length,
    maps: owners.map(o => {
      const mine = byMap.get(o.map) ?? []
      const row = {
        map: o.map,
        baseline: o.sha,
        generated: o.generated,
        ageDays: o.generated ? ageInDays(o.generated, now) : null,
        regenerate: mine.length > 0
      }
      if (mine.length) Object.assign(row, { changed: cap(mine), changedTotal: mine.length })
      return row
    }),
    unowned: cap(unowned),
    unownedTotal: unowned.length
  }
  // A seam can change without touching the map on either side of it: orders starts importing
  // billing, and billing.md's "called by" and the index matrix are now wrong though billing's
  // files never changed. Re-running links is how --update sees that.
  const links = readLinksFile(root)
  if (owners.length) {
    out.links = links
      ? { stored: true, headSha: links.headSha ?? null, rerun: union.length > 0 }
      : { stored: false, rerun: true }
  }
  if (owners.length === 0) {
    out.hint = 'No maps exist yet - run a full build rather than an update.'
  } else if (owners.every(o => !o.sha)) {
    out.hint = 'No map records a commit in its Generated: header, so the baseline is HEAD and ' +
      'committed work is invisible. Write "Generated: <ISO date> (<short sha>)" on every map.'
  } else if (unowned.length) {
    out.hint = unowned.length + ' changed file(s) belong to no map - a new domain, or a domain ' +
      'whose map cites nothing near them. Decide whether they need a new map.'
  }
  say(out)
  return 0
}

const LINK_CAP = 40
const HOTSPOT_CAP = 15
const MECH_CAP = 25
const PATHS_PER_CLUSTER = 3
const UNMAPPED_CAP = 10

/** The n paths per cluster that reach the most clusters: a global cap let one domain fill it. */
function capPathsPerCluster (paths, n) {
  const by = new Map()
  for (const p of paths) { if (!by.has(p.cluster)) by.set(p.cluster, []); by.get(p.cluster).push(p) }
  return [...by.values()].flatMap(ps => ps
    .sort((a, b) => b.reaches.length - a.reaches.length || a.anchor.localeCompare(b.anchor))
    .slice(0, n))
}

function linksCmd (root, flags) {
  const r = computeLinks(root, { maxSites: flags.sites })
  const head = git(root, ['rev-parse', 'HEAD'], 65536)
  const headSha = head ? head.trim().slice(0, 7) : null
  const cap = (arr, n) => (flags.full ? arr : arr.slice(0, flags.limit || n))
  const out = {
    root,
    headSha,
    mode: r.mode,
    ...(r.depth && { depth: r.depth }),
    // "name files" strings: object keys repeated per cluster were most of the payload.
    clusters: r.clusters.map(c => c.name + ' ' + c.files),
    linkCount: r.links.length,
    links: cap(r.links, LINK_CAP),
    hotspotCount: r.hotspots.length,
    hotspots: cap(r.hotspots, HOTSPOT_CAP),
    mechanismCount: r.mechanisms.length,
    mechanisms: cap(r.mechanisms, MECH_CAP),
    featurePathCount: r.featurePaths.length,
    featurePaths: flags.full ? r.featurePaths : capPathsPerCluster(r.featurePaths, flags.limit || PATHS_PER_CLUSTER),
    coverage: r.coverage
  }
  if (r.unmapped) {
    out.unmapped = {
      count: r.unmapped.count,
      ambiguousCount: r.unmapped.ambiguous.length,
      ambiguous: cap(r.unmapped.ambiguous, UNMAPPED_CAP),
      imported: cap(r.unmapped.imported, UNMAPPED_CAP)
    }
  }
  const shownAll = out.links.length === r.links.length && out.hotspots.length === r.hotspots.length &&
    out.mechanisms.length === r.mechanisms.length && out.featurePaths.length === r.featurePaths.length
  if (!shownAll) out.truncated = 'Lists are capped. --full lifts the caps; --write stores everything.'
  if (flags.write) {
    if (r.mode !== 'domains') {
      out.written = false
      out.writeNote = 'No domain maps yet: links.json is only written in domain mode.'
    } else {
      const p = path.join(root, '.claude', 'maps', LINKS_FILE)
      const stamp = new Date().toISOString().slice(0, 10)
      fs.writeFileSync(p, JSON.stringify({ generated: stamp, headSha, ...r }, null, 1) + '\n')
      out.written = '.claude/maps/' + LINKS_FILE
    }
  }
  out.hint = r.mode === 'dirs'
    ? 'No domain maps yet: clusters are directories. Directories that import each other heavily ' +
      'are one feature split across folders; use that when carving domains.'
    : 'Import links are facts; mechanisms are candidates (same string in two domains) - confirm ' +
      'before recording. Write each link as "calls <to>" in <from>.md and "called by <from>" in <to>.md.'
  say(out)
  return 0
}

/**
 * Plans (or with --write, writes) a CLAUDE.md for every folder a domain owns plus the repo root,
 * and brings any CLAUDE.md over the limit under it. Needs domain maps: exits 5 without them.
 */
function claudemdCmd (root, flags) {
  const limit = flags.limit || CLAUDE_MD_LIMIT
  const owners = mapOwnership(root)
  if (!owners.some(o => isDomainMap(o.map))) {
    say({
      error: 'no domain maps',
      hint: 'Write the domain maps first (a full build), then run claudemd. CLAUDE.md files are generated from them.'
    })
    return 5
  }
  const files = listFiles(root)
  const plan = planClaudeMd({ root, files, limit, deps: { owners, assign: assignChanges, isDomainMap } })
  const applied = flags.write ? applyClaudeMd(root, plan) : null
  const ignored = git(root, ['check-ignore', '-q', '.claude/maps/x.md']) !== null
  const warnings = []
  const moved = plan.items.filter(i => i.split || i.spilled).map(i => i.file)
  if (ignored && moved.length) {
    warnings.push('.claude/maps/ is gitignored, so the overflow files for ' + moved.join(', ') +
      ' exist only on this machine. Anyone else must run map-codebase to regenerate the details. ' +
      'Hand-written text that was split out (' + plan.items.filter(i => i.split).map(i => i.file).join(', ') +
      ') is NOT regenerable: do not commit the trimmed file unless its .handwritten.md is tracked.')
  }
  for (const i of plan.items.filter(i => i.skipped)) warnings.push(i.file + ' skipped: ' + i.skipped)
  say({
    root, limit, write: !!flags.write, domains: plan.domains,
    files: plan.items.map(({ text, extra, ...rest }) => ({ ...rest, overflow: extra.map(e => e.file) })),
    orphaned: plan.orphaned, capped: plan.capped,
    ...(applied || {}),
    warnings
  })
  return 0
}

function workspaceCmd (ws) {
  say({
    root: ws.root,
    name: ws.name,
    configured: Boolean(ws.config),
    repos: ws.repos.map(r => {
      const files = listFiles(r.path)
      const { tests, ci } = findTestAndCi(files)
      return {
        name: r.name,
        role: r.role,
        fileCount: files.length,
        stacks: detectStacks(files),
        infra: detectInfra(files),
        projectDocs: findProjectDocs(files).slice(0, 5),
        entryPoints: findEntryPoints(files, r.path).slice(0, 5),
        hasTests: tests.length > 0,
        hasCi: ci.length > 0
      }
    })
  })
  return 0
}

function edgesCmd (ws, flags) {
  const { edges, internal } = discoverEdges(ws.repos, { maxSites: flags.sites })
  const shown = flags.limit ? edges.slice(0, flags.limit) : edges
  const out = {
    root: ws.root,
    name: ws.name,
    edgeCount: edges.length,
    // Sites as "repo:file:line" strings: repeating the object keys tripled each site's size.
    edges: shown.map(e => ({ ...e, sites: e.sites.map(s => s.repo + ':' + s.file + ':' + s.line) })),
    internalCount: internal.length
  }
  if (shown.length < edges.length) out.omitted = edges.length - shown.length
  out.hint = 'Candidates only: the script asserts that the same string appears in two repos and ' +
    'nothing more. Confirm each before writing it into a map, and group them by controller or ' +
    'domain rather than listing every row.'
  say(out)
  return 0
}

function cli (argv) {
  const parsed = parseArgs(argv)
  if (parsed.error) {
    process.stderr.write('map.mjs: ' + parsed.error + '\n\n' + USAGE)
    return 2
  }
  const { flags, rest } = parsed
  const cmd = rest[0]
  const start = flags.root ?? process.cwd()

  if (flags.root !== null && !fs.existsSync(flags.root)) {
    process.stderr.write('map.mjs: --root does not exist: ' + flags.root + '\n')
    return 2
  }

  // ---- workspace-scoped commands, which operate on a container rather than one repo ----

  if (cmd === 'workspace' || cmd === 'edges' || (cmd === 'verify' && flags.workspace)) {
    const ws = findWorkspace(start)
    if (!ws) {
      say({
        error: 'not a workspace',
        start: path.resolve(start),
        hint: 'A workspace is a directory holding 2+ git repos. A single repo, or a folder of ' +
              'unrelated products, is not one. Add .claude-workspace.json to declare it explicitly.'
      })
      return 4
    }

    if (cmd === 'workspace') return workspaceCmd(ws)
    if (cmd === 'edges') return edgesCmd(ws, flags)

    // verify --workspace: every repo, plus the container's own workspace map.
    const opts = { maxAgeDays: flags.maxAge }
    const results = ws.repos.map(r => ({ repo: r.name, ...verifyMaps(r.path, opts) }))
    const wsLevel = verifyMaps(ws.root, opts)
    const ok = results.every(r => r.ok) && wsLevel.ok
    say({ root: ws.root, ok, workspaceMap: wsLevel, repos: results })
    return ok ? 0 : 1
  }

  // ---- repo-scoped commands ----

  if (!['scan', 'links', 'update', 'verify', 'gitignore', 'claudemd'].includes(cmd)) {
    process.stderr.write(USAGE)
    return 2
  }

  // Refuse outside a repo rather than falling back to the start directory. A container of
  // unrelated repos (e.g. ~/Projects) would otherwise scan tens of thousands of files and
  // report several stacks as if they were one system.
  const root = findRepoRoot(start)
  if (root === null) {
    say({
      error: 'not a git repository',
      start: path.resolve(start),
      hint: 'Run from inside a repo. A folder holding several repos is not itself a repo.'
    })
    return 3
  }

  if (cmd === 'scan') return scanCmd(root, flags)
  if (cmd === 'update') return updateCmd(root, flags)
  if (cmd === 'links') return linksCmd(root, flags)
  if (cmd === 'claudemd') return claudemdCmd(root, flags)
  if (cmd === 'verify') {
    const r = verifyMaps(root, { maxAgeDays: flags.maxAge })
    say({ root, ...r })
    return r.ok ? 0 : 1
  }
  const r = flags.write ? ensureGitignore(root) : gitignoreStatus(root)
  say({ root, ...r })
  return 0
}

// Run the CLI only when executed directly, not when imported by the test suite.
// MUST remain the last statement in this file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(cli(process.argv.slice(2)))
}
