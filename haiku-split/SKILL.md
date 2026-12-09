---
name: haiku-split
description: >
  Split any skill in ~/.claude/skills into Haiku-sized tasks and run them as a chained, context-capped Haiku Workflow with handoff files; launches only after you confirm. Judgment and approval steps stay with the main session.
when_to_use: >
  Use only when the user explicitly asks to split a skill into Haiku-sized chained tasks. Slash command: /haiku-split.
argument-hint: '<skill-name|path> [--limit <tokens>] [--task-size <tokens>] [--max-segments <n>] [--args "<args for target>"]'
disable-model-invocation: true
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion, Workflow
---

# haiku-split

## Constraint — read this first

**This skill is the one place where subagents are launched, and only after the user confirms that
specific run (§6).** The confirmation covers that one run, never a later run or another skill; a
resume after a pause (§8) is a new run and is confirmed again. Every Haiku segment follows the
context-barrier rules encoded in `workflow.js.tmpl` and the hard-rules block. The skill never
edits the target skill. In **static mode** (§1-§9) it also never reads project source code.

**Two modes.** A target whose `SKILL.md` contains a `## Haiku delegation (via /haiku-split)`
section runs in **dynamic mode** (§10). Today that is `execute-plan`, `plan-feature`, `kevin` and `map-codebase`. Dynamic
mode is the only mode in which the main session works the target's own steps and reads project
source; Haiku receives only the delegation points that section names. Every other target runs in
static mode, unchanged. A target without that section never runs in dynamic mode.

Usage:
  `/haiku-split <skill-name | path> [--limit <tokens>] [--task-size <tokens>] [--max-segments <n>] [--args "<args for the target skill>"]`

`--args` is passed to the target verbatim, so a target flag keeps its dashes:
`/haiku-split execute-plan --args "--roadmap"`, `/haiku-split plan-feature --args "--ado 1234"`.

Defaults: `--limit 100000`, `--task-size 20000`, `--max-segments 10`.
Haiku model ID is exactly `claude-haiku-4-5-20251001`. It is set explicitly on every `agent()` call:
an omitted model inherits the controller's model and breaks the Haiku bound.

## 1 — Resolve

1. `<skill-name>` resolves to `~/.claude/skills/<skill-name>/SKILL.md`. If the argument contains a
   path separator or ends in `SKILL.md`, use it as that path.
2. If nothing resolves: Glob `~/.claude/skills/*/SKILL.md`, list the names, and stop.
3. If the target is `haiku-split` itself, refuse and stop.
4. Read the target `SKILL.md` and every `_shared` or reference file it names. If it has a
   `## Haiku delegation (via /haiku-split)` section, go to §10 now; §2-§9 do not apply. Otherwise
   read no project source.
5. Name the single scope **AREA**: `<skill-name>` plus the `--args` value, e.g. `plan-feature:ADO-123`.
6. Run folder: `<cwd>/.claude/haiku-split/<skill-name>/<YYYYMMDD-HHMM>/`. Create it.

## 2 — Classify every step

Walk the target skill step by step and classify each step. Label each step exactly one of:

- **haiku** — mechanical, bounded and verifiable: reading named files, grep/glob, running a command
  and recording its output, writing a templated file, transcription, applying a fully specified edit.
- **main** — judgment, scoring, design, security or risk calls, anything gated by the target's model
  tier. Stays with the main session.
- **pause** — a hard pause, an approval, or a question to the user.

If a `haiku` step cannot be given a mechanical done-check, relabel it `main`.
If no step is `haiku`, report that, show the classification, and stop. Do not generate a workflow.

## 3 — Split into tasks

Cut `haiku` steps into tasks of at most `--task-size` tokens (estimate: reading a file about 1 token
per 4 characters, plus output, plus about 3k overhead). Rules:

- A task inlines the target skill's wording. A segment never invokes the target skill and has no
  model gate.
- Every task has: Source step, Class, Depends on, Inputs, Instructions, Outputs, Done-check,
  Est tokens, Side effects (the `templates/TASKS.md` block).
- `Depends on` lists every earlier task whose Outputs this task reads.
- `main` and `pause` steps become `M<n>` / `P<n>` blocks in their original position.
- Collect every question a segment might ask (confirmations, parameters) and answer them now
  by asking the user once (AskUserQuestion). These become the pre-answered parameters.

