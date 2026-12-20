import {
  ALL_FORMATS,
  AudioBufferSink,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  MkvOutputFormat,
  Output,
  type InputAudioTrack,
} from 'mediabunny';

export const WHISPER_SAMPLE_RATE = 16000;
export const DEMUCS_SAMPLE_RATE = 44100;
const FALLBACK_DECODE_MAX_BYTES = 350 * 1024 * 1024;
const SILENCE_RMS_THRESHOLD = 0.0011;

export interface AudioExtractOptions {
  rawUncompressed?: boolean;
  fullBandStereo?: boolean;
}

export interface ExtractedAudioChunk {
  /** Mono [T] when channels === 1, or planar stereo [L_0..L_{T-1}, R_0..R_{T-1}] when channels === 2. */
  audio: Float32Array;
  sampleRate: number;
  channels: 1 | 2;
  actualStart: number;
  actualEnd: number;
  hasSpeechEnergy: boolean;
}

/**
 * Mixes a decoded WebCodecs/WebAudio AudioBuffer slice into planar stereo (2xT) or mono (1xT).
 * For 5.1 / 7.1 surround tracks (WebAudio standard layout: L, R, C, LFE, SL, SR, ...),
 * uses ITU-R BS.775 dialogue-weighted downmixing that preserves Center speech clarity
 * and drops the LFE subwoofer channel so bass rumble never masks voices.
 */
function mixAudioBufferSlice(
  buffer: AudioBuffer,
  bufferStartSec: number,
  targetStartSec: number,
  targetEndSec: number,
  destL: Float32Array,
  destR: Float32Array | null,
  destSampleRate: number,
): void {
  const bufferDuration = buffer.duration;
  const overlapStart = Math.max(targetStartSec, bufferStartSec);
  const overlapEnd = Math.min(targetEndSec, bufferStartSec + bufferDuration);
  if (overlapEnd <= overlapStart) return;

  const srcRate = buffer.sampleRate;
  const srcStartSample = Math.max(0, Math.floor((overlapStart - bufferStartSec) * srcRate));
  const srcEndSample = Math.min(
    buffer.length,
    Math.ceil((overlapEnd - bufferStartSec) * srcRate),
  );
  const copyLength = srcEndSample - srcStartSample;
  if (copyLength <= 0) return;

  const destOffset = Math.max(0, Math.round((overlapStart - targetStartSec) * destSampleRate));
  const usableLength = Math.min(copyLength, destL.length - destOffset);
  if (usableLength <= 0) return;

  const channelCount = buffer.numberOfChannels;
  if (channelCount === 1) {
    const ch0 = buffer.getChannelData(0);
    for (let i = 0; i < usableLength; i++) {
      const s = ch0[srcStartSample + i];
      destL[destOffset + i] = s;
      if (destR) destR[destOffset + i] = s;
    }
    return;
  }

  if (channelCount === 2) {
    const chL = buffer.getChannelData(0);
    const chR = buffer.getChannelData(1);
    if (destR) {
      for (let i = 0; i < usableLength; i++) {
        const idx = srcStartSample + i;
        destL[destOffset + i] = chL[idx];
        destR[destOffset + i] = chR[idx];
      }
    } else {
      for (let i = 0; i < usableLength; i++) {
        const idx = srcStartSample + i;
        destL[destOffset + i] = (chL[idx] + chR[idx]) * 0.5;
      }
    }
    return;
  }

  // Surround downmix (3.0, 4.0, 5.1, 7.1): prioritize Center dialogue & exclude LFE (ch3 in >=6ch).
  const channels: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) {
    channels.push(buffer.getChannelData(c));
  }

  if (channelCount >= 6) {
    // Standard 5.1/7.1 order: 0=L, 1=R, 2=C, 3=LFE (dropped), 4=SL, 5=SR, 6=SBL, 7=SBR
    const cWeight = 0.85;
    const frontWeight = 0.65;
    const surWeight = 0.35;
    const norm = 1 / (frontWeight + cWeight + surWeight * (channelCount >= 8 ? 2 : 1));
    for (let i = 0; i < usableLength; i++) {
      const idx = srcStartSample + i;
      const cVal = channels[2][idx] * cWeight;
      let left = channels[0][idx] * frontWeight + cVal + channels[4][idx] * surWeight;
      let right = channels[1][idx] * frontWeight + cVal + channels[5][idx] * surWeight;
      if (channelCount >= 8) {
        left += channels[6][idx] * surWeight;
        right += channels[7][idx] * surWeight;
      }
      left *= norm;
      right *= norm;
      if (destR) {
        destL[destOffset + i] = left;
        destR[destOffset + i] = right;
      } else {
        destL[destOffset + i] = (left + right) * 0.5;
      }
    }
    return;
  }

  if (channelCount === 3) {
    // 3.0 (L, R, C)
    const norm = 1 / 1.7071;
    for (let i = 0; i < usableLength; i++) {
      const idx = srcStartSample + i;
      const cVal = channels[2][idx] * 0.7071;
      const left = (channels[0][idx] + cVal) * norm;
      const right = (channels[1][idx] + cVal) * norm;
      if (destR) {
        destL[destOffset + i] = left;
        destR[destOffset + i] = right;
      } else {
        destL[destOffset + i] = (left + right) * 0.5;
      }
    }
    return;
  }

  const invChannels = 1 / channelCount;
  for (let i = 0; i < usableLength; i++) {
    let sum = 0;
    const srcIdx = srcStartSample + i;
    for (let c = 0; c < channelCount; c++) {
      sum += channels[c][srcIdx];
    }
    const mono = sum * invChannels;
    destL[destOffset + i] = mono;
    if (destR) destR[destOffset + i] = mono;
  }
}

