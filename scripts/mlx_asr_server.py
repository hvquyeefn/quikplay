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
import os
import re
import threading
import traceback
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple

import mlx.core as mx
import numpy as np
from scipy.signal import resample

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
_video_lang_cache: "OrderedDict[str, str]" = OrderedDict()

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

    # batch_size=1 + compile=False splits Metal GPU work into small sub-batches (<0.5s each),
    # preventing macOS kIOGPUCommandBufferCallbackErrorTimeout while staying faster on M1.
    sep = Separator(
        model=DEMUCS_MODEL,
        shifts=0,
        overlap=0.10,
        batch_size=1,
        compile=False,
        stem="vocals",
        progress=False,
    )
    _separator = sep
    _demucs_loaded = True
    return _separator


def _clear_mlx_cache() -> None:
    clear_fn = getattr(mx, "clear_cache", None)
    if callable(clear_fn):
        try:
            clear_fn()
        except Exception:
            pass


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


def _get_cached_video_lang(video_id: Optional[str]) -> Optional[str]:
    if not video_id:
        return None
    with _state_lock:
        lang = _video_lang_cache.get(video_id)
        if lang:
            _video_lang_cache.move_to_end(video_id)
        return lang


def _set_cached_video_lang(video_id: Optional[str], lang: Optional[str]) -> None:
    if not video_id or not lang:
        return
    with _state_lock:
        _video_lang_cache[video_id] = lang
        _video_lang_cache.move_to_end(video_id)
        while len(_video_lang_cache) > 64:
            _video_lang_cache.popitem(last=False)


def _trim_active_bounds(
    audio: np.ndarray,
    sr: int,
    rms_threshold: float,
    pad_sec: float = 0.28,
) -> Optional[Tuple[np.ndarray, float]]:
    """
    Trims leading and trailing dead silence so Demucs and Whisper don't waste GPU
    windows on silent intros/outros. Returns (trimmed_audio, start_offset_sec) or None.
    """
    frame_len = max(160, int(sr * 0.1))  # 100ms frames
    if audio.size < frame_len:
        rms = float(np.sqrt(np.mean(audio * audio))) if audio.size > 0 else 0.0
        return (audio, 0.0) if rms >= rms_threshold else None

    n_frames = audio.size // frame_len
    trimmed_view = audio[: n_frames * frame_len].reshape(n_frames, frame_len)
    frame_rms = np.sqrt(np.mean(trimmed_view * trimmed_view, axis=1))
    active_indices = np.flatnonzero(frame_rms >= rms_threshold)
    if active_indices.size == 0:
        tail = audio[n_frames * frame_len :]
        if tail.size > 0 and float(np.sqrt(np.mean(tail * tail))) >= rms_threshold:
            active_indices = np.array([n_frames - 1])
        else:
            return None

    pad_samples = int(sr * pad_sec)
    start_sample = max(0, int(active_indices[0]) * frame_len - pad_samples)
    end_sample = min(audio.size, int(active_indices[-1] + 1) * frame_len + pad_samples)
    if end_sample - start_sample < int(sr * 0.2):
        return None

    return audio[start_sample:end_sample], start_sample / float(sr)


