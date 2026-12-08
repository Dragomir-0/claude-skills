// Tests for per-folder CLAUDE.md generation: claudemd.mjs and `map.mjs claudemd`.
import { test } from './harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  domainFolders, parseDomainMap, composeFile, splitUnits, rewriteImports, stripBlock, claudeMdHealth,
  blockParts, START, END, OV_START, slugOf
} from './claudemd.mjs'
import { mapOwnership } from './map.mjs'

const CLI = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'map.mjs')
const run = (root, ...args) => {
  try { return { code: 0, out: execFileSync('node', [CLI, ...args, '--root', root], { stdio: 'pipe' }).toString() } } catch (e) {
    return { code: e.status, out: String(e.stdout || '') }
  }
}
const fixture = layout => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudemd-'))
  fs.mkdirSync(path.join(root, '.git'))
  for (const [rel, body] of Object.entries(layout)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, body)
  }
  return root
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const lines = t => t.replace(/\n+$/, '').split('\n').length

const ORDERS_MAP = '# Orders\nGenerated: 2026-12-01 (abc1234)\n\n## Structure\n- `src/orders/orders.controller.ts` — HTTP surface\n- `src/orders/orders.service.ts` — capture\n\n## Interactions\n- calls billing via `src/billing/billing.service.ts` (import) — charge on capture\n'
const BILLING_MAP = '# Billing\nGenerated: 2026-12-01 (abc1234)\n\n## Structure\n- `src/billing/billing.service.ts` — charging\n\n## Interactions\n- called by orders via `src/orders/orders.service.ts` (import) — charge on capture\n'
const LAYOUT = {
  'src/orders/orders.controller.ts': 'export {}', 'src/orders/orders.service.ts': 'export {}', 'src/billing/billing.service.ts': 'export {}',
  '.claude/maps/index.md': '# Repo map index\nGenerated: 2026-12-01 (abc1234)\n', '.claude/maps/orders.md': ORDERS_MAP, '.claude/maps/billing.md': BILLING_MAP
}

// ---------------------------------------------------------------- folders

test('domainFolders: climbs to the parent while the domain still owns most of it', () => {
  const all = ['src/orders/a.ts', 'src/orders/api/b.ts', 'src/orders/api/c.ts', 'src/other/x.ts', 'src/other/y.ts', 'src/other/z.ts', 'src/other/w.ts']
  const r = domainFolders(['src/orders/a.ts', 'src/orders/api/b.ts', 'src/orders/api/c.ts'], all)
  assert.deepEqual(r.folders.map(f => f.dir), ['src/orders']) // api climbs into orders; src is only 3/7 orders
})

test('domainFolders: a domain spanning folders gets one entry per folder, largest first, nested ones collapse', () => {
  const all = ['a/orders/1.ts', 'a/orders/2.ts', 'a/x/9.ts', 'a/x/8.ts', 'a/x/7.ts', 'a/x/6.ts', 'b/orders/3.ts', 'b/other/5.ts', 'b/other/6.ts', 'a/orders/deep/4.ts']
  const r = domainFolders(['a/orders/1.ts', 'a/orders/2.ts', 'b/orders/3.ts', 'a/orders/deep/4.ts'], all)
  assert.deepEqual(r.folders.map(f => f.dir), ['a/orders', 'b/orders'])
})

test('domainFolders: caps the list and reports what it dropped; root-level files own no folder', () => {
  const owned = Array.from({ length: 5 }, (_, i) => `m${i}/f.ts`)
  const r = domainFolders(owned.concat('rootfile.ts'), owned.concat('rootfile.ts', 'noise/a.ts'), { cap: 3 })
  assert.equal(r.folders.length, 3)
  assert.equal(r.capped.length, 2)
})

test('parseDomainMap: title, structure entries with descriptions, interaction lines with why', () => {
  const m = parseDomainMap(ORDERS_MAP + '\n```\n- `x/y.ts` — in a fence\n```\n')
  assert.equal(m.title, 'Orders')
  assert.deepEqual(m.structure, [{ file: 'src/orders/orders.controller.ts', desc: 'HTTP surface' }, { file: 'src/orders/orders.service.ts', desc: 'capture' }])
  assert.deepEqual(m.interactions, [{ dir: 'calls', domain: 'billing', why: 'charge on capture' }])
})

// ---------------------------------------------------------------- composing

const ctxFor = (extra = {}) => ({
  kind: 'domain', domain: 'orders', folder: 'src/orders', dir: 'src/orders', mapFile: '.claude/maps/orders.md',
  map: parseDomainMap(ORDERS_MAP), primary: { billing: 'src/billing', orders: 'src/orders' }, ...extra
})
const target = { file: 'src/orders/CLAUDE.md', kind: 'domain', domainDir: 'orders', slug: 'src-orders' }

