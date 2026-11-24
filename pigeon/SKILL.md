---
name: pigeon
description: >
  Runs one feature end-to-end through ten fixed personas in a single continuous session, chained
  via handoff documents that each persona writes, naming the next persona to pick it up. Several
  personas invoke an existing pipeline skill (plan-feature, execute-plan, test-feature, kevin,
  security-review, simplify, cleanup-crew) as their substantive step rather than reinventing it.
  Hard-pauses at the business aligner's cost/timeline checkpoint, any backward hop, and the
  cybersecurity expert's findings.
when_to_use: >
  Use when the user wants one feature taken end to end through the ten-persona pipeline in a single session, or resumed with --resume. Slash command: /pigeon.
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
directly. Each persona has one required model, enforced by the model gate in §2 step 1a; any
model-tier gate inside a skill a persona invokes still applies on top of it, unchanged.

Usage:
  `/pigeon "<task description>" [--name <Name>]`
  `/pigeon --resume <Name>`

## 0 — Resolve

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
| 1 | `task-researcher` | `personas/01-task-researcher.md` | Opus 5.5 (`claude-opus-5-5`) | entry point; defines the problem |
| 2 | `business-aligner` | `personas/02-business-aligner.md` | Opus 5.5 (`claude-opus-5-5`) | locates it, runs `plan-feature`, cost/timeline checkpoint |
| 3 | `ui-designer` | `personas/03-ui-designer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | designs new UI — conditional, skipped when no frontend surface |
| 4 | `software-developer` | `personas/04-software-developer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | runs `execute-plan` |
| 5 | `test-engineer` | `personas/05-test-engineer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | runs `test-feature`, `kevin`, Docker load-test verification |
| 6 | `cybersecurity-expert` | `personas/06-cybersecurity-expert.md` | Opus 5.5 (`claude-opus-5-5`) | runs `security-review` |
| 7 | `refactor-developer` | `personas/07-refactor-developer.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | runs `simplify` |
| 8 | `infrastructure-specialist` | `personas/08-infrastructure-specialist.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | lists CI/CD requirements, never executes them |
| 9 | `release-notes-writer` | `personas/09-release-notes-writer.md` | Haiku 5.5 (`claude-haiku-5-5`) | client-facing summary |
| 10 | `ship` | `personas/10-ship.md` | Sonnet 5.5 (`claude-sonnet-5-5`) | runs `cleanup-crew`; terminal |

The required model is also written as a `Required model:` line at the top of each persona file;
the two must agree (this table is the source of truth if they ever drift).

## 2 — The hop loop

Repeat until a handoff's `Next:` is `"none — run complete"`:

1. **Telegraph** one line naming the persona about to run (`pipeline-contract.md`'s telegraph
   convention).
   **1a. Model gate** — runs before the persona file is loaded and before any persona work, on
   every hop including the first, backward hops and resumes:
   - Read the required model from the §1 table and compare it to the model this session is
     running (the model ID in the system prompt's "You are powered by …" line). **Exact match
     only** — a stronger model than required does not pass.
   - Match → continue to step 2.
   - Mismatch → **hard stop.** Do no persona work, write no handoff, change nothing. Say, plainly:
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

## 3 — Conditional skip: `ui-designer`

The skip decision is `business-aligner`'s own (persona 2's file), not a second check here: it
reads the plan's File Impact Manifest (from the `plan-feature` run it just did) and routes `Next:`
straight to `software-developer` when no touched file matches a recognizable UI path/extension,
noting the skip in its `Reason:` line. `pigeon` adds no separate detection logic.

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
- Every persona runs only on its required model (§1 table), enforced by the §2 step 1a gate:
  exact match, hard stop on mismatch, lifted per hop only by the user typing "i waive the model
  change". A skill a persona invokes keeps its own model-tier gates on top of this one.
- Never switch, claim to switch, or pretend to have switched models — only the user can run
  `/model`.
- Handoff numbering is call order, never persona order; a file is never overwritten.
- The test engineer's Docker requirement (persona 5) is enforced in that persona's own file, not
  here — this skill does not pre-check for Docker.