const HIGHPASS_CUTOFF_HZ = 100;
const LOWPASS_CUTOFF_HZ = 6800;
const TARGET_SPEECH_RMS = 0.065;
const MAX_NORMALIZE_GAIN = 2.8;

async function conditionAndResampleAudio(
  leftSamples: Float32Array,
  rightSamples: Float32Array | null,
  sourceSampleRate: number,
  options: AudioExtractOptions = {},
): Promise<{ audio: Float32Array; sampleRate: number; channels: 1 | 2 }> {
  const wantStereo = Boolean(options.fullBandStereo && rightSamples);
  const dstRate = options.fullBandStereo ? DEMUCS_SAMPLE_RATE : WHISPER_SAMPLE_RATE;
  const outChannels: 1 | 2 = wantStereo ? 2 : 1;

  if (leftSamples.length === 0) {
    return { audio: leftSamples, sampleRate: dstRate, channels: 1 };
  }

  const targetLength = Math.max(
    1,
    Math.ceil((leftSamples.length / sourceSampleRate) * dstRate),
  );
  const offlineCtx = new OfflineAudioContext(outChannels, targetLength, dstRate);
  const srcBuffer = offlineCtx.createBuffer(outChannels, leftSamples.length, sourceSampleRate);
  srcBuffer.getChannelData(0).set(leftSamples);
  if (wantStereo && rightSamples) {
    srcBuffer.getChannelData(1).set(rightSamples);
  }

  const source = offlineCtx.createBufferSource();
  source.buffer = srcBuffer;

  if (options.rawUncompressed || options.fullBandStereo) {
    // Preserve full natural dynamics and upper spectrum (0-22 kHz at 44.1 kHz) for Demucs MLX.
    const subsonicFilter = offlineCtx.createBiquadFilter();
    subsonicFilter.type = 'highpass';
    subsonicFilter.frequency.value = 55;
    subsonicFilter.Q.value = 0.707;
    source.connect(subsonicFilter);
    subsonicFilter.connect(offlineCtx.destination);
  } else {
    const highPass = offlineCtx.createBiquadFilter();
    highPass.type = 'highpass';
    highPass.frequency.value = HIGHPASS_CUTOFF_HZ;
    highPass.Q.value = 0.707;

    const lowPass = offlineCtx.createBiquadFilter();
    lowPass.type = 'lowpass';
    lowPass.frequency.value = LOWPASS_CUTOFF_HZ;
    lowPass.Q.value = 0.707;

    const compressor = offlineCtx.createDynamicsCompressor();
    compressor.threshold.value = -32;
    compressor.knee.value = 18;
    compressor.ratio.value = 2.8;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.14;

    source.connect(highPass);
    highPass.connect(lowPass);
    lowPass.connect(compressor);
    compressor.connect(offlineCtx.destination);
  }
  source.start(0);

  const rendered = await offlineCtx.startRendering();
  if (outChannels === 2) {
    const ch0 = rendered.getChannelData(0);
    const ch1 = rendered.getChannelData(1);
    const planar = new Float32Array(ch0.length * 2);
    planar.set(ch0, 0);
    planar.set(ch1, ch0.length);
    return { audio: planar, sampleRate: dstRate, channels: 2 };
  }
  return {
    audio: new Float32Array(rendered.getChannelData(0)),
    sampleRate: dstRate,
    channels: 1,
  };
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Duration-invariant speech burst detector over 100ms frames.
 * Using top-K frames (>= 300-400ms of active energy) instead of the 95th percentile
 * ensures a short 0.5s whispered word inside an otherwise silent 60s scene is NEVER
 * discarded, while single-frame (<100ms) clicks/pops are still ignored.
 */
function computeSpeechFrameStats(
  left: Float32Array,
  right: Float32Array | null,
  sampleRate: number,
): {
  rms85: number;
  rms95: number;
  burstRms: number;
} {
  const frameSize = Math.max(160, Math.round(sampleRate * 0.1));
  if (left.length < frameSize) {
    const r = right ? Math.max(computeRms(left), computeRms(right)) : computeRms(left);
    return { rms85: r, rms95: r, burstRms: r };
  }
  const frameRms: number[] = [];
  for (let offset = 0; offset + frameSize <= left.length; offset += frameSize) {
    let sumSq = 0;
    if (right) {
      for (let i = offset; i < offset + frameSize; i++) {
        const m = (left[i] + right[i]) * 0.5;
        const side = (left[i] - right[i]) * 0.25;
        sumSq += m * m + side * side;
      }
    } else {
      for (let i = offset; i < offset + frameSize; i++) {
        const v = left[i];
        sumSq += v * v;
      }
    }
    frameRms.push(Math.sqrt(sumSq / frameSize));
  }
  frameRms.sort((a, b) => a - b);
  const idx85 = Math.min(frameRms.length - 1, Math.floor(frameRms.length * 0.85));
  const idx95 = Math.min(frameRms.length - 1, Math.floor(frameRms.length * 0.95));
  // 3rd loudest 100ms frame => requires >= 0.3s of speech energy regardless of chunk length.
  const burstIdx = Math.max(0, frameRms.length - Math.min(3, frameRms.length));
  return {
    rms85: frameRms[idx85],
    rms95: frameRms[idx95],
    burstRms: frameRms[burstIdx],
  };
}

/**
 * Applies restrained pre-VAD gain only when overall chunk speech is quiet
 * (per-span Whisper normalization is performed later in MLX vocal conditioning).
 */
function normalizeSpeechLevel(samples: Float32Array, speechRms: number): void {
  if (speechRms < SILENCE_RMS_THRESHOLD || speechRms >= TARGET_SPEECH_RMS) return;
  const gain = Math.min(MAX_NORMALIZE_GAIN, TARGET_SPEECH_RMS / speechRms);
  if (gain <= 1.05) return;

  for (let i = 0; i < samples.length; i++) {
    const scaled = samples[i] * gain;
    const abs = Math.abs(scaled);
    if (abs <= 0.9) {
      samples[i] = scaled;
    } else {
      const sign = scaled < 0 ? -1 : 1;
      samples[i] = sign * (0.9 + 0.08 * Math.tanh((abs - 0.9) / 0.08));
    }
  }
}

async function finalizeExtractedChunk(
  leftBuffer: Float32Array,
  rightBuffer: Float32Array | null,
  sourceRate: number,
  actualStart: number,
  actualEnd: number,
  options: AudioExtractOptions = {},
): Promise<ExtractedAudioChunk> {
  const dstRate = options.fullBandStereo ? DEMUCS_SAMPLE_RATE : WHISPER_SAMPLE_RATE;
  const preCheck = computeSpeechFrameStats(leftBuffer, rightBuffer, sourceRate);
  const silenceFactor = options.rawUncompressed || options.fullBandStereo ? 0.35 : 0.80;
  if (preCheck.burstRms < SILENCE_RMS_THRESHOLD * silenceFactor) {
    return {
      audio: new Float32Array(0),
      sampleRate: dstRate,
      channels: 1,
      actualStart,
      actualEnd,
      hasSpeechEnergy: false,
    };
  }

  const { audio, sampleRate, channels } = await conditionAndResampleAudio(
    leftBuffer,
    rightBuffer,
    sourceRate,
    options,
  );
  const perChLen = channels === 2 ? audio.length >>> 1 : audio.length;
  const leftView = channels === 2 ? audio.subarray(0, perChLen) : audio;
  const rightView = channels === 2 ? audio.subarray(perChLen) : null;
  const stats = computeSpeechFrameStats(leftView, rightView, sampleRate);
  const hasSpeechEnergy = stats.burstRms >= SILENCE_RMS_THRESHOLD * silenceFactor;
  if (hasSpeechEnergy && !options.rawUncompressed && !options.fullBandStereo && channels === 1) {
    normalizeSpeechLevel(audio, Math.max(stats.rms85, stats.rms95 * 0.7));
  }
  return {
    audio,
    sampleRate,
    channels,
    actualStart,
    actualEnd,
    hasSpeechEnergy,
  };
}

/**
 * Finds the deepest natural pause (>= 200ms low-energy valley) near the end of an
 * extracted chunk so chunk boundaries fall cleanly between sentences instead of
 * slicing spoken words in half.
 */
export function trimChunkAtNaturalPause(
  chunk: ExtractedAudioChunk,
  options: { minKeepSec?: number; searchTailSec?: number } = {},
): { chunk: ExtractedAudioChunk; foundCleanPause: boolean } {
  const duration = chunk.actualEnd - chunk.actualStart;
  const minKeepSec = options.minKeepSec ?? 42;
  const searchTailSec = options.searchTailSec ?? 14;
  if (!chunk.hasSpeechEnergy || chunk.audio.length === 0 || duration <= minKeepSec + 1.5) {
    return { chunk, foundCleanPause: false };
  }

  const sr = chunk.sampleRate;
  const perChLen = chunk.channels === 2 ? chunk.audio.length >>> 1 : chunk.audio.length;
  const left = chunk.channels === 2 ? chunk.audio.subarray(0, perChLen) : chunk.audio;
  const right = chunk.channels === 2 ? chunk.audio.subarray(perChLen) : null;

  const hopSamples = Math.max(160, Math.round(sr * 0.05)); // 50ms hops
  const searchStartSec = Math.max(minKeepSec, duration - searchTailSec);
  const searchEndSec = Math.max(searchStartSec, duration - 0.30);
  const startSample = Math.max(0, Math.floor(searchStartSec * sr));
  const endSample = Math.min(perChLen, Math.floor(searchEndSec * sr));
  const nFrames = Math.floor((endSample - startSample) / hopSamples);
  if (nFrames < 8) {
    return { chunk, foundCleanPause: false };
  }

  const frameRms = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    const base = startSample + f * hopSamples;
    let sumSq = 0;
    if (right) {
      for (let i = base; i < base + hopSamples; i++) {
        const m = (left[i] + right[i]) * 0.5;
        sumSq += m * m;
      }
    } else {
      for (let i = base; i < base + hopSamples; i++) {
        const v = left[i];
        sumSq += v * v;
      }
    }
    frameRms[f] = Math.sqrt(sumSq / hopSamples);
  }

  const sorted = Array.from(frameRms).sort((a, b) => a - b);
  const refPeak = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.85))] ?? 0;

  // Look for the quietest 200ms (4 consecutive 50ms hops) valley, slightly favoring later splits.
  const valleyWidth = 4;
  let bestFrameIdx = -1;
  let bestScore = Infinity;
  let bestValleyMax = Infinity;

  for (let f = 0; f <= nFrames - valleyWidth; f++) {
    let valleyMax = 0;
    let valleyMean = 0;
    for (let k = 0; k < valleyWidth; k++) {
      const r = frameRms[f + k];
      if (r > valleyMax) valleyMax = r;
      valleyMean += r;
    }
    valleyMean /= valleyWidth;
    const progressBonus = (f / nFrames) * 0.0004;
    const score = valleyMean * 0.6 + valleyMax * 0.4 - progressBonus;
    if (score < bestScore) {
      bestScore = score;
      bestFrameIdx = f;
      bestValleyMax = valleyMax;
    }
  }

  const pauseGate = Math.max(0.0045, refPeak * 0.16);
  if (bestFrameIdx < 0 || bestValleyMax > pauseGate) {
    return { chunk, foundCleanPause: false };
  }

  const splitSample = Math.min(
    perChLen,
    startSample + (bestFrameIdx + (valleyWidth >> 1)) * hopSamples,
  );
  if (splitSample < Math.floor(minKeepSec * sr)) {
    return { chunk, foundCleanPause: false };
  }

  let slicedAudio: Float32Array;
  if (chunk.channels === 2 && right) {
    slicedAudio = new Float32Array(splitSample * 2);
    slicedAudio.set(left.subarray(0, splitSample), 0);
    slicedAudio.set(right.subarray(0, splitSample), splitSample);
  } else {
    slicedAudio = left.slice(0, splitSample);
  }

  return {
    chunk: {
      ...chunk,
      audio: slicedAudio,
      actualEnd: chunk.actualStart + splitSample / sr,
    },
    foundCleanPause: true,
  };
}

