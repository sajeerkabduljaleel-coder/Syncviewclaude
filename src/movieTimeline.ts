import {
  analyzeOcrReadings,
  formatTime,
  type OcrReading,
} from './syncMap';

export interface EpisodePosition {
  index: number;
  localTime: number;
}

export type TimestampMode = 'auto' | 'resets' | 'continuous';

export interface RawOcrSample {
  id: string;
  reactionTime: number;
  rawText: string;
  parsedMovieTime: number | null;
  confidence: number;
}

export interface EpisodeBoundary {
  readingIndex: number;
  reactionTime: number;
  fromEpisode: number;
  toEpisode: number;
}

export interface SeriesOcrResult {
  effectiveMode: 'resets' | 'continuous';
  boundaries: EpisodeBoundary[];
  readings: OcrReading[];
}

export type OverlayShape = 'oval' | 'rounded' | 'rectangle';
export type OverlayFit = 'contain' | 'cover';

export interface StageOverlayConfig {
  x: number; // 0..100 %
  y: number; // 0..100 %
  width: number; // 10..100 %
  height: number; // 10..100 %
  shape: OverlayShape;
  fit: OverlayFit;
  zoom: number; // 1..2
  feather: number; // 0..20 px
}

export const DEFAULT_STAGE_OVERLAY: StageOverlayConfig = {
  x: 27.5,
  y: 27.5,
  width: 45,
  height: 45,
  shape: 'rounded',
  fit: 'contain',
  zoom: 1,
  feather: 0,
};

export function sanitizeStageOverlay(input: unknown): StageOverlayConfig {
  if (!input || typeof input !== 'object') {
    return { ...DEFAULT_STAGE_OVERLAY };
  }
  const obj = input as Record<string, unknown>;
  const num = (val: unknown, fallback: number, min: number, max: number) =>
    typeof val === 'number' && Number.isFinite(val)
      ? Math.max(min, Math.min(max, val))
      : fallback;

  const width = num(obj.width, DEFAULT_STAGE_OVERLAY.width, 10, 100);
  const height = num(obj.height, DEFAULT_STAGE_OVERLAY.height, 10, 100);
  const x = num(obj.x, DEFAULT_STAGE_OVERLAY.x, 0, Math.max(0, 100 - width));
  const y = num(obj.y, DEFAULT_STAGE_OVERLAY.y, 0, Math.max(0, 100 - height));
  const shape: OverlayShape =
    obj.shape === 'oval' || obj.shape === 'rounded' || obj.shape === 'rectangle'
      ? obj.shape
      : DEFAULT_STAGE_OVERLAY.shape;
  const fit: OverlayFit =
    obj.fit === 'contain' || obj.fit === 'cover' ? obj.fit : DEFAULT_STAGE_OVERLAY.fit;
  const zoom = num(obj.zoom, DEFAULT_STAGE_OVERLAY.zoom, 1, 2);
  const feather = num(obj.feather, DEFAULT_STAGE_OVERLAY.feather, 0, 20);

  return {
    x: Number(x.toFixed(2)),
    y: Number(y.toFixed(2)),
    width: Number(width.toFixed(2)),
    height: Number(height.toFixed(2)),
    shape,
    fit,
    zoom: Number(zoom.toFixed(2)),
    feather: Math.round(feather),
  };
}

export function getTotalDuration(durations: number[]): number {
  let total = 0;
  for (const d of durations) {
    if (Number.isFinite(d) && d > 0) {
      total += d;
    }
  }
  return total;
}

export function getEpisodeOffsets(durations: number[]): number[] {
  const offsets: number[] = [];
  let acc = 0;
  for (const d of durations) {
    offsets.push(acc);
    if (Number.isFinite(d) && d > 0) {
      acc += d;
    }
  }
  return offsets;
}

export function globalToLocal(globalTime: number, durations: number[]): EpisodePosition {
  const safeGlobal = Number.isFinite(globalTime) ? Math.max(0, globalTime) : 0;
  if (durations.length === 0) {
    return { index: 0, localTime: safeGlobal };
  }

  let acc = 0;
  for (let i = 0; i < durations.length; i++) {
    const rawDur = durations[i];
    const dur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
    const isLast = i === durations.length - 1;

    if (isLast) {
      const local = Math.max(0, safeGlobal - acc);
      return {
        index: i,
        localTime: dur > 0 ? Math.min(local, dur) : local,
      };
    }

    if (dur > 0 && safeGlobal < acc + dur) {
      return {
        index: i,
        localTime: Math.max(0, safeGlobal - acc),
      };
    }

    acc += dur;
  }

  return { index: 0, localTime: safeGlobal };
}

export function localToGlobal(index: number, localTime: number, durations: number[]): number {
  const safeLocal = Number.isFinite(localTime) ? Math.max(0, localTime) : 0;
  if (durations.length === 0) {
    return safeLocal;
  }

  const clampedIndex = Math.max(0, Math.min(durations.length - 1, Math.floor(index)));
  let acc = 0;
  for (let i = 0; i < clampedIndex; i++) {
    const d = durations[i];
    if (Number.isFinite(d) && d > 0) {
      acc += d;
    }
  }
  return acc + safeLocal;
}