## 4 — Write the run folder

Write into the run folder:

1. `TASKS.md` from `~/.claude/skills/haiku-split/templates/TASKS.md`: header, hard rules (from
   `templates/hard-rules.md`, deleting any line that cannot apply, e.g. the browser line), tasks.
2. `handoff-0.md` from `templates/handoff.md`: Done = none, Remains = all task ids in order,
   Current state = "not started", Gotchas from your reading of the target, Side effects = none.
3. `notes.md`: `# Findings — AREA=<area>`, empty body.
4. `progress.log`: empty file.
5. `workflow.js` from `templates/workflow.js.tmpl`, substituting:
   `{{LIMIT}}`, `{{MAX_SEGMENTS}}` as bare numbers; `{{AREA}}`, `{{RUN_DIR}}`, `{{PARAMS}}`,
   `{{HARD_RULES}}` as JSON string literals including quotes (escape newlines as `\n`).
   Use forward slashes in `{{RUN_DIR}}`. Render with Node so strings are escaped correctly
   (`node -e` has no script slot, so arguments start at `process.argv.slice(1)`):

   ```bash
   node -e 'const fs=require("fs");const [t,out]=process.argv.slice(1);
   const m={LIMIT:"100000",MAX_SEGMENTS:"10",AREA:JSON.stringify("<area>"),RUN_DIR:JSON.stringify("<run folder>"),
   PARAMS:JSON.stringify("<params>"),HARD_RULES:JSON.stringify("<rules text>")};
   let s=fs.readFileSync(t,"utf8");for(const k in m)s=s.split("{{"+k+"}}").join(m[k]);fs.writeFileSync(out,s)' \
   ~/.claude/skills/haiku-split/templates/workflow.js.tmpl <run folder>/workflow.js
   ```

Then check the script parses: wrap it as `(async () => { ... })()` with `export const meta`
changed to `const meta`, and run `node --check` on it. Fix and retry until it passes.

## 5 — Show the plan

Report in a short table: counts of haiku / main / pause tasks, estimated segments
(`ceil(total est tokens / --limit)`), AREA, LIMIT, MAX_SEGMENTS, the run folder, and the first
`main`/`pause` block that will stop the run. Do not paste the files.

## 6 — Confirm the launch (hard pause)

Ask with AskUserQuestion: "Launch N Haiku segments for <skill> now? This starts subagents on
claude-haiku-4-5-20251001, capped at <LIMIT> tokens each." Options: Launch / Don't launch.
On anything but Launch, stop and leave the files in place. The yes covers this run only.

## 7 — Launch

Call Workflow with `scriptPath` = the run folder's `workflow.js` (no `name`). Then wait for the
completion notification. Read `progress.log` and `notes.md` only after it arrives.

## 8 — Pauses and resume

The workflow returns `blocked` when the next task is a `P`/`M` block, depends on a FAILED task,
or the counter was not visible. For each case:

- `P`/`M` block: do it yourself (or ask the user), then append
  `AREA=<area> | main | DONE-MAIN <id> - <result>` to `progress.log`.
- FAILED dependency: report the failure and ask the user how to proceed.
- Counter not visible: report that the barrier cannot fire and stop; do not relaunch.

To continue, repeat §6 (confirm again), then call Workflow with the same `scriptPath` and
`args: { startSegment: <last segment number + 1> }`.

## 9 — Final review

When the workflow returns `done`: read `notes.md`, `progress.log` and the produced files. Check each
FAILED line and each Outputs path from `TASKS.md` exists. Report using the global response format.
Anything you cannot verify, say so.

## 10 — Dynamic mode (targets with a `## Haiku delegation (via /haiku-split)` section)

The main session is the controller: it works the target skill's own steps, in the target's own
order, following the target's text — every gate, question, score, verification and hard pause
stays exactly as the target writes it. Only the delegation points the target's
`## Haiku delegation` section names go to Haiku. The target's "no subagent" wording is lifted
only for those points, only for a launch the user confirms in step 4.

Haiku never sees the target skill, never invokes a skill, never verifies its own work and never
runs state-changing git. A piece that cannot be written as a mechanical brief with a mechanical
done-check stays with the main session.

