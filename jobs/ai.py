"""The model ladder every studio-intelligence call goes through (quota fix, 23 Oct 2026).

Why: until 24 Oct 2026 the host OpenRouter key was on the free tier, 50 requests a day for the whole
account, shared by the cut, critic and golden jobs of every host studio. One dump used ~45 of them (one picture per video,
one critic call per clip, up to six retries per failure), so the golden set at 0e0eebb found every
model answering 429 and failed. $0 only: no credits are bought, no account is made, the key's limit
is never changed. Since 24 Oct 2026 (owner's word) the host studios and the golden set use the owner's
$0-routing account instead: NOT free tier, so 1,000 free-model requests a day (reset 00:00 UTC), with a
$0 key limit so a paid model can never be billed. That 1,000 is shared with her other repos, so the
studios keep to about 500 of it (STUDIOS_DAILY_CEILING; scripts/validators/free-quota-budgeted.mjs).

Three providers, all $0:
  1. OpenRouter free models (`:free` / openrouter/free), at most OPENROUTER_JOB_BUDGET calls per job.
     A 429 that says the DAILY free quota is used trips the breaker at once (no more calls this job);
     any other 429 tries one more model, and a whole round of 429s also trips it.
  2. Cloudflare Workers AI (owner, 23 Oct 2026: "use the cloudflare free allowance too"): Mistral
     Small 3.1 through the studio's own Worker (common.free_ai → POST /api/jobs/:id/ai), spent only
     within that studio's share of the account's free 10,000 neurons a day (worker/lib/freeAi.ts);
     past the share the Worker refuses, so it can never bill. A refusal trips its own breaker.
  3. A local open vision model on the runner's CPU (Qwen2-VL-2B-Instruct, Apache-2.0), where
     VISION_LOCAL=1 (the cut job and the golden set). No token, no account, no quota: it only costs
     runner minutes, which are free on this public repo. Used for shot sheets when OpenRouter is out.
(Workers AI was first ruled out on 23 Oct 2026 because 9.85k of the day's 10k were used; that was
one-off picture generation for another project, since stopped.) Ruled out: Hugging Face Inference Providers (the
account's monthly credits are used up and it cannot pay, so every call is refused), GitHub Models (the
endpoint no longer answers).

Every call is counted per provider (CALLS_BY) and the job logs and returns the counts.

Pinned models (Creator Studio rebuild phase 6, upgrade pinnedModels; shared/models.json): for a studio
with the upgrade, every call asks one named model for its kind of work ("words": moments, hooks,
captions; "frames": pictures), so the voice stays the same and a failure is visible. Gemini Flash goes
first, only when the studio has its own free key (spec `gemini_key`), then the pinned OpenRouter models
(not openrouter/free), then the pinned Workers AI model. Without the upgrade nothing here changes.

Key order (owner's word 24 Oct 2026, Mercedes): a host-first studio's spec carries her own pasted key as
`llm_key_fallback` (jobs/common.py set_openrouter_fallback). The host's key goes first; when it is
refused (401/402), out of its daily quota, or gets no answer from every model tried, the job moves to her
key for the rest of the run, still free models only and still inside OPENROUTER_JOB_BUDGET, and only
then to Workers AI.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import urllib.error
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import AI_MODELS, gemini_content, json_object_in, key_refused, log, openrouter_content, openrouter_key, switch_openrouter_key  # noqa: E402

# A dump of ~9 videos and ~12 clips needs about 11 (3 batched shot-sheet calls, 1 copy call, 3 batched
# critic calls, up to 4 for re-cuts); a 19-video dump with re-cuts about 25. 40 lets one big upload
# finish on the free models without starving its hooks, and ten such jobs a day stay inside the
# studios' ~500 of the account's 1,000.
STUDIOS_DAILY_CEILING = 500
OPENROUTER_JOB_BUDGET = int(os.environ.get("OPENROUTER_JOB_BUDGET", "40"))
# Calls the moment picker may never spend (owner, 24 Oct 2026: a 19-video dump's picker used all 16,
# so the hook writer and the critic got none and lines of speech shipped as hooks, unchecked). The
# picker has its rules fallback; the hooks and the words check have no other source.
WORDS_RESERVE = int(os.environ.get("OPENROUTER_WORDS_RESERVE", "10"))
# About 1,000 picture tokens: a grid stays readable and a CPU answer takes a minute or two.
LOCAL_MAX_PIXELS = 1024 * 28 * 28
LOCAL_MAX_NEW_TOKENS = 1100
# Its own cache folder (the workflows keep it between runs with actions/cache, key vlm-<model>).
VLM_CACHE = os.environ.get("VLM_CACHE", str(Path.home() / ".cache" / "vlm"))

CALLS_BY: dict[str, int] = {"gemini": 0, "gemini_failed": 0, "openrouter": 0, "openrouter_failed": 0, "cloudflare": 0, "cloudflare_failed": 0, "local_vlm": 0, "local_vlm_failed": 0, "local_text": 0, "local_text_failed": 0}
STATE: dict[str, Any] = {"quota_out": False, "cloudflare_out": False, "gemini_out": False, "dead": set()}

# The pinned list of free AI per job, shared with the Worker (shared/models.json).
MODELS: dict[str, Any] = json.loads((Path(__file__).resolve().parent.parent / "shared" / "models.json").read_text())
LOCAL_VLM = os.environ.get("LOCAL_VLM_MODEL", MODELS["local"]["frames"])
# A Gemini answer that says the key or the place cannot be served (bad key, not allowed where the job
# runs, the free limit for now): no more Gemini calls this job; the pinned ladder carries on.
GEMINI_STOP = (400, 401, 403, 404, 429)


def reset() -> None:
    for k in CALLS_BY:
        CALLS_BY[k] = 0
    STATE["quota_out"] = False
    STATE["cloudflare_out"] = False
    STATE["gemini_out"] = False
    STATE["dead"] = set()
    _TEXT.clear()


def pinned() -> bool:
    """The upgrade (pinnedModels): Gemini Flash first for a studio with its own free key. The named
    free chain below is for every studio, upgrade or not (root fix B, 21 Dec 2026)."""
    return AI_MODELS.get("pinned") is True


def job_of(kind: str) -> str:
    """The kind of work a call's kind belongs to: "frames" for pictures, else "words"."""
    return "frames" if MODELS["kinds"].get(kind) == "frames" else "words"


