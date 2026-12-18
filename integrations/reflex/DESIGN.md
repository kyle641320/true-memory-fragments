# Reflex design

## Contracts

The engine owns stored claims and their freshness. The OpenClaw plugin also tracks what each session actually read. A source change does not by itself establish a bug.

1. Match a supported tool target to its repository. A patch can contain several targets.
2. Check file claims or compare the draft's dependencies with the session's observations. TypeScript and JavaScript can use local imports. Python and Java have their own analysis paths.
3. Stop covered stale writes before execution and identify the changed source.
4. Refresh affected claims where required and verify the requested read against current source and the matching tool result.
5. Check the resulting file contents on retry. Reusing a rejected draft can fail even after a reread. Some Java checks also track the particular call.

SessionStart calibration is advisory and separate: it projects a previously generated invalidation manifest into context but neither warms nor blocks.

## Safety properties

- **Hard gate:** stale actions return Claude exit 2 or OpenClaw `{block:true}` (approval mode is optional).
- **Local recovery:** re-warm replaces claims for one file; unrelated claim files are unchanged.
- **Read access.** A recovery read can proceed without granting permission to repeat the edit. A local re-warm refreshes stored claims independently.
- **Mutation restoration:** the E2E test snapshots and restores the test worktree; no production repository or gateway configuration is touched.
- **Conservative degradation:** absent state, unsupported claims, ambiguous paths/symbols, or engine errors allow and may warn. Safety coverage is therefore bounded, not absolute.
- **Path isolation:** the OpenClaw adapter operates only within uniquely matched configured repositories.

## Language and harness boundaries

See the [OpenClaw coverage table](openclaw-plugin/README.md#coverage-and-limits) for the supported paths and operational limits. Other adapters have separate contracts. The Python hook alone does not verify OpenClaw result delivery.

## Recovery lifecycle invariant

A matching `before_tool_call` opens a read attempt. Only a successful, correlated `after_tool_call` with the requested source can count as an observation. A failed read, a mismatched tool identity or a different session's read cannot clear the requirement. Reliable anchors narrow the necessary read. Without an anchor, use the entire file. Changed bytes must be checked again.

## Locator evidence boundary

Retrieval experiments and the execution reflex are different experiments. The prior Guava A/B v2 measured locator adoption/hits and did not put stale code actions through PreToolUse or `before_tool_call`. A locator zero-hit observation says nothing about whether the reflex blocks a collision; see the [paired evaluation](../../docs/validation/2026-12-18-reflex.md) for live write attempts.
