from __future__ import annotations

import os
import re
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .derive import derive_claims_for_path, derive_file_claim
from .embeddings import rank_by_embedding
from .freshness import check_freshness
from .git import GitRepo
from .router import route_claim_ids
from .schema import Claim
from .store import Store


def _is_unverified_foreign(claim: Claim) -> bool:
    return (claim.body or {}).get("source_provenance", {}).get("trust") == "unverified_foreign"
from .metrics import log_event
from .warm import COMPLETE_NOTE, PARTIAL_NOTE, load_complete_reverse_index
from .relations import RequestFreshnessCache
from .index import EDGE_ENDPOINT_FIELDS, SEMANTIC_CANDIDATE_HARD_LIMIT


@dataclass
class RetrievedClaim:
    claim: Claim
    fresh: bool
    reason: str


@dataclass
class RetrieveResult:
    query: str
    claims: list[RetrievedClaim]
    source_fallback: dict[str, str]
    gaps: list[str] | None = None
    source_notices: list[dict[str, str]] = field(default_factory=list)


def source_fields(result: RetrieveResult) -> dict[str, Any]:
    """Additive surface: no duplicate payload on the ordinary fresh path."""
    notices = getattr(result, 'source_notices', None)
    if not notices:
        return {}
    fields = {"source_notices": notices}
    if result.claims and any(n.get("status") == "source_changed" for n in notices):
        fields["position_hint"] = ("Line ranges are from index time. In changed files, "
                                   "locate the symbol by name before relying on a range.")
    return fields


def pack_context_claims(payload: dict[str, Any], budget: int, *,
                        compact_relations: bool = False) -> dict[str, Any]:
    """Reserve ranked locators before expanding details, without changing source notices."""
    import json

    def size(value: Any) -> int:
        return len(json.dumps(value, ensure_ascii=False, sort_keys=True))

    if size(payload) <= budget:
        return payload
    claims = payload["claims"]
    packed: list[dict[str, Any]] = []
    relations: list[dict[str, Any]] = []
    out = {**payload, "truncated": True, "claims": packed, "relations": relations}
    remaining = budget - size(out)

    def add(row: dict[str, Any], *, prefer_full: bool) -> bool:
        nonlocal remaining
        stub = {"stub": True, "claim_id": row.get("id"), "scope": row.get("scope"),
                "qualname": row.get("qualname"), "anchor": (row.get("anchors") or [None])[0],
                "expand": "tmf_explain"}
        if row.get("direct_reads_status") in {"stale", "unverified"}:
            stub["direct_reads_status"] = row["direct_reads_status"]
        separator = 2 if packed else 0  # JSON list separator: ", "
        full_cost, stub_cost = size(row) + separator, size(stub) + separator
        if min(full_cost, stub_cost) > remaining:
            return False
        if full_cost <= stub_cost or (prefer_full and full_cost <= remaining):
            packed.append(row)
            remaining -= full_cost
        else:
            packed.append(stub)
            remaining -= stub_cost
        return True

    # A contract and its function can be separate high-ranking hits. The
    # default server also retains compact graph evidence before lower ranks.
    priority = 2
    for row in claims[:priority]:
        if not add(row, prefer_full=False):
            break
    if compact_relations:
        for relation in payload["relations"]:
            keys = ("for", "kind", "edge_id", "endpoints", "endpoint_hints", "coverage", "unresolved")
            compact = {k: relation[k] for k in keys if k in relation}
            cost = size(compact) + (2 if relations else 0)
            if cost > remaining:
                break
            relations.append(compact)
            remaining -= cost
    for i, entry in enumerate(packed):
        row = claims[i]
        if entry is not row:
            extra = size(row) - size(entry)
            if extra <= remaining:
                packed[i] = row
                remaining -= extra
    if len(packed) == priority:
        for row in claims[priority:]:
            if not add(row, prefer_full=True):
                break
    # Use only spare characters after reserving ranked locators and relations.
    # A single flagged read is enough to locate the next source check.
    for i, entry in enumerate(packed):
        if not entry.get("stub") or "direct_reads_status" not in entry:
            continue
        row = claims[i]
        reads = row.get("reads", [])
        if not reads or (reads[0].get("target_status") == "fresh" and not reads[0].get("edge_status")):
            continue
        preview = {**entry, "action_hint": row.get("action_hint"), "reads": reads[:1],
                   "reads_count": row.get("reads_count", len(reads))}
        extra = size(preview) - size(entry)
        if extra <= remaining:
            packed[i] = preview
            remaining -= extra
    return compact_context(out, budget)


