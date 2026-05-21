"""Behavioral tests for mmrag._retry_embed_content and mmrag.embed_batch.

Run from knowledge-base/scripts:

    python -m _test_clients.test_embed_retry

Exits 0 on all-pass, 1 on any failure.

Covers the local-ingest SIGTERM fix:
  - _retry_embed_content: transient 503 retried, exhaustion re-raised,
    non-transient 403 fails fast (predicate is structural, mirrors the
    generate_content retry).
  - embed_batch: embeds N chunks concurrently (the model returns one embedding
    per call, so a list isn't a true batch — concurrency is what cuts wall time)
    and realigns results to input order despite out-of-order completion.
  - ingest_text_file: embeds+upserts in windows so a large file is persisted
    incrementally (resumable) rather than in one all-or-nothing write.

backoffs is passed as (0, 0, 0) so retry tests run in milliseconds.
"""

import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PARENT = os.path.dirname(HERE)
if PARENT not in sys.path:
    sys.path.insert(0, PARENT)

import mmrag
from _test_clients import fault_injection


FAILURES = []


def _check(label, cond, detail=""):
    if cond:
        print(f"  PASS  {label}")
    else:
        print(f"  FAIL  {label}: {detail}")
        FAILURES.append(label)


def test_embed_transient_then_success():
    print("\n[test 1/6] embed transient_then_success: 503 -> 200")
    client = fault_injection.FaultInjectionClient(
        fault_injection._parse_script("503:gemini busy,200")
    )
    result = mmrag._retry_embed_content(
        client, model="x", contents="x", config=None, backoffs=(0, 0, 0)
    )
    _check("returns response after one transient", result is not None)
    _check(
        "response has one embedding",
        getattr(result, "embeddings", None) is not None and len(result.embeddings) == 1,
        detail=f"got {getattr(result, 'embeddings', None)!r}",
    )
    _check(
        "consumed exactly 2 attempts",
        client.models._index == 2,
        detail=f"got {client.models._index}",
    )


def test_embed_all_exhausted():
    print("\n[test 2/6] embed all_exhausted: 503 -> 503 -> 503 -> re-raise")
    client = fault_injection.FaultInjectionClient(
        fault_injection._parse_script("503,503,503")
    )
    raised = None
    try:
        mmrag._retry_embed_content(
            client, model="x", contents="x", config=None, backoffs=(0, 0, 0)
        )
    except Exception as e:
        raised = e
    _check("raises after all attempts exhausted", raised is not None)
    if raised is not None:
        _check("raised.code is 503", getattr(raised, "code", None) == 503)
        _check(
            "raised.status is UNAVAILABLE",
            getattr(raised, "status", None) == "UNAVAILABLE",
        )
    _check(
        "consumed exactly 3 attempts",
        client.models._index == 3,
        detail=f"got {client.models._index}",
    )


def test_embed_fail_fast_nontransient():
    print("\n[test 3/6] embed fail_fast_nontransient: 403 -> raises immediately")
    client = fault_injection.FaultInjectionClient(
        fault_injection._parse_script("403:Permission denied,200")
    )
    raised = None
    try:
        mmrag._retry_embed_content(
            client, model="x", contents="x", config=None, backoffs=(0, 0, 0)
        )
    except Exception as e:
        raised = e
    _check("raises immediately on non-transient", raised is not None)
    if raised is not None:
        _check("raised.code is 403", getattr(raised, "code", None) == 403)
    _check(
        "did NOT consume the second scripted attempt",
        client.models._index == 1,
        detail=f"got {client.models._index}",
    )


def test_embed_batch_concurrent_preserves_order():
    print("\n[test 4/6] embed_batch: 5 distinct-length chunks, concurrency 4 -> 5 calls, order preserved")
    client = fault_injection.FaultInjectionClient(
        fault_injection._parse_script(",".join(["200"] * 5))
    )
    # Distinct lengths 1..5; the stub encodes len(content) into the embedding,
    # so out[i] must equal [float(len(chunks[i]))] iff ordering is preserved
    # despite out-of-order completion in the thread pool.
    chunks = ["a", "bb", "ccc", "dddd", "eeeee"]
    out = mmrag.embed_batch(client, {"embedding_concurrency": 4}, chunks)
    _check("returns one embedding per input", len(out) == 5, detail=f"got {len(out)}")
    _check(
        "made exactly one API call per chunk",
        client.models._index == 5,
        detail=f"got {client.models._index}",
    )
    _check(
        "embeddings aligned 1:1 with inputs (order preserved)",
        out == [[float(len(c))] for c in chunks],
        detail=f"got {out}",
    )


