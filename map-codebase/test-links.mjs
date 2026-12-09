// Tests for the in-repo interaction graph: `map.mjs links`, ownership of cross-domain citations,
// and verify's warn-only Interactions checks. Run with: node run-tests.mjs
import { test } from './harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  stripJsonc, buildImportGraph, dirClusters, computeLinks, mapOwnership, assignChanges,
  verifyMaps, interactionLines, ownedText, isBarred, edgeNames, walk
} from './map.mjs'

const CLI = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'map.mjs')

function fixture (layout) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maplinks-'))
  for (const [rel, body] of Object.entries(layout)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, body)
  }
  return root
}

function gitFixture (layout) {
  const root = fixture(layout)
  const g = a => execFileSync('git', a, { cwd: root, stdio: 'pipe' })
  g(['init', '-q'])
  g(['config', 'user.email', 'test@example.com'])
  g(['config', 'user.name', 'test'])
  g(['config', 'commit.gpgsign', 'false'])
  g(['add', '-A'])
  g(['commit', '-qm', 'init'])
  return root
}

const graphOf = layout => {
  const root = fixture(layout)
  return buildImportGraph(root, walk(root))
}
const targets = (g, f) => [...(g.edges.get(f) ?? [])].sort()

function runCli (args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { stdio: 'pipe' }).toString() }
  } catch (e) {
    return { code: e.status, out: (e.stdout || '').toString() }
  }
}

// ------------------------------------------------------------------------------ JSONC

test('links: stripJsonc keeps "@/*" alias globs that look like comment openers', () => {
  const src = '{\n  // comment\n  "compilerOptions": { "paths": { "@/*": ["src/*"], }, /* block */ },\n}'
  const cfg = JSON.parse(stripJsonc(src))
  assert.deepEqual(cfg.compilerOptions.paths['@/*'], ['src/*'])
})

// ------------------------------------------------------------------------------ TS/JS

test('links: TS relative, alias, index, export-from, dynamic import and require resolve', () => {
  const g = graphOf({
    'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
    'src/app.ts': "import { a } from './orders'\nimport type { B } from '@/billing/b'\n" +
                  "export * from './shared/util.js'\nconst r = () => import('./lazy/route')\n" +
                  "const x = require('./cjs')\nimport React from 'react'",
    'src/orders/index.ts': 'export const a = 1',
    'src/billing/b.ts': 'export type B = 1',
    'src/shared/util.ts': 'export const u = 1',
    'src/lazy/route.tsx': 'export default 1',
    'src/cjs.js': 'module.exports = 1'
  })
  assert.deepEqual(targets(g, 'src/app.ts'), [
    'src/billing/b.ts', 'src/cjs.js', 'src/lazy/route.tsx', 'src/orders/index.ts', 'src/shared/util.ts'
  ])
  assert.equal(g.coverage.js.external, 1)
})

test('links: tsconfig extends and paths without baseUrl resolve against the declaring file', () => {
  const g = graphOf({
    'web/tsconfig.base.json': '{ "compilerOptions": { "paths": { "~lib/*": ["lib/*"] } } }',
    'web/tsconfig.json': '{ "extends": "./tsconfig.base.json" }',
    'web/app/main.ts': "import { x } from '~lib/x'",
    'web/lib/x.ts': 'export const x = 1'
  })
  assert.deepEqual(targets(g, 'web/app/main.ts'), ['web/lib/x.ts'])
})

test('links: a re-export-only module is flagged as a barrel', () => {
  const g = graphOf({
    'src/index.ts': "export * from './a'\nexport { b } from './b'\n",
    'src/a.ts': 'export const a = 1',
    'src/b.ts': "import { a } from './a'\nexport const b = a"
  })
  assert.ok(g.barrels.has('src/index.ts'))
  assert.ok(!g.barrels.has('src/b.ts'))
})

// ---------------------------------------------------------------------------------- C#

