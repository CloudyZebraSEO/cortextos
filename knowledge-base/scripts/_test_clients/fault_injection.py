"""Fault-injecting Gemini client for testing mmrag._retry_generate_content.

Wired via two env vars consumed by mmrag.get_genai_client:

    MMRAG_GEMINI_CLIENT_FACTORY=_test_clients.fault_injection:make_client
    MMRAG_FAULT_INJECTION_SCRIPT="503,503,200"

The script is a comma-separated list of one entry per generate_content() call.
Each entry is either "<code>" or "<code>:<message>". Code 200 returns a stub
success response; any other code raises an APIError with the corresponding
status name.

Code -> status mapping (set is intentionally narrow — covers what the retry
loop predicate distinguishes between transient and non-transient):

    429 -> RESOURCE_EXHAUSTED   (transient)
    500 -> INTERNAL             (transient by HTTP code)
    503 -> UNAVAILABLE          (transient)
    400 -> INVALID_ARGUMENT     (non-transient)
    401 -> UNAUTHENTICATED      (non-transient)
    403 -> PERMISSION_DENIED    (non-transient)
"""

import os
import threading
import time
from google.genai.errors import APIError


_STATUS_FOR_CODE = {
    429: "RESOURCE_EXHAUSTED",
    500: "INTERNAL",
    503: "UNAVAILABLE",
    400: "INVALID_ARGUMENT",
    401: "UNAUTHENTICATED",
    403: "PERMISSION_DENIED",
}


class _InjectedAPIError(APIError):
    """APIError subclass that sets .code/.status/.message directly.

    Avoids invoking APIError.__init__ because the SDK's constructor expects a
    real HTTP response object and parses response_json in version-specific
    ways. Subclassing preserves `except google.genai.errors.APIError` catches
    in callers (an _InjectedAPIError is-a APIError).
    """
    def __init__(self, code, status, message=""):
        Exception.__init__(self, message)
        self.code = code
        self.status = status
        self.message = message


class _StubResponse:
    def __init__(self, text):
        self.text = text
        self.usage_metadata = None


class _StubEmbedding:
    def __init__(self, values):
        self.values = values


class _StubEmbedResponse:
    """Mimics the google-genai embed_content response: a `.embeddings` list.

    The real model returns exactly one embedding per call, so for a single text
    input we return one embedding whose value encodes the input length — that
    lets the concurrent embed_batch test verify results stay aligned 1:1 with
    inputs even though calls complete out of order in the thread pool."""
    def __init__(self, contents):
        if isinstance(contents, (list, tuple)):
            self.embeddings = [_StubEmbedding([float(len(str(c)))]) for c in contents]
        else:
            self.embeddings = [_StubEmbedding([float(len(str(contents)))])]


class _StubModels:
    def __init__(self, script):
        self._script = list(script)
        self._index = 0
        self._lock = threading.Lock()

    def generate_content(self, model=None, contents=None, **kwargs):
        if self._index >= len(self._script):
            raise RuntimeError(
                f"fault_injection: script exhausted at attempt {self._index + 1} "
                f"(scripted {len(self._script)} responses)"
            )
        code, message = self._script[self._index]
        self._index += 1
        if code == 200:
            return _StubResponse(message or "[stub] fault-injection success")
        status = _STATUS_FOR_CODE.get(code, "UNKNOWN")
        raise _InjectedAPIError(code, status, message or f"injected {code} {status}")

    def embed_content(self, model=None, contents=None, **kwargs):
        """Scriptable like generate_content: consumes one script entry per call.
        On 200 returns a stub embeddings response whose value encodes the input
        (so concurrent ordering can be checked); otherwise raises the injected
        APIError so _retry_embed_content's transient/non-transient predicate can
        be exercised. Thread-safe: embed_batch fans calls out over a thread pool,
        so script consumption is guarded by a lock."""
        with self._lock:
            if self._index >= len(self._script):
                raise RuntimeError(
                    f"fault_injection: embed script exhausted at attempt {self._index + 1} "
                    f"(scripted {len(self._script)} responses)"
                )
            code, _message = self._script[self._index]
            self._index += 1
        if code == 200:
            # Sleep longer for SHORTER single-string inputs so that, under a
            # thread pool, calls complete in roughly reverse input order. This
            # makes the embed_batch ordering test meaningful: results must be
            # realigned to input order despite out-of-order completion. Bounded
            # to tens of ms so the suite stays fast. No-op for batched/list input.
            if isinstance(contents, str):
                time.sleep(max(0.0, (8 - len(contents)) * 0.01))
            return _StubEmbedResponse(contents)
        status = _STATUS_FOR_CODE.get(code, "UNKNOWN")
        raise _InjectedAPIError(code, status, _message or f"injected {code} {status}")


class FaultInjectionClient:
    def __init__(self, script):
        self.models = _StubModels(script)


def _parse_script(spec):
    entries = []
    for chunk in spec.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        if ":" in chunk:
            code_s, message = chunk.split(":", 1)
        else:
            code_s, message = chunk, ""
        entries.append((int(code_s), message))
    return entries


def make_client(api_key=None):
    """Factory entry point. Signature matches the real Client constructor;
    api_key is accepted but ignored — fault injection is fully driven by
    MMRAG_FAULT_INJECTION_SCRIPT.
    """
    spec = os.environ.get("MMRAG_FAULT_INJECTION_SCRIPT", "200")
    return FaultInjectionClient(_parse_script(spec))
