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
import shutil
import subprocess
import tempfile
import threading
import traceback
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import unquote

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
_video_lang_votes: "OrderedDict[str, Tuple[str, int]]" = OrderedDict()

# Unconditional non-dialogue artifacts (captions watermarks, YouTube outros, stage tags, music notes).
STRICT_HALLUCINATION_RE = re.compile(
    r"^(?:"
    r"\[.*\]|"
    r"\(.*\)|"
    r"(?:thanks?|thank you)(?:\s+(?:so|very)\s+much)?\s+for\s+(?:watching|listening).*|"
    r"(?:please\s+)?(?:don't\s+forget\s+to\s+)?(?:like\s+and\s+)?subscribe(?:\s+to\s+(?:the|my|our)\s+channel)?[.!,?]*|"
    r"(?:subtitles?|captions?|transcribed)\s+by\b.*|"
    r".*\bamara\.org\b.*|"
    r"ご視聴ありがとうございました[.!。！]*|"
    r"チャンネル登録.*|"
    r"(?:字幕|翻訳)\s*[:：]?.*|"
    r"(?:优优独播剧场|明镜与点点).*|"
    r"MBC\s*뉴스.*|"
    r"[.\s,!?♪♫…—–-]+$"
    r")$",
    re.IGNORECASE,
)

