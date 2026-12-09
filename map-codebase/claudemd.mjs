// claudemd.mjs — per-folder CLAUDE.md generation for map-codebase.
//
// Pure functions: the caller (map.mjs) supplies the file list, the map ownership and the
// filesystem root, so this module never imports map.mjs (no import cycle) and every function can
// be tested on a fixture.
//
// What it writes, and why it is shaped this way:
//  - One CLAUDE.md per folder a domain owns, plus the repo root. A domain's folders are the
//    directories that hold its files, climbed to the parent while the domain still owns most of
//    what is under it. Folders no domain owns get none.
//  - Everything this module writes lives between <!-- map-codebase:start --> and
//    <!-- map-codebase:end -->. Text outside the markers is the author's and is only ever MOVED
//    (verbatim) when a file is too long, never rewritten.
//  - Files reference each other with `@path` imports (resolved relative to the file that contains
//    them): a folder imports its domain map and the CLAUDE.md of each domain it calls; the root
//    imports the index and each domain's primary folder.
//  - A CLAUDE.md over the limit (default 150 lines) is brought under it: first the managed block's
//    detail sections move to .claude/maps/<domain>/<folder>.details.md; if hand-written text still
//    leaves the file too long, whole sections move, verbatim, to <folder>.handwritten.md and an
//    `@` import is left behind. Relative `@` imports inside moved text are re-pointed so they still
//    resolve from their new home.
import fs from 'node:fs'
import path from 'node:path'

export const CLAUDE_MD_LIMIT = 150
export const START = '<!-- map-codebase:start -->'
export const END = '<!-- map-codebase:end -->'
export const OV_START = '<!-- map-codebase:overflow -->'
export const OV_END = '<!-- /map-codebase:overflow -->'

const SHARE = 0.7 // a folder is climbed into while the domain owns at least this share of it
const FOLDER_CAP = 12 // folders per domain; the rest are reported, never silently dropped
const FILES_CAP = 25 // `## Files here` entries per folder before "+N more in the map"
const CALL_IMPORT_CAP = 5 // other domains' CLAUDE.md files imported per folder
const UNIT_MAX = 40 // a hand-written section longer than this may be split at blank lines
const MAPS = '.claude/maps'

const posix = p => String(p).replace(/\\/g, '/')
const lineCount = t => (t === '' ? 0 : t.replace(/\n+$/, '').split('\n').length)
const dirOf = f => { const d = path.posix.dirname(f); return d === '.' ? '' : d }
const rel = (fromDir, toFile) => path.posix.relative(fromDir || '.', toFile)
export const slugOf = dir => (String(dir || 'root').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'root')

// ------------------------------------------------------------------ folders a domain owns

/**
 * The folders a domain owns, largest first. `owned` = repo-relative files the domain's map owns;
 * `all` = every candidate file in the repo. Returns { folders: [{dir, files}], capped }.
 */
export function domainFolders (owned, all, { share = SHARE, cap = FOLDER_CAP } = {}) {
  const total = new Map()
  const mine = new Map()
  const bump = (m, f) => { for (let d = dirOf(f); d; d = dirOf(d)) m.set(d, (m.get(d) || 0) + 1) }
  for (const f of all) bump(total, f)
  for (const f of owned) bump(mine, f)
  const picked = new Set()
  for (const f of owned) {
    let d = dirOf(f)
    if (!d) continue
    for (;;) {
      const p = dirOf(d)
      if (!p) break
      if ((mine.get(p) || 0) / (total.get(p) || 1) >= share) d = p
      else break
    }
    picked.add(d)
  }
  // Nested picks collapse into their ancestor.
  const dirs = [...picked].filter(d => ![...picked].some(o => o !== d && d.startsWith(o + '/')))
  const folders = dirs.map(dir => ({ dir, files: mine.get(dir) || 0 })).sort((a, b) => b.files - a.files || a.dir.localeCompare(b.dir))
  return { folders: folders.slice(0, cap), capped: folders.slice(cap).map(f => f.dir) }
}

// ------------------------------------------------------------------ reading a domain map

