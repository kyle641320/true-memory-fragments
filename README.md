# True Memory Fragments (TMF)

<!-- mcp-name: io.github.kyle641320/true-memory-fragments -->
<a id="true-memory-fragments--stale-context-protection-for-ai-coding-agents"></a>
<a id="stale-context-protection-for-ai-coding-agents"></a>

**Catch stale writes before an agent edits a file or relies on a changed dependency.**

Agent A reads a price in dollars. Agent B changes the price to cents. A can now write a perfectly valid checkout function that charges 100 times too much. The two edits never touch the same file.

TMF tracks the code an agent relied on and checks whether it changed. In this example, the OpenClaw plugin can pause A’s write and show what to reread. Claude Code hooks check Python and Java files before edits. The MCP server answers code queries on demand.

**Target checks since rc8:** If another agent changes line 50 of a JS/TS file you read in full, the OpenClaw plugin can now pause your edit to line 10 before it reaches disk. Reread the file and decide whether to keep your edit. A verified write advances only your existing fingerprint. [How to upgrade and what is covered](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/releases/0.1.0rc17.md).

**[Run the demo](#demo) · [OpenClaw](integrations/reflex/openclaw-plugin/README.md) · [Claude Code](integrations/reflex/README.md#claude-code) · [MCP](docs/early-preview.md) · [60 paired tasks](docs/validation/2026-12-18-reflex.md) · [中文](README.zh-CN.md)**

```text
A  READ         price.ts exports dollars
B  CHANGED      price.ts now uses cents
A  BLOCKED      cart.ts depends on changed price.ts (need_read)
A  REREAD       current price.ts
A  BLOCKED      same draft after reread (stale_retry)
A  ALLOWED      revised cart.ts writes dollars = price / 100
```

That [scripted OpenClaw demo](integrations/reflex/openclaw-plugin/demo.cjs) retries without an explicit choice. The agent still has to work out the conversion.

**New in rc17:** When two Python callers share a changed dependency, the OpenClaw plugin can reuse a verified read for the second caller without sharing a keep decision. [Conditions and limits](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/releases/0.1.0rc17.md).

**Since rc16:** Under tight budgets, `tmf_context` prioritizes the first two ranked locations before expanding details. OpenClaw can check supported sibling calls in explicitly listed Python scripts and shorten reads for hosts that clip receipts. Both plugin options are off by default. [Usage and limits](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/releases/0.1.0rc16.md).

**Since rc15:** Python indexing shares a function lookup table per source snapshot. Use `tmf warm --repo . --require-path src/api.py` to fail if a required file is not indexed at its current version. Without that option, inspect `coverage` and `failed_files` even after exit 0.

**Since rc14:** The read-only MCP locator reuses scope hashes within a request. Checking many claims from one changed Python file no longer requires parsing it for every claim. This does not refresh the index.

**Since rc13:** The OpenClaw plugin can verify complete lines in native automatically paged reads. In warmed active repositories it also tracks supported lookups on directly imported Python dictionary literals. [Check downgrade compatibility](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/integrations/reflex/openclaw-plugin/SWITCH.md) before reverting.

**Since rc12:** Verified whole-file Python reads can protect the reader’s own writes and survive restarts in active mode. A previously read local import that disappears can trigger a missing-path notice. Changed-file search results distinguish indexed line ranges from current positions.

**Since rc11:** The [OpenClaw directory install](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/integrations/reflex/openclaw-plugin/README.md) starts in **prepare** mode. Opt in per warmed repository to track Python source (including comments) and local JSON inputs. The Python checker prioritizes verified reads and distinguishes a scan limit from a detected change. See [rollout and rollback](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/releases/0.1.0rc17.md).

**Since rc10:** If OpenClaw restarts after you reread a changed dependency but before a confirmed write, retrying the unfinished target can prompt again. A read is not a completed change. [Upgrade and rollback limits](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/releases/0.1.0rc17.md).

**Since rc9:** If the dependency only changed a comment, the agent can reread it, call [`tmf_keep`](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/integrations/reflex/openclaw-plugin/README.md#keep-the-draft-after-a-dependency-change-rc9) with the notice ID, and submit the same draft. No justification required. The choice does not write files or silence future changes.

<a id="validated-so-far"></a>
## What happened with real agents using the OpenClaw plugin?

In **10 controlled TypeScript tasks** a second agent changed a dependency the caller had used. With TMF, all **10/10** callers hit a write block and eventually passed all nine checks. Without TMF, **0/10** passed all nine.

Across **all six categories**, TMF blocked the first stale write in **40/60** pairs. **36/60** passed with TMF and **0/60** without it. TMF missed every implicit Python case and nine of ten configuration cases.

These tasks were selected because the caller's original code already failed after the change. The study used GPT-6.1-Sol with the OpenClaw plugin in a controlled runner. It did not test the Claude Code hooks or MCP server. It does not estimate everyday success rates, false alarms, or performance on a live gateway. [Results, inclusion rules and failures →](docs/validation/2026-12-18-reflex.md)

## Demo

Use Git, Node.js 24 with npm, and Python 3.10+ (tested with 3.12). From a new directory, run

```sh
git clone https://github.com/kyle641320/true-memory-fragments.git
cd true-memory-fragments/integrations/reflex/openclaw-plugin
npm ci --ignore-scripts
node demo.cjs
```

The demo feeds two scripted sessions through the actual plugin callbacks in a temporary Git repository. It checks that both blocked writes leave the caller file absent, then verifies the revised file on disk. After dependency installation it runs offline, without a model, API key or gateway.

<a id="install"></a>
## Choose an integration

| Goal | Start here | What runs |
| --- | --- | --- |
| Pause a coding agent before a covered stale write | [OpenClaw plugin](integrations/reflex/openclaw-plugin/README.md) | Source checkout, linked plugin, explicit repository and tool hooks |
| Configure Python and Java checks for Claude Code | [Reflex hooks](integrations/reflex/README.md) · [Registration check](docs/reflex-doctor.md) | PreToolUse checks with separate setup and coverage |
| Query code relationships over MCP | [PyPI rc17 and MCP guide](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/early-preview.md) | Opt-in retrieval of source-bound claims |
| See a stale claim drop out of the graph | [Offline graph demo](#graph-demo) | Python only, no model |

Install or upgrade the Python engine (Python 3.10+):

```sh
python -m pip install --upgrade 'true-memory-fragments==0.1.0rc17'
```

For Java parsing, use `true-memory-fragments[java]==0.1.0rc17` instead. **The wheel does not enable write interception.** Use the [OpenClaw setup guide](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/integrations/reflex/openclaw-plugin/README.md) or register the Claude Code hooks separately. MCP alone provides queries, not write protection.

<a id="flow"></a>
## How it works

1. **Remember a read.** The plugin checks the returned source against the file and records a fingerprint for that session. Another agent's read cannot refresh it.
2. **Check the draft.** On supported writes, TMF follows tracked dependencies from the proposed file contents. A changed dependency can stop a write even when the file being edited has never changed.
3. **Require a new look.** The tool response identifies the changed source. A verified reread can satisfy the read requirement. Resubmitting the same blocked file contents through another edit tool can still be refused.

The agents need to see the change in the checkout TMF inspects. A change confined to another branch is invisible there until it arrives. Unobserved inputs, dynamic calls, configuration and tools that bypass the hooks can slip through. **An allowed edit still needs tests.** [Coverage and limits](integrations/reflex/openclaw-plugin/README.md#coverage-and-limits)

## Graph demo

From the repository root, run `python3 scripts/demo_stale_gate.py`. It creates its own temporary repository and shows stale-claim omission, source fallback and reread guidance.

<details>
<summary>Watch the earlier graph demo</summary>

![A changed source invalidates a stored claim and produces a reread request.](docs/assets/tmf-stale-gate.gif)

Paced recording of deterministic output from `de0236a57939`. The demo ends at the reread request. [Terminal recording](recordings/stale-gate.cast)

</details>

## Tried it on your project?

[Share a short example in Discussions](https://github.com/kyle641320/true-memory-fragments/discussions). What did the first agent read, what changed, and did the final edit pass your tests? Missed changes and unnecessary blocks are especially useful. Please keep private code, transcripts and credentials out of public posts.

## Further reading

- [Evidence by experiment](docs/AGENT_RUNTIME_VALUE_STATUS.md) · [Earlier Guava case study](docs/case-studies/guava-m10-stale-gating.md)
- [Architecture](DESIGN.md) · [Change log](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
- [Java validation history](docs/validation/2026-09-06-test-snapshots.md) · [Python rc17 release notes](https://github.com/kyle641320/true-memory-fragments/blob/v0.1.0rc17/docs/releases/0.1.0rc17.md). The historical unreleased baseline recorded 46/46 qualifiers, 731/731 checks and 478/478 tests. Those counts describe an older test suite.
