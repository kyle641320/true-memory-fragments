# True Memory Fragments release notes

## Python 0.1.0rc18 · 2026-12-31

Report stale or unverified direct declaration reads separately from the function's own freshness in MCP and CLI views. [Example, scope and upgrade](docs/releases/0.1.0rc18.md).

## Python 0.1.0rc17 · 2026-12-28

Reuse verified Python dependency reads across eligible OpenClaw callers. Keep decisions remain target-specific. [Scope and upgrade](docs/releases/0.1.0rc17.md).

## Python 0.1.0rc16 · 2026-12-28

Prioritize the first two ranked locations in compact MCP context. Add opt-in Python script entries and read pagination for short OpenClaw receipts. [Scope and upgrade](docs/releases/0.1.0rc16.md).

## Python 0.1.0rc15 · 2026-12-27

Reuse Python function lookups during indexing and optionally fail warm when required file coverage is missing. [Scope and upgrade](docs/releases/0.1.0rc15.md).

## Python 0.1.0rc14 · 2026-12-27

Avoid repeated parsing in the read-only MCP locator when multiple claims reference the same changed Python source. [Scope and upgrade](docs/releases/0.1.0rc14.md).

## Python 0.1.0rc13 · 2026-12-26

Verify automatic OpenClaw read pages and track supported lookups on directly imported Python dictionary literals. [Upgrade and rollback](docs/releases/0.1.0rc13.md).

## Python 0.1.0rc12 · 2026-12-25

Protect verified Python reads across restarts, report missing static import candidates and qualify indexed line ranges. [Upgrade and rollback](docs/releases/0.1.0rc12.md).

## Python 0.1.0rc11 · 2026-12-25

[Staged rollout, Python read coverage and limits](docs/releases/0.1.0rc11.md)

## Python 0.1.0rc10 · 2026-12-24

[OpenClaw: recheck interrupted work after restart](docs/releases/0.1.0rc10.md)

## Python 0.1.0rc9 · 2026-12-23

[OpenClaw: keep a reviewed draft without a forced rewrite](docs/releases/0.1.0rc9.md)

## Python 0.1.0rc8 · 2026-12-23

[OpenClaw target checks, verified file receipts and upgrade instructions](docs/releases/0.1.0rc8.md)

## Python 0.1.0rc7 · 2026-12-22

[Windows store fixes, diagnostics and upgrade instructions](docs/releases/0.1.0rc7.md)

## OpenClaw Reflex preview · 2026-12-18

Use the [Git checkout](README.md#demo) for the multi-agent write checks. [Release changes](CHANGELOG.md) · [Test results and scope](docs/validation/2026-12-18-reflex.md) · [Earlier Python rc6 package](docs/releases/0.1.0rc6.md)

The historical handoff below records the rc3 preflight. For published tags see [GitHub Releases](https://github.com/kyle641320/true-memory-fragments/releases).

## 0.1.0rc3 — UNRELEASED

Status: **UNRELEASED**. The bounded Java/Spring source-analysis handoff is
release-ready under the gates in `RELEASE_AUDIT.md`, but rc3 has not been
tagged, uploaded to PyPI, or published as a GitHub Release.

### Added

- Conservative Java project, type, declaration, relationship, and framework
  source evidence, including bounded Spring bean/injection, endpoint,
  messaging, persistence, resilience, scheduling, security, transaction, and
  configuration-properties adapters.
- A manifest-governed aggregate qualification gate covering 46 independent
  held-out corpora and 731 checks.
- A bounded real-Gradle integration gate for seven selected fixtures and an
  index-free source-only smoke gate.
- The optional `java` extra, pinned to `tree_sitter==0.25.2` and
  `tree_sitter_java==0.23.5`, with vendored Linux wheels for offline release
  verification.
- GitHub Actions release preflight for qualifications, real Gradle builds, the
  warning-clean full Python suite, source-only smoke, isolated package builds,
  archive inspection, and installed core/offline-Java smoke tests.

### Verified preflight baseline

- Aggregate Java qualifications: 46/46 verifiers and 731/731 checks.
- Real Gradle integration: 7/7 clean builds.
- Full Python suite: 478 tests under `-Werror`.
- Source-only smoke: required source inputs exported without VCS/generated
  state, with qualifications, focused tests, and compileall passing (685 files
  in the audited local worktree; ignored caches are not part of the contract).
- Isolated rc3 sdist/wheel build, metadata and exclusion inspection, core
  install smoke, and offline `java` extra install smoke.

### Scope boundary

Java/Spring support remains conservative source analysis. Compiler/JDT/SCIP
classpath semantics, dynamic builds, broad framework runtime behavior, and
enterprise-ready certification are not claimed. Publication remains a separate
explicitly authorized operation.

## 0.1.0rc2 — PUBLISHED

Status: **GO** under policy `tmf-java-clean-build-2vcpu-4g-v1`.

## Verified gates

- Full unittest suite: 206 tests OK after the warm-memory remediation.
- Offline Java verifier: PASS.
- Ten-repository cache validation: 8 PASS, 2 Eventuate PARTIAL, 0 BLOCKED.
- Mutation/restore: ordinary repositories pass; Eventuate remains PARTIAL only for declared runtime-proof boundaries.
- Guava clean warm after streaming remediation: 3,230 files, 137,349 claims, 1,630 seconds, 299,900 KiB RSS, complete coverage, zero failures.
- Guava no-op warm: 17.23 seconds, derived=0, skipped=3,230.

## Scope boundary

Runtime broker delivery, transaction commit, dispatch, payload values, and compensation execution remain outside static TMF proof. Eventuate PARTIAL is not full-stack runtime certification.

This release candidate is published as Git tag and GitHub prerelease `v0.1.0rc2`, and on PyPI as `true-memory-fragments==0.1.0rc2`. PyPI publication used GitHub OIDC Trusted Publishing after SHA256 verification of the GitHub release artifacts.