test('links: C# file-scoped namespaces resolve through using and enclosing namespaces', () => {
  const g = graphOf({
    'Orders/OrderService.cs': 'using Shop.Billing;\nnamespace Shop.Orders;\n' +
      'public class OrderService { Invoice i; OrderLine l; string s = "Customer"; }',
    'Orders/OrderLine.cs': 'namespace Shop.Orders;\npublic record OrderLine;',
    'Billing/Invoice.cs': 'namespace Shop.Billing\n{\n  public class Invoice {}\n}',
    'Crm/Customer.cs': 'namespace Shop.Crm;\npublic class Customer {}'
  })
  // Customer appears only inside a string literal, and Shop.Crm is not imported: no edge.
  assert.deepEqual(targets(g, 'Orders/OrderService.cs'), ['Billing/Invoice.cs', 'Orders/OrderLine.cs'])
})

test('links: C# namespace gating keeps same-named types in unrelated namespaces apart', () => {
  const g = graphOf({
    'A/Use.cs': 'using Sales;\nnamespace App;\nclass Use { Order o; }',
    'Sales/Order.cs': 'namespace Sales;\nclass Order {}',
    'Legacy/Order.cs': 'namespace Legacy;\nclass Order {}'
  })
  assert.deepEqual(targets(g, 'A/Use.cs'), ['Sales/Order.cs'])
})

test('links: C# global using makes a namespace visible everywhere', () => {
  const g = graphOf({
    'GlobalUsings.cs': 'global using Core.Domain;',
    'Api/Ctl.cs': 'namespace Api;\nclass Ctl { Thing t; }',
    'Core/Thing.cs': 'namespace Core.Domain;\nclass Thing {}'
  })
  assert.deepEqual(targets(g, 'Api/Ctl.cs'), ['Core/Thing.cs'])
})

// ------------------------------------------------------------------------------ Python

test('links: Python absolute, from-submodule and relative imports resolve', () => {
  const g = graphOf({
    'pyproject.toml': '',
    'app/__init__.py': '',
    'app/orders/__init__.py': '',
    'app/orders/views.py': 'from . import service\nfrom ..billing.invoice import make\nimport app.shared.util\nimport os\n',
    'app/orders/service.py': '',
    'app/billing/__init__.py': '',
    'app/billing/invoice.py': 'def make(): pass',
    'app/shared/__init__.py': '',
    'app/shared/util.py': ''
  })
  assert.deepEqual(targets(g, 'app/orders/views.py'), [
    'app/billing/invoice.py', 'app/orders/service.py', 'app/shared/util.py'
  ])
  assert.equal(g.coverage.py.external, 1)
})

test('links: Python src/ layout resolves absolute imports', () => {
  const g = graphOf({
    'src/shop/__init__.py': '',
    'src/shop/a.py': 'from shop.b import thing',
    'src/shop/b.py': 'thing = 1'
  })
  assert.deepEqual(targets(g, 'src/shop/a.py'), ['src/shop/b.py'])
})

// -------------------------------------------------------------------------------- Dart

test('links: Dart package: self-imports, relative, export and part resolve', () => {
  const g = graphOf({
    'pubspec.yaml': 'name: shop_app\nversion: 1.0.0\n',
    'lib/main.dart': "import 'package:shop_app/orders/order_screen.dart';\nimport 'package:flutter/material.dart';\n" +
                     "export 'src/api.dart';\npart 'main.g.dart';\nimport 'dart:async';",
    'lib/orders/order_screen.dart': "import '../billing/invoice.dart';",
    'lib/billing/invoice.dart': '',
    'lib/src/api.dart': '',
    'lib/main.g.dart': "part of 'main.dart';"
  })
  assert.deepEqual(targets(g, 'lib/main.dart'), ['lib/main.g.dart', 'lib/orders/order_screen.dart', 'lib/src/api.dart'])
  assert.deepEqual(targets(g, 'lib/orders/order_screen.dart'), ['lib/billing/invoice.dart'])
  assert.equal(g.coverage.dart.external, 2)
})

// --------------------------------------------------------------------------- ignore list

test('links: files on the global ignore list are never read', () => {
  assert.ok(isBarred('src/credentials.ts'))
  assert.ok(isBarred('secrets/a.py'))
  assert.ok(isBarred('src/thing.local'))
  assert.ok(!isBarred('src/orders/service.ts'))
  const g = graphOf({ 'src/a.ts': "import './credentials'", 'src/credentials.ts': "import './a'" })
  assert.ok(!g.texts.has('src/credentials.ts'))
  assert.ok(!g.edges.has('src/credentials.ts'))
})

