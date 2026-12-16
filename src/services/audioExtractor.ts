import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from 'mediabunny';

export const WHISPER_SAMPLE_RATE = 16000;
const FALLBACK_DECODE_MAX_BYTES = 350 * 1024 * 1024;
const SILENCE_RMS_THRESHOLD = 0.0012;

export interface ExtractedAudioChunk {
  audio: Float32Array;
  actualStart: number;
  actualEnd: number;
  hasSpeechEnergy: boolean;
}

function mixAudioBufferToMonoSlice(
  buffer: AudioBuffer,
  bufferStartSec: number,
  targetStartSec: number,
  targetEndSec: number,
  dest: Float32Array,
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
  const usableLength = Math.min(copyLength, dest.length - destOffset);
  if (usableLength <= 0) return;

  const channelCount = buffer.numberOfChannels;
  if (channelCount === 1) {
    const ch0 = buffer.getChannelData(0);
    for (let i = 0; i < usableLength; i++) {
      dest[destOffset + i] = ch0[srcStartSample + i];
    }
    return;
  }

  const channels: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) {
    channels.push(buffer.getChannelData(c));
  }
  const invChannels = 1 / channelCount;
  for (let i = 0; i < usableLength; i++) {
    let sum = 0;
    const srcIdx = srcStartSample + i;
    for (let c = 0; c < channelCount; c++) {
      sum += channels[c][srcIdx];
    }
    dest[destOffset + i] = sum * invChannels;
  }
}

const HIGHPASS_CUTOFF_HZ = 100;
const LOWPASS_CUTOFF_HZ = 6800;
const TARGET_SPEECH_RMS = 0.065;
const MAX_NORMALIZE_GAIN = 2.8;