def models_for(kind: str, models: list[str] | None = None) -> list[str]:
    """The OpenRouter models a call asks: shared/models.json's list for its kind of work. The
    caller's own list is ignored: no model name is typed anywhere but that one file."""
    return list(MODELS["openrouter"][job_of(kind)])


def cloudflare_model(kind: str) -> str:
    """The named Workers AI model for a call (shared/models.json)."""
    return MODELS["cloudflare"][job_of(kind)]


def tuned(model: str, payload: dict[str, Any]) -> dict[str, Any]:
    """The request body for one OpenRouter model. Reasoning models spend max_tokens on their thinking
    and can end with no answer at all (21 Dec 2026: finish=length, no JSON): a model that may turn
    thinking off is sent reasoning effort none, one that cannot gets a large token floor."""
    body = dict(payload)
    cfg = MODELS["reasoning"]
    if model in cfg["mandatory"]:
        body["max_tokens"] = max(int(body.get("max_tokens") or 0), int(cfg["mandatoryTokenFloor"]))
        body.pop("reasoning", None)
    elif model != "openrouter/free" and "reasoning" not in body:
        body["reasoning"] = {"effort": "none"}
    return body


def provider_why(code: Any, body: str) -> dict[str, Any]:
    """What a refused call says, safe to log: the HTTP code's plain class and the provider's own short
    message (never our prompt, never a key). The 21 Dec run only said "code 400"."""
    why = {400: "bad_request", 401: "key_refused", 402: "no_credit", 403: "forbidden", 404: "model_gone", 408: "timeout", 429: "busy"}.get(code, "server" if isinstance(code, int) and code >= 500 else "failed")
    out: dict[str, Any] = {"why": why}
    try:
        err = (json.loads(body or "{}") or {}).get("error") or {}
        if isinstance(err, dict):
            msg = str(err.get("message") or "")[:100]
            who = str((err.get("metadata") or {}).get("provider_name") or "")[:40]
            if msg:
                out["detail"] = re.sub(r"(sk-[A-Za-z0-9_-]{6,}|Bearer\s+\S+)", "***", msg)
            if who:
                out["upstream_provider"] = who
    except (ValueError, AttributeError):
        pass
    return out