// --------------------------------------------------------------------------- clustering

test('links: directory clusters pick the shallowest depth where no cluster holds half', () => {
  const files = [
    'src/app/orders/a.ts', 'src/app/orders/b.ts', 'src/app/billing/c.ts', 'src/app/billing/d.ts',
    'src/app/shared/e.ts', 'README.md'
  ]
  const { depth, of } = dirClusters(files)
  assert.equal(depth, 3)
  assert.equal(of.get('src/app/orders/a.ts'), 'src/app/orders')
  assert.ok(!of.has('README.md'))
})

test('links: a domain map citing another domain in Interactions does not claim its files', () => {
  const root = gitFixture({
    'src/Orders/A.cs': '', 'src/Billing/B.cs': '',
    '.claude/maps/orders.md': 'Generated: 2026-08-01 (abc1234)\n\n## Structure\n- `src/Orders/A.cs`\n\n' +
      '## Interactions\n- calls billing via `src/Billing/B.cs` (import)\n',
    '.claude/maps/billing.md': 'Generated: 2026-08-01 (abc1234)\n\n## Structure\n- `src/Billing/B.cs`\n'
  })
  const owners = mapOwnership(root)
  const { byMap } = assignChanges(owners, ['src/Billing/B.cs', 'src/Billing/New.cs'])
  assert.deepEqual(byMap.get('.claude/maps/billing.md'), ['src/Billing/B.cs', 'src/Billing/New.cs'])
  assert.deepEqual(byMap.get('.claude/maps/orders.md'), [])
  // Drift checking still sees the Interactions citation.
  assert.ok(owners.find(o => o.map.endsWith('orders.md')).cited.includes('src/Billing/B.cs'))
})

test('links: root maps never outrank a domain map for a file both cite', () => {
  const owners = [
    { map: '.claude/maps/ARCHITECTURE_MAP.md', cited: ['src/Orders/A.cs'], prefixes: ['src/Orders/'] },
    { map: '.claude/maps/orders.md', cited: ['src/Orders/A.cs'], prefixes: ['src/Orders/'] }
  ]
  const { byMap } = assignChanges(owners, ['src/Orders/A.cs', 'src/Orders/New.cs'])
  assert.deepEqual(byMap.get('.claude/maps/orders.md'), ['src/Orders/A.cs', 'src/Orders/New.cs'])
})

test('links: ownedText drops only the cross-domain sections', () => {
  const t = '## Structure\n`a/b.ts`\n## Interactions\n`c/d.ts`\n## Flow: x\n`e/f.ts`\n## Feature paths\n`g/h.ts`'
  const kept = ownedText(t)
  assert.ok(kept.includes('a/b.ts') && kept.includes('e/f.ts'))
  assert.ok(!kept.includes('c/d.ts') && !kept.includes('g/h.ts'))
})

// ------------------------------------------------------------------------- computeLinks

const DOMAIN_REPO = {
  'src/orders/orders.controller.ts': "import { OrderService } from './order.service'",
  'src/orders/order.service.ts': "import { bill } from '../billing/billing.service'\n" +
    "import { User } from '../shared/user'\nconst q = { QueueName: 'order-placed' }",
  'src/billing/billing.service.ts': "import { User } from '../shared/user'\nexport const bill = 1",
  'src/billing/consumer.ts': "import { User } from '../shared/user'\nconst q = { QueueName: 'order-placed' }",
  'src/notify/notify.service.ts': "import { User } from '../shared/user'",
  'src/shared/user.ts': 'export class User {}',
  '.claude/maps/orders.md': 'Generated: 2026-08-01 (abc1234)\n## Structure\n- `src/orders/orders.controller.ts`\n',
  '.claude/maps/billing.md': 'Generated: 2026-08-01 (abc1234)\n## Structure\n- `src/billing/billing.service.ts`\n',
  '.claude/maps/notify.md': 'Generated: 2026-08-01 (abc1234)\n## Structure\n- `src/notify/notify.service.ts`\n',
  '.claude/maps/index.md': 'Generated: 2026-08-01 (abc1234)\n'
}

