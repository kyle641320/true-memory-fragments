# True Memory Fragments (TMF)

<!-- mcp-name: io.github.kyle641320/true-memory-fragments -->
<a id="true-memory-fragments--stale-context-protection-for-ai-coding-agents"></a>
<a id="stale-context-protection-for-ai-coding-agents"></a>

**Before a coding agent writes, TMF checks whether the code it read has changed.**

[Run the demo](#demo) · [Choose an integration](#choose-an-integration) · [60 paired tasks](docs/validation/2026-12-18-reflex.md) · [Share a case](https://github.com/kyle641320/true-memory-fragments/discussions/37) · [中文](README.zh-CN.md)

Agent A reads `price.ts`: a product costs **$12**. Agent B switches the unit to cents, so the same product now costs **1,200 cents**. A is about to write `dollars = price` in `cart.ts`. The edits touch different files. Git can merge both edits without a conflict, but checkout could charge **100 times the intended price**.

TMF’s OpenClaw plugin tells A that `price.ts` changed and pauses the write. The agent decides whether to change the code.

## Demo

**No model, API key, or running gateway required.** You'll need Git, Node.js 24 with npm, and Python 3.10+. Run in a new directory:

```sh
git clone --depth 1 https://github.com/kyle641320/true-memory-fragments.git
cd true-memory-fragments/integrations/reflex/openclaw-plugin
npm ci --ignore-scripts
node demo.cjs
```

The [demo](integrations/reflex/openclaw-plugin/demo.cjs) runs two scripted sessions through the OpenClaw plugin in a temporary Git repository. Look for these lines:

```text
A  BLOCKED      cart.ts depends on changed price.ts (need_read)
A  REREAD       current price.ts
A  BLOCKED      same draft after reread (stale_retry)
A  ALLOWED      revised cart.ts writes dollars = price / 100
A  CONFIRMED    paired receipt and file contents agree; no pending recovery
```

The script checks that neither blocked attempt created `cart.ts`, then verifies the corrected file on disk. It runs offline after installation.

<a id="install"></a>
## Choose an integration

| Goal | Start here | What runs |
| --- | --- | --- |
| Pause a write when a tracked dependency changes | [OpenClaw plugin](integrations/reflex/openclaw-plugin/README.md) | Source checkout, linked plugin, explicit repository and tool hooks |
| Configure Python and Java checks for Claude Code | [Reflex hooks](integrations/reflex/README.md) · [Registration check](docs/reflex-doctor.md) | PreToolUse checks with separate setup and coverage |
| Query code relationships over MCP | [Current MCP guide](docs/early-preview.md) · [rc18 release notes](https://github.com/kyle641320/true-memory-fragments/releases/tag/v0.1.0rc18) | Opt-in retrieval of source-bound claims |
| See a stale claim drop out of the graph | [Offline graph demo](#graph-demo) | Python and Git, no model |

**Installing the Python package alone does not enable write protection.** The OpenClaw plugin and Claude Code hooks require separate setup. MCP on its own answers queries without intercepting writes.

To install or upgrade the Python engine (Python 3.10+):

```sh
python -m pip install --upgrade 'true-memory-fragments==0.1.0rc18'
```

For Java parsing, use `true-memory-fragments[java]==0.1.0rc18` instead.

<a id="flow"></a>
## How it works

1. **Remember a read.** The plugin checks the returned source against the file and records a fingerprint for that session. Another agent's read cannot refresh it.
2. **Check the draft.** On supported writes, TMF follows tracked dependencies from the proposed file contents. A changed dependency can stop a write even when the file being edited has never changed.
3. **Ask the agent to review.** The plugin points to the changed source. After rereading it, the agent can revise the code or explicitly [keep the draft](integrations/reflex/openclaw-plugin/README.md#keep-the-draft-after-a-dependency-change-rc9) if it still applies. Rereading alone does not approve the old draft.

The agents need to see the change in the checkout TMF inspects. A change confined to another branch is invisible there until it arrives. Unobserved inputs, dynamic calls, configuration and tools that bypass the hooks can slip through. **An allowed edit still needs tests.** [Coverage and limits](integrations/reflex/openclaw-plugin/README.md#coverage-and-limits)

<a id="validated-so-far"></a>
## What happened with real agents using the OpenClaw plugin?

In a [controlled study of 60 paired tasks](docs/validation/2026-12-18-reflex.md), **TMF blocked the first stale write in 40 cases. Agents passed all nine checks in 36.** In four cases the agent saw the changed source after a block but still failed a check.

| What changed | First write blocked | Passed with TMF | Passed without TMF |
| --- | ---: | ---: | ---: |
| Another agent edited a TypeScript dependency | 10/10 | 10/10 | 0/10 |
| Direct call to a changed export | 10/10 | 10/10 | 0/10 |
| Indirect call through a shared interface | 9/10 | 7/10 | 0/10 |
| Implicit Python behavior | 0/10 | 0/10 | 0/10 |
| Configuration, rules or resources | 1/10 | 1/10 | 0/10 |
| Upgrade between published versions | 10/10 | 8/10 | 0/10 |
| **All pairs** | **40/60** | **36/60** | **0/60** |

**These were known failures, not a random sample.** Every original solution already gave a wrong result after the change. The study used GPT-6.1-Sol and a [specific plugin snapshot](docs/validation/2026-12-18-reflex.md#version-and-audit-scope) in a controlled runner. It did not test a live gateway, Claude Code hooks or MCP. The demo above illustrates the check, not the full study. These numbers don't predict everyday success or false alarms.

In the ten two-agent cases, the caller used four tool operations with TMF and two without it. [See one case and the cost of the extra check](docs/validation/2026-12-18-reflex.md#one-pair-in-detail).

## Tried it on your project?

[Share a case in Discussion #37](https://github.com/kyle641320/true-memory-fragments/discussions/37). You don't need to have used TMF. **What did the agent read, what changed, and how did you catch it?** We'd also like examples where a pause would have wasted time. Leave out private code, transcripts and credentials.

## Release notes

<details>
<summary>Changes from rc8 to rc18, newest first</summary>

**New in rc18:** A function can be fresh while a constant it reads has changed. Query again to see which declaration to check. [Example and limits](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/docs/releases/0.1.0rc18.md).

**Since rc17:** When two Python callers share a changed dependency, the OpenClaw plugin can reuse a verified read for the second caller without sharing a keep decision. [Conditions and limits](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/releases/0.1.0rc17.md).

**Since rc16:** Under tight budgets, `tmf_context` prioritizes the first two ranked locations before expanding details. OpenClaw can check supported sibling calls in explicitly listed Python scripts and shorten reads for hosts that clip receipts. Both plugin options are off by default. [Usage and limits](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/docs/releases/0.1.0rc16.md).

**Since rc15:** Python indexing shares a function lookup table per source snapshot. Use `tmf warm --repo . --require-path src/api.py` to fail if a required file is not indexed at its current version. Without that option, inspect `coverage` and `failed_files` even after exit 0.

**Since rc14:** The read-only MCP locator reuses scope hashes within a request. Checking many claims from one changed Python file no longer requires parsing it for every claim. This does not refresh the index.

**Since rc13:** The OpenClaw plugin can verify complete lines in native automatically paged reads. In warmed active repositories it also tracks supported lookups on directly imported Python dictionary literals. [Check downgrade compatibility](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/integrations/reflex/openclaw-plugin/SWITCH.md) before reverting.

**Since rc12:** Verified whole-file Python reads can protect the reader’s own writes and survive restarts in active mode. A previously read local import that disappears can trigger a missing-path notice. Changed-file search results distinguish indexed line ranges from current positions.

**Since rc11:** The [OpenClaw directory install](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/integrations/reflex/openclaw-plugin/README.md) starts in **prepare** mode. Opt in per warmed repository to track Python source (including comments) and local JSON inputs. The Python checker prioritizes verified reads and distinguishes a scan limit from a detected change. See [rollout and rollback](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/docs/releases/0.1.0rc18.md).

**Since rc10:** If OpenClaw restarts after you reread a changed dependency but before a confirmed write, retrying the unfinished target can prompt again. A read is not a completed change. [Upgrade and rollback limits](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/docs/releases/0.1.0rc18.md).

**Since rc9:** If the dependency only changed a comment, the agent can reread it, call [`tmf_keep`](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/integrations/reflex/openclaw-plugin/README.md#keep-the-draft-after-a-dependency-change-rc9) with the notice ID, and submit the same draft. No justification required. The choice does not write files or silence future changes.

**Target checks since rc8:** If another agent changes line 50 of a JS/TS file you read in full, the OpenClaw plugin can now pause your edit to line 10 before it reaches disk. Reread the file and decide whether to keep your edit. A verified write advances only your existing fingerprint. [How to upgrade and what is covered](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/docs/releases/0.1.0rc18.md).

</details>

## Graph demo

From the repository root, run `python3 scripts/demo_stale_gate.py`. It creates its own temporary repository and shows stale-claim omission, source fallback and reread guidance.

<details>
<summary>Watch the earlier graph demo</summary>

![A changed source invalidates a stored claim and produces a reread request.](docs/assets/tmf-stale-gate.gif)

Paced recording of deterministic output from `de0236a57939`. The demo ends at the reread request. [Terminal recording](recordings/stale-gate.cast)

</details>

## Further reading

- [Evidence by experiment](docs/AGENT_RUNTIME_VALUE_STATUS.md) · [Earlier Guava case study](docs/case-studies/guava-m10-stale-gating.md)
- [Architecture](DESIGN.md) · [Change log](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
- [Java validation history](docs/validation/2026-09-06-test-snapshots.md) · [Python rc18 release notes](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc18/docs/releases/0.1.0rc18.md). The historical unreleased baseline recorded 46/46 qualifiers, 731/731 checks and 478/478 tests. Those counts describe an older test suite.
