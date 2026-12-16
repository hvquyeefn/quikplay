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

const HIGHPASS_CUTOFF_HZ = 85;
const TARGET_SPEECH_RMS = 0.075;
const MAX_NORMALIZE_GAIN = 5.0;

async function conditionAndResampleToWhisperRate(
  monoSamples: Float32Array,
  sourceSampleRate: number,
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

  // Remove low-frequency rumble, wind, and sub-bass hum below 85Hz before VAD/Whisper.
  const highPass = offlineCtx.createBiquadFilter();
  highPass.type = 'highpass';
  highPass.frequency.value = HIGHPASS_CUTOFF_HZ;
  highPass.Q.value = 0.707;

  source.connect(highPass);
  highPass.connect(offlineCtx.destination);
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
 * Gently lifts quiet speech toward TARGET_SPEECH_RMS while soft-limiting peaks
 * above 0.90 so whispered dialogue stays intelligible without clipping.
 */
function normalizeSpeechLevel(samples: Float32Array, rms: number): void {
  if (rms < SILENCE_RMS_THRESHOLD || rms >= TARGET_SPEECH_RMS) return;
  const gain = Math.min(MAX_NORMALIZE_GAIN, TARGET_SPEECH_RMS / rms);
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
): Promise<ExtractedAudioChunk> {
  // Fast pre-check: if total broadband RMS is already below silence, skip OfflineAudioContext resampling.
  if (computeRms(monoBuffer) < SILENCE_RMS_THRESHOLD * 0.6) {
    return {
      audio: new Float32Array(0),
      actualStart,
      actualEnd,
      hasSpeechEnergy: false,
    };
  }

  const resampled = await conditionAndResampleToWhisperRate(monoBuffer, sourceRate);
  const rms = computeRms(resampled);
  const hasSpeechEnergy = rms >= SILENCE_RMS_THRESHOLD;
  if (hasSpeechEnergy) {
    normalizeSpeechLevel(resampled, rms);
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

  async extractChunk(startSec: number, endSec: number): Promise<ExtractedAudioChunk> {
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

      return finalizeMonoChunk(monoBuffer, sourceRate, actualStart, actualEnd);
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
      return finalizeMonoChunk(monoBuffer, sourceRate, actualStart, actualEnd);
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