test('links: domain mode reports domain edges, seams, hotspots, unmapped and mechanisms', () => {
  const root = gitFixture(DOMAIN_REPO)
  const r = computeLinks(root)
  assert.equal(r.mode, 'domains')
  assert.deepEqual(r.links.map(l => l.from + '>' + l.to), ['orders>billing'])
  assert.deepEqual(r.links[0].seams, ['src/orders/order.service.ts -> src/billing/billing.service.ts'])
  assert.deepEqual(r.hotspots.map(h => h.file), ['src/shared/user.ts'])
  assert.deepEqual(r.hotspots[0].importedBy, ['billing', 'notify', 'orders'])
  assert.equal(r.unmapped.count, 1)
  assert.deepEqual(r.unmapped.imported, ['src/shared/user.ts'])
  const q = r.mechanisms.find(m => m.name === 'order-placed')
  assert.deepEqual(q.clusters, ['billing', 'orders'])
  assert.ok(!r.clusters.some(c => c.name === 'index'), 'root maps are not clusters')
})

test('links: feature paths start at anchors and do not walk through hotspots', () => {
  const root = gitFixture(DOMAIN_REPO)
  const r = computeLinks(root)
  const p = r.featurePaths.find(x => x.anchor === 'src/orders/orders.controller.ts')
  assert.deepEqual(p.reaches, ['orders', 'billing'])
  assert.equal(p.viaHotspots, 1)
})

test('links: dir mode is used when no maps exist', () => {
  const root = gitFixture({
    'src/a/x.ts': "import '../b/y'", 'src/b/y.ts': '', 'src/c/z.ts': ''
  })
  const r = computeLinks(root)
  assert.equal(r.mode, 'dirs')
  assert.deepEqual(r.links.map(l => l.from + '>' + l.to), ['src/a>src/b'])
})

test('links: import specifiers are never read as HTTP routes', () => {
  const root = gitFixture({
    'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }',
    'src/orders/a.ts': "import { x } from 'src/shared/thing'",
    'src/billing/b.ts': "import { y } from 'src/shared/thing'",
    'src/shared/thing.ts': ''
  })
  const r = computeLinks(root)
  assert.ok(!r.mechanisms.some(m => m.kind === 'httpRoute'), JSON.stringify(r.mechanisms))
})

test('links: a route only every cluster declares is not a mechanism; a declared-and-called one is', () => {
  const root = gitFixture({
    'Orders/OrdersController.cs': 'class OrdersController { [HttpGet("details")] void A(){} [HttpGet("orders-feed")] void B(){} }',
    'Billing/BillingController.cs': 'class BillingController { [HttpGet("details")] void A(){} }',
    'web/feed.ts': "fetch('/api/orders-feed/latest')"
  })
  const r = computeLinks(root)
  const names = r.mechanisms.map(m => m.name.toLowerCase())
  assert.ok(!names.includes('details'), JSON.stringify(r.mechanisms))
  assert.ok(names.includes('orders-feed'), JSON.stringify(r.mechanisms))
})

test('links: edgeNames does not count a route declaration as a call of itself', () => {
  const hits = edgeNames('[HttpGet("orders/feed")]').filter(h => h.name === 'orders')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].decl, true)
})

// Flat Models/ shared by two domains: each map cites one model, so both own the Models/ prefix.
const FLAT_MODELS = {
  'Controllers/EmployeeController.cs': 'namespace App;\nclass EmployeeController { Employee e; Shift s; }',
  'Controllers/ClockController.cs': 'namespace App;\nclass ClockController { ClockEvent c; Location l; Shift s; }',
  'Controllers/RosterController.cs': 'namespace App;\nclass RosterController { Shift s; }',
  'Models/Employee.cs': 'namespace App;\nclass Employee {}',
  'Models/ClockEvent.cs': 'namespace App;\nclass ClockEvent {}',
  'Models/Location.cs': 'namespace App;\nclass Location {}',
  'Models/Shift.cs': 'namespace App;\nclass Shift {}',
  'Models/Audit.cs': 'namespace App;\nclass Audit {}',
  '.claude/maps/employees.md': 'Generated: 2026-08-01 (abc1234)\n## Structure\n' +
    '- `Controllers/EmployeeController.cs`\n- `Models/Employee.cs`\n',
  '.claude/maps/clock.md': 'Generated: 2026-08-01 (abc1234)\n## Structure\n' +
    '- `Controllers/ClockController.cs`\n- `Controllers/RosterController.cs`\n- `Models/ClockEvent.cs`\n'
}

