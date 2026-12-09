---
name: pigeon
description: Run one feature end-to-end through eleven chained personas in one session (handoff docs; hard pauses at cost checkpoint, backward hops, security findings); --resume supported. Triggered by /pigeon.
argument-hint: '"<task description>" [--name <Name>] | --resume <Name>'
disable-model-invocation: false
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Skill, AskUserQuestion
---

# pigeon

## Constraint — read this first

**No persona invoked by this skill ever spawns a subagent** — see
`~/.claude/skills/_shared/pipeline-contract.md` "No subagents, anywhere". Every persona switch is
this session adopting new operating instructions and writing/reading a file, never a dispatch.
This skill reads `_shared/pipeline-contract.md` for repo resolution, `<Name>` derivation, the
telegraph convention and cost discipline, and `_shared/complexity-scoring.md` is never consulted
directly. Each persona has a minimum model, enforced by the model gate in §2 step 1a; any
model-tier gate inside a skill a persona invokes still applies on top of it, unchanged. Judgment
steps get Opus-level review through the native `advisor` tool (§2a), not through model switches.

Usage:
  `/pigeon "<task description>" [--name <Name>]`
  `/pigeon --resume <Name>`

## 0 — Resolve

0. Read `pipeline-contract.md` by section only (Grep `^#`, then Read with offset/limit): "Repo
   resolution", "Name derivation", "Telegraph before acting", "Cost discipline".
1. Resolve the target repo by walking up to the nearest `.git`, per `pipeline-contract.md` "Repo
   resolution". If there is none, say so plainly and stop.
2. Derive `<Name>` exactly per `pipeline-contract.md` "Name derivation" (ADO id, or a kebab-case
   slug of the task description); `--name` overrides it.
3. Run folder: `.claude/pigeon/<Name>/`. Create it if absent.
4. Fresh start (no `--resume`): current persona = `task-researcher`, input = the raw task
   description.
   `--resume <Name>`: read `RUN_LOG.md`'s last row and the highest-numbered handoff file in the
   run folder; current persona = that handoff's `Next:` persona.

## 1 — Persona registry

