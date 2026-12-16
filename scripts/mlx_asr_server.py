#!/usr/bin/env python3
"""
QuikPlay Local MLX ASR Server (100% offline on Apple Silicon).
Combines:
  - demucs-mlx (htdemucs) vocal isolation to strip music & environmental noise
  - Smooth per-window soft-whisper gain on isolated vocals
  - mlx-whisper (mlx-community/whisper-large-v3-mlx, FP16, multilingual)
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

import mlx.core as mx
import numpy as np
from scipy.signal import resample_poly

WHISPER_REPO = os.environ.get("QUIKPLAY_MLX_WHISPER_REPO", "mlx-community/whisper-large-v3-mlx")
DEMUCS_MODEL = os.environ.get("QUIKPLAY_MLX_DEMUCS_MODEL", "htdemucs_ft")
WHISPER_SAMPLE_RATE = 16000

_state_lock = threading.Lock()
_mlx_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx-gpu")
_separator: Any = None
_whisper_loaded = False
_demucs_loaded = False
_loading = False
_last_error: Optional[str] = None

HALLUCINATION_RE = re.compile(
    r"^(?:"
    r"\[.*\]|"
    r"\(.*\)|"
    r"(?:thanks?|thank you)(?:\s+(?:so|very)\s+much)?(?:\s+for\s+watching)?[.!,]*|"
    r"(?:please\s+)?(?:like\s+and\s+)?subscribe(?:\s+to\s+the\s+channel)?[.!,]*|"
    r"(?:subtitles?|captions?)\s+by\b.*|"
    r".*\bamara\.org\b.*|"
    r"you[.!]*|"
    r"(?:bye(?:\s+bye)?|see you(?: next time)?)[.!]*|"
    r"[.\s,!?♪♫-]+$"
    r")$",
    re.IGNORECASE,
)


def _get_separator():
    global _separator, _demucs_loaded
    if _separator is not None:
        return _separator
    from demucs_mlx import Separator

    sep = Separator(model=DEMUCS_MODEL, shifts=1, stem="vocals", progress=False)
    _separator = sep
    _demucs_loaded = True
    return _separator


def _ensure_whisper_loaded():
    global _whisper_loaded
    if _whisper_loaded:
        return
    from mlx_whisper.transcribe import ModelHolder

    ModelHolder.get_model(WHISPER_REPO, mx.float16)
    _whisper_loaded = True


def _warmup_models_background(with_demucs: bool = True) -> None:
    global _loading, _last_error
    with _state_lock:
        if _loading or (_whisper_loaded and (not with_demucs or _demucs_loaded)):
            return
        _loading = True
        _last_error = None

    def _run() -> None:
        global _loading, _last_error
        try:
            _ensure_whisper_loaded()
            if with_demucs:
                _get_separator()
        except Exception as exc:
            with _state_lock:
                _last_error = str(exc)
        finally:
            with _state_lock:
                _loading = False

    _mlx_executor.submit(_run)


def _transcribe_on_mlx_thread(
    audio: np.ndarray,
    src_sr: int,
    chunk_start: float,
    chunk_end: float,
    vocal_sep: bool,
    language: Optional[str],
) -> Dict[str, Any]:
    global _loading, _last_error
    import mlx_whisper

    with _state_lock:
        _loading = not _whisper_loaded or (vocal_sep and not _demucs_loaded)
        _last_error = None
    try:
        _ensure_whisper_loaded()
        if vocal_sep:
            vocals_16k = _isolate_vocals_mlx(audio, src_sr)
            conditioned = _condition_isolated_vocals(vocals_16k)
        else:
            resampled = _resample_audio(audio, src_sr, WHISPER_SAMPLE_RATE)
            conditioned = _condition_isolated_vocals(resampled)

        if conditioned is None:
            return {
                "segments": [],
                "language": None,
                "vocal_isolated": vocal_sep,
            }

        transcribe_kwargs: Dict[str, Any] = {
            "path_or_hf_repo": WHISPER_REPO,
            "fp16": True,
            "word_timestamps": True,
            "condition_on_previous_text": False,
            "hallucination_silence_threshold": 1.5,
            "no_speech_threshold": 0.55,
            "compression_ratio_threshold": 2.2,
            "temperature": (0.0, 0.2, 0.4),
        }
        if language is not None:
            transcribe_kwargs["language"] = language

        result = mlx_whisper.transcribe(conditioned, **transcribe_kwargs)
    finally:
        with _state_lock:
            _loading = False

    segments_out: List[Dict[str, Any]] = []
    for seg in result.get("segments") or []:
        segments_out.extend(_split_long_segment_by_words(seg, chunk_start, chunk_end))

    return {
        "segments": segments_out,
        "language": result.get("language"),
        "vocal_isolated": vocal_sep,
    }


def _resample_audio(audio: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or audio.size == 0:
        return audio.astype(np.float32, copy=False)
    g = math.gcd(src_sr, dst_sr)
    up = dst_sr // g
    down = src_sr // g
    return resample_poly(audio, up, down).astype(np.float32, copy=False)


def _isolate_vocals_mlx(audio_mono: np.ndarray, src_sr: int) -> np.ndarray:
    sep = _get_separator()
    target_sr = int(getattr(sep, "samplerate", 44100))
    wav_in = _resample_audio(audio_mono, src_sr, target_sr)
    if wav_in.size == 0:
        return np.zeros(0, dtype=np.float32)

    _, stems = sep.separate_tensor(wav_in[None, :])
    vocals = np.asarray(stems["vocals"], dtype=np.float32)
    if vocals.ndim == 2:
        vocals = vocals.mean(axis=0)
    vocals_16k = _resample_audio(vocals, target_sr, WHISPER_SAMPLE_RATE)
    # Match exact length at 16 kHz to preserve timestamps seamlessly.
    expected_len = int(round(audio_mono.size * (WHISPER_SAMPLE_RATE / src_sr)))
    if expected_len > 0:
        if vocals_16k.size > expected_len:
            vocals_16k = vocals_16k[:expected_len]
        elif vocals_16k.size < expected_len:
            vocals_16k = np.pad(vocals_16k, (0, expected_len - vocals_16k.size))
    return vocals_16k


def _condition_isolated_vocals(audio_16k: np.ndarray) -> Optional[np.ndarray]:
    """
    Checks isolated vocal energy and gently boosts soft whispered frames using
    local 250ms RMS envelope interpolation without boosting silence/noise floor.
    Returns None if the isolated track contains no meaningful human speech.
    """
    if audio_16k.size < int(WHISPER_SAMPLE_RATE * 0.25):
        return None

    frame_len = int(WHISPER_SAMPLE_RATE * 0.1)  # 100ms
    hop_len = frame_len // 2
    n_frames = max(1, (audio_16k.size - frame_len) // hop_len + 1)
    frame_rms = np.empty(n_frames, dtype=np.float32)
    frame_centers = np.empty(n_frames, dtype=np.float32)

    for idx in range(n_frames):
        start = idx * hop_len
        end = min(audio_16k.size, start + frame_len)
        seg = audio_16k[start:end]
        frame_rms[idx] = float(np.sqrt(np.mean(seg * seg))) if seg.size > 0 else 0.0
        frame_centers[idx] = (start + end) * 0.5

    rms95 = float(np.percentile(frame_rms, 95))
    if rms95 < 0.0011:
        return None

    floor_rms = float(np.percentile(frame_rms, 20))
    speech_gate = max(0.0014, floor_rms * 2.1)
    target_rms = 0.08
    max_gain = 6.0

    desired_gains = np.ones(n_frames, dtype=np.float32)
    for idx in range(n_frames):
        r = float(frame_rms[idx])
        if r >= speech_gate and r < target_rms:
            desired_gains[idx] = min(max_gain, target_rms / r)

    # Smooth gain trajectory across adjacent 50ms hops so syllables ramp naturally.
    kernel = np.array([0.15, 0.2, 0.3, 0.2, 0.15], dtype=np.float32)
    smooth_gains = np.convolve(np.pad(desired_gains, 2, mode="edge"), kernel, mode="valid")[:n_frames]

    sample_idx = np.arange(audio_16k.size, dtype=np.float32)
    sample_gains = np.interp(sample_idx, frame_centers, smooth_gains).astype(np.float32)
    boosted = audio_16k * sample_gains

    # Soft tanh limiter above 0.90 to avoid clipping on sudden loud words.
    over = np.abs(boosted) > 0.90
    if np.any(over):
        vals = boosted[over]
        signs = np.sign(vals)
        boosted[over] = signs * (0.90 + 0.08 * np.tanh((np.abs(vals) - 0.90) / 0.08))

    return boosted.astype(np.float32, copy=False)


def _split_long_segment_by_words(
    seg: Dict[str, Any],
    chunk_start: float,
    chunk_end: float,
    max_chars: int = 105,
    max_dur: float = 6.5,
) -> List[Dict[str, Any]]:
    text = str(seg.get("text") or "").strip()
    if not text or HALLUCINATION_RE.match(text):
        return []

    s_abs = chunk_start + max(0.0, float(seg.get("start") or 0.0))
    e_abs = min(chunk_end, chunk_start + max(float(seg.get("end") or 0.0), float(seg.get("start") or 0.0) + 0.35))
    if e_abs <= s_abs + 0.1:
        return []

    words = seg.get("words") or []
    if (len(text) <= max_chars and (e_abs - s_abs) <= max_dur) or not words:
        return [{"start": round(s_abs, 3), "end": round(e_abs, 3), "text": text}]

    out: List[Dict[str, Any]] = []
    cur_tokens: List[str] = []
    cur_start: Optional[float] = None
    cur_end: float = s_abs

    for w in words:
        token = str(w.get("word") or "")
        if not token.strip():
            continue
        w_start = chunk_start + max(0.0, float(w.get("start") or 0.0))
        w_end = min(chunk_end, chunk_start + max(float(w.get("end") or 0.0), float(w.get("start") or 0.0) + 0.08))
        if cur_start is None:
            cur_start = w_start

        candidate = ("".join(cur_tokens) + token).strip()
        dur = w_end - cur_start
        prev_ended_clause = len(cur_tokens) > 0 and bool(re.search(r"[.!?,;…]$", cur_tokens[-1].strip()))

        if cur_tokens and ((len(candidate) > max_chars) or (dur > max_dur) or (prev_ended_clause and len(candidate) > 52)):
            chunk_text = "".join(cur_tokens).strip()
            if chunk_text and not HALLUCINATION_RE.match(chunk_text):
                out.append({"start": round(cur_start, 3), "end": round(max(cur_start + 0.3, cur_end), 3), "text": chunk_text})
            cur_tokens = [token]
            cur_start = w_start
            cur_end = w_end
        else:
            cur_tokens.append(token)
            cur_end = max(cur_end, w_end)

    if cur_tokens and cur_start is not None:
        chunk_text = "".join(cur_tokens).strip()
        if chunk_text and not HALLUCINATION_RE.match(chunk_text):
            out.append({"start": round(cur_start, 3), "end": round(max(cur_start + 0.3, cur_end), 3), "text": chunk_text})

    return out


class MlxAsrHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Keep stdout clean when managed by QuikPlay.
        return

    def _send_json(self, code: int, payload: Dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
        except BrokenPipeError:
            pass

    def do_GET(self) -> None:
        if self.path.split("?")[0] == "/health":
            with _state_lock:
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "running": True,
                        "ready": _whisper_loaded,
                        "loading": _loading,
                        "whisper_model": WHISPER_REPO,
                        "demucs_model": DEMUCS_MODEL,
                        "whisper_loaded": _whisper_loaded,
                        "demucs_loaded": _demucs_loaded,
                        "error": _last_error,
                    },
                )
            return
        self._send_json(404, {"error": "Not found"})

    def do_POST(self) -> None:
        global _loading, _last_error
        path = self.path.split("?")[0]

        if path == "/warmup":
            try:
                content_len = int(self.headers.get("Content-Length") or "0")
                raw_body = self.rfile.read(content_len) if content_len > 0 else b""
                opts = json.loads(raw_body.decode("utf-8")) if raw_body else {}
                with_demucs = bool(opts.get("vocalSeparation", True))
                _warmup_models_background(with_demucs=with_demucs)
                with _state_lock:
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "ready": _whisper_loaded,
                            "loading": _loading,
                            "whisper_loaded": _whisper_loaded,
                            "demucs_loaded": _demucs_loaded,
                            "error": _last_error,
                        },
                    )
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if path == "/transcribe":
            try:
                content_len = int(self.headers.get("Content-Length") or "0")
                if content_len <= 0 or content_len > 32 * 1024 * 1024:
                    self._send_json(400, {"error": "Invalid audio payload size"})
                    return
                pcm_bytes = self.rfile.read(content_len)
                audio = np.frombuffer(pcm_bytes, dtype=np.float32).copy()
                if audio.size == 0:
                    self._send_json(200, {"segments": [], "language": None, "vocal_isolated": False})
                    return

                src_sr = int(self.headers.get("X-Sample-Rate") or str(WHISPER_SAMPLE_RATE))
                chunk_start = float(self.headers.get("X-Chunk-Start") or "0")
                chunk_dur = audio.size / float(max(1, src_sr))
                chunk_end = float(self.headers.get("X-Chunk-End") or str(chunk_start + chunk_dur))
                vocal_sep = (self.headers.get("X-Vocal-Separate") or "1") != "0"
                req_lang = (self.headers.get("X-Language") or "auto").strip().lower()
                language = None if req_lang in ("", "auto") else req_lang

                payload = _mlx_executor.submit(
                    _transcribe_on_mlx_thread,
                    audio,
                    src_sr,
                    chunk_start,
                    chunk_end,
                    vocal_sep,
                    language,
                ).result()

                self._send_json(200, payload)
            except Exception as exc:
                traceback.print_exc()
                with _state_lock:
                    _last_error = str(exc)
                self._send_json(500, {"error": str(exc)})
            return

        self._send_json(404, {"error": "Not found"})


def main() -> None:
    parser = argparse.ArgumentParser(description="QuikPlay Local MLX Whisper + Demucs Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("QUIKPLAY_MLX_PORT", "11435")))
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), MlxAsrHandler)
    print(f"QuikPlay MLX ASR listening on http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