def compact_context(payload: dict[str, Any], budget: int) -> dict[str, Any]:
    """Keep a reason even if paths and the original question do not fit."""
    import json
    def fits(x):
        return len(json.dumps(x, ensure_ascii=False, sort_keys=True)) <= budget

    if fits(payload):
        return payload
    out = {"view": "thin_context", "coverage": "partial", "truncated": True,
           "claims": [], "relations": []}
    notices = payload.get("source_notices", [])
    if notices:
        first = notices[0]
        out["source_notices"] = [first]
        if not fits(out):
            out["source_notices"] = [{"status": first["status"]}]
    for key in ("max_chars", "question"):
        if key in payload and fits({**out, key: payload[key]}):
            out[key] = payload[key]
    return out


def _notice_for_binding(binding, reasons: list[str]) -> dict[str, str] | None:
    # Reuse freshness diagnostics, not a second parse or a guess from HEAD.
    # A file-level notice is not an assertion about every function in it.
    path = binding.path
    relevant = [x for x in reasons if x.startswith(path + ":")]
    if not relevant:
        return None
    if (not path or len(path) > 240 or Path(path).is_absolute() or
            ".." in Path(path).parts or "\\" in path or any(ord(c) < 32 for c in path)):
        return {"status": "not_checked"}
    if path + ": missing" in relevant:
        status = "source_missing_here"
    elif any(x.endswith((" mismatch", " missing")) for x in relevant):
        status = "source_changed"
    else:
        status = "not_checked"
    result = {"status": status, "path": path}
    name = binding.qualname
    if (binding.fn_hash and name and len(name) <= 160 and
            all(part.isidentifier() for part in name.split("."))):
        result["qualname"] = name
    return result


def _fresh_item(repo: GitRepo, claim: Claim) -> RetrievedClaim:
    freshness = check_freshness(repo, claim)
    return RetrievedClaim(claim=claim, fresh=freshness.fresh, reason="fresh" if freshness.fresh else "; ".join(freshness.stale_bindings))


def _put_claims(store: Store, claims: list[Claim]) -> None:
    for claim in claims:
        store.put_claim(claim)


def _replace_path_claims(store: Store, relpath: str, claims: list[Claim]) -> None:
    _put_claims(store, claims)
    store.reconcile_path_claims(relpath, [c for c in claims if c.body.get("edge_kind") not in {"calls", "reads", "writes", "inherits", "overrides", "uses_type", "reads_env", "reads_config_key", "injects", "publishes_to", "subscribes_to"}])
    store.reconcile_edge_claims_for_caller_path(relpath, [c for c in claims if c.body.get("edge_kind") in {"calls", "reads", "writes", "inherits", "overrides", "uses_type", "reads_env", "reads_config_key", "injects", "publishes_to", "subscribes_to"}])


def refresh_path(repo_root: str | Path, path: str, *, use_model: bool = False) -> RetrieveResult:
    """Explicitly re-derive one path and update its authoritative claim cache."""
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    rel = repo.relpath(path)
    import time

    start = time.perf_counter()
    with store.write_lock(), closing(store.index):
        claims = derive_claims_for_path(repo, rel, use_model=use_model)
        _replace_path_claims(store, rel, claims)
    log_event(
        repo.root,
        "rederive",
        node_id=rel,
        duration_ms=round((time.perf_counter() - start) * 1000, 3),
        used_model=bool(use_model),
    )
    return retrieve_path(repo.root, rel)


def retrieve_path(repo_root: str | Path, path: str, *, use_model: bool = False) -> RetrieveResult:
    """Read current path evidence without mutating or re-deriving the store.

    ``use_model`` remains accepted for API compatibility, but derivation is only
    performed by the explicit ``refresh_path`` maintenance operation.
    """
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    rel = repo.relpath(path)
    with closing(store.index):
        claims = store.claims_for_path(rel)

    freshness = {claim.id: check_freshness(repo, claim) for claim in claims}
    stale_items = [
        claim for claim in claims
        if not freshness[claim.id].fresh or _is_unverified_foreign(claim)
    ]
    if not claims:
        log_event(repo.root, "miss", node_id=rel)
    elif stale_items:
        for claim in stale_items:
            fr = freshness[claim.id]
            log_event(repo.root, "stale_detected", node_id=claim.id, stale_bindings=fr.stale_bindings)
    else:
        log_event(repo.root, "cache_hit", node_id=rel, cache_bytes_estimate=sum(len(c.to_dict().get("claim", "")) for c in claims))

    stale_ids = {claim.id for claim in stale_items}
    retrieved = [
        RetrievedClaim(claim=claim, fresh=True, reason="fresh")
        for claim in claims if claim.id not in stale_ids
    ]
    source = repo.read_file(rel)
    log_event(repo.root, "degrade_to_source", node_id=rel, read_bytes=len(source.encode("utf-8")))
    gaps: list[str] = []
    if not claims:
        gaps.append("path_claims_missing_refresh_required")
    if stale_items:
        gaps.append("stale_path_claims_omitted_refresh_required")
    return RetrieveResult(query=rel, claims=retrieved, source_fallback={rel: source}, gaps=gaps)