/** Title, `## Structure` entries and `## Interactions` lines of a domain map. */
export function parseDomainMap (text) {
  const out = { title: null, structure: [], interactions: [] }
  let section = ''
  let fence = false
  for (const line of String(text || '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue }
    if (fence) continue
    if (!out.title && /^#\s+\S/.test(line)) { out.title = line.replace(/^#\s+/, '').trim(); continue }
    if (/^##+\s/.test(line)) { section = line.replace(/^##+\s*/, '').trim().toLowerCase(); continue }
    if (section === 'structure') {
      const m = line.match(/^\s*[-*]\s*`([^`]+)`\s*(?:[—–-]+\s*(.*))?$/)
      if (m) out.structure.push({ file: posix(m[1]), desc: (m[2] || '').trim() })
    } else if (section === 'interactions') {
      const m = line.match(/^\s*[-*]\s*(?:\*\*)?(calls|called by)(?:\*\*)?\s+`?([\w.-]+)`?(?:.*?[—–]\s*(.*))?$/i)
      if (m) out.interactions.push({ dir: m[1].toLowerCase(), domain: m[2], why: (m[3] || '').trim() })
    }
  }
  return out
}

// ------------------------------------------------------------------ rendering the block

function filesLines (ctx, baseDir) {
  const inFolder = ctx.map.structure.filter(e => e.file.startsWith(ctx.folder + '/'))
  const shown = inFolder.slice(0, FILES_CAP).map(e => `- \`${e.file}\`${e.desc ? ' — ' + e.desc : ''}`)
  if (inFolder.length > FILES_CAP) shown.push(`- … ${inFolder.length - FILES_CAP} more in @${rel(baseDir, ctx.mapFile)}`)
  return shown
}

function interactionLines (ctx, baseDir) {
  const out = []
  let imports = 0
  for (const i of ctx.map.interactions) {
    const target = ctx.primary[i.domain]
    const why = i.why ? ` — ${i.why}` : ''
    if (i.dir === 'calls' && target && imports < CALL_IMPORT_CAP) {
      out.push(`- calls ${i.domain}: @${rel(baseDir, target + '/CLAUDE.md')}${why}`)
      imports++
    } else out.push(`- ${i.dir} ${i.domain}${target ? ` (${target}/)` : ''}${why}`)
  }
  return out
}

/**
 * The managed block, as { head, sections } where `head` always stays in the file and each section
 * is { title, lines(baseDir) } that may be moved to a details file when the file runs long.
 */
export function blockParts (ctx) {
  if (ctx.kind === 'root') {
    const head = [
      `# ${ctx.repoName} — agent map`,
      'Generated by map-codebase. Edit outside this block; anything inside it is rewritten on the next run.',
      `- Index: @${ctx.indexFile}`
    ]
    return {
      head,
      sections: [{
        title: 'Domains',
        lines: baseDir => ctx.domains.map(d => `- ${d.domain} — @${rel(baseDir, d.primary + '/CLAUDE.md')}${d.others.length ? ` (also ${d.others.join(', ')})` : ''}`)
      }]
    }
  }
  const head = [
    `# ${ctx.map.title || ctx.domain} — \`${ctx.folder}/\``,
    `Part of the **${ctx.domain}** domain. Generated by map-codebase. Edit outside this block; anything inside it is rewritten on the next run.`,
    `- Domain map: @${rel(ctx.dir, ctx.mapFile)}`
  ]
  const sections = []
  if (ctx.map.structure.some(e => e.file.startsWith(ctx.folder + '/'))) sections.push({ title: 'Files here', lines: b => filesLines(ctx, b) })
  if (ctx.map.interactions.length) sections.push({ title: 'Interactions', lines: b => interactionLines(ctx, b) })
  return { head, sections }
}

const renderSections = (sections, baseDir) => sections.map(s => `## ${s.title}\n${s.lines(baseDir).join('\n')}`).join('\n\n')

// ------------------------------------------------------------------ splitting hand-written text

function fenceMask (lines) {
  let f = false
  return lines.map(l => {
    if (/^\s*(```|~~~)/.test(l)) { f = !f; return true }
    return f
  })
}

/** Heading-delimited sections of `text`; oversized ones are cut at blank lines outside fences. */
export function splitUnits (text, max = UNIT_MAX) {
  const lines = String(text).replace(/\n+$/, '').split('\n')
  if (lines.length === 1 && lines[0] === '') return []
  const fence = fenceMask(lines)
  const units = []
  let cur = []
  const flush = () => { if (cur.length) { units.push(cur); cur = [] } }
  lines.forEach((l, i) => {
    if (!fence[i] && /^#{1,6}\s/.test(l) && cur.length) flush()
    cur.push(l)
  })
  flush()
  const out = []
  for (const u of units) {
    if (u.length <= max) { out.push(u.join('\n').replace(/\n+$/, '')); continue }
    const f = fenceMask(u)
    const paras = []
    let p = []
    u.forEach((l, i) => {
      p.push(l)
      if (!f[i] && l.trim() === '' && !f[i + 1 < u.length ? i + 1 : i]) { paras.push(p); p = [] }
    })
    if (p.length) paras.push(p)
    let chunk = []
    for (const para of paras) {
      if (chunk.length && chunk.length + para.length > max) { out.push(chunk.join('\n').replace(/\n+$/, '')); chunk = [] }
      chunk = chunk.concat(para)
    }
    if (chunk.length) out.push(chunk.join('\n').replace(/\n+$/, ''))
  }
  return out
}

/** Re-points `@relative/path` imports (outside code) so they still resolve from `toDir`. */
export function rewriteImports (text, fromDir, toDir, exists) {
  const lines = String(text).split('\n')
  const fence = fenceMask(lines)
  return lines.map((line, i) => {
    if (fence[i] || !line.includes('@')) return line
    return line.split('`').map((seg, k) => (k % 2 ? seg : seg.replace(/(^|[\s(])@([^\s)'"]+)/g, (m, pre, p) => {
      const clean = p.replace(/[.,;:!?]+$/, '')
      if (!clean || /^[~/]/.test(clean) || /:\/\//.test(clean) || /^[A-Za-z]:/.test(clean)) return m
      const target = path.posix.normalize(path.posix.join(fromDir || '.', clean))
      if (target.startsWith('..') || !exists(target)) return m
      return pre + '@' + rel(toDir, target) + p.slice(clean.length)
    }))).join('`')
  }).join('\n')
}

// ------------------------------------------------------------------ composing one file

const stripOverflow = text => {
  const a = text.indexOf(OV_START)
  const b = text.indexOf(OV_END)
  if (a === -1 || b === -1 || b < a) return { text, had: false }
  return { text: (text.slice(0, a) + text.slice(b + OV_END.length)).replace(/\n{3,}/g, '\n\n'), had: true }
}

const tidy = parts => parts.map(p => p.replace(/^\n+|\s+$/g, '')).filter(Boolean).join('\n\n')

/**
 * Builds the new text of one CLAUDE.md.
 *   target   { file, kind, domainDir, slug }   domainDir = folder under .claude/maps for overflow
 *   existing current text or null
 *   parts    blockParts() result, or null to only enforce the size limit (a file we do not manage)
 * Returns { text, extra: [{ file, text, append }], spilled, split, lines, skipped? }.
 */
export function composeFile ({ target, existing, parts, limit = CLAUDE_MD_LIMIT, exists = () => false, readExtra = () => null }) {
  const crlf = !!existing && existing.includes('\r\n')
  const cur = existing == null ? '' : existing.replace(/\r\n/g, '\n')
  const dir = dirOf(target.file)
  const detailsFile = `${MAPS}/${target.domainDir}/${target.slug}.details.md`
  const handFile = `${MAPS}/${target.domainDir}/${target.slug}.handwritten.md`
  const result = { text: '', extra: [], spilled: false, split: false }

  let before = cur
  let after = ''
  const a = cur.indexOf(START)
  if (a !== -1) {
    const b = cur.indexOf(END, a)
    if (b === -1) return { ...result, text: existing, skipped: 'start marker without end marker' }
    before = cur.slice(0, a)
    after = cur.slice(b + END.length)
  }
  const ovB = stripOverflow(before)
  const ovA = stripOverflow(after)
  before = ovB.text
  after = ovA.text
  const hadOverflow = ovB.had || ovA.had

  const finish = (text) => {
    const body = text.replace(/\n+$/, '') + '\n'
    result.text = crlf ? body.replace(/\n/g, '\r\n') : body
    result.lines = lineCount(body)
    return result
  }
  const wrap = lines => [START, ...lines, END].join('\n')
  const ovRegion = () => [OV_START, `Moved here to keep this file under ${limit} lines: @${rel(dir, handFile)}`, OV_END].join('\n')

  const assemble = (b, blockText, aft, ov) => tidy([b, blockText, aft, ov])

  let blockText = ''
  if (parts) {
    blockText = wrap([...parts.head, '', renderSections(parts.sections, dir)].filter((l, i, arr) => !(l === '' && i === arr.length - 1)))
  }
  let text = assemble(before, blockText, after, hadOverflow ? ovRegion() : '')
  if (lineCount(text) <= limit) return finish(text)

  // 1. Move the managed block's detail sections out.
  if (parts && parts.sections.length) {
    const moreLine = `- More: @${rel(dir, detailsFile)}`
    blockText = wrap([...parts.head, moreLine])
    result.extra.push({ file: detailsFile, text: `# ${target.slug} — details\nGenerated by map-codebase; moved out of ${target.file} to keep it short.\n\n${renderSections(parts.sections, posix(path.posix.dirname(detailsFile)))}\n`, append: false })
    result.spilled = true
    text = assemble(before, blockText, after, hadOverflow ? ovRegion() : '')
    if (lineCount(text) <= limit) return finish(text)
  }

  // 2. Move hand-written sections out, verbatim, from the end backwards-in-order keeping a prefix.
  const units = [...splitUnits(before).map(t => ({ t, side: 'b' })), ...splitUnits(after).map(t => ({ t, side: 'a' }))]
  const budget = limit - lineCount(blockText) - 4 // blank lines + the overflow region (3)
  const keep = []
  const move = []
  let used = 0
  let moving = false
  for (const u of units) {
    const n = lineCount(u.t) + 1
    if (!moving && used + n <= budget) { keep.push(u); used += n } else { moving = true; move.push(u) }
  }
  if (move.length) {
    const moved = rewriteImports(move.map(u => u.t).join('\n\n'), dir, posix(path.posix.dirname(handFile)), exists)
    const prev = readExtra(handFile)
    const header = `<!-- moved verbatim from ${target.file} by map-codebase -->`
    result.extra.push({ file: handFile, text: prev ? prev.replace(/\s+$/, '') + '\n\n' + header + '\n' + moved + '\n' : header + '\n' + moved + '\n', append: !!prev })
    result.split = true
    text = assemble(
      keep.filter(u => u.side === 'b').map(u => u.t).join('\n\n'),
      blockText,
      keep.filter(u => u.side === 'a').map(u => u.t).join('\n\n'),
      ovRegion()
    )
  }
  return finish(text)
}

// ------------------------------------------------------------------ the whole plan

const isClaudeMd = f => path.posix.basename(f) === 'CLAUDE.md' && !f.startsWith(MAPS + '/')

/**
 * Plans every CLAUDE.md. deps = { owners, assign, isDomainMap }, as map.mjs defines them.
 * Returns { items, orphaned, capped, domains } and touches nothing on disk except by reading.
 */
export function planClaudeMd ({ root, files, deps, limit = CLAUDE_MD_LIMIT }) {
  const repoName = path.basename(path.resolve(root))
  const read = f => { try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null } }
  const exists = f => { try { return fs.statSync(path.join(root, f)).isFile() } catch { return false } }
  const code = files.filter(f => !f.startsWith('.claude/') && path.posix.basename(f) !== 'CLAUDE.md')
  const { byMap } = deps.assign(deps.owners, code)
  const domainMaps = deps.owners.filter(o => deps.isDomainMap(o.map) && !o.map.slice(MAPS.length + 1).includes('/'))

  const info = []
  const capped = []
  for (const o of domainMaps) {
    const domain = path.posix.basename(o.map, '.md')
    const { folders, capped: c } = domainFolders(byMap.get(o.map) || [], code)
    if (c.length) capped.push({ domain, dropped: c })
    if (folders.length) info.push({ domain, mapFile: o.map, map: parseDomainMap(o.text), folders })
  }
  const primary = {}
  for (const d of info) primary[d.domain] = d.folders[0].dir

  const targets = []
  const taken = new Set()
  for (const d of info) {
    for (const f of d.folders) {
      const file = `${f.dir}/CLAUDE.md`
      if (taken.has(file)) continue
      taken.add(file)
      const ctx = { kind: 'domain', domain: d.domain, folder: f.dir, dir: f.dir, map: d.map, mapFile: d.mapFile, primary }
      targets.push({ file, kind: 'domain', domain: d.domain, domainDir: d.domain, slug: slugOf(f.dir), parts: blockParts(ctx) })
    }
  }
  if (info.length) {
    const ctx = {
      kind: 'root', repoName, indexFile: `${MAPS}/index.md`,
      domains: info.map(d => ({ domain: d.domain, primary: d.folders[0].dir, others: d.folders.slice(1).map(f => f.dir) }))
    }
    targets.push({ file: 'CLAUDE.md', kind: 'root', domainDir: '_root', slug: 'root', parts: blockParts(ctx) })
    taken.add('CLAUDE.md')
  }
  // Every other CLAUDE.md in the repo: size limit only, never a managed block.
  const orphaned = []
  for (const f of files.filter(isClaudeMd)) {
    if (taken.has(f)) continue
    const text = read(f) || ''
    if (text.includes(START)) orphaned.push(f)
    else targets.push({ file: f, kind: 'other', domainDir: '_other', slug: slugOf(dirOf(f) || 'root'), parts: null })
  }

  const items = targets.map(t => {
    const existing = read(t.file)
    const out = composeFile({ target: t, existing, parts: t.parts, limit, exists, readExtra: read })
    return {
      file: t.file, kind: t.kind, domain: t.domain || null,
      action: existing == null ? 'create' : (out.text === existing ? 'unchanged' : 'update'),
      lines: out.lines ?? lineCount(out.text),
      spilled: out.spilled, split: out.split, skipped: out.skipped || null,
      text: out.text, extra: out.extra
    }
  })
  return { items, orphaned, capped, domains: info.map(d => d.domain) }
}

/** Removes our block from a file no longer in the plan; deletes the file if nothing else is left. */
export function stripBlock (text) {
  const crlf = text.includes('\r\n')
  const t = text.replace(/\r\n/g, '\n')
  const a = t.indexOf(START)
  const b = t.indexOf(END, a)
  if (a === -1 || b === -1) return { text, removed: false, empty: false }
  const rest = tidy([t.slice(0, a), t.slice(b + END.length)])
  const out = rest ? rest + '\n' : ''
  return { text: crlf ? out.replace(/\n/g, '\r\n') : out, removed: true, empty: rest === '' }
}

/** Applies a plan. Writes only what changed. Returns what it did. */
export function applyClaudeMd (root, plan) {
  const wrote = []
  const removed = []
  const put = (f, text) => {
    const abs = path.join(root, f)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  for (const it of plan.items) {
    if (it.skipped) continue
    for (const x of it.extra) put(x.file, x.text)
    if (it.action !== 'unchanged') { put(it.file, it.text); wrote.push(it.file) }
  }
  for (const f of plan.orphaned) {
    const abs = path.join(root, f)
    const s = stripBlock(fs.readFileSync(abs, 'utf8'))
    if (!s.removed) continue
    if (s.empty) fs.unlinkSync(abs)
    else fs.writeFileSync(abs, s.text)
    removed.push(f)
  }
  return { wrote, removed }
}

// ------------------------------------------------------------------ cheap health check (verify)

/**
 * Warn-only checks for `verify`: oversized files, broken imports inside our own regions, and
 * maps that exist with no generated CLAUDE.md at all. Reads only CLAUDE.md files.
 */
export function claudeMdHealth (root, files, { limit = CLAUDE_MD_LIMIT, domainMaps = 0 } = {}) {
  const oversized = []
  const brokenImports = []
  let managed = 0
  for (const f of files.filter(isClaudeMd)) {
    let text
    try { text = fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n') } catch { continue }
    const n = lineCount(text)
    if (n > limit) oversized.push({ file: f, lines: n })
    const regions = []
    const a = text.indexOf(START)
    if (a !== -1) { managed++; const b = text.indexOf(END, a); regions.push(text.slice(a, b === -1 ? undefined : b)) }
    const o = text.indexOf(OV_START)
    if (o !== -1) regions.push(text.slice(o, text.indexOf(OV_END, o) === -1 ? undefined : text.indexOf(OV_END, o)))
    for (const r of regions) {
      for (const m of r.matchAll(/(?:^|[\s(])@([^\s)'"`]+)/g)) {
        const p = m[1].replace(/[.,;:!?]+$/, '')
        const target = path.posix.normalize(path.posix.join(dirOf(f) || '.', p))
        try { if (!fs.statSync(path.join(root, target)).isFile()) throw new Error('x') } catch { brokenImports.push({ file: f, import: p }) }
      }
    }
  }
  return {
    claudeMdOversized: oversized,
    claudeMdBrokenImports: brokenImports,
    ...(domainMaps > 0 && managed === 0 ? { claudeMdMissing: true } : {})
  }
}