class _RecordingCollection:
    """Minimal Chroma-collection stub that records each upsert's id list, so the
    windowing test can assert chunks are persisted incrementally (one upsert per
    window) rather than in a single all-or-nothing write."""
    def __init__(self):
        self.upsert_id_batches = []

    def get(self, ids=None):
        return {"ids": []}

    def upsert(self, ids, embeddings, documents, metadatas):
        assert len(ids) == len(embeddings) == len(documents) == len(metadatas), \
            "upsert arrays must be equal length"
        self.upsert_id_batches.append(list(ids))


def test_ingest_text_windowed_incremental():
    print("\n[test 5/6] ingest_text_file: window 2 -> incremental per-window upserts, in order")
    # Force re-ingest so already_exists doesn't short-circuit, regardless of the
    # recording collection's get() stub.
    prev_force = getattr(mmrag, "args_force", False)
    mmrag.args_force = True
    config = {
        "text_chunk_size": 20,
        "text_chunk_overlap": 0,
        "ingest_window": 2,
        "embedding_concurrency": 2,
    }
    try:
        text = "\n\n".join(f"paragraph number {i} with some filler content" for i in range(8))
        # Derive the ground-truth chunk count from the same chunker the code
        # uses, so the test doesn't hardcode chunking internals.
        expected_chunks = mmrag.chunk_text(
            text, chunk_size=config["text_chunk_size"], overlap=config["text_chunk_overlap"]
        )
        n = len(expected_chunks)
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
            fh.write(text)
            path = fh.name
        client = fault_injection.FaultInjectionClient(
            fault_injection._parse_script(",".join(["200"] * (n + 10)))
        )
        collection = _RecordingCollection()
        count = mmrag.ingest_text_file(client, config, collection, path)
        os.unlink(path)
    finally:
        mmrag.args_force = prev_force

    window = config["ingest_window"]
    expected_batch_sizes = (
        [window] * (n // window) + ([n % window] if n % window else [])
    )
    _check("ingested every chunk", count == n, detail=f"got {count}, expected {n}")
    _check(
        "n>window so this actually exercises multiple windows",
        n > window,
        detail=f"n={n}",
    )
    _check(
        "upserted incrementally, one bounded window at a time (not one big write)",
        [len(b) for b in collection.upsert_id_batches] == expected_batch_sizes,
        detail=f"got {[len(b) for b in collection.upsert_id_batches]}, expected {expected_batch_sizes}",
    )
    flat = [doc_id for batch in collection.upsert_id_batches for doc_id in batch]
    expected_ids = [mmrag.file_id(path, i) for i in range(n)]
    _check(
        "chunk ids upserted in original order across windows",
        flat == expected_ids,
        detail=f"got {flat}",
    )


def test_embed_batch_empty_noop():
    print("\n[test 6/6] embed_batch: empty input -> no API calls, empty result")
    client = fault_injection.FaultInjectionClient(
        fault_injection._parse_script("200")
    )
    out = mmrag.embed_batch(client, {}, [])
    _check("returns empty list", out == [], detail=f"got {out}")
    _check(
        "made zero API calls",
        client.models._index == 0,
        detail=f"got {client.models._index}",
    )


if __name__ == "__main__":
    test_embed_transient_then_success()
    test_embed_all_exhausted()
    test_embed_fail_fast_nontransient()
    test_embed_batch_concurrent_preserves_order()
    test_ingest_text_windowed_incremental()
    test_embed_batch_empty_noop()
    print()
    if FAILURES:
        print(f"FAILED: {len(FAILURES)} assertion(s)")
        for f in FAILURES:
            print(f"  - {f}")
        sys.exit(1)
    print("ALL PASS (6 scenarios)")
    sys.exit(0)