test('links: a file two domains claim equally goes to the domain importing it, never to the first map', () => {
  const r = computeLinks(gitFixture(FLAT_MODELS))
  const size = n => r.clusters.find(c => c.name === n).files
  // Location: only clock imports it. Shift: clock 2 importers vs employees 1. Audit: nobody, stays unmapped.
  assert.equal(size('employees'), 2)
  assert.equal(size('clock'), 5)
  assert.deepEqual(r.unmapped.ambiguous, ['Models/Audit.cs'])
  assert.deepEqual(r.links.map(l => l.from + '>' + l.to), ['employees>clock'])
})

test('links: tied files stay unmapped when no import graph is given', async () => {
  const { domainClusters } = await import('./map.mjs')
  const root = gitFixture(FLAT_MODELS)
  const d = domainClusters(root, walk(root))
  assert.ok(!d.of.has('Models/Shift.cs'))
  assert.ok(d.ambiguous.includes('Models/Shift.cs'))
  assert.equal(d.of.get('Models/Employee.cs'), 'employees')
})

test('links: imports of a hotspot are not links between domains', () => {
  const layout = { ...DOMAIN_REPO, 'src/billing/user.ts': 'export class User {}' }
  for (const k of ['src/orders/order.service.ts', 'src/notify/notify.service.ts', 'src/billing/billing.service.ts']) {
    layout[k] = layout[k].replace('../shared/user', '../billing/user')
  }
  layout['src/billing/consumer.ts'] = "import { User } from './user'"
  layout['src/shared/x.ts'] = "import { User } from '../billing/user'"
  layout['.claude/maps/shared.md'] = 'Generated: 2026-08-01 (abc1234)\n## Structure\n- `src/shared/x.ts`\n'
  const r = computeLinks(gitFixture(layout))
  const h = r.hotspots.find(x => x.file === 'src/billing/user.ts')
  assert.deepEqual(h.importedBy, ['notify', 'orders', 'shared'], 'own cluster is not counted')
  // orders still calls billing through billing.service; notify and shared only touch the hotspot.
  assert.deepEqual(r.links.map(l => l.from + '>' + l.to), ['orders>billing'])
  assert.deepEqual(r.links[0].seams, ['src/orders/order.service.ts -> src/billing/billing.service.ts'])
})

test('links: coverage counts source the graph cannot read', () => {
  const g = graphOf({ 'Pages/Index.razor': '', 'Api/A.cs': 'class A {}', 'web/types.d.ts': '', 'x/Main.java': '' })
  assert.deepEqual(g.coverage.uncovered, { '.java': 1, '.razor': 1 })
})

// ---------------------------------------------------------------------------------- CLI

test('links: CLI caps feature paths per cluster, not globally', () => {
  const layout = { ...DOMAIN_REPO }
  for (let i = 0; i < 5; i++) {
    layout[`src/orders/r${i}.controller.ts`] = "import { bill } from '../billing/billing.service'"
  }
  layout['src/billing/b.controller.ts'] = "import { a } from '../notify/notify.service'"
  const root = gitFixture(layout)
  const j = JSON.parse(runCli(['links', '--root', root]).out)
  const per = c => j.featurePaths.filter(p => p.cluster === c).length
  assert.equal(per('orders'), 3)
  assert.equal(per('billing'), 1)
  assert.equal(j.featurePathCount, 7)
  assert.ok(j.truncated)
})