def _transcribe_on_mlx_thread(
    audio: np.ndarray,
    src_sr: int,
    chunk_start: float,
    chunk_end: float,
    vocal_sep: bool,
    language: Optional[str],
    video_id: Optional[str] = None,
) -> Dict[str, Any]:
    global _loading, _last_error
    import mlx_whisper

    with _state_lock:
        _loading = not _whisper_loaded or (vocal_sep and not _demucs_loaded)
        _last_error = None
    try:
        _ensure_whisper_loaded()

        # 1) Pre-trim outer dead silence before Demucs separation.
        pre_trimmed = _trim_active_bounds(audio, src_sr, rms_threshold=0.0007, pad_sec=0.25)
        if pre_trimmed is None:
            return {
                "segments": [],
                "language": None,
                "vocal_isolated": vocal_sep,
            }
        active_audio, pre_offset_sec = pre_trimmed

        # 2) Vocal separation + soft-whisper conditioning (with 1 safe retry on transient Metal GPU timeout).
        def _run_asr_pipeline():
            if vocal_sep:
                vocals_16k = _isolate_vocals_mlx(active_audio, src_sr)
                conditioned_res = _condition_isolated_vocals(vocals_16k)
            else:
                resampled = _resample_audio(active_audio, src_sr, WHISPER_SAMPLE_RATE)
                conditioned_res = _condition_isolated_vocals(resampled)

            if conditioned_res is None:
                return None, None, None

            conditioned, vocal_offset_sec = conditioned_res
            effective_start = chunk_start + pre_offset_sec + vocal_offset_sec

            resolved_lang = language if language is not None else _get_cached_video_lang(video_id)
            transcribe_kwargs: Dict[str, Any] = {
                "path_or_hf_repo": WHISPER_REPO,
                "fp16": True,
                "word_timestamps": False,
                "condition_on_previous_text": False,
                "no_speech_threshold": 0.55,
                "compression_ratio_threshold": 2.2,
                "temperature": 0.0,
            }
            if resolved_lang is not None:
                transcribe_kwargs["language"] = resolved_lang

            result = mlx_whisper.transcribe(conditioned, **transcribe_kwargs)
            return result, conditioned, effective_start

        try:
            result, conditioned, effective_start = _run_asr_pipeline()
        except RuntimeError as gpu_err:
            if "Timeout" in str(gpu_err) or "kIOGPU" in str(gpu_err):
                _clear_mlx_cache()
                import time
                time.sleep(0.35)
                result, conditioned, effective_start = _run_asr_pipeline()
            else:
                raise
        finally:
            _clear_mlx_cache()

        if result is None or conditioned is None or effective_start is None:
            return {
                "segments": [],
                "language": None,
                "vocal_isolated": vocal_sep,
            }

        resolved_lang = language if language is not None else _get_cached_video_lang(video_id)
        detected_lang = result.get("language") or resolved_lang
        if language is None and detected_lang and result.get("segments"):
            _set_cached_video_lang(video_id, str(detected_lang))
    finally:
        with _state_lock:
            _loading = False

    segments_out: List[Dict[str, Any]] = []
    for seg in result.get("segments") or []:
        tightened = _snap_segment_to_energy(seg, conditioned)
        segments_out.extend(_split_long_segment_fast(tightened, effective_start, chunk_end))

    return {
        "segments": segments_out,
        "language": detected_lang,
        "vocal_isolated": vocal_sep,
    }