# Short everyday lines that Whisper occasionally hallucinates on silence, but MUST be kept when spoken clearly.
AMBIGUOUS_SHORT_DIALOGUE_RE = re.compile(
    r"^(?:"
    r"thanks?|thank you(?:\s+(?:so|very)\s+much)?|"
    r"you|"
    r"bye(?:\s+bye)?|see you(?:\s+next\s+time)?|"
    r"mm-?hmm|uh-?huh|hmm"
    r")[.!,?]*$",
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


def _record_video_lang_observation(
    video_id: Optional[str],
    lang: Optional[str],
    prob: float,
    spoken_chars: int,
) -> None:
    if not video_id or not lang:
        return
    if prob >= 0.80 and spoken_chars >= 28:
        _set_cached_video_lang(video_id, lang)
        return
    if prob >= 0.55 and spoken_chars >= 12:
        with _state_lock:
            prev = _video_lang_votes.get(video_id)
            if prev and prev[0] == lang:
                count = prev[1] + 1
            else:
                count = 1
            _video_lang_votes[video_id] = (lang, count)
            _video_lang_votes.move_to_end(video_id)
            while len(_video_lang_votes) > 64:
                _video_lang_votes.popitem(last=False)
        if count >= 2:
            _set_cached_video_lang(video_id, lang)


def _detect_language_from_peak_window(conditioned_16k: np.ndarray) -> Tuple[Optional[str], float]:
    """
    Detects language from the highest-vocal-energy 30s window rather than the raw 0..30s
    intro (which often contains only music/sighs and misleads Whisper language ID).
    """
    from mlx_whisper.audio import N_FRAMES, N_SAMPLES, log_mel_spectrogram, pad_or_trim
    from mlx_whisper.transcribe import ModelHolder

    if conditioned_16k.size == 0:
        return None, 0.0

    model = ModelHolder.get_model(WHISPER_REPO, mx.float16)
    if not getattr(model, "is_multilingual", True):
        return "en", 1.0

    win_len = N_SAMPLES  # 30s at 16 kHz (480,000 samples)
    if conditioned_16k.size <= win_len:
        best_slice = conditioned_16k
    else:
        hop = WHISPER_SAMPLE_RATE * 2  # 2s stride
        best_offset = 0
        best_energy = -1.0
        for offset in range(0, conditioned_16k.size - win_len + 1, hop):
            seg = conditioned_16k[offset : offset + win_len]
            energy = float(np.mean(seg * seg))
            if energy > best_energy:
                best_energy = energy
                best_offset = offset
        best_slice = conditioned_16k[best_offset : best_offset + win_len]

    mel = log_mel_spectrogram(best_slice, n_mels=model.dims.n_mels, padding=N_SAMPLES)
    mel_segment = pad_or_trim(mel, N_FRAMES, axis=-2).astype(mx.float16)
    _, probs = model.detect_language(mel_segment)
    if not probs:
        return None, 0.0
    best_lang = max(probs, key=probs.get)
    return str(best_lang), float(probs[best_lang])


def _trim_active_bounds(
    audio_ch: np.ndarray,
    sr: int,
    rms_threshold: float,
    pad_sec: float = 0.30,
) -> Optional[Tuple[np.ndarray, float]]:
    """
    Trims leading and trailing dead silence across (C, T) audio while preserving
    exact multi-channel phase alignment. Returns (trimmed_audio_ch, start_offset_sec) or None.
    """
    if audio_ch.ndim == 1:
        audio_ch = audio_ch[None, :]
    total_samples = audio_ch.shape[1]
    frame_len = max(160, int(sr * 0.1))  # 100ms frames
    if total_samples < frame_len:
        rms = float(np.sqrt(np.mean(audio_ch * audio_ch))) if total_samples > 0 else 0.0
        return (audio_ch, 0.0) if rms >= rms_threshold else None

    n_frames = total_samples // frame_len
    trimmed_view = audio_ch[:, : n_frames * frame_len].reshape(audio_ch.shape[0], n_frames, frame_len)
    frame_rms = np.sqrt(np.mean(trimmed_view * trimmed_view, axis=(0, 2)))
    active_indices = np.flatnonzero(frame_rms >= rms_threshold)
    if active_indices.size == 0:
        tail = audio_ch[:, n_frames * frame_len :]
        if tail.size > 0 and float(np.sqrt(np.mean(tail * tail))) >= rms_threshold:
            active_indices = np.array([n_frames - 1])
        else:
            return None

    pad_samples = int(sr * pad_sec)
    start_sample = max(0, int(active_indices[0]) * frame_len - pad_samples)
    end_sample = min(total_samples, int(active_indices[-1] + 1) * frame_len + pad_samples)
    if end_sample - start_sample < int(sr * 0.18):
        return None

    return audio_ch[:, start_sample:end_sample], start_sample / float(sr)


def _sanitize_initial_prompt(raw_prompt: Optional[str]) -> Optional[str]:
    if not raw_prompt:
        return None
    cleaned = re.sub(r"\s+", " ", raw_prompt).strip()
    if len(cleaned) < 4 or STRICT_HALLUCINATION_RE.match(cleaned):
        return None
    return cleaned[-180:]


def _transcribe_on_mlx_thread(
    audio_ch: np.ndarray,
    src_sr: int,
    chunk_start: float,
    chunk_end: float,
    vocal_sep: bool,
    language: Optional[str],
    video_id: Optional[str] = None,
    initial_prompt: Optional[str] = None,
) -> Dict[str, Any]:
    global _loading, _last_error
    import mlx_whisper

    with _state_lock:
        _loading = not _whisper_loaded or (vocal_sep and not _demucs_loaded)
        _last_error = None
    try:
        _ensure_whisper_loaded()

        # 1) Pre-trim outer dead silence (using sensitive threshold so soft whispers survive).
        pre_trimmed = _trim_active_bounds(audio_ch, src_sr, rms_threshold=0.00042, pad_sec=0.30)
        if pre_trimmed is None:
            return {
                "segments": [],
                "language": None,
                "vocal_isolated": vocal_sep,
            }
        active_audio_ch, pre_offset_sec = pre_trimmed
        clean_prompt = _sanitize_initial_prompt(initial_prompt)

        # 2) Vocal separation + soft-whisper conditioning (with 1 safe retry on transient Metal GPU timeout).
        def _run_asr_pipeline():
            if vocal_sep:
                vocals_16k = _isolate_vocals_mlx(active_audio_ch, src_sr)
                conditioned_res = _condition_isolated_vocals(vocals_16k)
            else:
                mono_in = active_audio_ch.mean(axis=0) if active_audio_ch.shape[0] > 1 else active_audio_ch[0]
                resampled = _resample_audio(mono_in, src_sr, WHISPER_SAMPLE_RATE)
                conditioned_res = _condition_isolated_vocals(resampled)

            if conditioned_res is None:
                return None, None, None, None, 0.0

            conditioned, vocal_offset_sec = conditioned_res
            effective_start = chunk_start + pre_offset_sec + vocal_offset_sec

            resolved_lang = language if language is not None else _get_cached_video_lang(video_id)
            lang_prob = 1.0 if resolved_lang is not None else 0.0
            if resolved_lang is None:
                det_lang, det_prob = _detect_language_from_peak_window(conditioned)
                lang_prob = det_prob
                if det_lang and det_prob >= 0.45:
                    resolved_lang = det_lang

            transcribe_kwargs: Dict[str, Any] = {
                "path_or_hf_repo": WHISPER_REPO,
                "fp16": True,
                "word_timestamps": False,
                "condition_on_previous_text": True,
                "no_speech_threshold": 0.60,
                "logprob_threshold": -0.85,
                "compression_ratio_threshold": 2.2,
                "temperature": (0.0, 0.2, 0.4, 0.6),
                "best_of": 5,
            }
            if resolved_lang is not None:
                transcribe_kwargs["language"] = resolved_lang
            if clean_prompt is not None:
                transcribe_kwargs["initial_prompt"] = clean_prompt

            result = mlx_whisper.transcribe(conditioned, **transcribe_kwargs)
            return result, conditioned, effective_start, resolved_lang, lang_prob

        try:
            result, conditioned, effective_start, resolved_lang, lang_prob = _run_asr_pipeline()
        except RuntimeError as gpu_err:
            if "Timeout" in str(gpu_err) or "kIOGPU" in str(gpu_err):
                _clear_mlx_cache()
                import time
                time.sleep(0.35)
                result, conditioned, effective_start, resolved_lang, lang_prob = _run_asr_pipeline()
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

        detected_lang = result.get("language") or resolved_lang
    finally:
        with _state_lock:
            _loading = False

    segments_out: List[Dict[str, Any]] = []
    for seg in result.get("segments") or []:
        tightened = _snap_segment_to_energy(seg, conditioned)
        seg_rms = _compute_segment_vocal_rms(tightened, conditioned)
        segments_out.extend(
            _split_long_segment_fast(tightened, effective_start, chunk_end, seg_vocal_rms=seg_rms)
        )

    if language is None and detected_lang and segments_out:
        spoken_chars = sum(len(s.get("text") or "") for s in segments_out)
        _record_video_lang_observation(video_id, str(detected_lang), lang_prob, spoken_chars)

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


def _isolate_vocals_mlx(audio_ch: np.ndarray, src_sr: int) -> np.ndarray:
    if audio_ch.ndim == 1:
        audio_ch = audio_ch[None, :]
    in_samples = audio_ch.shape[1]
    if in_samples == 0:
        return np.zeros(0, dtype=np.float32)

    sep = _get_separator()
    target_sr = int(getattr(sep, "samplerate", 44100))
    if src_sr == target_sr:
        wav_in = audio_ch.astype(np.float32, copy=False)
    else:
        wav_in = np.stack(
            [_resample_audio(audio_ch[c], src_sr, target_sr) for c in range(audio_ch.shape[0])],
            axis=0,
        )
    if wav_in.shape[1] == 0:
        return np.zeros(0, dtype=np.float32)

    _, stems = sep.separate_tensor(wav_in)
    vocals = np.asarray(stems["vocals"], dtype=np.float32)
    if vocals.ndim == 2:
        vocals = vocals.mean(axis=0)
    vocals_16k = _resample_audio(vocals, target_sr, WHISPER_SAMPLE_RATE)
    # Match exact length at 16 kHz to preserve timestamps seamlessly.
    expected_len = int(round(in_samples * (WHISPER_SAMPLE_RATE / float(src_sr))))
    if expected_len > 0:
        if vocals_16k.size > expected_len:
            vocals_16k = vocals_16k[:expected_len]
        elif vocals_16k.size < expected_len:
            vocals_16k = np.pad(vocals_16k, (0, expected_len - vocals_16k.size))
    return vocals_16k


def _condition_isolated_vocals(audio_16k: np.ndarray) -> Optional[Tuple[np.ndarray, float]]:
    """
    Duration-invariant isolated vocal conditioning:
      1) Uses top-K 100ms speech-burst detection (~0.3s) so a short whispered word inside
         a 60s silent scene is NEVER dropped by a 95th-percentile filter.
      2) Boosts soft whispered phrases up to 7.5x while capping speech_gate so quiet replies
         in loud dialogue scenes stay crisp.
      3) Smoothly attenuates sustained dead-silence zones (>= 0.45s away from any voice) to
         prevent residual Demucs BGM ghosts from triggering Whisper hallucinations.
    """
    if audio_16k.size < int(WHISPER_SAMPLE_RATE * 0.20):
        return None

    frame_len = int(WHISPER_SAMPLE_RATE * 0.1)  # 100ms
    hop_len = frame_len // 2  # 50ms hop
    if audio_16k.size <= frame_len:
        rms = float(np.sqrt(np.mean(audio_16k * audio_16k)))
        return (audio_16k, 0.0) if rms >= 0.00075 else None

    sq_cumsum = np.concatenate(([0.0], np.cumsum(audio_16k.astype(np.float64) ** 2)))
    starts = np.arange(0, audio_16k.size - frame_len + 1, hop_len)
    ends = starts + frame_len
    frame_rms = np.sqrt((sq_cumsum[ends] - sq_cumsum[starts]) / frame_len).astype(np.float32)
    frame_centers = ((starts + ends) * 0.5).astype(np.float32)

    sorted_rms = np.sort(frame_rms)
    # 6th loudest 50ms-hop frame (~0.30s of vocal energy) => independent of chunk duration.
    burst_idx = max(0, sorted_rms.size - min(6, sorted_rms.size))
    burst_rms = float(sorted_rms[burst_idx])
    if burst_rms < 0.00075:
        return None

    rms95 = float(np.percentile(frame_rms, 95))
    floor_rms = float(np.percentile(frame_rms, 18))
    # Cap speech_gate at 0.0045 so quiet replies inside speech-dense chunks aren't treated as noise!
    speech_gate = max(0.00095, min(0.0045, floor_rms * 2.2))
    trim_gate = max(speech_gate, min(0.0055, max(rms95, burst_rms) * 0.03))

    active_frames = np.flatnonzero(frame_rms >= trim_gate)
    if active_frames.size == 0:
        active_frames = np.flatnonzero(frame_rms >= speech_gate)
    if active_frames.size == 0:
        return None

    pad_samples = int(WHISPER_SAMPLE_RATE * 0.32)
    trim_start = max(0, int(starts[active_frames[0]]) - pad_samples)
    trim_end = min(audio_16k.size, int(ends[active_frames[-1]]) + pad_samples)
    if trim_end - trim_start < int(WHISPER_SAMPLE_RATE * 0.20):
        return None

    target_rms = 0.085
    max_gain = 8.5
    desired_gains = np.ones_like(frame_rms)
    boost_mask = (frame_rms >= speech_gate) & (frame_rms < target_rms)
    desired_gains[boost_mask] = np.minimum(
        max_gain,
        target_rms / np.maximum(frame_rms[boost_mask], 1e-6),
    )

    # Soft noise-gate ONLY inside sustained dead zones (>= 250ms away from any vocal frame).
    near_voice = (frame_rms >= speech_gate * 0.78).astype(np.int32)
    dilated_voice = np.convolve(near_voice, np.ones(11, dtype=np.int32), mode="same") > 0
    dead_zone_mask = (~dilated_voice) & (frame_rms < speech_gate * 0.68)
    desired_gains[dead_zone_mask] = 0.10

    kernel = np.array([0.08, 0.14, 0.20, 0.24, 0.20, 0.14, 0.08], dtype=np.float32)
    kernel /= float(np.sum(kernel))
    smooth_gains = np.convolve(np.pad(desired_gains, 3, mode="edge"), kernel, mode="valid")[
        : frame_rms.size
    ]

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


def _compute_segment_vocal_rms(seg: Dict[str, Any], conditioned_16k: np.ndarray) -> float:
    if conditioned_16k.size == 0:
        return 0.0
    s_rel = max(0.0, float(seg.get("start") or 0.0))
    e_rel = max(s_rel + 0.05, float(seg.get("end") or 0.0))
    i0 = max(0, min(conditioned_16k.size - 1, int(s_rel * WHISPER_SAMPLE_RATE)))
    i1 = max(i0 + 1, min(conditioned_16k.size, int(e_rel * WHISPER_SAMPLE_RATE)))
    window = conditioned_16k[i0:i1]
    hop = int(WHISPER_SAMPLE_RATE * 0.05)
    if window.size < hop * 2:
        return float(np.sqrt(np.mean(window * window)))
    n_hops = window.size // hop
    frames = window[: n_hops * hop].reshape(n_hops, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    return float(np.percentile(rms, 85))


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


def _is_rejected_hallucination(
    text: str,
    no_speech_prob: float,
    avg_logprob: float,
    compression_ratio: float,
    seg_vocal_rms: Optional[float],
) -> bool:
    if not text or STRICT_HALLUCINATION_RE.match(text):
        return True
    if compression_ratio > 2.65 or avg_logprob < -1.30:
        return True
    if no_speech_prob > 0.65 and avg_logprob < -0.80:
        return True
    if seg_vocal_rms is not None and seg_vocal_rms < 0.0016 and no_speech_prob > 0.35:
        return True
    if AMBIGUOUS_SHORT_DIALOGUE_RE.match(text):
        # Keep genuine spoken lines ("Thank you!", "Bye!", "See you!"); drop only weak/silent phantoms.
        low_vocal = seg_vocal_rms is not None and seg_vocal_rms < 0.0035
        if no_speech_prob > 0.48 or avg_logprob < -0.82 or low_vocal:
            return True
    return False


def _split_long_segment_fast(
    seg: Dict[str, Any],
    chunk_start: float,
    chunk_end: float,
    max_chars: int = 105,
    max_dur: float = 6.5,
    seg_vocal_rms: Optional[float] = None,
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

    no_speech_prob = float(seg.get("no_speech_prob") or 0.0)
    avg_logprob = float(seg.get("avg_logprob") or 0.0)
    compression_ratio = float(seg.get("compression_ratio") or 1.0)
    if _is_rejected_hallucination(
        text,
        no_speech_prob=no_speech_prob,
        avg_logprob=avg_logprob,
        compression_ratio=compression_ratio,
        seg_vocal_rms=seg_vocal_rms,
    ):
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

    pieces = [p for p in pieces if p and not STRICT_HALLUCINATION_RE.match(p)]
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


def _find_ffmpeg_bin() -> Optional[str]:
    for candidate in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", shutil.which("ffmpeg")):
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _decode_audio_slice_with_ffmpeg(
    container_bytes: bytes,
    target_sr: int,
    channels: int,
    duration_sec: float,
    trim_lead_sec: float = 0.0,
) -> bytes:
    ffmpeg_bin = _find_ffmpeg_bin()
    if not ffmpeg_bin:
        raise RuntimeError("Local ffmpeg binary not found for resilient audio fallback.")

    target_sr = max(8000, min(48000, int(target_sr)))
    channels = 2 if int(channels) == 2 else 1
    duration_sec = max(0.05, min(180.0, float(duration_sec)))
    trim_lead_sec = max(0.0, min(15.0, float(trim_lead_sec)))
    expected_frames = max(1, int(round(duration_sec * target_sr)))

    fd, tmp_path = tempfile.mkstemp(prefix="quikplay-slice-", suffix=".mkv")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(container_bytes)

        af_chain = (
            f"aresample=async=1000:first_pts=0,"
            f"atrim=start={trim_lead_sec:.4f}:duration={duration_sec:.4f},"
            f"asetpts=PTS-STARTPTS,"
            f"apad=whole_dur={duration_sec:.4f},"
            f"highpass=f=55"
        )
        cmd = [
            ffmpeg_bin,
            "-nostdin",
            "-v",
            "error",
            "-err_detect",
            "ignore_err",
            "-i",
            tmp_path,
            "-vn",
            "-af",
            af_chain,
            "-f",
            "f32le",
            "-ac",
            str(channels),
            "-ar",
            str(target_sr),
            "pipe:1",
        ]
        proc = subprocess.run(cmd, capture_output=True, timeout=45)
        raw_samples = np.frombuffer(proc.stdout, dtype=np.float32)
        if raw_samples.size == 0 and proc.returncode != 0:
            err_msg = proc.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(err_msg or f"ffmpeg exited with code {proc.returncode}")

        if channels == 2:
            n_frames = raw_samples.size // 2
            interleaved = raw_samples[: n_frames * 2].reshape(n_frames, 2)
            if n_frames > expected_frames:
                interleaved = interleaved[:expected_frames]
            elif n_frames < expected_frames:
                interleaved = np.pad(interleaved, ((0, expected_frames - n_frames), (0, 0)))
            planar = np.ascontiguousarray(interleaved.T, dtype=np.float32)
            return planar.tobytes()

        mono = raw_samples.copy()
        if mono.size > expected_frames:
            mono = mono[:expected_frames]
        elif mono.size < expected_frames:
            mono = np.pad(mono, (0, expected_frames - mono.size))
        return np.ascontiguousarray(mono, dtype=np.float32).tobytes()
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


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

        if path == "/decode_audio":
            try:
                content_len = int(self.headers.get("Content-Length") or "0")
                if content_len <= 0 or content_len > 24 * 1024 * 1024:
                    self._send_json(400, {"error": "Invalid audio slice payload size"})
                    return
                slice_bytes = self.rfile.read(content_len)
                target_sr = int(self.headers.get("X-Target-Sample-Rate") or "44100")
                channels = int(self.headers.get("X-Target-Channels") or "2")
                duration_sec = float(self.headers.get("X-Duration") or "60")
                trim_lead_sec = float(self.headers.get("X-Trim-Lead") or "0")

                pcm_bytes = _decode_audio_slice_with_ffmpeg(
                    slice_bytes,
                    target_sr=target_sr,
                    channels=channels,
                    duration_sec=duration_sec,
                    trim_lead_sec=trim_lead_sec,
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(pcm_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(pcm_bytes)
            except BrokenPipeError:
                pass
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if path == "/transcribe":
            try:
                content_len = int(self.headers.get("Content-Length") or "0")
                if content_len <= 0 or content_len > 48 * 1024 * 1024:
                    self._send_json(400, {"error": "Invalid audio payload size"})
                    return
                pcm_bytes = self.rfile.read(content_len)
                audio = np.frombuffer(pcm_bytes, dtype=np.float32).copy()
                if audio.size == 0:
                    self._send_json(200, {"segments": [], "language": None, "vocal_isolated": False})
                    return

                src_sr = int(self.headers.get("X-Sample-Rate") or str(WHISPER_SAMPLE_RATE))
                req_channels = max(1, min(2, int(self.headers.get("X-Channels") or "1")))
                if req_channels == 2 and audio.size % 2 == 0:
                    audio_ch = audio.reshape(2, -1)
                else:
                    audio_ch = audio.reshape(1, -1)

                chunk_start = float(self.headers.get("X-Chunk-Start") or "0")
                chunk_dur = audio_ch.shape[1] / float(max(1, src_sr))
                chunk_end = float(self.headers.get("X-Chunk-End") or str(chunk_start + chunk_dur))
                vocal_sep = (self.headers.get("X-Vocal-Separate") or "1") != "0"
                req_lang = (self.headers.get("X-Language") or "auto").strip().lower()
                language = None if req_lang in ("", "auto") else req_lang
                video_id = (self.headers.get("X-Video-Id") or "").strip() or None
                raw_prompt = (self.headers.get("X-Initial-Prompt") or "").strip()
                initial_prompt = unquote(raw_prompt) if raw_prompt else None

                payload = _mlx_executor.submit(
                    _transcribe_on_mlx_thread,
                    audio_ch,
                    src_sr,
                    chunk_start,
                    chunk_end,
                    vocal_sep,
                    language,
                    video_id,
                    initial_prompt,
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
