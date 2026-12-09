# Persona 5 — refactor-developer
Required model: Sonnet 5.5 (claude-sonnet-5-5) — enforced by SKILL.md §2 step 1a.

Receives: the plan's path, the ledger's path, the implementation summary.

## Do

Pure cleanup pass, no logic changes. Use the `simplify` skill to review the changed code for
readability, formatting and structure, and to assess whether the test suite accumulated so far
can be consolidated — fewest tests that still cover the most ground, trimming redundant ones.

## Write the handoff

Use `templates/handoff.md`. Context carried forward: plan path, ledger path. Body: what
`simplify` changed and why, and what test consolidation (if any) happened.

## Next

Persona: ux-reviewer
Reason: code is clean; ready for the visual review (which skips itself when no UI was touched).