async function conditionAndResampleToWhisperRate(
  monoSamples: Float32Array,
  sourceSampleRate: number,
  options: { rawUncompressed?: boolean } = {},
): Promise<Float32Array> {
  if (monoSamples.length === 0) return monoSamples;

  const targetLength = Math.max(
    1,
    Math.ceil((monoSamples.length / sourceSampleRate) * WHISPER_SAMPLE_RATE),
  );
  const offlineCtx = new OfflineAudioContext(1, targetLength, WHISPER_SAMPLE_RATE);
  const srcBuffer = offlineCtx.createBuffer(1, monoSamples.length, sourceSampleRate);
  srcBuffer.getChannelData(0).set(monoSamples);

  const source = offlineCtx.createBufferSource();
  source.buffer = srcBuffer;

  if (options.rawUncompressed) {
    // Preserve full natural dynamics and upper spectrum for Demucs MLX vocal separation.
    const subsonicFilter = offlineCtx.createBiquadFilter();
    subsonicFilter.type = 'highpass';
    subsonicFilter.frequency.value = 60;
    subsonicFilter.Q.value = 0.707;
    source.connect(subsonicFilter);
    subsonicFilter.connect(offlineCtx.destination);
  } else {
    // Band-limit audio to human speech/sibilant range (100 Hz - 6800 Hz) to cut rumble and ambient hiss.
    const highPass = offlineCtx.createBiquadFilter();
    highPass.type = 'highpass';
    highPass.frequency.value = HIGHPASS_CUTOFF_HZ;
    highPass.Q.value = 0.707;

    const lowPass = offlineCtx.createBiquadFilter();
    lowPass.type = 'lowpass';
    lowPass.frequency.value = LOWPASS_CUTOFF_HZ;
    lowPass.Q.value = 0.707;

    // Gently compress dynamic range so whispered phrases inside loud scenes stay audible for Silero VAD.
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
  return new Float32Array(rendered.getChannelData(0));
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
 * Computes upper-quantile (85th percentile) 100ms frame RMS so quiet dialogue
 * isn't ignored when measuring speech presence, without boosting pure room noise.
 */
function computeSpeechFrameRms(samples: Float32Array, sampleRate: number): {
  rms85: number;
  rms95: number;
} {
  const frameSize = Math.max(160, Math.round(sampleRate * 0.1));
  if (samples.length < frameSize) {
    const r = computeRms(samples);
    return { rms85: r, rms95: r };
  }
  const frameRms: number[] = [];
  for (let offset = 0; offset + frameSize <= samples.length; offset += frameSize) {
    let sumSq = 0;
    for (let i = offset; i < offset + frameSize; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    frameRms.push(Math.sqrt(sumSq / frameSize));
  }
  frameRms.sort((a, b) => a - b);
  const idx85 = Math.min(frameRms.length - 1, Math.floor(frameRms.length * 0.85));
  const idx95 = Math.min(frameRms.length - 1, Math.floor(frameRms.length * 0.95));
  return { rms85: frameRms[idx85], rms95: frameRms[idx95] };
}

/**
 * Applies restrained pre-VAD gain only when overall chunk speech is quiet
 * (per-span Whisper normalization is performed later in captionWorker after VAD).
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

async function finalizeMonoChunk(
  monoBuffer: Float32Array,
  sourceRate: number,
  actualStart: number,
  actualEnd: number,
  options: { rawUncompressed?: boolean } = {},
): Promise<ExtractedAudioChunk> {
  // Fast pre-check: if peak 100ms frame energy is below whisper silence floor, skip resampling.
  const preCheck = computeSpeechFrameRms(monoBuffer, sourceRate);
  const silenceFactor = options.rawUncompressed ? 0.45 : 0.85;
  if (preCheck.rms95 < SILENCE_RMS_THRESHOLD * silenceFactor) {
    return {
      audio: new Float32Array(0),
      actualStart,
      actualEnd,
      hasSpeechEnergy: false,
    };
  }

  const resampled = await conditionAndResampleToWhisperRate(monoBuffer, sourceRate, options);
  const { rms85, rms95 } = computeSpeechFrameRms(resampled, WHISPER_SAMPLE_RATE);
  const hasSpeechEnergy = rms95 >= SILENCE_RMS_THRESHOLD * silenceFactor;
  if (hasSpeechEnergy && !options.rawUncompressed) {
    normalizeSpeechLevel(resampled, Math.max(rms85, rms95 * 0.7));
  }
  return {
    audio: resampled,
    actualStart,
    actualEnd,
    hasSpeechEnergy,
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
  private sink: AudioBufferSink | null = null;
  private fallbackBuffer: AudioBuffer | null = null;
  private initPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(file: File) {
    this.file = file;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.disposed) {
      throw new Error('Audio extractor was disposed.');
    }
    if (this.sink || this.fallbackBuffer) return;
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

        if (await audioTrack.canDecode()) {
          this.sink = new AudioBufferSink(audioTrack);
          return;
        }
      } catch (err) {
        // Dispose partially created input before falling back.
        this.input?.dispose();
        this.input = null;

        if (err instanceof Error && err.message === 'This video has no audio track.') {
          throw err;
        }
      }

      if (this.file.size > FALLBACK_DECODE_MAX_BYTES) {
        throw new Error(
          'Audio codec/container is not supported by WebCodecs for large-file streaming.',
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
    options: { rawUncompressed?: boolean } = {},
  ): Promise<ExtractedAudioChunk> {
    const actualStart = Math.max(0, startSec);
    const actualEnd = Math.max(actualStart, endSec);
    if (actualEnd - actualStart < 0.05) {
      return {
        audio: new Float32Array(0),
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

    if (this.sink) {
      let sourceRate: number | null = null;
      let monoBuffer: Float32Array | null = null;
      let hasAnySample = false;

      for await (const wrapped of this.sink.buffers(actualStart, actualEnd)) {
        if (this.disposed) {
          throw new Error('Audio extractor was disposed.');
        }

        if (!sourceRate || !monoBuffer) {
          sourceRate = wrapped.buffer.sampleRate;
          monoBuffer = new Float32Array(Math.max(1, Math.ceil(spanSec * sourceRate)));
        }

        hasAnySample = true;
        mixAudioBufferToMonoSlice(
          wrapped.buffer,
          wrapped.timestamp,
          actualStart,
          actualEnd,
          monoBuffer,
          sourceRate,
        );
      }

      if (!hasAnySample || !monoBuffer || !sourceRate) {
        return {
          audio: new Float32Array(0),
          actualStart,
          actualEnd,
          hasSpeechEnergy: false,
        };
      }

      return finalizeMonoChunk(monoBuffer, sourceRate, actualStart, actualEnd, options);
    }

    if (this.fallbackBuffer) {
      const sourceRate = this.fallbackBuffer.sampleRate;
      const monoBuffer = new Float32Array(Math.max(1, Math.ceil(spanSec * sourceRate)));
      mixAudioBufferToMonoSlice(
        this.fallbackBuffer,
        0,
        actualStart,
        actualEnd,
        monoBuffer,
        sourceRate,
      );
      return finalizeMonoChunk(monoBuffer, sourceRate, actualStart, actualEnd, options);
    }

    throw new Error('Could not initialize audio decoder for this video.');
  }

  dispose(): void {
    this.disposed = true;
    this.sink = null;
    this.fallbackBuffer = null;
    if (this.input) {
      this.input.dispose();
      this.input = null;
    }
  }
}
