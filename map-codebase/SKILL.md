---
name: map-codebase
description: Build or refresh architecture maps of a repo or workspace, with the feature paths and domain-to-domain seams agents need to traverse it: before planning, when none exist, or when a drift check reports stale paths. Use for /map-codebase.
argument-hint: '[--update] [--verify]'
disable-model-invocation: false
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Artifact
---

# map-codebase

## Overview

A map exists so a future session can understand the **bigger picture** — what a feature flow
does, where it lives, what it touches, and **where it hands off to another feature** — without
scanning raw code. High signal, low tokens. An agent following a flow must be able to cross a
domain boundary from the map alone: every domain map names the seams it calls into and is called
through, and `index.md` shows the whole interaction graph and the paths features take through it.

**The script does all deterministic work.** Always run `map.mjs` before any `Glob` or `Grep`, and
never re-walk the tree by hand. Walking, stack detection, entry-point discovery, change detection
and drift checking cost nothing when the script does them and a great deal when you do.

```
node ~/.claude/skills/map-codebase/map.mjs scan       # inventory + directory tree
node ~/.claude/skills/map-codebase/map.mjs links      # in-repo seams: import graph folded onto domains
node ~/.claude/skills/map-codebase/map.mjs links --write   # same, stored as .claude/maps/links.json
node ~/.claude/skills/map-codebase/map.mjs update     # changed files, grouped by owning map
node ~/.claude/skills/map-codebase/map.mjs verify     # drift check; exit 1 = drifted
node ~/.claude/skills/map-codebase/map.mjs gitignore --write
node ~/.claude/skills/map-codebase/map.mjs claudemd [--write] # per-folder CLAUDE.md files (plan, or write)
```

Every command accepts `--root <dir>`. If the user invoked `/map-codebase --root <dir>`, pass it
straight through — and write the maps under **that** repo. `scan` and `update` cap their lists to
stay cheap; `--full` lifts the caps when you genuinely need everything.

