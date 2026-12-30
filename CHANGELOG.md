# Changelog

## 0.1.0rc18 · 2026-12-31

Report stale or unverified direct declaration reads separately from the function's own freshness in MCP and CLI views. [Example, scope and upgrade](docs/releases/0.1.0rc18.md).

## 0.1.0rc17 · 2026-12-28

Reuse verified Python dependency reads across eligible OpenClaw callers. Keep decisions remain target-specific. [Scope and upgrade](docs/releases/0.1.0rc17.md).

## 0.1.0rc16 · 2026-12-28

Prioritize the first two ranked locations in compact MCP context. Add opt-in Python script entries and read pagination for short OpenClaw receipts. [Scope and upgrade](docs/releases/0.1.0rc16.md).

## 0.1.0rc15 · 2026-12-27

Reuse Python function lookups during indexing and optionally fail warm when required file coverage is missing. [Scope and upgrade](docs/releases/0.1.0rc15.md).

## 0.1.0rc14 · 2026-12-27

Avoid repeated parsing in the read-only MCP locator when multiple claims reference the same changed Python source. [Scope and upgrade](docs/releases/0.1.0rc14.md).

## 0.1.0rc13 · 2026-12-26

Verify automatic OpenClaw read pages and track supported lookups on directly imported Python dictionary literals. [Upgrade and rollback](docs/releases/0.1.0rc13.md).

## 0.1.0rc12 · 2026-12-25

Protect verified Python reads across restarts, report missing static import candidates and qualify indexed line ranges. [Upgrade and rollback](docs/releases/0.1.0rc12.md).

## 0.1.0rc11 · 2026-12-25

- Check complete Python reads even on a first submission and locate surviving calls on deletion-only edits. Prioritize verified sources within the scan budget. Report a partial scan separately from a changed source.
- Retire completed OpenClaw receipt slots while rejecting reused call identities. See [operational limits and rollback](docs/releases/0.1.0rc11.md).

- Stage new OpenClaw observations behind a per-repository switch. Both package builds default to prepare. The prepare-only rollback floor continues checking previous JSON and Python source evidence; it is not stock rc10. See [switching](integrations/reflex/openclaw-plugin/SWITCH.md).

- CLI text retrieval and both MCP retrieval/context services can return up to five source_notices (source_changed, source_missing_here, not_checked, no_match). They describe the retrieval window, not the entire repository. Missing here does not prove deletion elsewhere. A short context may keep only the status. No obsolete claim body is returned as a notice.
- Add a read-only [switch check](integrations/reflex/openclaw-plugin/SWITCH.md), a live route probe and an optional [Lean reference model](integrations/reflex/lean/README.md).