This includes the target's own skill invocations: `execute-plan`'s per-milestone `cleanup-crew`
run (its §6b) is a main-session Skill call, never a Haiku segment.

At each delegation point:

1. **Brief.** Write each Haiku piece as a task block from `templates/TASKS.md` (code-task fields
   included). The brief inlines everything Haiku needs: exact file paths, exact signatures or
   interfaces, the exact acceptance check. Size it to `--task-size`. Add `Depends on` for every
   earlier brief whose output it reads.
2. **Run folder.** Per §1 step 6, one folder per batch (a milestone, a correction round or a
   plan-feature batch). Write `TASKS.md` (hard rules from `templates/hard-rules.md`, deleting
   lines that cannot apply), `handoff-0.md`, `notes.md`, `progress.log`, and render `workflow.js`
   exactly as in §4, then run the same parse check.
3. **Show.** Short table: briefs, estimated segments, LIMIT, MAX_SEGMENTS, run folder, and what
   the main session does after the batch. Do not paste the files.
4. **Confirm (hard pause).** §6, every batch. The yes covers this batch only; the next milestone,
   correction round or batch is a new run with a new confirmation.
5. **Launch.** §7. Wait for the completion notification, then read `progress.log` and `notes.md`.
6. **Verify.** Per the target's own verification section, on every Haiku output, before anything
   downstream depends on it. A Haiku `DONE` line is a claim, never evidence. A failed, ambiguous
   or rejected piece is fixed by the main session itself: no relaunch to a larger model, no
   second Haiku pass on the same piece, no subagent.
7. **Resume.** `blocked` handling follows §8. A new batch gets its own folder.

Haiku segment spend (`startCounter - endCounter`) counts against whatever token ceiling the
target defines. The main session adds it to the target's ledger or budget the way the target says.

## Rules

- Never launch without the §6 confirmation, in either mode.
- Never run a segment on a model other than `claude-haiku-4-5-20251001`.
- No automatic escalation to a larger model. A failed or ambiguous task goes to the main session.
- Segments run sequentially, never in parallel.
- Never modify the target skill or any file under `~/.claude/skills` other than this skill's own.
- Dynamic mode applies only to a target that carries its own `## Haiku delegation` section. Never
  invent delegation points a target does not name.

## Authorization (moved from ~/.claude/CLAUDE.md, 2026-12-02)

`/haiku-split` is a second, narrow exception: the user running it and confirming the launch prompt
(§6 of that skill) counts as the ad hoc request for that one run only. The confirmation never
carries to another run, a resume, or another skill, and every segment it launches must obey the
context-barrier rules in `~/.claude/skills/_shared/context-barrier-rules.md`.

Within that exception, `execute-plan`, `plan-feature`, `kevin` and `map-codebase` are named
dynamic-mode targets of `/haiku-split` (`/haiku-split execute-plan ...`,
`/haiku-split plan-feature ...`, `/haiku-split kevin ...`, `/haiku-split map-codebase ...`). Each
launch is confirmed separately (every milestone batch, correction round, plan-feature batch, kevin
batch — one per `--plan`/`--domain` run, one per domain in `--e2e` — and map-codebase batch, one
per full build or `--update`). Delegation is limited to what each skill's `## Haiku delegation (via /haiku-split)`
section names: `execute-plan` micro-task code implementation only (main session splits, verifies
every diff, keeps the ledger and git); `plan-feature` ADO fetch, map dossier and roadmap upsert
only; `kevin` browser driving of briefed flows only (main session keeps app setup, grading,
UI/UX critique, cross-domain journey and reports, and replays every Critical/blocking finding);
`map-codebase` domain map drafts and long-doc digests only (main session keeps scan, domain
carving, `index.md`, ledger, `verify`, and all publishing, and checks every draft's flows and side
effects against source; `--verify` never delegates). A failed piece is fixed by the main session,
never escalated. Plain `/execute-plan`, `/plan-feature`, `/kevin` and `/map-codebase`,
`test-feature` and `code-review` stay no-subagent.

## Task handoff

After every task follow `~/.claude/skills/_shared/pipeline-contract.md` -> "Task handoff and context hygiene": write the optimised handoff, say `run /clear`, remind about auto-compact until confirmed, and keep planned tasks small and outlined.
