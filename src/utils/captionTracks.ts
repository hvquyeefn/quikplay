import {
  CAPTION_QUALITY_PROFILES,
  MAX_BEAM_SIZE,
  MAX_TRANSLATOR_ENGINE,
  TRANSLATOR_ENGINE_OPTIONS,
  type CaptionBeamSize,
  type CaptionGenerationConfig,
  type CaptionRecord,
  type CaptionTrack,
  type TranslatorEngine,
  type VideoCaptionTrackSummary,
  type WhisperModelPreset,
} from '../types/captions';
import { computeTotalCoveredSeconds, isRangeCovered } from './captions';

export function getCaptionTrackId(config: {
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
}): string {
  const beams = config.numBeams ?? MAX_BEAM_SIZE;
  const translator = config.translatorEngine ?? MAX_TRANSLATOR_ENGINE;
  return `${config.modelPreset}|${beams}|${translator}`;
}

export function getCaptionTrackLabel(config: {
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
}): string {
  const beams = config.numBeams ?? MAX_BEAM_SIZE;
  const translator = config.translatorEngine ?? MAX_TRANSLATOR_ENGINE;
  const profile = CAPTION_QUALITY_PROFILES.find(
    (p) =>
      p.modelPreset === config.modelPreset &&
      p.numBeams === beams &&
      p.translatorEngine === translator,
  );
  if (profile) {
    return `${profile.label} (${config.modelPreset})`;
  }
  const translatorLabel =
    TRANSLATOR_ENGINE_OPTIONS.find((t) => t.value === translator)?.label ?? translator;
  return `${config.modelPreset} · ${beams}x · ${translatorLabel}`;
}

export function getCaptionTrackShortLabel(config: {
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
}): string {
  const beams = config.numBeams ?? MAX_BEAM_SIZE;
  const translator = config.translatorEngine ?? MAX_TRANSLATOR_ENGINE;
  const profile = CAPTION_QUALITY_PROFILES.find(
    (p) =>
      p.modelPreset === config.modelPreset &&
      p.numBeams === beams &&
      p.translatorEngine === translator,
  );
  return profile ? profile.label : config.modelPreset;
}

export function isTrackComplete(track: CaptionTrack, knownDuration: number | null): boolean {
  if (track.completed) return true;
  const targetDuration = knownDuration && knownDuration > 0 ? knownDuration : track.duration;
  if (!targetDuration || targetDuration <= 0) return false;
  return isRangeCovered(track.processedWindows, 0, Math.max(0, targetDuration - 0.5));
}

/**
 * Extracts all tracks from a CaptionRecord, synthesizing a single track if the
 * record was created in the legacy single-track format.
 */
export function normalizeCaptionRecordTracks(
  record: CaptionRecord | undefined,
): Record<string, CaptionTrack> {
  if (!record) return {};

  if (record.tracks && Object.keys(record.tracks).length > 0) {
    const normalized: Record<string, CaptionTrack> = {};
    for (const [id, t] of Object.entries(record.tracks)) {
      if (!t || !t.modelPreset) continue;
      const trackId = t.trackId || id;
      normalized[trackId] = {
        ...t,
        trackId,
        numBeams: t.numBeams ?? MAX_BEAM_SIZE,
        translatorEngine: t.translatorEngine ?? MAX_TRANSLATOR_ENGINE,
      };
    }
    if (Object.keys(normalized).length > 0) {
      return normalized;
    }
  }

  const beams = record.numBeams ?? MAX_BEAM_SIZE;
  const translator = record.translatorEngine ?? MAX_TRANSLATOR_ENGINE;
  const trackId = getCaptionTrackId({
    modelPreset: record.modelPreset,
    numBeams: beams,
    translatorEngine: translator,
  });

  return {
    [trackId]: {
      trackId,
      modelPreset: record.modelPreset,
      numBeams: beams,
      translatorEngine: translator,
      cues: record.cues ?? [],
      processedWindows: record.processedWindows ?? [],
      duration: record.duration,
      completed: record.completed,
      updatedAt: record.updatedAt ?? Date.now(),
    },
  };
}