/**
 * Lazily extracts 16kHz mono audio slices from a local video File using
 * Mediabunny + WebCodecs (byte-range streaming, low RAM), with an
 * AudioContext fallback for smaller files using unsupported containers.
 */
export class VideoAudioExtractor {
  private readonly file: File;
  private input: Input | null = null;
  private audioTrack: InputAudioTrack | null = null;
  private sink: AudioBufferSink | null = null;
  private fallbackBuffer: AudioBuffer | null = null;
  private initPromise: Promise<void> | null = null;
  private readLock: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(file: File) {
    this.file = file;
  }

  private withReadLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.readLock.then(fn, fn);
    this.readLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.disposed) {
      throw new Error('Audio extractor was disposed.');
    }
    if (this.sink || this.audioTrack || this.fallbackBuffer) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const input = new Input({
          formats: ALL_FORMATS,
          source: new BlobSource(this.file),
        });
        this.input = input;

        const audioTrack = await input.getPrimaryAudioTrack();
        if (!audioTrack) {
          throw new Error('This video has no audio track.');
        }
        this.audioTrack = audioTrack;

        if (await audioTrack.canDecode()) {
          this.sink = new AudioBufferSink(audioTrack);
        }
        // Even if WebCodecs canDecode() is false (e.g. AC-3 / E-AC-3 / DTS / exotic AAC),
        // keep this.audioTrack so 60s chunks stream via packet-remux -> FFmpeg without loading the whole file!
        return;
      } catch (err) {
        this.audioTrack = null;
        this.input?.dispose();
        this.input = null;

        if (err instanceof Error && err.message === 'This video has no audio track.') {
          throw err;
        }
      }

      if (this.file.size > FALLBACK_DECODE_MAX_BYTES) {
        throw new Error(
          'Audio container is not supported for large-file streaming.',
        );
      }

      const arrayBuffer = await this.file.arrayBuffer();
      if (this.disposed) return;

      const audioCtx = new AudioContext();
      try {
        this.fallbackBuffer = await audioCtx.decodeAudioData(arrayBuffer);
      } finally {
        await audioCtx.close().catch(() => {});
      }
    })();

    return this.initPromise;
  }

  private async remuxAudioSliceToMkv(
    actualStart: number,
    actualEnd: number,
  ): Promise<{ buffer: ArrayBuffer; trimLeadSec: number } | null> {
    if (!this.audioTrack || this.disposed) return null;
    const codec = await this.audioTrack.getCodec();
    if (!codec) return null;
    const decoderConfig = await this.audioTrack.getDecoderConfig().catch(() => null);

    const packetSink = new EncodedPacketSink(this.audioTrack);
    const queryStart = Math.max(0, actualStart - 0.12);
    let startPacket = await packetSink.getKeyPacket(queryStart, { verifyKeyPackets: true });
    if (!startPacket) {
      startPacket = await packetSink.getFirstKeyPacket({ verifyKeyPackets: true });
    }
    if (!startPacket) {
      startPacket = await packetSink.getFirstPacket();
    }
    if (!startPacket) return null;

    const target = new BufferTarget();
    const output = new Output({
      format: new MkvOutputFormat(),
      target,
    });
    const packetSource = new EncodedAudioPacketSource(codec);
    output.addAudioTrack(packetSource);
    await output.start();

    let firstPts: number | null = null;
    let lastRebasedPts = 0;
    let addedCount = 0;

    try {
      for await (const pkt of packetSink.packets(startPacket)) {
        if (this.disposed) {
          await output.cancel().catch(() => {});
          return null;
        }
        if (pkt.timestamp > actualEnd + 0.15 && addedCount > 0) {
          break;
        }
        if (pkt.byteLength <= 0) continue;

        if (firstPts === null) {
          firstPts = pkt.timestamp;
        }
        const rawRebased = pkt.timestamp - firstPts;
        const safePts = Math.max(lastRebasedPts, rawRebased);
        lastRebasedPts = safePts;
        const rebasedPacket = pkt.clone({ timestamp: safePts });
        try {
          await packetSource.add(
            rebasedPacket,
            addedCount === 0 && decoderConfig ? { decoderConfig } : undefined,
          );
          addedCount++;
        } catch {
          // Skip an individual malformed packet while keeping the rest of the slice intact.
        }
      }

      if (addedCount === 0) {
        await output.cancel().catch(() => {});
        return null;
      }

      await output.finalize();
      if (!target.buffer || target.buffer.byteLength === 0) {
        return null;
      }
      const trimLeadSec = firstPts !== null ? Math.max(0, actualStart - firstPts) : 0;
      return { buffer: target.buffer, trimLeadSec };
    } catch {
      await output.cancel().catch(() => {});
      return null;
    }
  }

  private async decodeSliceViaResilientFallback(
    actualStart: number,
    actualEnd: number,
    options: AudioExtractOptions,
  ): Promise<ExtractedAudioChunk | null> {
    const remuxed = await this.remuxAudioSliceToMkv(actualStart, actualEnd);
    if (!remuxed) return null;

    const spanSec = actualEnd - actualStart;
    const dstRate = options.fullBandStereo ? DEMUCS_SAMPLE_RATE : WHISPER_SAMPLE_RATE;
    const outChannels: 1 | 2 = options.fullBandStereo ? 2 : 1;

    // 1) Try local FFmpeg resilient decoder (`-err_detect ignore_err` + `aresample=async=1000`) via MLX server proxy.
    if (typeof fetch === 'function') {
      try {
        const res = await fetch('/__quikplay_mlx/decode_audio', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Target-Sample-Rate': String(dstRate),
            'X-Target-Channels': String(outChannels),
            'X-Duration': String(spanSec),
            'X-Trim-Lead': String(remuxed.trimLeadSec),
          },
          body: remuxed.buffer,
        });
        if (res.ok) {
          const pcmBytes = await res.arrayBuffer();
          if (pcmBytes.byteLength >= 4) {
            const audio = new Float32Array(pcmBytes);
            const perChLen = outChannels === 2 ? audio.length >>> 1 : audio.length;
            const leftView = outChannels === 2 ? audio.subarray(0, perChLen) : audio;
            const rightView = outChannels === 2 ? audio.subarray(perChLen) : null;
            const stats = computeSpeechFrameStats(leftView, rightView, dstRate);
            const silenceFactor = options.rawUncompressed || options.fullBandStereo ? 0.35 : 0.80;
            const hasSpeechEnergy = stats.burstRms >= SILENCE_RMS_THRESHOLD * silenceFactor;
            return {
              audio: hasSpeechEnergy ? audio : new Float32Array(0),
              sampleRate: dstRate,
              channels: hasSpeechEnergy ? outChannels : 1,
              actualStart,
              actualEnd,
              hasSpeechEnergy,
            };
          }
        }
      } catch {
        // Fall through to browser WebAudio decodeAudioData on the 60s slice.
      }
    }

    // 2) Fallback: browser AudioContext.decodeAudioData on the ~800KB remuxed slice.
    if (typeof AudioContext !== 'undefined') {
      const audioCtx = new AudioContext();
      try {
        const decoded = await audioCtx.decodeAudioData(remuxed.buffer.slice(0));
        const sourceRate = decoded.sampleRate;
        const len = Math.max(1, Math.ceil(spanSec * sourceRate));
        const leftBuffer = new Float32Array(len);
        const rightBuffer = options.fullBandStereo ? new Float32Array(len) : null;
        mixAudioBufferSlice(
          decoded,
          -remuxed.trimLeadSec,
          0,
          spanSec,
          leftBuffer,
          rightBuffer,
          sourceRate,
        );
        return finalizeExtractedChunk(
          leftBuffer,
          rightBuffer,
          sourceRate,
          actualStart,
          actualEnd,
          options,
        );
      } catch {
        return null;
      } finally {
        await audioCtx.close().catch(() => {});
      }
    }

    return null;
  }

  async getDuration(): Promise<number> {
    await this.ensureInitialized();
    if (this.input) {
      const metaDuration = await this.input.getDurationFromMetadata();
      if (metaDuration !== null && Number.isFinite(metaDuration) && metaDuration > 0) {
        return metaDuration;
      }
      const computed = await this.input.computeDuration();
      if (Number.isFinite(computed) && computed > 0) {
        return computed;
      }
    }
    if (this.fallbackBuffer) {
      return this.fallbackBuffer.duration;
    }
    return 0;
  }

  async extractChunk(
    startSec: number,
    endSec: number,
    options: AudioExtractOptions = {},
  ): Promise<ExtractedAudioChunk> {
    return this.withReadLock(() => this.extractChunkLocked(startSec, endSec, options));
  }

  private async extractChunkLocked(
    startSec: number,
    endSec: number,
    options: AudioExtractOptions = {},
  ): Promise<ExtractedAudioChunk> {
    const actualStart = Math.max(0, startSec);
    const actualEnd = Math.max(actualStart, endSec);
    const dstRate = options.fullBandStereo ? DEMUCS_SAMPLE_RATE : WHISPER_SAMPLE_RATE;
    if (actualEnd - actualStart < 0.05) {
      return {
        audio: new Float32Array(0),
        sampleRate: dstRate,
        channels: 1,
        actualStart,
        actualEnd,
        hasSpeechEnergy: false,
      };
    }

    await this.ensureInitialized();
    if (this.disposed) {
      throw new Error('Audio extractor was disposed.');
    }

    const spanSec = actualEnd - actualStart;
    const wantStereo = Boolean(options.fullBandStereo);

    if (this.sink) {
      let sourceRate: number | null = null;
      let leftBuffer: Float32Array | null = null;
      let rightBuffer: Float32Array | null = null;
      let hasAnySample = false;
      let cursorStart = actualStart;
      let consecutiveErrors = 0;
      let hitDecodeError = false;

      // Resilient WebCodecs loop: on corrupt/spliced AAC packets ("Decoding error."),
      // first try PTS-aligned FFmpeg packet-remux recovery; if unavailable, skip past the bad packets!
      while (cursorStart < actualEnd - 0.04 && consecutiveErrors < 18) {
        let lastGoodEnd = cursorStart;
        try {
          for await (const wrapped of this.sink.buffers(cursorStart, actualEnd)) {
            if (this.disposed) {
              throw new Error('Audio extractor was disposed.');
            }

            if (!sourceRate || !leftBuffer) {
              sourceRate = wrapped.buffer.sampleRate;
              const len = Math.max(1, Math.ceil(spanSec * sourceRate));
              leftBuffer = new Float32Array(len);
              rightBuffer = wantStereo ? new Float32Array(len) : null;
            }

            hasAnySample = true;
            consecutiveErrors = 0;
            lastGoodEnd = Math.max(lastGoodEnd, wrapped.timestamp + wrapped.duration);
            mixAudioBufferSlice(
              wrapped.buffer,
              wrapped.timestamp,
              actualStart,
              actualEnd,
              leftBuffer,
              rightBuffer,
              sourceRate,
            );
          }
          break;
        } catch (err) {
          if (this.disposed) throw err;
          if (err instanceof Error && err.message === 'Audio extractor was disposed.') {
            throw err;
          }

          // On the first WebCodecs decode failure in this chunk, attempt lossless FFmpeg slice recovery
          // so every valid audio packet right around the corrupt splice is preserved!
          if (!hitDecodeError) {
            hitDecodeError = true;
            const recovered = await this.decodeSliceViaResilientFallback(
              actualStart,
              actualEnd,
              options,
            );
            if (recovered) {
              return recovered;
            }
          }

          // Pure in-browser skip recovery: step past the corrupt packet range (accounting for pre-roll)
          // while keeping exact timestamp positions in the zero-initialized PCM buffers.
          consecutiveErrors++;
          const skipStep = Math.min(3.0, 0.25 * Math.pow(1.55, consecutiveErrors - 1));
          cursorStart = Math.max(cursorStart + skipStep, lastGoodEnd + 0.25);
        }
      }

      if (!hasAnySample || !leftBuffer || !sourceRate) {
        return {
          audio: new Float32Array(0),
          sampleRate: dstRate,
          channels: 1,
          actualStart,
          actualEnd,
          hasSpeechEnergy: false,
        };
      }

      return finalizeExtractedChunk(
        leftBuffer,
        rightBuffer,
        sourceRate,
        actualStart,
        actualEnd,
        options,
      );
    }

    if (this.audioTrack) {
      const recovered = await this.decodeSliceViaResilientFallback(
        actualStart,
        actualEnd,
        options,
      );
      if (recovered) {
        return recovered;
      }
    }

    if (this.fallbackBuffer) {
      const sourceRate = this.fallbackBuffer.sampleRate;
      const len = Math.max(1, Math.ceil(spanSec * sourceRate));
      const leftBuffer = new Float32Array(len);
      const rightBuffer = wantStereo ? new Float32Array(len) : null;
      mixAudioBufferSlice(
        this.fallbackBuffer,
        0,
        actualStart,
        actualEnd,
        leftBuffer,
        rightBuffer,
        sourceRate,
      );
      return finalizeExtractedChunk(
        leftBuffer,
        rightBuffer,
        sourceRate,
        actualStart,
        actualEnd,
        options,
      );
    }

    throw new Error('Could not initialize audio decoder for this video.');
  }

  dispose(): void {
    this.disposed = true;
    this.sink = null;
    this.audioTrack = null;
    this.fallbackBuffer = null;
    if (this.input) {
      this.input.dispose();
      this.input = null;
    }
  }
}