def ask_gemini(payload_for: Callable[[str], dict[str, Any]], kind: str, usable: Any = json_object_in, timeout: float = 150, call: Any = None) -> tuple[str | None, str]:
    """Gemini Flash first, only for a pinned studio with its own key and a job Gemini serves.
    Returns (text, "gemini:<model>") or (None, "")."""
    key = AI_MODELS.get("gemini_key")
    if not pinned() or not key or STATE["gemini_out"] or job_of(kind) not in MODELS["gemini"]["jobs"]:
        return None, ""
    model = MODELS["gemini"]["model"]
    CALLS_BY["gemini"] += 1
    try:
        content = (call or gemini_content)(key, payload_for(model), timeout=timeout)
        if usable and not usable(content or ""):
            raise ValueError("unusable")
        log("ai.call", provider="gemini", kind=kind, ok=True)
        return content, f"gemini:{model}"
    except Exception as e:  # noqa: BLE001
        CALLS_BY["gemini_failed"] += 1
        code = _error_code(e)
        log("ai.call", provider="gemini", kind=kind, ok=False, code=code)
        if code in GEMINI_STOP:
            STATE["gemini_out"] = True
            log("ai.quota_out", provider="gemini", kind=kind, why=f"http_{code}")
        return None, ""


def openrouter_left() -> int:
    return max(0, OPENROUTER_JOB_BUDGET - CALLS_BY["openrouter"])


def daily_quota_message(body: str) -> bool:
    """OpenRouter's 429 for the used-up free daily quota (as opposed to a busy model)."""
    b = (body or "").lower()
    return "per-day" in b or "per day" in b or "free-models-per-day" in b


def _error_code(e: Exception) -> Any:
    code = getattr(e, "code", None)
    return code if isinstance(code, int) else type(e).__name__


def ask_openrouter(key: str | None, payload_for: Callable[[str], dict[str, Any]], models: list[str], kind: str, usable: Any = json_object_in, timeout: float = 150, ask: Any = None, cloud: Any = None, reserve: int = 0, gemini: Any = None) -> tuple[str | None, str]:
    """One answer: OpenRouter's free models first, then Cloudflare Workers AI within the studio's free
    share. Returns (text, model) or (None, ""). `reserve`: calls this caller leaves for later steps.
    Every studio asks the named models for the call's kind of work (shared/models.json), never `models`;
    a pinned studio (upgrade pinnedModels) with its own key asks Gemini Flash first. When all of them
    fail and TEXT_LOCAL=1 (the GitHub runner), an open model on the runner's CPU answers last."""
    content, model = ask_gemini(payload_for, kind, usable, timeout, gemini)
    if content is not None:
        return content, model
    content, model = _ask_openrouter_only(key, payload_for, models_for(kind, models), kind, usable, timeout, ask, reserve)
    if content is not None:
        return content, model
    content, model = ask_cloudflare(payload_for(CLOUDFLARE_TAG), kind, usable, cloud)
    if content is not None:
        return content, model
    return ask_local_text(payload_for(LOCAL_TAG), kind, usable)


CLOUDFLARE_TAG = "cloudflare:mistral-small-3.1"