def retrieve_text(repo_root: str | Path, query: str, limit: int = 5, *, use_model: bool = False, store: Store | None = None, read_only: bool = False) -> RetrieveResult:
    repo = GitRepo(repo_root)
    store = store if store is not None else Store(repo.root)
    raw_terms = {t.lower() for t in re.findall(r"[A-Za-z_][A-Za-z0-9_]{2,}", query)}
    # Cheap language-neutral morphology helps natural-language questions meet
    # code identifiers (booking -> book, consumed -> consume) without a model,
    # repository vocabulary, or benchmark-specific aliases.
    terms = set(raw_terms)
    for term in raw_terms:
        for suffix in ("ations", "ation", "ments", "ment", "ing", "ers", "er", "ed", "s"):
            if term.endswith(suffix) and len(term) - len(suffix) >= 4:
                stem = term[:-len(suffix)]
                terms.add(stem)
                if suffix in {"ing", "ed"} and stem.endswith(stem[-1:] * 2):
                    terms.add(stem[:-1])

    declaration_intent = bool(terms & {"declare", "declares", "declared", "source", "where", "which"})
    repository_intent = bool(terms & {"repository", "repositories", "persists", "persistence"})

    def lexical_score(claim: Claim) -> int:
        body = claim.body
        path = claim.bindings[0].path if claim.bindings else ""
        basename = Path(path).stem.lower()
        qualname = str(body.get("qualname", "")).lower()
        name = str(body.get("name", "")).lower()
        hay = " ".join([claim.claim, str(body.get("keywords", [])), path, qualname, name]).lower()
        score = sum(10 for term in terms if term in hay)
        # Prefer the governing declaration over incidental route/edge mentions.
        # These are deterministic source-shape signals, not inferred semantics.
        score += sum(35 for term in terms if term in {basename, name, qualname.rsplit(".", 1)[-1]})
        if declaration_intent and body.get("node_kind") in {"class", "interface", "method", "field", "constructor"}:
            score += 12
        if repository_intent and (basename.endswith("repository") or name.endswith("repository")):
            score += 30
        if claim.scope == "api" and not (terms & {"http", "endpoint", "route", "api"}):
            score -= 8
        return score

    candidate_ids = store.index.lexical_ids(terms)
    candidates = (
        [claim for claim_id in candidate_ids if (claim := store.get_claim(claim_id)) is not None]
        if candidate_ids is not None else []
    )
    scored: list[tuple[int, Claim]] = []
    for claim in candidates:
        score = lexical_score(claim)
        if score:
            scored.append((score, claim))
    scored.sort(key=lambda item: (-item[0], _claim_path(item[1]), item[1].id))

    claims: list[Claim] = []
    gaps: list[str] = []
    source: dict[str, str] = {}
    seen_ids: set[str] = set()
    # Score a wider pool, then interleave paths.  A source file commonly emits a
    # file, class, method and contract claim with the same vocabulary; allowing
    # that one path to consume the retrieval window hides equally relevant
    # workflow/impact anchors elsewhere in the repository.
    notices: list[dict[str, str]] = []

    def report(notice):
        if notice not in notices:
            notices.append(notice)

    def current(claim):
        # The final delivery check matters too: files can change after ranking.
        if _is_unverified_foreign(claim):
            gaps.append("unverified_foreign_claim_omitted_refresh_required")
            report({"status": "not_checked"})
            return False
        try:
            verdict = check_freshness(repo, claim)
        except (OSError, UnicodeError, SyntaxError):
            gaps.append("source_check_unavailable")
            report({"status": "not_checked"})
            return False
        if verdict.fresh:
            return True
        gaps.append("stale_lexical_claim_omitted_refresh_required")
        found = False
        for binding in claim.bindings:
            notice = _notice_for_binding(binding, verdict.stale_bindings)
            if notice:
                report(notice)
                found = True
        if not found:
            report({"status": "not_checked"})
        return False

    def fallback(path):
        try:
            if path not in source and (repo.root / path).is_file():
                source[path] = repo.read_file(path)
        except (OSError, UnicodeError):
            report({"status": "not_checked"})

    ranked = _diversify_paths(scored, limit)
    for claim in ranked:
        if not current(claim):
            if claim.bindings and not _is_unverified_foreign(claim):
                fallback(claim.bindings[0].path)
            continue
        if claim.id not in seen_ids:
            seen_ids.add(claim.id)
            claims.append(claim)
        if len(claims) >= limit:
            break

    # Keep explicitly configured semantic routing additive. With neither
    # configured, an indexed lexical miss stays bounded instead of scanning the
    # authoritative store for semantic candidates.
    router_configured = not read_only and bool(os.environ.get("TMF_ROUTER_COMMAND"))
    embedding_configured = not read_only and bool(os.environ.get("TMF_EMBED_COMMAND"))
    semantic_configured = router_configured or embedding_configured
    semantic_candidates: list[Claim] = []
    if len(claims) < limit and (not terms or semantic_configured):
        candidate_window = store.index.candidate_ids(SEMANTIC_CANDIDATE_HARD_LIMIT)
        if candidate_window is None:
            gaps.append("semantic_candidate_index_missing_no_full_store_fallback")
        else:
            semantic_ids, semantic_truncated = candidate_window
            freshness_cache = RequestFreshnessCache(repo)
            semantic_candidates = [
                claim for claim_id in semantic_ids
                if (claim := store.get_claim(claim_id)) is not None
                and claim.id not in seen_ids
                and not _is_unverified_foreign(claim)
                and freshness_cache.check(claim).fresh
            ]
            if semantic_truncated:
                gaps.append("semantic_candidate_window_truncated")
    if len(claims) < limit and router_configured:
        _add_router_seeds(query, semantic_candidates, claims, seen_ids, limit)
    if len(claims) < limit and embedding_configured:
        _add_embedding_seed_expansion(repo, store, query, semantic_candidates, claims, seen_ids, limit)

    retrieved = [RetrievedClaim(c, True, "fresh") for c in claims if current(c)]
    for item in retrieved:
        for binding in item.claim.bindings:
            fallback(binding.path)
    if candidate_ids is None:
        report({"status": "not_checked"})
    elif not retrieved and not notices:
        report({"status": "no_match"})
    # A missing file or named anchor is more useful than a generic file gap.
    notices.sort(key=lambda n: ("qualname" not in n, "path" not in n))
    return RetrieveResult(
        query=query,
        source_notices=notices[:5],
        claims=retrieved,
        source_fallback=source,
        gaps=(
            ["inverted_index_missing_no_full_store_fallback"]
            if candidate_ids is None else list(dict.fromkeys(gaps))
        ),
    )