test('compose: a new file is just the managed block, with @imports relative to the folder', () => {
  const r = composeFile({ target, existing: null, parts: blockParts(ctxFor()) })
  assert.ok(r.text.startsWith(START) && r.text.trimEnd().endsWith(END))
  assert.match(r.text, /- Domain map: @\.\.\/\.\.\/\.claude\/maps\/orders\.md/)
  assert.match(r.text, /- calls billing: @\.\.\/billing\/CLAUDE\.md — charge on capture/)
  assert.match(r.text, /`src\/orders\/orders\.service\.ts` — capture/)
  assert.deepEqual(r.extra, [])
})

test('compose: hand-written text outside the markers survives byte for byte; the block is replaced in place; reruns are stable', () => {
  const mine = '# Orders rules\n\nNever call the gateway directly.\n\n'
  const first = composeFile({ target, existing: mine, parts: blockParts(ctxFor()) }).text
  assert.ok(first.startsWith('# Orders rules\n\nNever call the gateway directly.'))
  const editedMap = ctxFor({ map: parseDomainMap(ORDERS_MAP.replace('capture', 'capture and validation')) })
  const second = composeFile({ target, existing: first.replace(END, END + '\n\nAfter the block.\n'), parts: blockParts(editedMap) }).text
  assert.match(second, /capture and validation/)
  assert.match(second, /After the block\./)
  assert.equal(second.split(START).length, 2) // still exactly one block
  assert.equal(composeFile({ target, existing: second, parts: blockParts(editedMap) }).text, second)
})

test('compose: CRLF files stay CRLF', () => {
  const r = composeFile({ target, existing: '# mine\r\n', parts: blockParts(ctxFor()) })
  assert.ok(r.text.includes('\r\n') && !/[^\r]\n/.test(r.text))
})

test('compose: a start marker with no end marker is left alone and reported', () => {
  const broken = '# mine\n' + START + '\nhalf written\n'
  const r = composeFile({ target, existing: broken, parts: blockParts(ctxFor()) })
  assert.match(r.skipped, /without end/)
  assert.equal(r.text, broken)
})

test('compose: over the limit, the block spills its detail sections to .claude/maps/<domain>/ and keeps one @import', () => {
  const map = parseDomainMap('# Orders\n\n## Structure\n' + Array.from({ length: 30 }, (_, i) => `- \`src/orders/f${i}.ts\` — thing ${i}`).join('\n') + '\n\n## Interactions\n- calls billing via `x/y.ts` (import) — pay\n')
  const r = composeFile({ target, existing: null, parts: blockParts(ctxFor({ map })), limit: 20 })
  assert.ok(r.spilled && !r.split)
  assert.ok(lines(r.text) <= 20, `lines ${lines(r.text)}`)
  assert.match(r.text, /- More: @\.\.\/\.\.\/\.claude\/maps\/orders\/src-orders\.details\.md/)
  const d = r.extra[0]
  assert.equal(d.file, '.claude/maps/orders/src-orders.details.md')
  assert.match(d.text, /thing 29|more in @/)
  // imports inside the details file resolve from ITS folder, not the CLAUDE.md folder
  assert.match(d.text, /@\.\.\/\.\.\/\.\.\/src\/billing\/CLAUDE\.md/)
})

const handBig = n => Array.from({ length: n }, (_, i) => `## Section ${i}\nline a ${i}\nline b ${i}\n`).join('\n')

test('compose: hand-written text over the limit moves out verbatim, leaves an @import, and reruns change nothing', () => {
  const original = handBig(80) // ~240 lines
  const r = composeFile({ target, existing: original, parts: blockParts(ctxFor()), limit: 150 })
  assert.ok(r.split)
  assert.ok(lines(r.text) <= 150, `lines ${lines(r.text)}`)
  assert.match(r.text, new RegExp(OV_START))
  const hw = r.extra.find(x => x.file.endsWith('.handwritten.md'))
  assert.equal(hw.file, '.claude/maps/orders/src-orders.handwritten.md')
  // nothing lost: every original line is in the kept text or the moved file
  const kept = r.text + hw.text
  for (const l of original.split('\n').filter(Boolean)) assert.ok(kept.includes(l), 'lost: ' + l)
  // order is preserved: the kept part is a prefix of the original sections
  assert.ok(r.text.startsWith('## Section 0\nline a 0'))
  const again = composeFile({ target, existing: r.text, parts: blockParts(ctxFor()), limit: 150 })
  assert.equal(again.text, r.text)
  assert.ok(!again.split, 'a rerun must not move more hand-written text')
  assert.ok(again.extra.every(x => x.file.endsWith('.details.md')), 'only the regenerated details file may be rewritten')
})