Artifact paths, repo resolution, `<Name>` derivation, workspace rules, the read-only guardrail and
cost discipline live in `~/.claude/skills/_shared/pipeline-contract.md`. Do not restate it. Do not read
it whole: Grep `^#` for headings, then Read only those sections with offset/limit (skip "Telegraph before
acting", "No subagents, anywhere" and "Frontmatter conventions").

## 0 — Model floor

Look the required tier up deterministically for the invoked mode:

```bash
node ~/.claude/skills/tooling/cli.mjs complexity-scoring.modelForGate '["mapLevel", null, {"mode":"fullBuildOrUpdate"}]'  # full build or --update
node ~/.claude/skills/tooling/cli.mjs complexity-scoring.modelForGate '["mapLevel", null, {"mode":"verify"}]'             # --verify
```

`fullBuildOrUpdate` returns `{"model":"sonnet5"}`; `verify` returns `{"model":null, "note":"..."}` —
a `null` model means no floor applies (a zero-token deterministic script check). Check the required
tier against the model actually powering this session. If it falls short, tell the user and ask
them to switch (`/model`) before proceeding, and wait — don't run a build or update under a lower
tier "just this once." If they explicitly choose to proceed anyway, note it in `index.md`'s header.

## Preflight

1. **Run `map.mjs scan`** and use the `root` it reports. If it exits 3 with
   `"error": "not a git repository"`, say so plainly and stop — a folder that merely *contains*
   repos is not a repo, and the script refuses rather than scanning it.

2. **Read `maps.readFirst` in the scan output.** When maps already exist, their search-hints
   ledger tells you where things are for a fraction of the cost of finding them again. That
   ledger is the whole reason the last run wrote one. Read it before touching the filesystem.

3. **Read the project's own docs before inferring anything.** `scan` reports them as
   `projectDocs`, agent-directed files first (`CLAUDE.md`, `AGENTS.md`, `ONBOARDING.md`), then
   `README.md` and friends.

   **A repo that documents itself is the authority on its own architecture.** Where a doc
   disagrees with what directory names suggest, the doc wins — and say so in the map. Skipping
   this produces maps that are confidently wrong in ways `verify` cannot catch, because every
   cited path still exists. Real examples from a single run: a `DbContext` placed in `DAL/` when
   it lives in a shared library; two WinForms dev tools drawn into a live ingestion path; a "root
   solution" that does not exist.

   If a doc is long, read the sections covering architecture, build and gotchas. Cite it in the
   map as authoritative, and say plainly if you did not read it in full.

4. **Run `map.mjs gitignore --write`** if the scan reports `gitignore.missing`. It appends the
   artifact directories and touches nothing else.

## Modes

| Mode | Script call | What you do |
|---|---|---|
| **Full build** (default) | `scan`, `links` | Write `index.md`, a root `ARCHITECTURE_MAP.md`, and one map per domain. See `## Build order`. |
| `--update` | `update`, `links --write` | Regenerate **only** the maps whose `regenerate` is true, plus the `## Interactions` section of any map whose links changed, plus the index's interaction sections. Leave every other map untouched; still fold new locations into the ledger. |
| `--verify` | `verify` | Run the script, report its JSON, **stop**. No model reasoning, no file reads. |
| **Workspace** | `workspace` / `edges` | See `workspace.md`. |

**Every mode that writes a map also publishes it** — see `## Publishing`. A full build publishes
every file it wrote; `--update` publishes only the maps it regenerated, plus `index.md`.
**`--verify` publishes nothing.**

`--verify` is deliberately cheap. `cleanup-crew` calls it before every commit, so it must stay
that way — never "improve" it by having the model inspect the code as well, and never by having it
publish.

**Finish every build and update by running `verify`.** It is the only thing that proves the paths
you just cited resolve, and it costs one Bash call. A build that ends without it ships typos.

## Build order

1. `scan` (Preflight).
2. `links` with no maps yet: **dir mode**. Clusters are directories (the script picks the
   shallowest depth where no cluster holds half the source). Two directories with heavy import
   traffic both ways are one feature split across folders: carve them as one domain.
3. Carve domains (below) and write each domain map's `## Structure`, `## Flow` sections.
4. `links --write`: **domain mode**. Files are assigned to the domains their maps own; the output
   is the domain-to-domain graph. It is also stored as `.claude/maps/links.json` (full, uncapped)
   for other agents and for `verify`.
5. Write each map's `## Interactions`, then the index's `## Interaction matrix`,
   `## Shared hotspots` and `## Feature paths`, from that output.
6. `claudemd --write` (see `## CLAUDE.md per folder`). Needs the domain maps, so it comes last.
7. `verify`, then publish.

On `--update`, run `links --write` again after regenerating maps (`update` reports `links.rerun`),
then `claudemd --write` (cheap, deterministic, writes only files whose text changed).
A seam can change without touching either map: if orders starts importing billing, `billing.md`'s
"called by" is wrong even though no billing file changed. Rewrite only the `## Interactions`
sections whose lines differ, and the index's interaction sections.

## CLAUDE.md per folder

`map.mjs claudemd` turns the domain maps into small `CLAUDE.md` files, so an agent that opens a folder
gets its map without being told to look. Run it after the maps and `links --write`; without `--write`
it prints the plan and changes nothing. Do not hand-write these files from the maps: the script
does it deterministically.

- **Which folders:** one per folder a domain owns (the directories holding its files, climbed to the
  parent while the domain still owns 70% of it; a domain spanning folders gets one each, up to 12,
  the rest reported under `capped`), plus the repo root. Folders no domain owns get none.
- **What goes in:** everything the script writes sits between `<!-- map-codebase:start -->` and
  `<!-- map-codebase:end -->`: title, `@` import of the domain map, `## Files here` from the map's
  `## Structure`, `## Interactions` with an `@` import of the CLAUDE.md of each domain it calls
  (max 5). The root imports `index.md` and each domain's primary folder. Text outside the markers is
  the author's and is never rewritten; a block is replaced in place, a missing one is appended.
- **Size limit (default 150 lines, `--limit n`)**, enforced on EVERY `CLAUDE.md` in the repo, not
  only generated ones. Over the limit: first the block's detail sections move to
  `.claude/maps/<domain>/<folder>.details.md` behind one `@` import; if hand-written text still leaves
  the file too long, whole sections move, verbatim and in order, to `<folder>.handwritten.md` (under
  `_root/` or `_other/` for files no domain owns) and an `@` import is left in an
  `<!-- map-codebase:overflow -->` region. Relative `@` imports in moved text are re-pointed so they
  still resolve. Nothing is deleted; reruns change nothing.
- **Orphans:** a block in a folder no domain owns any more is reported under `orphaned`; `--write`
  removes it, and deletes the file only if nothing else was in it.
- **Gitignore caveat:** `.claude/maps/` is gitignored by default, so overflow files and the map
  imports exist only where map-codebase ran. Relay the `warnings` the command prints. Never tell the
  user a split `CLAUDE.md` is safe to commit unless its `.handwritten.md` is tracked.
- **Cost:** `@` imports load when the file does. A folder CLAUDE.md pulls in its whole domain map, and
  the root pulls in each domain's CLAUDE.md. Mention this once if the maps are large.

`verify` reports, warn-only (never part of `ok`): `claudeMdOversized`, `claudeMdBrokenImports`
(only inside generated regions, not the author's text) and `claudeMdMissing`.

## What `links` reports

| Field | What it is | Where it goes |
|---|---|---|
| `links[]` | `from` domain imports `to` domain `imports` times; `seams` = top `file -> file` pairs. Imports of a hotspot are excluded | `## Interactions` both sides; matrix |
| `hotspots[]` | files imported from 3+ domains other than their own; `barrel: true` = a re-export-only index file | `## Shared hotspots` |
| `mechanisms[]` | queue / topic / socket / route / config-key names seen in 2+ domains | `## Interactions` (mechanism) |
| `featurePaths[]` | anchor file (controller, route, handler, consumer, page, screen) → domains `reaches` within 4 imports, not walking through hotspots. Printed: top 3 per domain by reach (`--full` / `--write`: all) | `## Feature paths` |
| `unmapped` | source no domain map owns; `imported` lists the most-depended-on; `ambiguous` = files two domains claim equally that the import vote could not settle | a new domain, or `## Not mapped` |
| `coverage` | per language: files, resolved / external / unresolved imports; `uncovered` = source files by extension the graph cannot read (`.razor`, `.cshtml`, `.java`…) | `index.md` `## Authority` |

Ties: a file two domain maps claim equally (both cite it, or both cite siblings in one flat
`Models/` or `Services/` folder) goes to the tied domain whose files import it most, and is
listed in `unmapped.ambiguous` when that vote ties. A long `ambiguous` list means the maps cite
shared folders loosely: cite the shared files in a `shared`/`core` domain map, or leave them in
`## Not mapped`.

Languages: TS/JS (relative, `tsconfig`/`jsconfig` `paths` + `baseUrl` + `extends`, dynamic
`import()`, `require`), C# (type references gated by namespace visibility: own and enclosing
namespaces, `using`, `global using`, aliases), Python (absolute, `src/` layout, relative), Dart
(`package:` self-imports, relative, `export`, `part`). Anything else contributes mechanisms only —
**say in the map which languages the graph covered**, from `coverage`; a repo whose seams run
through an uncovered language has an incomplete matrix, and the reader must know that.

**Import links are facts; mechanisms are candidates** (the same string in two domains). Confirm a
mechanism against its `sites` before recording it. Files on the global ignore list are never read.

## Domains

`scan` returns a `tree`: the top directory levels with file counts and dominant extensions; `links`
in dir mode shows which of those directories actually depend on each other. Carve domains from
both, not from taste.

- A **domain** is one end-to-end feature area — the set of files a single feature request would
  touch together.
- Anchor each on something that runs: an entry point, a controller or route group, a screen, a
  queue consumer. Include the services and data access it calls.
- **Name it for what it does** (`orders`, `asset-import`), never for a layer. `services/`,
  `controllers/` and `models/` are not domains; a flow crosses all of them.
- **Target 3–8.** Under 3 and the map says nothing a directory listing would not. Over 8 and you
  are mapping folders rather than features — merge them.
- A directory in no flow gets no map. List it under `## Not mapped` in `index.md` with one line
  saying why.

One file per domain: `.claude/maps/<domain>.md`, kebab-case, matching the name in `index.md`.

## What to write

Both files carry `Generated: <ISO date> (<short sha>)` as their second line. The sha is the
baseline `update` diffs against — **without it, `--update` cannot see committed work at all** —
and the date is what the staleness check reads.

### `index.md`

~~~~
# <Repo> map index
Generated: 2026-08-27 (a1b2c3d)

## Domains
| Domain | Map | Covers |
|---|---|---|
| orders | `.claude/maps/orders.md` | capture through dispatch |

## Interaction matrix
| from \ to | orders | billing | notify |
|---|---|---|---|
| orders | — | 12 import | queue order-placed |
| billing | | — | 3 import |

```mermaid
graph LR
  orders -->|12 imports| billing
  orders -.->|queue order-placed| notify
  billing -->|3 imports| notify
```
Graph covers: ts 214 files, cs 0. Generated by `links` at a1b2c3d.

## Feature paths
- place order: `src/orders/orders.controller.ts` → orders → billing → notify
- refund: `src/billing/refund.controller.ts` → billing → orders

## Shared hotspots
- `src/shared/user.ts` — imported by orders, billing, notify. Changing it touches all three.

## Not mapped
- `tools/` — dev-only utilities, no runtime flow

## Authority
CLAUDE.md says <X>. Where it disagreed with directory names, it won.

## Build & test commands
- build: `<command>`
- test: `<command>`

## Search hints
<topic> -> <dir/file glob>   (verified <date>; ~<tokens> to locate)

## Published artifacts
| Map | Artifact |
|---|---|
| index.md | https://claude.ai/code/artifact/... |
| orders.md | https://claude.ai/code/artifact/... |
~~~~

`## Published artifacts` sits last on purpose: it is run bookkeeping, and the top of `index.md`
should stay dense with what the next session actually needs.

### `ARCHITECTURE_MAP.md` and each `<domain>.md`

```
# <Domain>
Generated: 2026-08-27 (a1b2c3d)

## Structure
- `src/Orders/Api/OrdersController.cs` — HTTP surface
- `src/Orders/Services/OrderService.cs` — capture and validation

## Flow: <name>
**Purpose** — what this accomplishes, in prose.
**In / out** — the shapes crossing the boundary, not their implementations.
**Call order**
1. `src/Orders/Api/OrdersController.cs` — one line on what it does
2. `src/Orders/Services/OrderService.cs` — one line
**Side effects**
- db: Orders insert
- queue: ServiceBus:OrderQueue publish
- (none — say so explicitly rather than leaving the heading out)

## Interactions
- calls billing via `src/billing/billing.service.ts` (import) — charge on capture
- calls notify via queue `order-placed` (queue) — async confirmation
- called by refunds via `src/orders/order.service.ts` (import) — reverses a line
- shares `src/shared/user.ts` (hotspot)
```

`## Interactions` is required on every domain map (`ARCHITECTURE_MAP.md` and `index.md` excepted).
One line per link, in exactly this shape, because `verify` parses it:
`- calls <domain> via <seam> (<mechanism>) — <why>` and
`- called by <domain> via <seam> (<mechanism>) — <why>`. `<domain>` is the other map's file name
without `.md`; `<seam>` is the file on the **other** side that this domain touches, backticked;
`<mechanism>` is `import`, `queue`, `http`, `socket` or `db`. A domain with no links writes
`- (none)`. Citations in `## Interactions`, `## Interaction matrix`, `## Shared hotspots` and
`## Feature paths` are references, not ownership: `update` and `links` ignore them when deciding
which map owns a file, so citing another domain's file there is safe.

Rules the format depends on:

- **Cite paths in backticks**, exact and repo-relative. The drift checker only sees backticked
  tokens that contain a slash and end in a file extension; a path written any other way is
  invisible to `verify`. Get the **case** right — a wrong-cased path is now reported as drift.
- **`## Structure` is required.** The staleness spot-check globs its first three entries.
- **Enumerate side effects explicitly**, never by implication: database writes (table +
  operation), external API calls (service + endpoint), queue publishes and consumes (queue/topic
  name, including LocalStack), file system writes, cache invalidations.
- **Feature paths name the task, not the file.** Take `featurePaths` as the skeleton, group
  anchors that serve one user-facing task, and write the task name a planner would search for.
  Keep 5–15; a path through one domain only is not a feature path.
- **Mermaid diagram only where a flow exceeds three steps.** A diagram for a two-step flow is
  noise that costs tokens to read.
- **Abstract the *how*; detail the *what* and *where*.** No function bodies, no code dumps, no
  boilerplate. If you are tempted to paste a method, write the sentence that says what it does
  and cite its path.

### Build and test commands

`## Build & test commands` is the **one** section of a map allowed to contain a command, and the
contract's read-only guardrail carves it out explicitly: it is recorded as *data* for
`/test-feature`, never as an instruction for the reading run to execute. `verify` enforces that
boundary — a shell block anywhere else is a guardrail violation and fails the check.

Record the command from the repo's own docs. If `scan` reports `stackHint`, **ask the user**
rather than inferring, and write down which source you used.

### When the codebase is unfamiliar

`scan` reports `stacks: []` and a `stackHint` when it finds no build manifest it knows. Recognised
stacks: dotnet, node, deno, python, go, jvm, android, flutter, rust, ruby, php, cpp, swift, elixir.
Docker, Terraform, Bicep and Kubernetes are reported separately under `infra`.

**Say so in the map. Do not guess.** Write what is observable — the extensions present, the
directory shape, the CI files by name — and state plainly that the stack was not identified. An
honest "stack not recognised; commands supplied by the user" is useful. A confidently wrong stack
label is worse than none, because everything downstream trusts it.

## Search hints ledger

`index.md` carries an **append-only** `## Search hints` section. Every run adds the locations it
discovered and corrects any hint that proved stale.

```
<topic> -> <dir/file glob>   (verified <date>; ~<tokens> to locate)
```

Never finish a run without folding newly discovered locations back into the ledger — that is the
whole mechanism, and skipping it makes the next run pay this run's discovery cost again.

## Publishing

Every map written is also published as an Artifact (one per file, `index.md` included); the file on
disk stays the source of truth. Once the maps are finished, **run `verify` first and do not publish
a map that failed its `guardrail` check**, then read `map-codebase/publishing.md` (next to this
file) and follow it: publish the `.md` file itself, in this session, never via a subagent; read
`## Published artifacts` first and pass each existing `url` so a republish updates in place. If
publishing is unavailable or refused, say so, leave the files on disk and finish the run.

## Staleness check

`verify` answers this deterministically: it returns `ageDays` and `stale` per map (default
threshold 14 days, `--max-age` to change it), plus `emptyMaps` for maps that cite nothing at all.
It also returns, **warn-only** (never part of `ok`, so maps written before this section existed
keep passing `cleanup-crew`): `interactionsMissing` (domain maps with no `## Interactions`),
`interactionsDrift` (a link in `links.json` not recorded on one side) and `linksStale`
(graphed source or a domain map changed since `links.json` was last committed). `verify` reads the stored file and never rebuilds the graph.
Report these to the user; fix them on the next build or update.
A map is also stale if a spot-check fails — `Glob` the first three entries of its `## Structure`
section and the target of the first `## Search hints` line.

One cheap `Glob` batch decides this. **Never re-walk the tree "to make sure."**

## Haiku delegation (via /haiku-split)

Applies **only** when launched as `/haiku-split map-codebase [--args "..."]`; plain `/map-codebase`
ignores it and never delegates, and `--verify` never delegates. Then read `map-codebase/haiku.md`
(next to this file) before Preflight and follow it: Haiku may only digest long project docs and draft
domain maps; scan, domain carving, `index.md`, the ledger, every `verify` run and all publishing stay
with you, and you check every draft against source.

## Common mistakes

- Inferring architecture from directory names when the repo has a `CLAUDE.md` or `ONBOARDING.md`
  that says otherwise. Read `projectDocs` first, every time.
- Starting a run without reading the existing search-hints ledger.
- Re-walking the tree with `Glob`/`Grep` instead of running `map.mjs scan` first.
- Omitting the `Generated:` sha, which silently breaks `--update`.
- Naming domains after layers (`services`, `controllers`) instead of features.
- Citing paths outside backticks, or with the wrong case.
- Dumping code, function bodies, or config contents into a map.
- Writing a mermaid diagram for a two-step flow.
- Describing a flow without enumerating its side effects.
- Writing domain maps without running `links`, so `## Interactions` is guessed from names.
- Recording only one side of a link: `calls billing` in orders without `called by orders` in billing.
- Writing an Interactions line in any other shape than `- calls|called by <domain> via ...`.
- Recording a `mechanisms` candidate without checking its sites.
- Treating a barrel (`barrel: true`) as a real hotspot: name the modules behind it instead.
- Skipping `links --write` on `--update` because no file in a map's domain changed.
- Finishing without running `verify`, or without updating the ledger.
- Publishing `links.json`. It is data for agents and `verify`, not a map; only `.md` maps publish.
- Regenerating every map on `--update` when the script named one.
- Finishing a build without publishing the maps, or publishing on `--verify`.
- Publishing without `url` on a rebuild — that creates a duplicate artifact and strands the link
  people already have.
- Converting a map to HTML to publish it, forking it from the file on disk.
- Publishing before `verify` has passed, so a guardrail hit ships to an external service.
- Passing `favicon` on a redeploy, which changes the tab icon people navigate by.
- Forgetting to write the new URLs back into `## Published artifacts`.
- Hand-writing per-folder CLAUDE.md files instead of running `claudemd`, or editing inside the
  `map-codebase:start/end` markers (the next run overwrites it).
- Finishing a build without `claudemd --write`, or without relaying its `warnings`.

## Tests

`node run-tests.mjs` in this directory. 174 tests, no dependencies, Node 14.8+.

## Next step

Once the maps exist, `/plan-feature` reads them to design a change. Name it; do not invoke it.

## Task handoff

After every task follow `~/.claude/skills/_shared/pipeline-contract.md` -> "Task handoff and context hygiene": write the optimised handoff, say `run /clear`, remind about auto-compact until confirmed, and keep planned tasks small and outlined.