def _claim_path(claim: Claim) -> str:
    return claim.bindings[0].path if claim.bindings else ""


def _diversify_paths(scored: list[tuple[int, Claim]], limit: int) -> list[Claim]:
    """Deterministic, language-neutral path round-robin over a bounded pool."""
    pool = scored[:max(limit * 6, limit)]
    by_path: dict[str, list[Claim]] = {}
    order: list[str] = []
    for _, claim in pool:
        path = _claim_path(claim) or f"@{claim.id}"
        if path not in by_path:
            by_path[path] = []
            order.append(path)
        by_path[path].append(claim)
    out: list[Claim] = []
    depth = 0
    while len(out) < limit:
        added = False
        for path in order:
            bucket = by_path[path]
            if depth < len(bucket):
                out.append(bucket[depth])
                added = True
                if len(out) >= limit:
                    break
        if not added:
            break
        depth += 1
    return out


def _claim_embedding_text(claim: Claim) -> str:
    return " ".join([
        claim.claim,
        str(claim.body.get("summary", "")),
        str(claim.body.get("keywords", [])),
        str(claim.body.get("qualname", "")),
    ])


def _add_router_seeds(query: str, candidates: list[Claim], claims: list[Claim], seen_ids: set[str], limit: int) -> None:
    by_id = {claim.id: claim for claim in candidates}
    for claim_id in route_claim_ids(query, candidates, limit - len(claims)):
        claim = by_id.get(claim_id)
        if claim is None or claim.id in seen_ids:
            continue
        seen_ids.add(claim.id)
        claims.append(claim)
        if len(claims) >= limit:
            return


def _add_embedding_seed_expansion(repo: GitRepo, store: Store, query: str, candidates: list[Claim], claims: list[Claim], seen_ids: set[str], limit: int) -> None:
    ranked = rank_by_embedding(query, [_claim_embedding_text(claim) for claim in candidates], max(limit * 2, limit))
    for item in ranked:
        seed = candidates[item.index]
        if seed.id not in seen_ids:
            seen_ids.add(seed.id)
            claims.append(seed)
            if len(claims) >= limit:
                return
        for neighbor in _fresh_edge_neighbors(repo, store, seed):
            if neighbor.id in seen_ids:
                continue
            seen_ids.add(neighbor.id)
            claims.append(neighbor)
            if len(claims) >= limit:
                return