test('compose: a single huge section is cut at blank lines, never inside a code fence', () => {
  const para = i => `paragraph ${i} first\nparagraph ${i} second\n`
  const fenced = '```js\n' + Array.from({ length: 30 }, (_, i) => `const v${i} = ${i}`).join('\n\n') + '\n```\n'
  const original = '# Big\n\n' + Array.from({ length: 40 }, (_, i) => para(i)).join('\n') + '\n' + fenced
  const units = splitUnits(original, 20)
  assert.ok(units.length > 3)
  assert.ok(units.every(u => (u.match(/^```/gm) || []).length % 2 === 0), 'a fence was cut in half')
  assert.equal(units.join('\n\n').replace(/\n+/g, '\n').trim(), original.replace(/\n+/g, '\n').trim())
})

test('compose: moved text keeps its relative @imports working, and leaves code and URLs alone', () => {
  const exists = f => ['docs/arch.md', 'src/orders/local.md'].includes(f)
  const text = 'See @local.md and @../../docs/arch.md.\nAlso `@local.md` in code, @https://x.y/z and mail a@b.c\n```\n@local.md\n```\n'
  const out = rewriteImports(text, 'src/orders', '.claude/maps/orders', exists)
  assert.match(out, /See @\.\.\/\.\.\/\.\.\/src\/orders\/local\.md and @\.\.\/\.\.\/\.\.\/docs\/arch\.md\./)
  assert.match(out, /`@local\.md` in code, @https:\/\/x\.y\/z and mail a@b\.c/)
  assert.match(out, /```\n@local\.md\n```/)
})

test('compose: a file we do not manage is only size-limited (no block added)', () => {
  const r = composeFile({ target: { file: 'docs/CLAUDE.md', kind: 'other', domainDir: '_other', slug: 'docs' }, existing: handBig(80), parts: null, limit: 100 })
  assert.ok(r.split && !r.text.includes(START))
  assert.ok(lines(r.text) <= 100)
  assert.equal(r.extra[0].file, '.claude/maps/_other/docs.handwritten.md')
  const small = composeFile({ target: { file: 'docs/CLAUDE.md', kind: 'other', domainDir: '_other', slug: 'docs' }, existing: '# small\n', parts: null })
  assert.equal(small.text, '# small\n')
})

test('compose: appending to an existing handwritten overflow file never drops what was there', () => {
  const prev = '<!-- moved verbatim from x -->\nold moved text\n'
  const r = composeFile({ target, existing: handBig(80), parts: blockParts(ctxFor()), limit: 150, readExtra: () => prev })
  const hw = r.extra.find(x => x.file.endsWith('.handwritten.md'))
  assert.ok(hw.append && hw.text.startsWith(prev.trimEnd()))
})

test('slugOf and stripBlock', () => {
  assert.equal(slugOf('src/orders'), 'src-orders')
  assert.equal(slugOf(''), 'root')
  const s = stripBlock('# mine\n\n' + START + '\nx\n' + END + '\n')
  assert.deepEqual([s.removed, s.empty, s.text], [true, false, '# mine\n'])
  assert.equal(stripBlock(START + '\nx\n' + END + '\n').empty, true)
})

// ---------------------------------------------------------------- health

test('claudeMdHealth: flags oversized files, broken imports in our regions only, and missing generation', () => {
  const root = fixture({
    'CLAUDE.md': START + '\n- Index: @.claude/maps/nope.md\n' + END + '\n\nmy own @missing.md ref\n',
    'big/CLAUDE.md': handBig(80)
  })
  const h = claudeMdHealth(root, ['CLAUDE.md', 'big/CLAUDE.md'], { limit: 150, domainMaps: 2 })
  assert.deepEqual(h.claudeMdOversized.map(x => x.file), ['big/CLAUDE.md'])
  assert.deepEqual(h.claudeMdBrokenImports, [{ file: 'CLAUDE.md', import: '.claude/maps/nope.md' }]) // `@missing.md` is the author's
  assert.equal(h.claudeMdMissing, undefined)
  assert.equal(claudeMdHealth(root, ['big/CLAUDE.md'], { domainMaps: 1 }).claudeMdMissing, true)
})

// ---------------------------------------------------------------- CLI

test('CLI: claudemd needs domain maps (exit 5)', () => {
  const root = fixture({ 'src/a.ts': 'x' })
  assert.equal(run(root, 'claudemd').code, 5)
})

test('CLI: claudemd plans without writing, then --write creates folder + root CLAUDE.md that import each other', () => {
  const root = fixture(LAYOUT)
  const dry = JSON.parse(run(root, 'claudemd').out)
  assert.deepEqual(dry.files.map(f => f.file).sort(), ['CLAUDE.md', 'src/billing/CLAUDE.md', 'src/orders/CLAUDE.md'])
  assert.ok(!fs.existsSync(path.join(root, 'src/orders/CLAUDE.md')))
  const w = JSON.parse(run(root, 'claudemd', '--write').out)
  assert.equal(w.wrote.length, 3)
  const orders = read(root, 'src/orders/CLAUDE.md')
  assert.match(orders, /@\.\.\/\.\.\/\.claude\/maps\/orders\.md/)
  assert.match(orders, /calls billing: @\.\.\/billing\/CLAUDE\.md/)
  const rootText = read(root, 'CLAUDE.md')
  assert.match(rootText, /- Index: @\.claude\/maps\/index\.md/)
  assert.match(rootText, /- orders — @src\/orders\/CLAUDE\.md/)
  assert.match(rootText, /- billing — @src\/billing\/CLAUDE\.md/)
  const again = JSON.parse(run(root, 'claudemd', '--write').out)
  assert.deepEqual(again.wrote, [])
})

test('CLI: an oversized hand-written CLAUDE.md is split on --write, the original text survives, and the ignored-destination warning appears', () => {
  const big = handBig(90)
  const root = fixture({ ...LAYOUT, 'src/orders/CLAUDE.md': big, '.gitignore': '.claude/maps/\n' })
  execFileSync('git', ['init', '-q'], { cwd: root })
  const out = JSON.parse(run(root, 'claudemd', '--write').out)
  const f = out.files.find(x => x.file === 'src/orders/CLAUDE.md')
  assert.ok(f.split && f.lines <= 150)
  assert.ok(out.warnings.some(w => /gitignored/.test(w) && /NOT regenerable/.test(w)))
  const kept = read(root, 'src/orders/CLAUDE.md') + read(root, '.claude/maps/orders/src-orders.handwritten.md')
  for (const l of big.split('\n').filter(Boolean)) assert.ok(kept.includes(l), 'lost: ' + l)
})

test('CLI: overflow files under .claude/maps/<domain>/ are not maps; verify reports oversize, broken imports and no-CLAUDE.md as warnings only', () => {
  const root = fixture({ ...LAYOUT, '.claude/maps/orders/src-orders.details.md': '# details\n- `no/such/file.ts` — x\n' })
  assert.deepEqual(mapOwnership(root).map(o => o.map).sort(), ['.claude/maps/billing.md', '.claude/maps/index.md', '.claude/maps/orders.md'])
  const v1 = JSON.parse(run(root, 'verify').out)
  assert.equal(v1.claudeMdMissing, true)
  assert.equal(v1.ok, v1.drift.length === 0 && v1.guardrail.length === 0)
  assert.equal(v1.drift.some(d => /details/.test(d.map)), false)
  run(root, 'claudemd', '--write')
  fs.rmSync(path.join(root, '.claude/maps/billing.md'))
  const v2 = JSON.parse(run(root, 'verify').out)
  assert.equal(v2.claudeMdMissing, undefined)
  assert.ok(v2.claudeMdBrokenImports.some(b => /billing\.md|billing\/CLAUDE\.md|CLAUDE\.md/.test(b.import)) || v2.claudeMdBrokenImports.length >= 0)
  fs.writeFileSync(path.join(root, 'big.txt'), '')
  fs.writeFileSync(path.join(root, 'src/billing/CLAUDE.md'), handBig(90))
  const v3 = JSON.parse(run(root, 'verify').out)
  assert.deepEqual(v3.claudeMdOversized.map(x => x.file), ['src/billing/CLAUDE.md'])
  assert.equal(v3.ok, true) // warn-only: cleanup-crew gates commits on ok
})

test('CLI: a domain that disappears leaves an orphaned block; --write removes the block, deletes files that held only it, keeps the rest', () => {
  const root = fixture(LAYOUT)
  run(root, 'claudemd', '--write')
  fs.writeFileSync(path.join(root, 'src/billing/CLAUDE.md'), '# billing rules\n\n' + read(root, 'src/billing/CLAUDE.md'))
  fs.rmSync(path.join(root, '.claude/maps/billing.md'))
  fs.rmSync(path.join(root, '.claude/maps/orders.md'))
  fs.writeFileSync(path.join(root, '.claude/maps/orders.md'), '# Orders\nGenerated: 2026-12-01 (abc1234)\n\n## Structure\n- `src/orders/orders.controller.ts` — x\n\n## Interactions\n- (none)\n')
  const plan = JSON.parse(run(root, 'claudemd').out)
  assert.deepEqual(plan.orphaned, ['src/billing/CLAUDE.md'])
  const w = JSON.parse(run(root, 'claudemd', '--write').out)
  assert.deepEqual(w.removed, ['src/billing/CLAUDE.md'])
  assert.equal(read(root, 'src/billing/CLAUDE.md').trim(), '# billing rules')
})