def _resample_audio(audio: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or audio.size == 0:
        return audio.astype(np.float32, copy=False)
    target_len = max(1, int(round(audio.size * (dst_sr / float(src_sr)))))
    return resample(audio, target_len).astype(np.float32, copy=False)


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


def _condition_isolated_vocals(audio_16k: np.ndarray) -> Optional[Tuple[np.ndarray, float]]:
    """
    Checks isolated vocal energy, trims non-vocal intro/outro tails left after Demucs
    (often saving an entire 30s Whisper encoder window!), and gently boosts soft
    whispered frames using vectorized 100ms RMS envelope interpolation.
    Returns (conditioned_audio, trim_offset_sec) or None if no human speech remains.
    """
    if audio_16k.size < int(WHISPER_SAMPLE_RATE * 0.25):
        return None

    frame_len = int(WHISPER_SAMPLE_RATE * 0.1)  # 100ms
    hop_len = frame_len // 2
    if audio_16k.size <= frame_len:
        rms = float(np.sqrt(np.mean(audio_16k * audio_16k)))
        return (audio_16k, 0.0) if rms >= 0.0011 else None

    # Vectorized sliding-window RMS via cumulative sum of squares (10x faster than Python loop).
    sq_cumsum = np.concatenate(([0.0], np.cumsum(audio_16k.astype(np.float64) ** 2)))
    starts = np.arange(0, audio_16k.size - frame_len + 1, hop_len)
    ends = starts + frame_len
    frame_rms = np.sqrt((sq_cumsum[ends] - sq_cumsum[starts]) / frame_len).astype(np.float32)
    frame_centers = ((starts + ends) * 0.5).astype(np.float32)

    rms95 = float(np.percentile(frame_rms, 95))
    if rms95 < 0.0011:
        return None

    floor_rms = float(np.percentile(frame_rms, 20))
    speech_gate = max(0.0014, floor_rms * 2.5)
    trim_gate = max(speech_gate, rms95 * 0.035)

    # Trim outer BGM-only regions that became near-silent after Demucs removed music!
    active_frames = np.flatnonzero(frame_rms >= trim_gate)
    if active_frames.size == 0:
        active_frames = np.flatnonzero(frame_rms >= speech_gate)
    if active_frames.size == 0:
        return None

    pad_samples = int(WHISPER_SAMPLE_RATE * 0.30)
    trim_start = max(0, int(starts[active_frames[0]]) - pad_samples)
    trim_end = min(audio_16k.size, int(ends[active_frames[-1]]) + pad_samples)
    if trim_end - trim_start < int(WHISPER_SAMPLE_RATE * 0.25):
        return None

    target_rms = 0.08
    max_gain = 6.0
    desired_gains = np.ones_like(frame_rms)
    mask = (frame_rms >= speech_gate) & (frame_rms < target_rms)
    desired_gains[mask] = np.minimum(max_gain, target_rms / np.maximum(frame_rms[mask], 1e-6))

    kernel = np.array([0.15, 0.2, 0.3, 0.2, 0.15], dtype=np.float32)
    smooth_gains = np.convolve(np.pad(desired_gains, 2, mode="edge"), kernel, mode="valid")[: frame_rms.size]

    sliced = audio_16k[trim_start:trim_end]
    sample_idx = np.arange(trim_start, trim_end, dtype=np.float32)
    sample_gains = np.interp(sample_idx, frame_centers, smooth_gains).astype(np.float32)
    boosted = sliced * sample_gains

    over = np.abs(boosted) > 0.90
    if np.any(over):
        vals = boosted[over]
        signs = np.sign(vals)
        boosted[over] = signs * (0.90 + 0.08 * np.tanh((np.abs(vals) - 0.90) / 0.08))

    return boosted.astype(np.float32, copy=False), trim_start / float(WHISPER_SAMPLE_RATE)


def _snap_segment_to_energy(seg: Dict[str, Any], conditioned_16k: np.ndarray) -> Dict[str, Any]:
    """
    Whisper with word_timestamps=False often anchors the first segment of a 30s window
    at 0.0s even after a multi-second pause. Snapping [start, end] inward to actual
    vocal energy onset/offset gives ~50ms timing accuracy with zero DTW GPU cost.
    """
    s_rel = max(0.0, float(seg.get("start") or 0.0))
    e_rel = max(s_rel, float(seg.get("end") or 0.0))
    if e_rel - s_rel < 0.6 or conditioned_16k.size == 0:
        return seg

    i0 = max(0, min(conditioned_16k.size, int(s_rel * WHISPER_SAMPLE_RATE)))
    i1 = max(i0, min(conditioned_16k.size, int(e_rel * WHISPER_SAMPLE_RATE)))
    window = conditioned_16k[i0:i1]
    hop = int(WHISPER_SAMPLE_RATE * 0.05)  # 50ms
    if window.size < hop * 4:
        return seg

    n_hops = window.size // hop
    frames = window[: n_hops * hop].reshape(n_hops, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    peak = float(np.percentile(rms, 90))
    if peak < 0.002:
        return seg

    gate = max(0.0025, peak * 0.08)
    active = np.flatnonzero(rms >= gate)
    if active.size == 0:
        return seg

    new_start = max(s_rel, s_rel + (int(active[0]) * hop) / float(WHISPER_SAMPLE_RATE) - 0.08)
    new_end = min(e_rel, s_rel + ((int(active[-1]) + 1) * hop) / float(WHISPER_SAMPLE_RATE) + 0.14)
    if new_end <= new_start + 0.25:
        return seg

    updated = dict(seg)
    updated["start"] = new_start
    updated["end"] = new_end
    return updated


def _split_long_segment_fast(
    seg: Dict[str, Any],
    chunk_start: float,
    chunk_end: float,
    max_chars: int = 105,
    max_dur: float = 6.5,
) -> List[Dict[str, Any]]:
    """
    Splits overly long Whisper segments at natural clause/punctuation boundaries
    and interpolates timing proportionally by character length (zero DTW GPU overhead).
    """
    text = str(seg.get("text") or "").strip()
    if not text:
        return []
    # Clamp pathological Whisper repetition loops (e.g. "no, no, no, no, no") before chunk splitting.
    text = re.sub(r"\b([a-zA-Z'’-]{1,14})(?:[\s,;]+\1\b){3,}", r"\1, \1", text, flags=re.IGNORECASE)
    text = re.sub(
        r"\b([a-zA-Z'’-]{1,12}\s+[a-zA-Z'’-]{1,12})(?:[\s,;]+\1\b){2,}",
        r"\1, \1",
        text,
        flags=re.IGNORECASE,
    )
    text = re.sub(r"\s+", " ", text).strip()
    if not text or HALLUCINATION_RE.match(text):
        return []

    # Skip segments Whisper itself flagged as near-certain silence.
    no_speech_prob = float(seg.get("no_speech_prob") or 0.0)
    avg_logprob = float(seg.get("avg_logprob") or 0.0)
    if no_speech_prob > 0.72 and avg_logprob < -0.95:
        return []

    s_abs = chunk_start + max(0.0, float(seg.get("start") or 0.0))
    e_abs = min(chunk_end, chunk_start + max(float(seg.get("end") or 0.0), float(seg.get("start") or 0.0) + 0.35))
    total_dur = e_abs - s_abs
    if total_dur <= 0.1:
        return []

    if len(text) <= max_chars and total_dur <= max_dur:
        return [{"start": round(s_abs, 3), "end": round(e_abs, 3), "text": text}]

    # Split into clauses at sentence/comma boundaries, falling back to word spaces.
    raw_clauses = [c.strip() for c in re.split(r"(?<=[.!?।。！？,;:])\s+", text) if c.strip()]
    pieces: List[str] = []
    for clause in (raw_clauses if len(raw_clauses) > 1 else text.split()):
        if not pieces:
            pieces.append(clause)
            continue
        candidate = f"{pieces[-1]} {clause}"
        if len(candidate) <= max_chars:
            pieces[-1] = candidate
        else:
            pieces.append(clause)

    pieces = [p for p in pieces if p and not HALLUCINATION_RE.match(p)]
    if len(pieces) <= 1:
        return [{"start": round(s_abs, 3), "end": round(e_abs, 3), "text": text}]

    total_chars = max(1, sum(len(p) for p in pieces))
    out: List[Dict[str, Any]] = []
    cursor_t = s_abs
    for idx, piece in enumerate(pieces):
        frac = len(piece) / float(total_chars)
        piece_end = e_abs if idx == len(pieces) - 1 else min(e_abs, cursor_t + max(0.35, total_dur * frac))
        if piece_end > cursor_t + 0.08:
            out.append({"start": round(cursor_t, 3), "end": round(piece_end, 3), "text": piece})
            cursor_t = piece_end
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
                video_id = (self.headers.get("X-Video-Id") or "").strip() or None

                payload = _mlx_executor.submit(
                    _transcribe_on_mlx_thread,
                    audio,
                    src_sr,
                    chunk_start,
                    chunk_end,
                    vocal_sep,
                    language,
                    video_id,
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