export function getSeriesStorageKey(
  movies: Array<{ name: string; size: number }>,
  reaction: { name: string; size: number },
): string {
  if (movies.length === 1) {
    return `syncview-lab:anchors:${movies[0].name}:${movies[0].size}__${reaction.name}:${reaction.size}`;
  }
  const moviePart = movies.map((m) => `${m.name}:${m.size}`).join('|');
  return `syncview-lab:anchors:${moviePart}__${reaction.name}:${reaction.size}`;
}

export function getReactionLayoutStorageKey(reaction: { name: string; size: number }): string {
  return `syncview-lab:stage:${reaction.name}:${reaction.size}`;
}

const EPISODE_RESET_MAX_LOCAL_SEC = 120; // under 2 min
const EPISODE_MIN_PRIOR_SEC = 300; // after readings over 5 min

export function detectEpisodeBoundaries(
  rawReadings: RawOcrSample[],
  episodeCount: number,
  lowConfidenceThreshold = 60,
): EpisodeBoundary[] {
  if (episodeCount <= 1 || rawReadings.length < 2) {
    return [];
  }

  const boundaries: EpisodeBoundary[] = [];
  let currentEpisode = 0;
  let seenOverFiveMin = false;

  const nextValidAfter = (idx: number): RawOcrSample | null => {
    for (let k = idx + 1; k < rawReadings.length; k++) {
      const c = rawReadings[k];
      if (c.parsedMovieTime !== null && c.confidence >= lowConfidenceThreshold) {
        return c;
      }
    }
    return null;
  };

  for (let i = 0; i < rawReadings.length; i++) {
    const r = rawReadings[i];
    if (r.parsedMovieTime === null || r.confidence < lowConfidenceThreshold) {
      continue;
    }

    if (
      seenOverFiveMin &&
      currentEpisode + 1 < episodeCount &&
      r.parsedMovieTime < EPISODE_RESET_MAX_LOCAL_SEC
    ) {
      // Ignore single-frame OCR glitch back to near-0 if the very next valid reading is still > 5 min
      const nextValid = nextValidAfter(i);
      const isIsolatedGlitch =
        nextValid !== null &&
        nextValid.parsedMovieTime !== null &&
        nextValid.parsedMovieTime > EPISODE_MIN_PRIOR_SEC;

      if (!isIsolatedGlitch) {
        boundaries.push({
          readingIndex: i,
          reactionTime: r.reactionTime,
          fromEpisode: currentEpisode,
          toEpisode: currentEpisode + 1,
        });
        currentEpisode += 1;
        seenOverFiveMin = false;
        continue;
      }
    }

    if (r.parsedMovieTime > EPISODE_MIN_PRIOR_SEC) {
      seenOverFiveMin = true;
    }
  }

  return boundaries;
}

export function convertAndAnalyzeSeriesOcr(
  rawReadings: RawOcrSample[],
  episodeDurations: number[],
  intervalSec: number,
  mode: TimestampMode,
  lowConfidenceThreshold = 60,
): SeriesOcrResult {
  const episodeCount = Math.max(1, episodeDurations.length);

  if (episodeCount <= 1 || mode === 'continuous') {
    return {
      effectiveMode: 'continuous',
      boundaries: [],
      readings: analyzeOcrReadings(rawReadings, intervalSec, lowConfidenceThreshold),
    };
  }

  const boundaries = detectEpisodeBoundaries(rawReadings, episodeCount, lowConfidenceThreshold);

  if (mode === 'auto' && boundaries.length === 0) {
    return {
      effectiveMode: 'continuous',
      boundaries: [],
      readings: analyzeOcrReadings(rawReadings, intervalSec, lowConfidenceThreshold),
    };
  }

  // Convert local timestamps to global timestamps using summed earlier episode durations
  const boundaryMap = new Map<number, EpisodeBoundary>();
  for (const b of boundaries) {
    boundaryMap.set(b.readingIndex, b);
  }

  let partIndex = 0;
  const convertedRaw: RawOcrSample[] = rawReadings.map((r, idx) => {
    const boundary = boundaryMap.get(idx);
    if (boundary) {
      partIndex = boundary.toEpisode;
    }
    return {
      ...r,
      parsedMovieTime:
        r.parsedMovieTime !== null
          ? Number(localToGlobal(partIndex, r.parsedMovieTime, episodeDurations).toFixed(2))
          : null,
    };
  });

  const analyzed = analyzeOcrReadings(convertedRaw, intervalSec, lowConfidenceThreshold);

  // Ensure boundary readings are included and not flagged, with a clear label
  const finalReadings = analyzed.map((reading, idx) => {
    const boundary = boundaryMap.get(idx);
    if (!boundary) return reading;
    return {
      ...reading,
      flagged: false,
      included: reading.parsedMovieTime !== null,
      flagReason: `Episode ${boundary.toEpisode + 1} (${formatTime(boundary.reactionTime)})`,
    };
  });

  return {
    effectiveMode: 'resets',
    boundaries,
    readings: finalReadings,
  };
}