test('links: CLI --write stores links.json in domain mode only', () => {
  const root = gitFixture(DOMAIN_REPO)
  const j = JSON.parse(runCli(['links', '--root', root, '--write']).out)
  assert.equal(j.written, '.claude/maps/links.json')
  const stored = JSON.parse(fs.readFileSync(path.join(root, '.claude/maps/links.json'), 'utf8'))
  assert.equal(stored.links.length, 1)
  assert.ok(stored.headSha)

  const bare = gitFixture({ 'src/a/x.ts': '' })
  const k = JSON.parse(runCli(['links', '--root', bare, '--write']).out)
  assert.equal(k.written, false)
  assert.ok(!fs.existsSync(path.join(bare, '.claude/maps/links.json')))
})

// ------------------------------------------------------------------------------- verify

test('links: interactionLines parses calls / called by lines', () => {
  const t = '## Interactions\n- calls billing via `src/b.ts` (import)\n- **called by** `orders` via x\n## Other\n- calls nope'
  assert.deepEqual(interactionLines(t), [
    { dir: 'calls', domain: 'billing' }, { dir: 'called by', domain: 'orders' }
  ])
})

test('links: verify warns on missing Interactions and drift without failing ok', () => {
  const root = gitFixture(DOMAIN_REPO)
  runCli(['links', '--root', root, '--write'])
  const r = verifyMaps(root)
  assert.equal(r.ok, true)
  assert.deepEqual(r.interactionsMissing.sort(),
    ['.claude/maps/billing.md', '.claude/maps/notify.md', '.claude/maps/orders.md'])
  assert.deepEqual(r.interactionsDrift.map(d => d.map + ' ' + d.expected).sort(), [
    '.claude/maps/billing.md called by orders', '.claude/maps/orders.md calls billing'
  ])
})

test('links: verify reports no drift once both sides record the link', () => {
  const layout = { ...DOMAIN_REPO }
  layout['.claude/maps/orders.md'] += '\n## Interactions\n- calls billing via `src/billing/billing.service.ts` (import)\n'
  layout['.claude/maps/billing.md'] += '\n## Interactions\n- called by orders via `src/orders/order.service.ts` (import)\n'
  layout['.claude/maps/notify.md'] += '\n## Interactions\n- (none)\n'
  const root = gitFixture(layout)
  runCli(['links', '--root', root, '--write'])
  const r = verifyMaps(root)
  assert.deepEqual(r.interactionsMissing, [])
  assert.deepEqual(r.interactionsDrift, [])
  assert.ok(!r.linksStale)
})

test('links: links.json goes stale on a source change, not on a docs-only commit', () => {
  const root = gitFixture(DOMAIN_REPO)
  const g = a => execFileSync('git', a, { cwd: root, stdio: 'pipe' })
  runCli(['links', '--root', root, '--write'])
  g(['add', '-A']); g(['commit', '-qm', 'links'])
  fs.writeFileSync(path.join(root, 'README.md'), 'docs')
  g(['add', '-A']); g(['commit', '-qm', 'docs'])
  assert.ok(!verifyMaps(root).linksStale, 'docs-only commit')
  fs.appendFileSync(path.join(root, 'src/orders/order.service.ts'), '\nexport const z = 1')
  g(['add', '-A']); g(['commit', '-qm', 'src'])
  assert.equal(verifyMaps(root).linksStale, true)
})

test('links: maps committed together with links.json do not make it stale', () => {
  const layout = { ...DOMAIN_REPO }
  delete layout['.claude/maps/notify.md']
  const root = gitFixture(layout)
  const g = a => execFileSync('git', a, { cwd: root, stdio: 'pipe' })
  fs.writeFileSync(path.join(root, '.claude/maps/notify.md'),
    'Generated: 2026-08-01 (abc1234)\n## Structure\n- `src/notify/notify.service.ts`\n')
  runCli(['links', '--root', root, '--write'])
  g(['add', '-A']); g(['commit', '-qm', 'build maps'])
  assert.ok(!verifyMaps(root).linksStale, 'build commit')
  fs.appendFileSync(path.join(root, 'src/notify/notify.service.ts'), '\nexport const z = 1')
  g(['add', '-A']); g(['commit', '-qm', 'src'])
  assert.equal(verifyMaps(root).linksStale, true)
})