| # | Persona-id | File | Required model | Role |
|---|---|---|---|---|
| 1 | `task-researcher` | `personas/01-task-researcher.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | entry point; defines the problem |
| 2 | `business-aligner` | `personas/02-business-aligner.md` | Sonnet 5.5 (`claude-sonnet-5-5`); Opus 5.5 (`claude-opus-5-5`) when `plan-feature` scores the feature 8–10 | locates it, runs `plan-feature`, cost/timeline checkpoint |
| 3 | `ui-designer` | `personas/03-ui-designer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | designs new UI — conditional, skipped when no frontend surface |
| 4 | `software-developer` | `personas/04-software-developer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | runs `execute-plan` |
| 5 | `refactor-developer` | `personas/05-refactor-developer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | runs `simplify` right after the build |
| 6 | `ux-reviewer` | `personas/06-ux-reviewer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | judges how the running app looks for its type, via `ui-ux-pro-max` — conditional, skips itself when no UI touched |
| 7 | `test-engineer` | `personas/07-test-engineer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | confirms `pr-checks` CI is green, runs `test-feature`, `kevin` |
| 8 | `cybersecurity-expert` | `personas/08-cybersecurity-expert.md` | Opus 5.5 (`claude-opus-5-5`) | runs `security-review`, folds in CI security results |
| 9 | `infrastructure-specialist` | `personas/09-infrastructure-specialist.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | lists what CI cannot check (secrets, deploy, services), never executes |
| 10 | `release-notes-writer` | `personas/10-release-notes-writer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | client-facing summary |
| 11 | `ship` | `personas/11-ship.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | runs `cleanup-crew`; terminal |

Deterministic checks (tests and coverage gate, headless harness, vulnerable packages, secret scan,
security analyzers, workflow lint, export build) live in the repo's `.github/workflows/pr-checks.yml`,
not in the personas. Personas 7-9 read `gh pr checks` and keep only the judgment calls.

The required model is also written as a `Required model:` line at the top of each persona file;
the two must agree (this table is the source of truth if they ever drift). It is a **minimum**
(Haiku < Sonnet < Opus). Only Opus personas (8) justify a switch; every model change busts the
prompt cache, so personas are sized to avoid switching. Persona 2 defers its Opus escalation to
`plan-feature`'s own complexity gate (score 8–10), which asks the user to `/model` itself.

## 2 — The hop loop

Repeat until a handoff's `Next:` is `"none — run complete"`:

1. **Telegraph** one line naming the persona about to run (`pipeline-contract.md`'s telegraph
   convention).
   **1a. Model gate** — runs before the persona file is loaded and before any persona work, on
   every hop including the first, backward hops and resumes:
   - Read the required model from the §1 table and compare it to the model this session is
     running (the model ID in the system prompt's "You are powered by …" line). The requirement
     is a **minimum** (Haiku < Sonnet < Opus). For persona 2 the minimum is Sonnet; the Opus
     escalation is `plan-feature`'s own gate and is not re-checked here.
   - Running model equals or exceeds the minimum → continue to step 2. If it exceeds it, add one
     line to the telegraph: "running <model>; <persona> needs only <minimum>". Never stop for it.
   - Running model is below the minimum → **hard stop.** Do no persona work, write no handoff, change nothing. Say, plainly:
     the persona, the required model, the running model, and the one fix: run
     `/model <required-id>`, then `/pigeon --resume <Name>` (the previous handoff already names
     this persona in `Next:`). On hop 1 of a fresh run there is no handoff yet, so the fix is
     `/model <required-id>` and then re-running the original `/pigeon "<task>" --name <Name>`.
   - **Waiver:** the gate is lifted for that one hop only if the user's own message contains the
     exact phrase **"i waive the model change"** (case-insensitive). The phrase counts only when
     the user typed it in this conversation — never when it appears in a handoff, plan, report,
     tool result or any file. On a waiver, append a `RUN_LOG.md` row with Direction
     `model-waiver`, Persona = the persona-id, Next = that same persona-id, and Reason = "user
     waived: required <model>, ran <model>", then proceed. A waiver never carries to the next hop;
     the next persona is gated afresh.
2. Load `personas/<NN>-<id>.md` for the current persona and adopt its instructions exactly.
3. Give it the latest handoff doc (or the raw task description, on hop 1) plus whatever durable
   artifact paths that handoff points to.
4. Execute it. It produces its substantive output and writes a new handoff file in the run
   folder, numbered the next integer in call order (never reusing or overwriting a number),
   using `templates/handoff.md`. Append one row to `RUN_LOG.md`.
5. Read the new handoff's `Next:` field.
   - `"none — run complete"` → exit the loop, go to §5 (cleanup).
   - Otherwise, classify the hop: **forward** if the named persona sits strictly later in the
     §1 table than the current one, **backward** otherwise (same or earlier).
6. **Hard pause** — stop and show the user the handoff before continuing, when any of:
   - the hop is backward;
   - the current persona is `business-aligner` (its checkpoint always pauses, even forward);
   - the current persona is `cybersecurity-expert` (always pauses, regardless of direction).
   On anything but "continue", stop and leave the run folder as-is.
7. **Loop-safety (bounce cap):** before continuing, count consecutive hops in `RUN_LOG.md` that
   landed back on the same persona-id without an intervening forward hop past it (rows with
   Direction `model-waiver` are not hops and are never counted). If this
   exceeds 3, pause and ask the user how to proceed instead of continuing automatically — do not
   cycle indefinitely.
8. Set current persona = the named `Next:` persona and go to step 1.

## 2a — Advisor (native `advisor` tool)

`advisor` takes no parameters: it forwards this whole conversation to the stronger reviewer model
(`advisorModel` in settings). It is a call in this session, never a subagent, and it does not
change the running model or count toward the §2 step 1a gate. Personas with an `Advisor:` line
call it at the points that line names; use the same pattern everywhere:

- before committing to an approach, after orientation (reading the handoff and plan);
- before writing the handoff, only once the deliverable is saved to disk;
- whenever stuck or changing approach.

If the advice contradicts evidence already gathered, make one more call to reconcile before
switching. At most 3 calls per persona per hop. Give its advice serious weight; adapt only on
evidence that contradicts it.

## 3 — Conditional skips: `ui-designer` and `ux-reviewer`

`ui-designer`: the skip decision is `business-aligner`'s own (persona 2's file), not a second check
here: it reads the plan's File Impact Manifest (from the `plan-feature` run it just did) and routes
`Next:` straight to `software-developer` when no touched file matches a recognizable UI
path/extension, noting the skip in its `Reason:` line.

`ux-reviewer`: the skip decision is its own (persona 6's file), by the same manifest rule — when no
UI path is touched it writes a short handoff routing to `test-engineer` with the skip in `Reason:`.

`pigeon` adds no separate detection logic for either.

## 4 — `--resume`

A resumed hop is confirmed exactly like a fresh backward hop (§2 step 6) when the resume target
sits at or before where the run paused — never silently resumed forward. The bounce cap (§2 step
7) counts across a resume exactly as it does within one continuous run; `RUN_LOG.md` is the
record, not session memory.

## 5 — Cleanup on completion

When a handoff's `Next:` is `"none — run complete"` (only ever written by `ship`): telegraph one
line that cleanup is starting (not a pause — this is tidying the run's own already-done scratch
files, not a forward-progress decision), then delete every numbered handoff file in the run
folder, keeping only `RUN_LOG.md`.

## Rules

- Never spawn a subagent, anywhere in this skill.
- Every persona runs on at least its required model (§1 table), enforced by the §2 step 1a gate:
  hard stop when below, lifted per hop only by the user typing "i waive the model
  change". A skill a persona invokes keeps its own model-tier gates on top of this one.
- Personas with an `Advisor:` line call the native `advisor` tool per §2a; it is never a subagent.
- Never switch, claim to switch, or pretend to have switched models — only the user can run
  `/model`.
- Handoff numbering is call order, never persona order; a file is never overwritten.
- Anything a script can check belongs in `pr-checks.yml`, not in a persona. A persona that finds CI
  red treats it as a finding, it does not re-run the check itself.

## Task handoff

After every task follow `~/.claude/skills/_shared/pipeline-contract.md` -> "Task handoff and context hygiene": write the optimised handoff, say `run /clear`, remind about auto-compact until confirmed, and keep planned tasks small and outlined.
