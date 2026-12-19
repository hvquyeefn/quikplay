import type { CaptionCue, CaptionDisplayMode, CaptionRecord, CaptionWindow } from '../types/captions';

export const CAPTION_CHUNK_STEP_SEC = 10;
export const CAPTION_CHUNK_DURATION_SEC = 12;

export const PRELOAD_MAX_CHUNK_SEC = 60;

export function mergeWindows(windows: CaptionWindow[]): CaptionWindow[] {
  if (windows.length === 0) return [];
  const sorted = [...windows]
    .filter((w) => w.end > w.start)
    .sort((a, b) => a.start - b.start);

  const merged: CaptionWindow[] = [];
  for (const w of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && w.start <= prev.end + 0.05) {
      prev.end = Math.max(prev.end, w.end);
    } else {
      merged.push({ start: w.start, end: w.end });
    }
  }
  return merged;
}

export function isRangeCovered(windows: CaptionWindow[], start: number, end: number): boolean {
  for (const w of windows) {
    if (w.start <= start + 0.1 && w.end >= end - 0.1) {
      return true;
    }
  }
  return false;
}

export function computeTotalCoveredSeconds(windows: CaptionWindow[]): number {
  return windows.reduce((sum, w) => sum + Math.max(0, w.end - w.start), 0);
}

export function findNextUncoveredRange(
  windows: CaptionWindow[],
  fromSec: number,
  totalDuration: number,
  maxSpanSec: number,
): { start: number; end: number; canSplit: boolean } | null {
  const merged = mergeWindows(windows);
  let cursor = Math.max(0, fromSec);

  for (const w of merged) {
    if (w.end <= cursor + 0.05) continue;
    if (w.start <= cursor + 0.05) {
      cursor = Math.max(cursor, w.end);
      continue;
    }
    // Found an uncovered gap [cursor, w.start]
    const rawEnd = Math.min(w.start, totalDuration);
    const cappedEnd = Math.min(rawEnd, cursor + maxSpanSec);
    return {
      start: cursor,
      end: cappedEnd,
      canSplit: cappedEnd < rawEnd - 0.5,
    };
  }

  if (cursor >= totalDuration - 0.05) {
    return null;
  }

  const cappedEnd = Math.min(totalDuration, cursor + maxSpanSec);
  return {
    start: cursor,
    end: cappedEnd,
    canSplit: cappedEnd < totalDuration - 0.5,
  };
}

export function isRecordComplete(record: CaptionRecord | undefined, knownDuration: number | null): boolean {
  if (!record) return false;
  if (record.completed) return true;
  const targetDuration = knownDuration && knownDuration > 0 ? knownDuration : record.duration;
  if (!targetDuration || targetDuration <= 0) return false;
  return isRangeCovered(record.processedWindows, 0, Math.max(0, targetDuration - 0.5));
}

function normalizeCueDedupText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function mergeCues(
  existing: CaptionCue[],
  incoming: CaptionCue[],
  acceptStart: number,
  acceptEnd: number,
): CaptionCue[] {
  const filteredIncoming = incoming.filter((cue) => {
    const mid = (cue.start + cue.end) / 2;
    return mid >= acceptStart - 0.05 && mid <= acceptEnd + 0.05;
  });

  const result = [...existing];
  for (const nextCue of filteredIncoming) {
    const nextNorm = normalizeCueDedupText(nextCue.en);
    const overlapsExisting = result.some((cur) => {
      const overlap = Math.min(cur.end, nextCue.end) - Math.max(cur.start, nextCue.start);
      const minDur = Math.max(0.2, Math.min(cur.end - cur.start, nextCue.end - nextCue.start));
      if (overlap / minDur > 0.6) {
        return true;
      }
      // Deduplicate boundary-lookback cues that slightly shift timestamps while repeating the same words.
      if (overlap > -0.35 && nextNorm.length >= 3) {
        const curNorm = normalizeCueDedupText(cur.en);
        if (
          curNorm === nextNorm ||
          (curNorm.length >= 10 && nextNorm.length >= 6 && curNorm.endsWith(nextNorm)) ||
          (nextNorm.length >= 10 && curNorm.length >= 6 && nextNorm.startsWith(curNorm) && overlap > 0.15)
        ) {
          return true;
        }
      }
      return false;
    });
    if (!overlapsExisting) {
      result.push(nextCue);
    }
  }

  result.sort((a, b) => a.start - b.start);
  return result;
}

export function findActiveCue(cues: CaptionCue[], time: number): CaptionCue | null {
  if (cues.length === 0) return null;
  // Binary search for the last cue with start <= time.
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= time) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  // Check candidate and any immediately preceding overlapping cues.
  for (let i = candidate; i >= 0 && i >= candidate - 4; i--) {
    const cue = cues[i];
    if (time <= cue.end + 0.15) {
      return cue;
    }
  }

  // Slight look-ahead grace (40ms) for upcoming cue.
  const nextCue = cues[candidate + 1];
  if (nextCue && nextCue.start <= time + 0.04 && time <= nextCue.end + 0.15) {
    return nextCue;
  }

  return null;
}

function formatSrtTimestamp(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const hrs = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)},${pad(ms, 3)}`;
}

export function buildSrtContent(cues: CaptionCue[], mode: CaptionDisplayMode): string {
  return cues
    .map((cue, idx) => {
      const viText = cue.vi || cue.en;
      const lines =
        mode === 'bilingual'
          ? viText !== cue.en
            ? `${viText}\n${cue.en}`
            : cue.en
          : mode === 'en'
            ? cue.en
            : viText;
      return `${idx + 1}\n${formatSrtTimestamp(cue.start)} --> ${formatSrtTimestamp(cue.end)}\n${lines}\n`;
    })
    .join('\n');
}

function formatVttTimestamp(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const hrs = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}.${pad(ms, 3)}`;
}

function sanitizeVttText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .replace(/-->/g, '→')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .trim();
}

export function buildVttContent(cues: CaptionCue[], mode: CaptionDisplayMode): string {
  const lines: string[] = ['WEBVTT', ''];
  for (const cue of cues) {
    const start = Math.max(0, cue.start);
    const end = Math.max(start + 0.05, cue.end);
    const en = sanitizeVttText(cue.en);
    const vi = sanitizeVttText(cue.vi);
    const primary = vi || en;
    const text =
      mode === 'bilingual'
        ? en && primary && en !== primary
          ? `${en}\n${primary}`
          : primary || en
        : mode === 'en'
          ? en || primary
          : primary;
    if (!text) continue;
    lines.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`, text, '');
  }
  return `${lines.join('\n')}\n`;
}

export function downloadSrtFile(videoName: string, cues: CaptionCue[], mode: CaptionDisplayMode): void {
  if (cues.length === 0) return;
  const content = buildSrtContent(cues, mode);
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const baseName = videoName.replace(/\.[^.]+$/, '');
  const suffix = mode === 'bilingual' ? 'en-vi' : mode;
  const a = document.createElement('a');
  a.href = url;
  a.download = `${baseName}.${suffix}.srt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
