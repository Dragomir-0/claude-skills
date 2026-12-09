# Claude Code skills & infrastructure

My personal Claude Code setup: a feature pipeline of slash-command skills plus background infrastructure hooks. Everything lives here, versions with git, and syncs across machines.

## What's included

### Skills (slash commands)

A seven-skill pipeline that takes a feature from "I have an idea" to "it's on a branch, reviewed and pushed" — with a UAT persona that can run standalone at any point. Each stage is a slash command, writes exactly one kind of artifact, and hard-pauses for decisions that are yours to make. `/haiku-split` (experimental) and `/generate-git-ticket` are standalone utilities alongside it, and one further skill, [`ui-ux-pro-max`](#also-here--ui-ux-pro-max), sits outside the pipeline entirely.

```
/map-codebase  →  /plan-feature  →  /execute-plan  →  /test-feature  →  /document-changes  →  /cleanup-crew
   architecture      the plan         the code          the grade            the docs          the branch
                                                                        ↘     /kevin
                                                                        UAT, live frontend
```

| Skill | What it does | Writes |
|---|---|---|
| **`/map-codebase`** | Builds high-signal architecture maps so later sessions understand end-to-end feature flows without reading source. Gates the session's own model (Sonnet 5 floor) on a full build or `--update`; `--verify` is a zero-token drift check with no model floor. | architecture maps |
| **`/plan-feature`** | Turns an Azure DevOps ticket **or** a written description into a three-tier implementation plan with File Impact Manifests, scored effort, milestones and hard pauses. Scores feature complexity and gates the session's own model (Sonnet vs Opus). Never touches source. | the plan file |
| **`/execute-plan`** | Executes an approved plan milestone by milestone: decomposes into atomic tasks, scores each one, implements and verifies every task itself in the current session under a hard token ceiling, re-checks regressions, and stops at each milestone for me to test. `--roadmap` loops build/test-feature/kevin across every active roadmap item. | source + a ledger |
| **`/test-feature`** | Grades the implemented feature against its plan at a chosen rigour (`--optimism 1-5`), measuring real coverage at level 3+, tracing the feature end to end with systematic debugging, and checking completeness, security, deployment, pipeline and efficiency. Never spawns subagents — the whole run stays in one evidence trail. Never touches source. | a test report |
| **`/kevin`** | Plays a careless first-time user through the live frontend — a feature, a whole map domain, or the entire project — deliberately mistyping and misclicking, and reports every bug, crash and confusing moment. Reads the plan/map, never source. | a bug report (+ onboarding doc) |
| **`/cleanup-crew`** | Stashes, branches off an up-to-date base, restores the work, refreshes docs, and drives a reviewed conventional commit and push ready for a PR. Runs in the calling session's own model (no `model:` override). Its handoff step reads the handoff location from your `CLAUDE.md` (falling back to `~/.claude/handoff/`) and marks a consumed handoff by overwriting it in place, not deleting it. | a branch + commit |
| **`/document-changes`** | Analyzes git diffs to generate comprehensive change documentation with ticket context, architecture impact, and design decisions. Maps files to layers, documents the "why" behind changes, and produces structured markdown explaining what changed and how it affects the codebase. | change docs |
| **`/roadmap-loop`** | Runs the next `Active` row of `.claude/roadmap.md` end to end: its ticket link, `/execute-plan`, a `/test-feature` + `/kevin` + corrections loop until "ship" with no Critical, `/cleanup-crew`, one PR per repo, then stops at green PRs. It works on GitHub or Azure DevOps (chosen per repo from `origin`), never creates a ticket unless given `--issues`, and never merges by default; with `--merge` it also merges on green CI (in the plan's deployment order), pulls `main`, and repeats until the roadmap phase has no Active rows. Standing authorization is scoped to the repos the running plan names (read from the project, never hard-coded). Never spawns subagents. | issues, PRs, merges, a ledger |
| **`/pigeon`** | Runs one feature end to end through eleven fixed personas in a single session, chained by handoff documents each persona writes. Several personas call the pipeline skills above as their substantive step; it hard-pauses at the cost/timeline checkpoint, any backward hop and security findings. `--resume` continues a run. | handoff documents |
| **`/haiku-split`** ⚠️ *experimental* | **[Experimental — see below.](#experimental-haiku-split)** Splits any skill's steps into Haiku-sized tasks and runs them as a chained, context-capped Haiku Workflow with handoff files. Launches only after you confirm each run; judgment and approval steps stay with the main session. | a run folder (task spec + workflow script + notes) |
| **`/generate-git-ticket`** | *Standalone, outside the pipeline chain.* Turns a raw pasted change or issue (English, Afrikaans, or mixed) into a structured, platform-neutral markdown git issue body. Pick the ticket type with a flag: `--basic` (default), `--bug`, or `--feature-request`. Each is a file in `generate-git-ticket/templates/`, so a new type is just a new file ([usage and adding templates](#using-generate-git-ticket)). A short questionnaire fills in missing details, then the Afrikaans or English ticket is printed in a code block. Writes no files. | a ticket (code block) |

<a id="experimental-haiku-split"></a>

> [!WARNING]
> **`/haiku-split` is experimental — use it at your own risk.** It is new, lightly tested, and
> launches Haiku Workflow runs that spend tokens once you confirm them. Its behaviour, templates and
> run-folder layout may change without notice. Review each generated task spec before you confirm
> a run, and don't point it at work you can't easily redo.
>
> If something breaks or behaves unexpectedly, please [open an issue](../../issues) with the skill
> you split, what you expected, and what happened (attach the run folder's notes if you can).

### Skill frontmatter

Every `SKILL.md` opens with YAML frontmatter:

- `name` — the slash-command name.
- `description` — what the skill does.
- `when_to_use` — the triggers that should load it.
- `argument-hint` — the arguments shown after the command.
- `allowed-tools` — tools the skill may use without a prompt.
- `disable-model-invocation: true` — on slash-only skills, so the model never fires them unprompted.

`description` + `when_to_use` together must stay under 1,536 characters, or the listing truncates
them. Long procedures live in reference files beside `SKILL.md` (`haiku.md`, `e2e.md`,
`publishing.md`, `stack-checklists.md`, …) that the skill reads on demand; they are copied with
their skill directory.

`_shared/pipeline-contract.md` holds the artifact paths, repo resolution, `<Name>` derivation, cost
discipline and the no-subagent policy that these skills read, and
`_shared/complexity-scoring.md` holds the **model reference** (Opus 5 / Sonnet 5 IDs — the
single source of truth for every skill) plus the shared 4-factor rubric (scope, ambiguity, risk,
uncertainty; 1-10) that `plan-feature` and `execute-plan` score against — `test-feature` and `kevin` don't score anything themselves, but reuse that same
score (read from the plan header) to set their own minimum model tier, so grading rigor tracks
design rigor. **Neither shared file is optional** — the skills reference them by absolute path at
`~/.claude/skills/_shared/`.

### Hooks (background infrastructure)

Optional background systems that run automatically, not on command:

| Hook | What it does |
|---|---|
| **`context-threshold-hook`** | Monitors transcript size and automatically enforces context clearing when ~150k tokens are reached. Writes a handoff document before clearing, then resumes from it on the next session. Prevents context-window exhaustion in long-running sessions. |

---

<a id="using-generate-git-ticket"></a>

## Using `/generate-git-ticket`

```
/generate-git-ticket [--<template>] [raw change text]
```

The flag names the template. Leave it out and you get `basic`. Names match case-insensitively, so
`--Bug` and `--bug` both work. If you don't paste the text with the command, the skill asks for it.

| Flag | Template | Use it for | Sections |
|---|---|---|---|
| *(none)* or `--basic` | `templates/basic.md` | Anything general | Title, Affected system (only if stated), Reported by, Description, Acceptance Criteria |
| `--bug` | `templates/bug.md` | Defects. Asks for steps to reproduce if the paste has none. | Title, Affected system, Reported by, Description, Steps to reproduce, Expected vs actual, Acceptance Criteria, Impact, Workaround, Investigation, Resolution |
| `--feature-request` | `templates/feature-request.md` | New functionality or a change in behaviour | Title, Affected system, Requested by, Summary, Problem / motivation, Proposed solution, Acceptance Criteria, Out of scope |

Examples:

```
/generate-git-ticket Die export knoppie doen niks op die invoices page nie
/generate-git-ticket --bug Saving a customer throws "NullReferenceException at CustomerService.Save"
/generate-git-ticket --feature-request Users want to export the report to CSV
```

Every run asks one round of questions:
- **Who reported or requested it.** This is always asked, even if the paste names someone.
- **Anything the template needs that the paste leaves out**, such as the affected system or acceptance criteria.
- **The output language**, Afrikaans or English.

The ticket then comes back as a single markdown code block, ready to paste into GitHub, GitLab,
Azure DevOps or any other platform. It is the issue body only, with no labels, tags or assignees.
An empty optional section is dropped rather than padded. A flag that doesn't match any template
lists the available ones and stops.

### Adding a new template

1. Copy the closest existing template, for example
   `cp generate-git-ticket/templates/basic.md generate-git-ticket/templates/<name>.md`.
   The file name, without `.md`, becomes the flag: `spike.md` → `--spike`.
2. Edit the copy, keeping every section below. The skill relies on each of them:

   | Section | What it holds |
   |---|---|
   | `Purpose:` line | One line describing the template. It is shown when someone uses an unknown flag. |
   | `## Structure` | The ticket body in a fenced `markdown` block. Placeholders go in `<angle brackets>`. Anything else is fixed text. |
   | `## Section rules` | A table with Section, Rule and When empty columns, one row per field. "When empty" is `Leave the section out`, `Leave the line out`, `Ask`, `TODO`, or `Never empty`. |
   | `## Questionnaire` | The fields the skill may ask about, in order, at most three. Include one always-asked person field (such as `Reported by`). |
   | `## Labels` | English → Afrikaans for every label and heading in the structure. |

3. Keep it platform-neutral, with no labels, tags, assignees or front matter, and never write a
   rule that lets the skill invent facts.
4. Copy the folder to `~/.claude/skills/generate-git-ticket/` (or `git pull` there), then try
   `/generate-git-ticket --<name>`. `SKILL.md` doesn't need to change.

---

## Also here — `ui-ux-pro-max`

Not part of the pipeline and not a slash command: a design-intelligence skill that the model
loads on relevance when a task involves interfaces — layout, type, colour, charts,
accessibility, or stack-specific UI. It is self-contained (`SKILL.md`, a `data/` corpus of CSV
and JSON reference tables, and four Python helpers under `scripts/`) and shares nothing with
`_shared/` or `tooling/`, so it neither needs the pipeline nor is needed by it.

It lives here because it is a hand-maintained skill in `~/.claude/skills/` rather than a
marketplace plugin, so it is mine to version and nothing else would back it up.

`scripts/__pycache__/` is gitignored — the `.pyc` files are build output and regenerate on use.

It is a modified version of [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill)
and remains under that project's MIT license — see [`ui-ux-pro-max/LICENSE`](ui-ux-pro-max/LICENSE).

---

## Optional add-on — `claude-monitor`

Not a skill and not part of the pipeline: a Windows background monitor for Claude Code terminal
sessions. When a session's closing message tells you to `/clear` and read a handoff file, it sends
`/clear` and then tells the fresh session to read the handoff. It is a .NET 10 daemon plus a Node
`SessionStart` hook (`src/`, `hook/`, `tests/`, `docs/`, prebuilt binaries in `artifacts/`).

It has no `SKILL.md`, so Claude Code never loads it, and it shares nothing with `_shared/` or
`tooling/`. Skip it unless you want that behaviour. Build, test and hook-install steps are in
[`claude-monitor/README.md`](claude-monitor/README.md).

---

## Also here — `pigeon`

Not one of "the six" in `_shared/pipeline-contract.md` — `pigeon` sits *above* the pipeline.
`/pigeon "<task description>"` runs one feature end-to-end through eleven fixed personas in a
single continuous session, chaining them via handoff documents each persona writes naming the
next persona to pick it up. Several personas call straight into the six-skill pipeline
(`plan-feature`, `execute-plan`, `test-feature`, `kevin`) plus `security-review`, `simplify` and
`cleanup-crew` as their substantive step, rather than reinventing any of them. Hard-pauses at the
business aligner's cost/timeline checkpoint, any backward hop, and the cybersecurity expert's
findings. `/pigeon --resume <Name>` continues a paused or interrupted run.

Deterministic checks (tests and coverage gate, headless harness, dependency and secret scans,
security analyzers, workflow lint, export build) are expected to live in the target repo's
`.github/workflows/pr-checks.yml`; the test, security and infrastructure personas read
`gh pr checks` and keep only the judgment calls. The conditional `ux-reviewer` persona judges the
running UI against its app type via `ui-ux-pro-max`, and skips itself when no UI was touched.

---

## Install on a new machine

Skills and hooks are plain files; nothing syncs through the Claude account.

### Step 1: Clone the skills directory

```bash
git clone https://github.com/Steelwool9925/claude-skills.git ~/.claude/skills
```

If `~/.claude/skills` already exists and has content you want to keep, clone elsewhere and copy instead:

```bash
git clone https://github.com/Steelwool9925/claude-skills.git /tmp/claude-skills
cp -r /tmp/claude-skills/{execute-plan,plan-feature,test-feature,map-codebase,cleanup-crew,kevin,document-changes,haiku-split,generate-git-ticket,roadmap-loop,pigeon} ~/.claude/skills/
cp -r /tmp/claude-skills/{systematic-debugging,test-driven-development,finishing-a-development-branch} ~/.claude/skills/
cp -r /tmp/claude-skills/ui-ux-pro-max ~/.claude/skills/   # optional — standalone, not pipeline
cp -r /tmp/claude-skills/claude-monitor ~/.claude/skills/   # optional — Windows add-on, not a skill (see claude-monitor/README.md)
cp -r /tmp/claude-skills/tooling ~/.claude/skills/
mkdir -p ~/.claude/skills/_shared
cp /tmp/claude-skills/_shared/{pipeline-contract.md,complexity-scoring.md,context-barrier-rules.md} ~/.claude/skills/_shared/
```

`tooling/` isn't optional: every skill's model-gate lookups, and every step of `cleanup-crew`,
shell out to `node ~/.claude/skills/tooling/cli.mjs` at that fixed path — see `tooling/README.md`.

On Windows the path is the same: `C:\Users\<you>\.claude\skills\`.

The end state you want (skills only):

```
~/.claude/skills/
├── _shared/pipeline-contract.md
├── _shared/complexity-scoring.md
├── _shared/context-barrier-rules.md   chained, context-capped segment rules (/haiku-split)
├── cleanup-crew/SKILL.md
├── document-changes/SKILL.md
├── execute-plan/SKILL.md
├── generate-git-ticket/  SKILL.md + templates/ (basic, bug, feature-request)
├── haiku-split/          SKILL.md + templates/ + tests/ — experimental
├── kevin/SKILL.md
├── map-codebase/         SKILL.md + map.mjs + test scripts
├── plan-feature/SKILL.md
├── test-feature/SKILL.md
├── systematic-debugging/, test-driven-development/,
│   finishing-a-development-branch/   extracted from superpowers (MIT)
├── tooling/              cli.mjs + lib/ + config/ — see tooling/README.md
└── ui-ux-pro-max/        SKILL.md + data/ + scripts/ — standalone, not part of the pipeline
```

### Step 2: Install hooks (optional)

If you want the background context-threshold hook:

```bash
# Copy hook files
cp ~/.claude/skills/context-threshold-hook/*.js ~/.claude/hooks/

# Merge settings-snippet.json into ~/.claude/settings.json
# (or follow the manual steps in context-threshold-hook/SKILL.md)
```

### Step 3: Restart Claude Code

Restart Claude Code (or `/exit` and relaunch). Confirm with `/help` — the nine slash commands (the seven pipeline skills plus `/haiku-split` and `/generate-git-ticket`) should be listed. `ui-ux-pro-max` has no slash command; it loads on relevance.

---

## Dependencies

### Bundled — skills extracted from `superpowers`

The `superpowers` plugin is **no longer required**. The five of its skills the pipeline uses live
in this repo under the same names, without the `superpowers:` prefix, adapted to the no-subagent,
no-worktree policy (each carries the upstream MIT licence as `LICENSE-superpowers.txt`):

| Skill | Used by |
|---|---|
| `systematic-debugging` | `/test-feature` trace (Phase 1–3) |
| `finishing-a-development-branch` | `/execute-plan` §7 |
| `test-driven-development` | test-first implementation |

`/execute-plan` isolates work on an in-place branch, never a worktree.

### Required — Node

`/map-codebase` runs `map.mjs`. It imports Node builtins only (`node:fs`, `node:path`,
`node:child_process`, `node:url`), so there is **no `npm install`** — Node just has to be on PATH.

### Note — no subagents, by design

None of these skills dispatch subagents except `/haiku-split`, which launches Haiku segments only after you confirm each run. `/execute-plan`, `/kevin` and `/map-codebase` implement,
verify, draft and publish entirely in the calling session — there is nothing to opt into and no
`Workflow`/dispatch tool dependency to install. The only way a subagent ever runs is you asking for
one yourself, ad hoc, in the moment, gated by your own harness permission mode or tool-allowlist —
never a standing "work autonomously" instruction. See `_shared/pipeline-contract.md`'s
"No subagents, anywhere" section for the full policy.

### Required — a browser surface, for `/kevin`

`/kevin` drives a real frontend and cannot run without one. It checks for **Claude in Chrome**
(`claude-in-chrome` skill + `mcp__claude-in-chrome__*`) first, then **Chrome DevTools MCP**
(`chrome-devtools-mcp:chrome-devtools` + `mcp__*chrome-devtools__*`), and stops if neither is
available. It never substitutes reading source or `curl` for actually driving the app.

### Optional — `gh` and a `pr-checks` workflow, for `/pigeon`

The test, security and infrastructure personas read CI results with `gh pr checks`. Without `gh`
or a PR/run to read, they say so and continue rather than re-running the checks themselves.

### Optional — `ado-status`

`/plan-feature` accepts either an ADO work item or a plain written description. The `--ado <id>`
path shells out to `~/.claude/skills/ado-status/ado.ps1` and needs `AZURE_DEVOPS_ORG_URL` and
`AZURE_DEVOPS_PAT` set. That skill is **not** in this repo — skip it unless planning from Azure
DevOps tickets, and use the written-description path instead.

Note this path calls PowerShell. On a non-Windows machine it needs adjusting.

---

## Keeping both machines in sync

Because the clone *is* `~/.claude/skills`, editing a skill is editing the repo:

```bash
cd ~/.claude/skills
git add -A && git commit -m "tighten execute-plan verification" && git push
```

And on the other machine:

```bash
cd ~/.claude/skills && git pull
```

Skills are re-read at session start, so a `git pull` takes effect on the next Claude Code launch.

---

## Architecture: Skills, Hooks, and Settings

**Skills** (this repo): User-invoked slash commands. Invoke them, they run once. These live in
`~/.claude/skills/` and are entirely portable — copy anywhere, version in git, sync across
machines.

**Hooks** (this repo): Background infrastructure. Run automatically on events (session start,
prompt submit, etc.). These live in `~/.claude/hooks/` and are portable files. Configuration
(`settings.json` entries) may reference absolute paths and needs per-machine setup.

**Settings & Plugins** (NOT in this repo): Permissions, hook configuration, and installed plugins
live in `~/.claude/settings.json` and `~/.claude/plugins/cache/`. These are machine-specific and
not portable:
- **Plugin skills** (`skill-creator`, `frontend-design`, `dataviz`, …) are
  reinstalled from the marketplace, not copied. Their install records store absolute paths.
- **`~/.claude/settings.json`** contains permissions, hook configuration, and user preferences.
  Copy with care: hook commands often reference absolute paths that will not exist on another
  machine.
- **`~/.claude/CLAUDE.md`** holds global instructions (file-access rules, response format). Separate
  concern, worth copying by hand if you have one.

**Rule of thumb**: Everything in this repo (skills + hook files) can be cloned and synced. The
`settings-snippet.json` files in each hook directory show what *configuration* to add to your
local `settings.json` — the commands will differ on each machine based on your home directory.