def _fresh_edge_neighbors(repo: GitRepo, store: Store, claim: Claim) -> list[Claim]:
    out: list[Claim] = []
    relation_kinds = {"calls", "inherits", "overrides", "publishes_to", "subscribes_to"}
    edge_ids = store.index.edge_ids(claim.id, relation_kinds, 64)
    if edge_ids is None:
        return out
    freshness_cache = RequestFreshnessCache(repo)
    for edge_id in edge_ids:
        edge = store.get_claim(edge_id)
        if edge is None or edge.body.get("edge_kind") not in relation_kinds or not freshness_cache.check(edge).fresh:
            continue
        neighbor_id = None
        if edge.body.get("edge_kind") == "calls":
            if edge.body.get("caller_id") == claim.id:
                neighbor_id = edge.body.get("callee_id")
            elif edge.body.get("callee_id") == claim.id:
                neighbor_id = edge.body.get("caller_id")
        elif edge.body.get("edge_kind") == "inherits":
            if edge.body.get("child_id") == claim.id:
                neighbor_id = edge.body.get("parent_id")
            elif edge.body.get("parent_id") == claim.id:
                neighbor_id = edge.body.get("child_id")
        elif edge.body.get("edge_kind") in {"publishes_to", "subscribes_to"}:
            # Event/topic edges are directed source -> topic.  Returning both
            # endpoints lets a bounded result bridge publisher/topic/consumer.
            source_id = edge.body.get("publisher_id") or edge.body.get("subscriber_id") or edge.body.get("source_id") or edge.body.get("caller_id")
            topic_id = edge.body.get("topic_id")
            if source_id == claim.id:
                neighbor_id = topic_id
            elif topic_id == claim.id:
                neighbor_id = source_id
        if isinstance(neighbor_id, str):
            neighbor = store.get_claim(neighbor_id)
            if neighbor is not None and freshness_cache.check(neighbor).fresh:
                out.append(neighbor)
    return out


def reverse_callers(repo_root: str | Path, node_id: str, *, store: Store | None = None, read_only: bool = False) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = store if store is not None else Store(repo.root)
    index = None if read_only else load_complete_reverse_index(repo.root)
    if index is not None:
        indexed_callers = index.get("by_callee", {}).get(node_id, [])
        fresh_callers: list[dict[str, str | None]] = []
        for item in indexed_callers:
            if not isinstance(item, dict):
                continue
            edge_id = item.get("edge_id")
            claim = store.get_claim(edge_id) if isinstance(edge_id, str) else None
            if claim is None or not check_freshness(repo, claim).fresh:
                return _reverse_callers_lazy(repo, store, node_id)
            fresh_callers.append({k: item.get(k) for k in ["caller_id", "caller_path", "callee_qualname", "resolution", "evidence", "anchor"]})
        return {"node_id": node_id, "callers": fresh_callers, "stale_skipped": 0, "coverage": "complete", "note": COMPLETE_NOTE}
    return _reverse_callers_lazy(repo, store, node_id)