- Track selected Python protocols and direct local functions from verified reads and confirmed caller writes. Compare observed source lines including comments. Follow fully read relative JSON inputs of JS/TS. Coverage remains partial.
- Add `npm run check:local` in the [plugin directory](integrations/reflex/openclaw-plugin/README.md#local-readiness-check-rc11) to exercise ten pinned host contracts without claiming live activation.
- Finish pending edits before an upgrade or rollback. Earlier versions do not understand these new method bindings.

## 0.1.0rc10 · 2026-12-24

- Keep a blocked caller's older JS/TS or Python dependency fingerprints across restarts. A reread or keep decision is not a confirmed write.
- Retire restored bindings after verified writes; retain them for failures and missing receipts. See [upgrade and rollback boundaries](docs/releases/0.1.0rc10.md).

## 0.1.0rc9 · 2026-12-23

- Add an explicit `tmf_keep` choice in the OpenClaw plugin after a verified dependency reread. No explanation or artificial rewrite is required.
- Limit the choice to one attempt and confirm actual writes separately. A subsequent change can still trigger a new warning.
- Use the Git tag or source distribution for the plugin, not the engine wheel. See the [rc9 guide](docs/releases/0.1.0rc9.md).

## 0.1.0rc8 · 2026-12-23

- Check previously observed JS/TS targets before edits, writes and patches in the OpenClaw plugin. A target-only change requires a verified reread, not a forced rewrite.
- Match native OpenClaw results to the reader, tool call and projected files. Advance only the writer's existing fingerprint after a confirmed write.
- The plugin ships in the source distribution and Git tag, not the Python engine wheel. See the [rc8 guide](docs/releases/0.1.0rc8.md).

## 0.1.0rc7 · 2026-12-22

- Fix Windows imports, use a Windows byte-range lock for concurrent writers and close SQLite indexes after path reads and refreshes. Unix locking and existing Unix cache identities are unchanged.
- Update the installation diagnostic for per-target hook dispatch. The engine wheel does not register host hooks.
- See the [rc7 upgrade notes](docs/releases/0.1.0rc7.md) for the Python package and separate OpenClaw integration.

## OpenClaw Reflex preview · 2026-12-18

[Run the two-agent example](README.md#demo) · [Installation](integrations/reflex/openclaw-plugin/README.md) · [What passed and what failed](docs/validation/2026-12-18-reflex.md)

- Check covered writes against source observed by the same agent, including local TypeScript and JavaScript imports, Python method owners and selected Java dependencies.
- Inspect projected file contents across write, edit and patch. Let the agent read changed Java source. Reject an unchanged blocked draft after reread.
- Recognize the new per-target hook in the CLI installation diagnostic. Exercise stale reads and blocked mutations separately.
- Local checks passed for all 102 plugin tests and 55 reflex integration tests. These are regression checks. The live controlled evaluation found 10/10 collaboration pairs and 36/60 overall passed with TMF, compared with 0/10 and 0/60 without it.
- This source preview leaves the PyPI and MCP rc6 versions unchanged. Check the [plugin limits](integrations/reflex/openclaw-plugin/README.md#coverage-and-limits) before use.

## Earlier releases

See the [GitHub release history](https://github.com/kyle641320/true-memory-fragments/releases) for publication status. The development notes below preserve the status at the time of writing.

## 0.1.0rc4 — UNRELEASED

- Reduce unrelated stale-slice reads.
- Preserve external read-only locator state and legacy claim/interface compatibility.
- Ship the legacy OpenClaw assist module adapter.
- Gate release preflight on offline legacy locator and assist regressions.


## 0.1.0rc3 - UNRELEASED bounded Java/Spring handoff

### Added

- Conservative Java project, type, declaration, relationship, and bounded
  Spring source-analysis adapters, backed by 46 independent held-out corpora
  and 731 manifest-governed checks.
- Seven-fixture real Gradle integration and an index-free source-only smoke
  gate.
- Optional pinned `java` parser dependencies and vendored Linux wheels for
  offline verification.
- GitHub Actions release preflight covering all critical local release gates,
  isolated artifact construction and inspection, and installed-wheel smoke.

### Changed

- Corrected the Java semantic-provider boundary: TMF retains the optional
  javac adapter and provider-neutral ingestion, but build-system dependency
  resolution is permanently out of scope. Callers must supply classpaths
  explicitly; the experimental offline Maven resolver and its CLI surface
  were removed.

### Release status

- The warning-clean full suite baseline is 478 tests; the source-only gate
  exports its declared required inputs without VCS/generated state; all 46
  qualifiers, 731 checks, and seven real Gradle builds pass locally.
- `0.1.0rc3` is **UNRELEASED**. No tag, GitHub Release, or PyPI publication is
  claimed.
- Java/Spring evidence remains bounded source analysis, not compiler,
  classpath, framework-runtime, or enterprise-ready certification.

## 0.1.0rc2 - cross-repository release candidate

### Added

- Conservative Java relationship and framework windows with source-bound
  freshness, precise anchors, reverse lookups, and explicit partial coverage.
- Conservative YAML mapping/scalar config nodes and standalone SQL
  `CREATE TABLE` / `CREATE VIEW` declarations.
- Ten-repository production, mutation/restore, clean-build, and versioned
  clean-build release-policy gates.

### Changed

- Large-repository pristine clean warm now streams append-only claim writes
  instead of retaining the full claim cache. The post-remediation Guava run
  completed in 1,630 seconds with 299,900 KiB maximum RSS while retaining
  137,349 stable claim IDs.
- Package, Python API, and MCP server versions now share `0.1.0rc2`.

### Release status

- 206 tests pass, Java offline verification passes, and the ten-repository
  clean-build policy evaluates to `GO`.
- Guava passes both the 30-minute and 768-MiB performance targets, as well as
  the hard release limits.
- Three additional previously untested repositories—Apache Commons Lang,
  JUnit 5, and Java Design Patterns—pass clean/no-op, freshness, and edge
  endpoint integrity audits.
- Eventuate broker delivery, transaction commit, runtime dispatch, payload
  values, and compensation execution remain outside static proof.

## 0.1.0-writes - relationship completion step 1

### Added

- New additive edge type `body.edge_kind = "writes"` for Python functions writing module-level declaration nodes.
- Stable write edge ids via `stable_write_edge_claim_id(writer_id, declaration_id)`.
- Conservative `global`-aware write parser:
  - `global X; X = ...`, `X: T = ...`, `X += ...`, and `del X` can write same-file tracked declaration `X`;
  - assignment to `X` without `global X` is local and never linked;
  - `nonlocal` is unresolved, not linked;
  - nested def/class bodies are not attributed to the enclosing function.
- `X += ...` / `X = X + ...` with `global X` can surface both `reads` and `writes`.
- Function graph surface: `writes` and `writes_unresolved`.
- Declaration graph surface: `written_by` with `coverage = "partial"`.
- Separate `reverse_writers()` API; writers, readers, and callers remain distinct.
- Forward and reverse call/read/write references now expose precise anchors `{path, line_start, line_end, qualname}` when available.
- Held-out `_write_edge_checks` bench and self-dogfood expected-stale oracle support for `writes` endpoints.

### Backlog explicitly not done in this window

- use-type / implements / inheritance / override / construct relations.
- DI assembly, pub-sub / Kafka topics, SQL / ORM, codegen, macros, reflection, multi-language edges.


## 0.1.0-read-edges - config-usage Python MVP

### Added

- New additive edge type `body.edge_kind = "reads"` for Python functions reading module-level declaration nodes.
- Stable read edge ids via `stable_read_edge_claim_id(reader_id, declaration_id)`.
- Conservative parser for unambiguous `Name` loads only:
  - same-file top-level declarations;
  - direct `from module import NAME` when that module has a tracked declaration;
  - local parameters, assignments, and comprehension targets shadow names and prevent edges.
- Function graph surface: `reads` and `reads_unresolved`.
- Declaration graph surface: `read_by` with `coverage = "partial"`.
- Separate `reverse_readers()` API; readers are not mixed into `reverse_callers()`.
- Held-out `_read_edge_checks` bench and self-dogfood expected-stale oracle support for `reads` edge endpoints.

### Deferred explicitly

- Config file key reads.
- Environment variable reads.
- Framework getters, dependency injection, annotations, and dynamic sources.
- Non-Python extractors, YAML, and SQL.


## 0.1.0 - release-wrapup

Initial open-source preparation release for True Memory Fragments.

### Added / included

- Lazy source-bound memory store in `.tmf/` with `.tmfignore` support.
- Stable import package `tmf` and distribution package `true-memory-fragments`.
- Console entry point `tmf = tmf.cli:main`.
- Zero runtime dependencies (`dependencies = []`).
- Conservative Python node support:
  - functions;
  - classes;
  - partial module-level declarations;
  - partial JSON/TOML top-level config nodes;
  - partial literal Flask/FastAPI-style API route nodes.
- Conservative observed call edges and reverse callers.
- Thin retrieval by default, thick/full view opt-in by claim id.
- Reviewer/JSON explanations with freshness, trust, provenance, anchors, bindings, and action hints.
- Feedback recording that does not turn hunches into facts.
- Held-out validation bench and real-package self-dogfood validation.
- Release docs: README, DESIGN correctness contract, CONTRIBUTING, GitHub Actions CI stub.

### Validation milestones

- Held-out validation bench covers freshness precision/recall, invariants, source support, degrade-to-source, thin/full consistency, verification boundaries, router/embedder additivity, config nodes, API nodes, and reverse callers.
- Real-repository self-dogfood exposed and drove fixes for two over-invalidation classes before this release:
  - boundary indentation over-invalidation around class/function spans;
  - nested containment measurement for self-validation freshness sampling.
- Current completion-window target: full suite 136 tests OK; held-out validation pass; self-dogfood freshness precision 1.0 / recall 1.0; Java offline verifier PASS.

### Pending confirmation

- MIT license choice and copyright holder/year must be confirmed by Kyle.
- Distribution name `true-memory-fragments` must be confirmed by Kyle before public PyPI publication.

## 2026-06-12 — Window 1/4 completion-plan maintenance

- Fixed Python nested class qualnames to remain scope-qualified inside function bodies; self-method call resolution remains conservative and links inherited methods only when the inheritance chain resolves to exactly one candidate.
- Kept mechanical contract slots honest: observed/mechanical slot confidence is capped at `<=0.6` and documented as interface-derived, not semantic proof.
- Hardened pure-rename identity migration: only one old missing path and one current path with the exact same blob migrate; ambiguous copies or rename+edit delete old tombstones and rederive new claims. Edge claims are rebound through endpoint id remapping and updated binding paths.
- Added local metrics/stat coverage and an offline `FIELD_TEST` plan harness. The harness writes a plan only and does not start repository reconnaissance, network access, or model warming.
