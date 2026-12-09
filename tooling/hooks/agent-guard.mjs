#!/usr/bin/env node
// agent-guard.mjs — PreToolUse on Agent / Task / Workflow. Hook #3.
// Global rule: no skill, command or standing instruction may spawn a subagent. The only valid
// trigger is the user asking for one ad hoc, and a hook cannot tell that apart from a skill
// dispatching on its own, so the right behaviour is ASK: the user sees what is being spawned and
// approves or refuses it themselves.
import { isMain, runHook, preDecision } from './lib.mjs'

export function evaluate (input) {
  if (!input || !/^(Agent|Task|Workflow)$/.test(input.tool_name || '')) return null
  const ti = input.tool_input || {}
  const what = ti.description || ti.subagent_type || ti.name || input.tool_name
  return preDecision('ask',
    `Subagents are ad hoc only (global rule). Approve only if you asked for this ${input.tool_name} call yourself: "${String(what).slice(0, 80)}".`)
}

if (isMain(import.meta.url)) runHook(evaluate)