def ask_cloudflare(payload: dict[str, Any], kind: str, usable: Any = json_object_in, cloud: Any = None) -> tuple[str | None, str]:
    """The same chat payload through the studio's Worker to Workers AI. A refusal for the share
    (budget_out / no_share) or no studio job stops further Cloudflare calls in this job."""
    if STATE["cloudflare_out"]:
        return None, ""
    from common import free_ai  # noqa: PLC0415  (the running job's handle)

    call = cloud or free_ai
    pin = cloudflare_model(kind)
    CALLS_BY["cloudflare"] += 1
    content, why = call(payload.get("messages") or [], int(payload.get("max_tokens") or 900), kind, pin)
    if content and (not usable or usable(content)):
        log("ai.call", provider="cloudflare", kind=kind, ok=True)
        return content, f"cloudflare:{pin.split('/')[-1]}"
    CALLS_BY["cloudflare_failed"] += 1
    log("ai.call", provider="cloudflare", kind=kind, ok=False, why=why or "unusable")
    if why in ("budget_out", "no_share", "no_job", "unreachable"):
        STATE["cloudflare_out"] = True
        log("ai.quota_out", provider="cloudflare", kind=kind, why=why)
    return None, ""


def _ask_openrouter_only(key: str | None, payload_for: Callable[[str], dict[str, Any]], models: list[str], kind: str, usable: Any = json_object_in, timeout: float = 150, ask: Any = None, reserve: int = 0) -> tuple[str | None, str]:
    """One answer from the first of `models` that gives one, within the job's budget.
    Returns (text, model) or (None, "")."""
    ask = ask or openrouter_content
    if not key or STATE["quota_out"]:
        return None, ""
    codes: list[Any] = []
    tries = [m for m in models if m not in STATE["dead"]]
    while tries:
        model = tries.pop(0)
        if openrouter_left() <= max(0, reserve):
            log("ai.budget_used", provider="openrouter", kind=kind, budget=OPENROUTER_JOB_BUDGET, reserved=max(0, reserve))
            return None, ""
        CALLS_BY["openrouter"] += 1
        try:
            content, _raw = ask(openrouter_key(key), tuned(model, payload_for(model)), timeout=timeout, usable=usable)
            if usable and not usable(content or ""):
                raise ValueError("no json")
            return content, model
        except Exception as e:  # noqa: BLE001
            CALLS_BY["openrouter_failed"] += 1
            code = _error_code(e)
            codes.append(code)
            body = ""
            if isinstance(e, urllib.error.HTTPError):
                try:
                    body = e.read().decode("utf-8", "replace")[:400] if e.fp else ""
                except Exception:  # noqa: BLE001
                    body = ""
            log("ai.call", provider="openrouter", kind=kind, ok=False, code=code, model=model.split("/")[-1].removesuffix(":free")[:40], **provider_why(code, body))
            # Host-first studio: a refused or used-up first key moves the job to her own key (backup),
            # which asks the same models again before the daily breaker or Workers AI.
            if key_refused(code, body) and switch_openrouter_key(f"http_{code}"):
                tries = [model, *tries]
                codes = []
                continue
            if code == 429 and daily_quota_message(body):
                STATE["quota_out"] = True
                log("ai.quota_out", provider="openrouter", kind=kind, why="daily")
                return None, ""
            # A model that is gone or refuses our request (404, 400, a server error) will do so again:
            # skip it for the rest of the job. A busy one (429) or a poor answer may be fine next call.
            if isinstance(code, int) and code != 429 and code != 408:
                STATE["dead"].add(model)
            if code == 429:
                time.sleep(1)
    # No answer from any model tried: a host-first job asks them again on the backup key first.
    if codes and switch_openrouter_key("no_answer"):
        STATE["dead"].clear()  # her key is a fresh ask: a model the host key's account was refused may answer here
        return _ask_openrouter_only(key, payload_for, models, kind, usable, timeout, ask, reserve)
    if len(codes) >= 3 and all(c == 429 for c in codes):
        STATE["quota_out"] = True
        log("ai.quota_out", provider="openrouter", kind=kind, why="every_model_busy")
    return None, ""


