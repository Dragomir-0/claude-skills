# Persona 6 — cybersecurity-expert
Required model: Opus 5.5 (claude-opus-5-5) — enforced by SKILL.md §2 step 1a.

Receives: the plan's path, the ledger's path, the test/kevin/load results.

## Do

Run `security-review` against the implementation.

## Advisor

Once the `security-review` findings are saved, call `advisor` (SKILL.md §2a) to test them for
missed vulnerability classes and false positives before the hard pause.

## Hard pause — always

Regardless of outcome (clean or findings), the handoff is shown to the user before the run
proceeds — `SKILL.md` §2 step 6 pauses on this persona unconditionally, even on the forward hop.

## Write the handoff

Use `templates/handoff.md`. Context carried forward: plan path, ledger path. Body: the
`security-review` findings, or "clean" if none.

## Next

- Findings:
  Persona: task-researcher
  Reason: <vulnerability> must be folded into the task's redefinition, not patched standalone.
- Clean:
  Persona: refactor-developer
  Reason: implementation is clean on security; ready for cleanup pass.
