# Context-barrier rules for chained segment workflows

Read before building any chained, context-capped segment workflow (including every /haiku-split run). Moved here from ~/.claude/CLAUDE.md on 2026-12-02.

When the user asks for a long task to run as chained segments with a context cap (e.g. 250k/300k),
build the barriers like this. Applies to every such workflow, in every project.

1. Cap constant: define LIMIT (tokens used per segment) and MAX_SEGMENTS in the script. Keep LIMIT well below the real window (e.g. 300k of ~350k) so a handoff can still be written.
2. Measure usage: each segment records the FIRST "<total_tokens>N tokens left" value it sees as startCounter. Used = startCounter - current. Check after EVERY tool call.
3. Hard stop: when used >= LIMIT, finish only the action in flight, write a handoff file, log it, and return status 'handoff'.
4. Handoff file (path passed per segment, e.g. <scratch>\handoff-<n>.md) must hold: what's done, what remains, exact page/dialog state, gotchas/quirks, side effects created (DB rows etc.), findings so far.
5. Segment 1 reads a seed handoff-0 file; every later segment reads the previous handoff, the shared notes file, and the progress log, and must not repeat covered work.
6. Structured return schema: status (handoff | done | left_area | blocked), startCounter, endCounter, handoffPath, findings[], avenuesCovered[], avenuesRemaining[], summary.
7. Chain loop: sequential agents, continue only while status === 'handoff'; stop on null, done, left_area or blocked; log "segment N -> status | used ~Nk | findings"; after MAX_SEGMENTS log the avenuesRemaining.
8. Scope fence: name the single area in scope; if a segment is about to leave it, log 'stopped' and return 'left_area'.
9. Visibility: after EVERY action append one line to a progress log: "AREA=<x> | seg <n> | used=<N> | <action and result>", plus 'HANDOFF ...' and 'DONE ...' lines.
10. Small reads: snapshots to file then grep, no screenshots unless needed, 2-4 clean screenshots kept for later critique.
11. Hard rules block repeated in every segment prompt (no outbound email/SMS, test data only, don't restart services, restore viewport).
12. Findings are appended to a shared notes file as the segment goes, not only at the end.
13. Subagents only because the user asked for the workflow ad hoc; this never carries over as standing permission.
14. Pre-answer anything a segment might need to ask the user (confirmations, parameters) inside its prompt. Segments inherit the user's last message and cannot ask questions, so otherwise they return 'blocked'.