# ---------------------------------------------------------------- the local vision model

_VLM: dict[str, Any] = {}


def _local_vlm() -> Any:
    """(model, processor) or None. Installed and loaded once per job, only where VISION_LOCAL=1."""
    if "ready" in _VLM:
        return _VLM["ready"]
    _VLM["ready"] = None
    if os.environ.get("VISION_LOCAL") != "1":
        return None
    pip = [sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check"]
    try:
        # torchvision too: the Qwen2-VL image processor imports it (23 Oct 2026 run: ImportError without it).
        try:
            __import__("torch")
            __import__("torchvision")
        except Exception:  # noqa: BLE001
            subprocess.run([*pip, "torch", "torchvision", "--index-url", "https://download.pytorch.org/whl/cpu"], capture_output=True, timeout=900, check=True)
        subprocess.run([*pip, "transformers>=4.45,<5", "pillow", "accelerate"], capture_output=True, timeout=600, check=True)
        import importlib

        importlib.invalidate_caches()
        import torch  # type: ignore
        from transformers import AutoProcessor, Qwen2VLForConditionalGeneration  # type: ignore

        torch.set_num_threads(max(1, os.cpu_count() or 2))
        model = Qwen2VLForConditionalGeneration.from_pretrained(LOCAL_VLM, torch_dtype=torch.float32, device_map="cpu", cache_dir=VLM_CACHE)
        proc = AutoProcessor.from_pretrained(LOCAL_VLM, cache_dir=VLM_CACHE, min_pixels=256 * 28 * 28, max_pixels=LOCAL_MAX_PIXELS)
        _VLM["ready"] = (model, proc)
        log("ai.local_ready", provider="local_vlm", ok=True)
    except Exception as e:  # noqa: BLE001
        log("ai.local_ready", provider="local_vlm", ok=False, error=type(e).__name__, detail=str(e)[:160])
    return _VLM["ready"]


def ask_local_vlm(system: str, text: str, image: Path, kind: str, max_tokens: int = 900) -> str | None:
    vlm = _local_vlm()
    if vlm is None or not image or not image.exists():
        return None
    model, proc = vlm
    CALLS_BY["local_vlm"] += 1
    t0 = time.time()
    try:
        import torch  # type: ignore
        from PIL import Image  # type: ignore

        img = Image.open(image).convert("RGB")
        messages = [
            {"role": "system", "content": [{"type": "text", "text": system}]},
            {"role": "user", "content": [{"type": "image"}, {"type": "text", "text": text}]},
        ]
        prompt = proc.apply_chat_template(messages, add_generation_prompt=True)
        inputs = proc(text=[prompt], images=[img], return_tensors="pt")
        with torch.inference_mode():
            out = model.generate(**inputs, max_new_tokens=min(max_tokens, LOCAL_MAX_NEW_TOKENS), do_sample=False)
        answer = proc.batch_decode(out[:, inputs["input_ids"].shape[1]:], skip_special_tokens=True)[0]
        log("ai.call", provider="local_vlm", kind=kind, ok=True, seconds=round(time.time() - t0, 1))
        return answer
    except Exception as e:  # noqa: BLE001
        CALLS_BY["local_vlm_failed"] += 1
        log("ai.call", provider="local_vlm", kind=kind, ok=False, error=type(e).__name__)
        return None


# ---------------------------------------------------------------- the local text model (the floor)

LOCAL_TAG = "local:text"
LOCAL_TEXT = os.environ.get("LOCAL_TEXT_MODEL", MODELS["local"]["words"])
LOCAL_TEXT_NEW_TOKENS = 1200
LOCAL_TEXT_SECONDS = 420  # one answer's own clock: a slow CPU gives up on that batch, not the job
_TEXT: dict[str, Any] = {}


def _local_text() -> Any:
    """(model, tokenizer) or None. Installed and loaded once per job, only where TEXT_LOCAL=1: an open
    model on the runner's CPU (no account, no quota), the answer of last resort."""
    if "ready" in _TEXT:
        return _TEXT["ready"]
    _TEXT["ready"] = None
    if os.environ.get("TEXT_LOCAL") != "1":
        return None
    pip = [sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check"]
    try:
        try:
            __import__("torch")
        except Exception:  # noqa: BLE001
            subprocess.run([*pip, "torch", "--index-url", "https://download.pytorch.org/whl/cpu"], capture_output=True, timeout=900, check=True)
        subprocess.run([*pip, "transformers>=4.45,<5", "accelerate"], capture_output=True, timeout=600, check=True)
        import importlib

        importlib.invalidate_caches()
        import torch  # type: ignore
        from transformers import AutoModelForCausalLM, AutoTokenizer  # type: ignore

        torch.set_num_threads(max(1, os.cpu_count() or 2))
        model = AutoModelForCausalLM.from_pretrained(LOCAL_TEXT, torch_dtype=torch.float32, device_map="cpu", cache_dir=VLM_CACHE)
        _TEXT["ready"] = (model, AutoTokenizer.from_pretrained(LOCAL_TEXT, cache_dir=VLM_CACHE))
        log("ai.local_ready", provider="local_text", ok=True)
    except Exception as e:  # noqa: BLE001
        log("ai.local_ready", provider="local_text", ok=False, error=type(e).__name__, detail=str(e)[:160])
    return _TEXT["ready"]


def ask_local_text(payload: dict[str, Any], kind: str, usable: Any = json_object_in, generate: Any = None) -> tuple[str | None, str]:
    """The same chat payload answered by the open model on this machine's CPU. (text, "local:...") or
    (None, ""): never an exception, never a guess (the caller's `usable` check still decides)."""
    if job_of(kind) != "words":
        return None, ""
    loaded = None if generate else _local_text()
    if loaded is None and not generate:
        return None, ""
    CALLS_BY["local_text"] += 1
    t0 = time.time()
    try:
        messages = [{"role": m.get("role", "user"), "content": m.get("content") if isinstance(m.get("content"), str) else json.dumps(m.get("content"))} for m in payload.get("messages") or []]
        limit = min(int(payload.get("max_tokens") or LOCAL_TEXT_NEW_TOKENS), LOCAL_TEXT_NEW_TOKENS)
        if generate:
            answer = generate(messages, limit)
        else:
            import torch  # type: ignore

            model, tok = loaded
            ids = tok.apply_chat_template(messages, add_generation_prompt=True, return_tensors="pt", return_dict=True)
            with torch.inference_mode():
                out = model.generate(**ids, max_new_tokens=limit, do_sample=False, max_time=LOCAL_TEXT_SECONDS)
            answer = tok.decode(out[0][ids["input_ids"].shape[1]:], skip_special_tokens=True)
        if not answer or (usable and not usable(answer)):
            raise ValueError("unusable")
        log("ai.call", provider="local_text", kind=kind, ok=True, seconds=round(time.time() - t0, 1))
        return answer, "local:" + LOCAL_TEXT.split("/")[-1]
    except Exception as e:  # noqa: BLE001
        CALLS_BY["local_text_failed"] += 1
        log("ai.call", provider="local_text", kind=kind, ok=False, error=type(e).__name__)
        return None, ""


def first_json(text: str | None) -> dict[str, Any] | None:
    m = re.search(r"\{.*\}", text or "", re.S)
    if not m:
        return None
    try:
        v = json.loads(m.group(0))
    except ValueError:
        return None
    return v if isinstance(v, dict) else None


def report() -> dict[str, int]:
    """Calls per provider this job (logged at the end, returned with the result)."""
    return dict(CALLS_BY)