def _reverse_callers_lazy(repo: GitRepo, store: Store, node_id: str) -> dict[str, Any]:
    callers: list[dict[str, str | None]] = []
    stale_skipped = 0
    note = PARTIAL_NOTE

    freshness_cache = RequestFreshnessCache(repo)

    def collect(claim: Claim) -> bool:
        freshness = freshness_cache.check(claim)
        if not freshness.fresh:
            return False
        callers.append({
            "caller_id": claim.body.get("caller_id"),
            "caller_path": claim.body.get("caller_path"),
            "callee_qualname": claim.body.get("callee_qualname"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
            "anchor": claim.body.get("caller_anchor"),
        })
        return True

    edge_ids = store.index.edge_ids(node_id, {"calls"}, 128)
    if edge_ids is None:
        return {"node_id": node_id, "callers": [], "stale_skipped": 0, "coverage": "partial", "note": note, "gaps": ["endpoint_edge_index_missing"]}
    for edge_id in edge_ids:
        claim = store.get_claim(edge_id)
        if claim is None:
            stale_skipped += 1
            continue
        if claim.body.get("edge_kind") != "calls" or claim.body.get("callee_id") != node_id:
            continue
        if collect(claim):
            continue
        stale_skipped += 1

    return {"node_id": node_id, "callers": callers, "stale_skipped": stale_skipped, "coverage": "partial", "note": note}


def reverse_readers(repo_root: str | Path, declaration_id: str, *, store: Store | None = None, read_only: bool = False) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = store if store is not None else Store(repo.root)
    readers: list[dict[str, str | None]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        readers.append({
            "reader_id": claim.body.get("reader_id"),
            "reader_path": claim.body.get("reader_path"),
            "declaration_qualname": claim.body.get("declaration_qualname"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
            "anchor": claim.body.get("reader_anchor"),
        })
        return True

    edge_ids = store.index.edge_ids(declaration_id, {"reads"}, 128)
    if edge_ids is None:
        return {"node_id": declaration_id, "readers": [], "stale_skipped": 0, "coverage": "partial", "note": "Endpoint edge index missing; no full-store fallback.", "gaps": ["endpoint_edge_index_missing"]}
    for edge_id in edge_ids:
        claim = store.get_claim(edge_id)
        if claim is None:
            stale_skipped += 1
            continue
        if claim.body.get("edge_kind") != "reads" or claim.body.get("declaration_id") != declaration_id:
            continue
        if not collect(claim):
            stale_skipped += 1
    return {"node_id": declaration_id, "readers": readers, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known readers from already-derived files only; not a complete blast radius."}


def reverse_writers(repo_root: str | Path, declaration_id: str, *, store: Store | None = None, read_only: bool = False) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = store if store is not None else Store(repo.root)
    writers: list[dict[str, Any]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        writers.append({
            "writer_id": claim.body.get("writer_id"),
            "writer_path": claim.body.get("writer_path"),
            "declaration_qualname": claim.body.get("declaration_qualname"),
            "anchor": claim.body.get("writer_anchor"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
        })
        return True

    edge_ids = store.index.edge_ids(declaration_id, {"writes"}, 128)
    if edge_ids is None:
        return {"node_id": declaration_id, "writers": [], "stale_skipped": 0, "coverage": "partial", "note": "Endpoint edge index missing; no full-store fallback.", "gaps": ["endpoint_edge_index_missing"]}
    for edge_id in edge_ids:
        claim = store.get_claim(edge_id)
        if claim is None:
            stale_skipped += 1
            continue
        if claim.body.get("edge_kind") != "writes" or claim.body.get("declaration_id") != declaration_id:
            continue
        if not collect(claim):
            stale_skipped += 1
    return {"node_id": declaration_id, "writers": writers, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known writers from already-derived files only; not a complete blast radius."}


def reverse_subtypes(repo_root: str | Path, node_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    subtypes: list[dict[str, Any]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        subtypes.append({
            "child_id": claim.body.get("child_id"),
            "child_path": claim.body.get("child_path"),
            "parent_qualname": claim.body.get("parent_qualname"),
            "relation": claim.body.get("relation"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
            "anchor": claim.body.get("child_anchor"),
        })
        return True

    edge_ids = store.index.edge_ids(node_id, {"inherits"}, 128)
    if edge_ids is None:
        return {"node_id": node_id, "subtypes": [], "stale_skipped": 0, "coverage": "partial", "note": "Endpoint edge index missing; no full-store fallback.", "gaps": ["endpoint_edge_index_missing"]}
    for edge_id in edge_ids:
        claim = store.get_claim(edge_id)
        if claim is None:
            stale_skipped += 1
            continue
        if claim.body.get("edge_kind") != "inherits" or claim.body.get("parent_id") != node_id or claim.body.get("relation") != "extends":
            continue
        if not collect(claim):
            stale_skipped += 1
    return {"node_id": node_id, "subtypes": subtypes, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known subtypes from already-derived files only; Java inheritance reverse coverage is partial."}


def reverse_implementors(repo_root: str | Path, node_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    implementors: list[dict[str, Any]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        implementors.append({
            "child_id": claim.body.get("child_id"),
            "child_path": claim.body.get("child_path"),
            "parent_qualname": claim.body.get("parent_qualname"),
            "relation": claim.body.get("relation"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
            "anchor": claim.body.get("child_anchor"),
        })
        return True

    edge_ids = store.index.edge_ids(node_id, {"inherits"}, 128)
    if edge_ids is None:
        return {"node_id": node_id, "implementors": [], "stale_skipped": 0, "coverage": "partial", "note": "Endpoint edge index missing; no full-store fallback.", "gaps": ["endpoint_edge_index_missing"]}
    for edge_id in edge_ids:
        claim = store.get_claim(edge_id)
        if claim is None:
            stale_skipped += 1
            continue
        if claim.body.get("edge_kind") != "inherits" or claim.body.get("parent_id") != node_id or claim.body.get("relation") != "implements":
            continue
        if not collect(claim):
            stale_skipped += 1
    return {"node_id": node_id, "implementors": implementors, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known implementors from already-derived files only; Java inheritance reverse coverage is partial."}



def reverse_overridden_by(repo_root: str | Path, node_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    overridden_by: list[dict[str, Any]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        overridden_by.append({
            "method_id": claim.body.get("method_id"),
            "method_path": claim.body.get("method_path"),
            "overridden_qualname": claim.body.get("overridden_qualname"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
            "anchor": claim.body.get("method_anchor"),
        })
        return True

    for claim in list(store.iter_claims()):
        if claim.body.get("edge_kind") != "overrides" or claim.body.get("overridden_id") != node_id:
            continue
        if collect(claim):
            continue
        method_path = claim.body.get("method_path")
        if isinstance(method_path, str) and Path(repo.root / method_path).exists():
            current_claims = derive_claims_for_path(repo, method_path)
            _replace_path_claims(store, method_path, current_claims)
            refreshed = store.get_claim(claim.id)
            if refreshed is not None and collect(refreshed):
                continue
        stale_skipped += 1
    return {"node_id": node_id, "overridden_by": overridden_by, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known override candidates from already-derived files only; Java override coverage is partial."}


def reverse_used_by_types(repo_root: str | Path, type_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    users: list[dict[str, Any]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        users.append({
            "user_id": claim.body.get("user_id"),
            "user_path": claim.body.get("user_path"),
            "type_qualname": claim.body.get("type_qualname"),
            "use_kind": claim.body.get("use_kind"),
            "anchor": claim.body.get("user_anchor"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
        })
        return True

    for claim in list(store.iter_claims()):
        if claim.body.get("edge_kind") != "uses_type" or claim.body.get("type_id") != type_id:
            continue
        if collect(claim):
            continue
        user_path = claim.body.get("user_path")
        if isinstance(user_path, str) and Path(repo.root / user_path).exists():
            current_claims = derive_claims_for_path(repo, user_path)
            _replace_path_claims(store, user_path, current_claims)
            refreshed = store.get_claim(claim.id)
            if refreshed is not None and collect(refreshed):
                continue
        stale_skipped += 1
    return {"node_id": type_id, "used_by_types": users, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known Java type users from already-derived files only; not a complete blast radius."}


def reverse_env_readers(repo_root: str | Path, env_name: str) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    try:
        from .ids import stable_env_claim_id
        env_id = stable_env_claim_id(env_name) if not env_name.startswith("claim_env_") else env_name
    except Exception:
        env_id = env_name
    readers: list[dict[str, Any]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        readers.append({
            "reader_id": claim.body.get("reader_id"),
            "reader_path": claim.body.get("reader_path"),
            "env_name": claim.body.get("env_name"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
            "anchor": claim.body.get("reader_anchor"),
        })
        return True

    for claim in list(store.iter_claims()):
        if claim.body.get("edge_kind") != "reads_env" or claim.body.get("env_id") != env_id:
            continue
        if collect(claim):
            continue
        reader_path = claim.body.get("reader_path")
        if isinstance(reader_path, str) and Path(repo.root / reader_path).exists():
            current_claims = derive_claims_for_path(repo, reader_path)
            _replace_path_claims(store, reader_path, current_claims)
            refreshed = store.get_claim(claim.id)
            if refreshed is not None and collect(refreshed):
                continue
        stale_skipped += 1
    return {"node_id": env_id, "env_name": env_name if not env_name.startswith("claim_env_") else None, "readers": readers, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known env readers from already-derived files only; not a complete blast radius."}


def reverse_config_key_readers(repo_root: str | Path, config_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root)
    store = Store(repo.root)
    readers: list[dict[str, Any]] = []
    stale_skipped = 0

    def collect(claim: Claim) -> bool:
        freshness = check_freshness(repo, claim)
        if not freshness.fresh:
            return False
        readers.append({
            "reader_id": claim.body.get("reader_id"),
            "reader_path": claim.body.get("reader_path"),
            "config_key": claim.body.get("config_key"),
            "config_path": claim.body.get("config_path"),
            "resolution": claim.body.get("resolution"),
            "evidence": claim.evidence,
            "anchor": claim.body.get("reader_anchor"),
        })
        return True

    for claim in list(store.iter_claims()):
        if claim.body.get("edge_kind") != "reads_config_key" or claim.body.get("config_id") != config_id:
            continue
        if collect(claim):
            continue
        reader_path = claim.body.get("reader_path")
        if isinstance(reader_path, str) and Path(repo.root / reader_path).exists():
            current_claims = derive_claims_for_path(repo, reader_path)
            _replace_path_claims(store, reader_path, current_claims)
            refreshed = store.get_claim(claim.id)
            if refreshed is not None and collect(refreshed):
                continue
        stale_skipped += 1
    return {"node_id": config_id, "readers": readers, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known config-key readers from already-derived files only; not a complete blast radius."}


def reverse_injected_by(repo_root: str | Path, bean_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root); store = Store(repo.root)
    out: list[dict[str, Any]] = []; stale_skipped = 0
    def collect(claim: Claim) -> bool:
        if not check_freshness(repo, claim).fresh:
            return False
        out.append({"source_id": claim.body.get("injector_id"), "source_path": claim.body.get("injector_path"), "bean_qualname": claim.body.get("bean_qualname"), "inject_kind": claim.body.get("inject_kind"), "resolution": claim.body.get("resolution"), "evidence": claim.evidence, "confidence": claim.confidence, "tier": claim.body.get("tier")})
        return True
    for claim in list(store.iter_claims()):
        if claim.body.get("edge_kind") != "injects" or claim.body.get("bean_id") != bean_id:
            continue
        if collect(claim):
            continue
        stale_skipped += 1
    return {"node_id": bean_id, "injected_by": out, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known Spring DI attributed edges from already-derived files only."}


def reverse_topic_publishers(repo_root: str | Path, topic_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root); store = Store(repo.root)
    out: list[dict[str, Any]] = []; stale_skipped = 0
    def collect(claim: Claim) -> bool:
        if not check_freshness(repo, claim).fresh:
            return False
        out.append({"source_id": claim.body.get("source_id"), "source_path": claim.body.get("source_path"), "topic_name": claim.body.get("topic_name"), "resolution": claim.body.get("resolution"), "evidence": claim.evidence, "confidence": claim.confidence, "tier": claim.body.get("tier")})
        return True
    for claim in list(store.iter_claims()):
        if claim.body.get("edge_kind") != "publishes_to" or claim.body.get("topic_id") != topic_id:
            continue
        if collect(claim):
            continue
        stale_skipped += 1
    return {"node_id": topic_id, "publishers": out, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known Kafka publishers from already-derived files only; no direct consumer coupling inferred."}


def reverse_topic_subscribers(repo_root: str | Path, topic_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root); store = Store(repo.root)
    out: list[dict[str, Any]] = []; stale_skipped = 0
    def collect(claim: Claim) -> bool:
        if not check_freshness(repo, claim).fresh:
            return False
        out.append({"source_id": claim.body.get("source_id"), "source_path": claim.body.get("source_path"), "topic_name": claim.body.get("topic_name"), "resolution": claim.body.get("resolution"), "evidence": claim.evidence, "confidence": claim.confidence, "tier": claim.body.get("tier")})
        return True
    for claim in list(store.iter_claims()):
        if claim.body.get("edge_kind") != "subscribes_to" or claim.body.get("topic_id") != topic_id:
            continue
        if collect(claim):
            continue
        stale_skipped += 1
    return {"node_id": topic_id, "subscribers": out, "stale_skipped": stale_skipped, "coverage": "partial", "note": "Known Kafka subscribers from already-derived files only; no direct producer coupling inferred."}


def reverse_saga_participants(repo_root: str | Path, saga_id: str) -> dict[str, Any]:
    repo = GitRepo(repo_root); store = Store(repo.root)
    claim = store.get_claim(saga_id)
    if claim is None:
        return {"node_id": saga_id, "participants": [], "stale_skipped": 0, "coverage": "partial", "note": "Saga definition claim not found."}
    if not check_freshness(repo, claim).fresh:
        return {"node_id": saga_id, "participants": [], "stale_skipped": 1, "coverage": "partial", "note": "Saga definition claim is stale; source fallback required."}
    definition = claim.body.get("graph", {}).get("saga_definition")
    if not isinstance(definition, dict):
        return {"node_id": saga_id, "participants": [], "stale_skipped": 0, "coverage": "partial", "note": "No uniquely parsed SagaDefinition; unresolved evidence remains on the source claim."}
    participants = []
    for index, step in enumerate(definition.get("steps", [])):
        if step.get("kind") != "participant":
            continue
        contract = step.get("participant_contract")
        item = {"step_index": index, "method": step.get("method"), "replies": step.get("replies", []), "resolution": "eventuate_simple_saga_literal_dsl"}
        if isinstance(contract, dict):
            item["participant_contract"] = contract
            item["resolution"] = "eventuate_saga_participant_contract_unique"
        participants.append(item)
    return {"node_id": saga_id, "participants": participants, "stale_skipped": 0, "coverage": "partial", "note": "Static Saga DSL and uniquely matched participant contracts only; runtime dispatch is not inferred."}