export function getSortedCaptionTracks(record: CaptionRecord | undefined): CaptionTrack[] {
  const tracks = Object.values(normalizeCaptionRecordTracks(record));
  return tracks.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function resolveActiveCaptionTrack(
  record: CaptionRecord | undefined,
  preferredConfig?: Partial<CaptionGenerationConfig>,
): CaptionTrack | undefined {
  const map = normalizeCaptionRecordTracks(record);
  const all = Object.values(map);
  if (all.length === 0) return undefined;

  if (record?.activeTrackId && map[record.activeTrackId]) {
    return map[record.activeTrackId];
  }

  if (preferredConfig?.modelPreset) {
    const preferredId = getCaptionTrackId({
      modelPreset: preferredConfig.modelPreset,
      numBeams: preferredConfig.numBeams,
      translatorEngine: preferredConfig.translatorEngine,
    });
    if (map[preferredId]) return map[preferredId];

    const samePreset = all.find((t) => t.modelPreset === preferredConfig.modelPreset);
    if (samePreset) return samePreset;
  }

  return all.sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

function mirrorActiveTrackToRecord(
  videoId: string,
  tracks: Record<string, CaptionTrack>,
  activeTrack: CaptionTrack,
): CaptionRecord {
  return {
    videoId,
    modelPreset: activeTrack.modelPreset,
    numBeams: activeTrack.numBeams,
    translatorEngine: activeTrack.translatorEngine,
    cues: activeTrack.cues,
    processedWindows: activeTrack.processedWindows,
    duration: activeTrack.duration,
    completed: activeTrack.completed,
    updatedAt: Math.max(Date.now(), activeTrack.updatedAt),
    activeTrackId: activeTrack.trackId,
    tracks,
  };
}

export function upsertTrackIntoRecord(
  existing: CaptionRecord | undefined,
  videoId: string,
  track: CaptionTrack,
  options: { setActive?: boolean } = {},
): CaptionRecord {
  const tracks = normalizeCaptionRecordTracks(existing);
  tracks[track.trackId] = track;

  const shouldActivate =
    options.setActive === true ||
    !existing?.activeTrackId ||
    existing.activeTrackId === track.trackId ||
    !tracks[existing.activeTrackId];

  const activeTrack = shouldActivate ? track : tracks[existing!.activeTrackId!];
  return mirrorActiveTrackToRecord(videoId, tracks, activeTrack);
}

export function selectActiveTrackInRecord(
  existing: CaptionRecord,
  trackId: string,
): CaptionRecord | null {
  const tracks = normalizeCaptionRecordTracks(existing);
  const target = tracks[trackId];
  if (!target) return null;
  return mirrorActiveTrackToRecord(existing.videoId, tracks, target);
}

export function removeTrackFromRecord(
  existing: CaptionRecord,
  trackId: string,
): CaptionRecord | null {
  const tracks = normalizeCaptionRecordTracks(existing);
  if (!tracks[trackId]) return existing;
  delete tracks[trackId];

  const remaining = Object.values(tracks).sort((a, b) => b.updatedAt - a.updatedAt);
  if (remaining.length === 0) {
    return null;
  }

  const activeTrack =
    existing.activeTrackId && tracks[existing.activeTrackId]
      ? tracks[existing.activeTrackId]
      : remaining[0];
  return mirrorActiveTrackToRecord(existing.videoId, tracks, activeTrack);
}

export function summarizeCaptionTracks(
  record: CaptionRecord | undefined,
  knownDuration: number | null,
): VideoCaptionTrackSummary[] {
  return getSortedCaptionTracks(record).map((track) => ({
    trackId: track.trackId,
    label: getCaptionTrackLabel(track),
    modelPreset: track.modelPreset,
    numBeams: track.numBeams ?? MAX_BEAM_SIZE,
    translatorEngine: track.translatorEngine ?? MAX_TRANSLATOR_ENGINE,
    cuesCount: track.cues.length,
    processedSeconds: computeTotalCoveredSeconds(track.processedWindows),
    completed: isTrackComplete(track, knownDuration),
    updatedAt: track.updatedAt,
  }));
}
