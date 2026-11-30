export interface Anchor {
  id: string;
  reactionTime: number;
  movieTime: number;
}

export type SyncMode = 'playing' | 'hold' | 'skip';

export interface SyncSegment {
  index: number;
  startReaction: number;
  endReaction: number;
  startMovie: number;
  endMovie: number;
  type: 'linear' | 'hold' | 'skip';
  rate: number;
}

export interface MappingResult {
  movieTime: number;
  mode: SyncMode;
  segmentIndex: number;
  rate: number;
}

export interface SyncConfig {
  intervalMs: number;
  deadbandSec: number;
  hardSeekSec: number;
  nudgeDelta: number;
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  intervalMs: 200,
  deadbandSec: 0.1,
  hardSeekSec: 0.5,
  nudgeDelta: 0.05,
};

export interface SyncAction {
  kind: 'noop' | 'nudge' | 'seek' | 'hold';
  targetMovieTime: number;
  driftSec: number;
  playbackRate: number;
  mode: SyncMode;
}

export interface OcrReading {
  id: string;
  reactionTime: number;
  rawText: string;
  parsedMovieTime: number | null;
  confidence: number;
  flagged: boolean;
  flagReason: string | null;
  included: boolean;
}

const HOLD_MOVIE_EPSILON = 0.05;
const TIME_EPSILON = 0.001;
const SKIP_RATE_THRESHOLD = 2.5;
const SKIP_MIN_JUMP_SEC = 0.5;

export function sortAnchors(anchors: Anchor[]): Anchor[] {
  return [...anchors]
    .filter(
      (a) =>
        Number.isFinite(a.reactionTime) &&
        Number.isFinite(a.movieTime) &&
        a.reactionTime >= 0 &&
        a.movieTime >= 0,
    )
    .sort((a, b) => a.reactionTime - b.reactionTime);
}

export function classifySegments(rawAnchors: Anchor[]): SyncSegment[] {
  const anchors = sortAnchors(rawAnchors);
  const segments: SyncSegment[] = [];

  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i];
    const b = anchors[i + 1];
    const dt = b.reactionTime - a.reactionTime;
    const dm = b.movieTime - a.movieTime;

    if (dt <= TIME_EPSILON) {
      const isSkip = Math.abs(dm) > 0.5;
      segments.push({
        index: i,
        startReaction: a.reactionTime,
        endReaction: b.reactionTime,
        startMovie: a.movieTime,
        endMovie: b.movieTime,
        type: isSkip ? 'skip' : 'hold',
        rate: isSkip ? (dm >= 0 ? Infinity : -Infinity) : 0,
      });
      continue;
    }

    const rate = dm / dt;
    let type: 'linear' | 'hold' | 'skip' = 'linear';

    if (Math.abs(dm) <= HOLD_MOVIE_EPSILON) {
      type = 'hold';
    } else if (
      dm < -HOLD_MOVIE_EPSILON ||
      (Math.abs(rate) > SKIP_RATE_THRESHOLD && Math.abs(dm) >= SKIP_MIN_JUMP_SEC)
    ) {
      type = 'skip';
    }

    segments.push({
      index: i,
      startReaction: a.reactionTime,
      endReaction: b.reactionTime,
      startMovie: a.movieTime,
      endMovie: b.movieTime,
      type,
      rate: type === 'hold' ? 0 : rate,
    });
  }

  return segments;
}

export function mapReactionToMovie(reactionTime: number, rawAnchors: Anchor[]): MappingResult {
  const anchors = sortAnchors(rawAnchors);
  const t = Math.max(0, reactionTime);

  if (anchors.length === 0) {
    return {
      movieTime: t,
      mode: 'playing',
      segmentIndex: -1,
      rate: 1,
    };
  }

  const first = anchors[0];
  if (t < first.reactionTime - TIME_EPSILON) {
    const raw = first.movieTime + (t - first.reactionTime);
    if (raw < 0) {
      return {
        movieTime: 0,
        mode: 'hold',
        segmentIndex: -1,
        rate: 0,
      };
    }
    return {
      movieTime: raw,
      mode: 'playing',
      segmentIndex: -1,
      rate: 1,
    };
  }

  const last = anchors[anchors.length - 1];
  if (t > last.reactionTime + TIME_EPSILON || anchors.length === 1) {
    const raw = last.movieTime + (t - last.reactionTime);
    return {
      movieTime: Math.max(0, raw),
      mode: raw < 0 ? 'hold' : 'playing',
      segmentIndex: anchors.length - 1,
      rate: raw < 0 ? 0 : 1,
    };
  }

  const segments = classifySegments(anchors);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isLastSeg = i === segments.length - 1;
    const withinStart = t >= seg.startReaction - TIME_EPSILON;
    const withinEnd = isLastSeg
      ? t <= seg.endReaction + TIME_EPSILON
      : t < seg.endReaction - TIME_EPSILON;

    if (withinStart && withinEnd) {
      const dt = seg.endReaction - seg.startReaction;
      if (seg.type === 'hold') {
        return {
          movieTime: seg.startMovie,
          mode: 'hold',
          segmentIndex: i,
          rate: 0,
        };
      }
      if (dt <= TIME_EPSILON) {
        return {
          movieTime: seg.endMovie,
          mode: seg.type === 'skip' ? 'skip' : 'playing',
          segmentIndex: i,
          rate: seg.rate,
        };
      }
      const frac = Math.min(1, Math.max(0, (t - seg.startReaction) / dt));
      const movieTime = seg.startMovie + frac * (seg.endMovie - seg.startMovie);
      return {
        movieTime: Math.max(0, movieTime),
        mode: seg.type === 'skip' ? 'skip' : 'playing',
        segmentIndex: i,
        rate: seg.rate,
      };
    }
  }

  // Exact match on a boundary anchor between segments (prefer hold if entering a hold)
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (Math.abs(t - seg.startReaction) <= TIME_EPSILON) {
      return {
        movieTime: seg.startMovie,
        mode: seg.type === 'hold' ? 'hold' : seg.type === 'skip' ? 'skip' : 'playing',
        segmentIndex: i,
        rate: seg.rate,
      };
    }
  }

  return {
    movieTime: Math.max(0, last.movieTime + (t - last.reactionTime)),
    mode: 'playing',
    segmentIndex: anchors.length - 1,
    rate: 1,
  };
}

export function mapMovieToReaction(movieTime: number, rawAnchors: Anchor[]): number {
  const anchors = sortAnchors(rawAnchors);
  const m = Math.max(0, movieTime);

  if (anchors.length === 0) {
    return m;
  }

  if (anchors.length === 1) {
    const a0 = anchors[0];
    return Math.max(0, a0.reactionTime + (m - a0.movieTime));
  }

  const segments = classifySegments(anchors);

  // Walk chronologically: if a hold matches m, return start of hold;
  // if a linear/skip segment spans m, interpolate (and if m lands on a hold boundary, earlier match wins).
  for (const seg of segments) {
    if (seg.type === 'hold') {
      if (Math.abs(m - seg.startMovie) <= HOLD_MOVIE_EPSILON) {
        return seg.startReaction;
      }
      continue;
    }

    const minM = Math.min(seg.startMovie, seg.endMovie);
    const maxM = Math.max(seg.startMovie, seg.endMovie);

    if (m >= minM - TIME_EPSILON && m <= maxM + TIME_EPSILON) {
      const dm = seg.endMovie - seg.startMovie;
      if (Math.abs(dm) <= TIME_EPSILON) {
        return seg.startReaction;
      }
      const frac = Math.min(1, Math.max(0, (m - seg.startMovie) / dm));
      return seg.startReaction + frac * (seg.endReaction - seg.startReaction);
    }
  }

  // Check before first anchor
  const first = anchors[0];
  if (m < first.movieTime) {
    return Math.max(0, first.reactionTime + (m - first.movieTime));
  }

  // Otherwise after last anchor
  const last = anchors[anchors.length - 1];
  return Math.max(0, last.reactionTime + (m - last.movieTime));
}

export function computeSyncAction(
  reactionTime: number,
  currentMovieTime: number,
  anchors: Anchor[],
  config: SyncConfig = DEFAULT_SYNC_CONFIG,
): SyncAction {
  const mapped = mapReactionToMovie(reactionTime, anchors);
  const driftSec = mapped.movieTime - currentMovieTime;
  const absDrift = Math.abs(driftSec);

  if (mapped.mode === 'hold') {
    return {
      kind: 'hold',
      targetMovieTime: mapped.movieTime,
      driftSec,
      playbackRate: 1,
      mode: 'hold',
    };
  }

  if (mapped.mode === 'skip' || absDrift > config.hardSeekSec) {
    return {
      kind: 'seek',
      targetMovieTime: mapped.movieTime,
      driftSec,
      playbackRate: 1,
      mode: mapped.mode,
    };
  }

  if (absDrift >= config.deadbandSec) {
    const baseRate = mapped.rate > 0.2 && mapped.rate < 2.5 ? mapped.rate : 1;
    const nudgeRate = driftSec > 0 ? baseRate + config.nudgeDelta : baseRate - config.nudgeDelta;
    return {
      kind: 'nudge',
      targetMovieTime: mapped.movieTime,
      driftSec,
      playbackRate: Math.max(0.5, Math.min(1.5, Number(nudgeRate.toFixed(3)))),
      mode: 'playing',
    };
  }

  return {
    kind: 'noop',
    targetMovieTime: mapped.movieTime,
    driftSec,
    playbackRate: 1,
    mode: 'playing',
  };
}

export function formatTime(seconds: number, includeTenths = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return includeTenths ? '0:00:00.0' : '0:00:00';
  }
  const rounded = includeTenths ? Math.round(seconds * 10) / 10 : Math.floor(seconds);
  const hrs = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = Math.floor(rounded % 60);
  const tenths = Math.round((rounded - Math.floor(rounded)) * 10);

  const hh = String(hrs);
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');

  return includeTenths ? `${hh}:${mm}:${ss}.${tenths}` : `${hh}:${mm}:${ss}`;
}

export function parseTime(input: string): number | null {
  const cleaned = input.trim().replace(/^:+|:+$/g, '');
  if (!cleaned) return null;

  // Match h:mm:ss(.d) or mm:ss(.d)
  const parts = cleaned.split(':').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 3) return null;

  const nums = parts.map((p, idx) => {
    if (idx === parts.length - 1) {
      if (!/^\d{1,2}(\.\d+)?$/.test(p)) return NaN;
      return Number(p);
    }
    if (!/^\d{1,2}$/.test(p)) return NaN;
    return Number(p);
  });

  if (nums.some((n) => !Number.isFinite(n))) return null;

  if (nums.length === 2) {
    const [mm, ss] = nums;
    if (ss >= 60) return null;
    return mm * 60 + ss;
  }

  const [hh, mm, ss] = nums;
  if (mm >= 60 || ss >= 60) return null;
  return hh * 3600 + mm * 60 + ss;
}

export function extractTimestampFromOcr(rawText: string): number | null {
  const normalized = rawText.replace(/[^0-9:]/g, ' ').trim();
  if (!normalized) return null;

  // Prefer h:mm:ss then mm:ss
  const hmsMatch = normalized.match(/\b(\d{1,2}):(\d{2}):(\d{2})\b/);
  if (hmsMatch) {
    return parseTime(`${hmsMatch[1]}:${hmsMatch[2]}:${hmsMatch[3]}`);
  }
  const msMatch = normalized.match(/\b(\d{1,2}):(\d{2})\b/);
  if (msMatch) {
    return parseTime(`${msMatch[1]}:${msMatch[2]}`);
  }
  return null;
}

export function analyzeOcrReadings(
  rawReadings: Array<{
    id: string;
    reactionTime: number;
    rawText: string;
    parsedMovieTime: number | null;
    confidence: number;
  }>,
  intervalSec: number,
  lowConfidenceThreshold = 60,
): OcrReading[] {
  const result: OcrReading[] = [];
  let prevGood: { reactionTime: number; movieTime: number } | null = null;

  for (const r of rawReadings) {
    let flagged = false;
    let flagReason: string | null = null;

    if (r.parsedMovieTime === null) {
      flagged = true;
      flagReason = 'Unreadable timestamp';
    } else if (r.confidence < lowConfidenceThreshold) {
      flagged = true;
      flagReason = `Low confidence (${Math.round(r.confidence)}%)`;
    }

    if (r.parsedMovieTime !== null && prevGood !== null) {
      const dt = r.reactionTime - prevGood.reactionTime;
      const dm = r.parsedMovieTime - prevGood.movieTime;

      if (dm < -0.5) {
        flagged = true;
        flagReason = flagReason
          ? `${flagReason}; went backwards`
          : 'Timestamp went backwards';
      } else if (dt > 0) {
        const expectedMax = Math.max(dt * 2.5, intervalSec * 2.5, 12);
        if (dm > expectedMax) {
          flagged = true;
          flagReason = flagReason ? `${flagReason}; large jump` : 'Unexpected jump';
        }
      }
    }

    const included = r.parsedMovieTime !== null && !flagged;
    if (included && r.parsedMovieTime !== null) {
      prevGood = { reactionTime: r.reactionTime, movieTime: r.parsedMovieTime };
    }

    result.push({
      id: r.id,
      reactionTime: r.reactionTime,
      rawText: r.rawText,
      parsedMovieTime: r.parsedMovieTime,
      confidence: r.confidence,
      flagged,
      flagReason,
      included,
    });
  }

  return result;
}

export function readingsToAnchors(readings: OcrReading[]): Anchor[] {
  const valid = readings
    .filter((r) => r.included && r.parsedMovieTime !== null && Number.isFinite(r.parsedMovieTime))
    .sort((a, b) => a.reactionTime - b.reactionTime)
    .map((r) => ({
      reactionTime: Number(r.reactionTime.toFixed(2)),
      movieTime: Number((r.parsedMovieTime as number).toFixed(2)),
    }));

  if (valid.length === 0) return [];
  if (valid.length === 1) {
    return [{ id: `ocr-0`, reactionTime: valid[0].reactionTime, movieTime: valid[0].movieTime }];
  }

  // Step 1: Collapse consecutive identical movie timestamps into [start, end] hold boundary points
  const collapsed: Array<{ reactionTime: number; movieTime: number; isHoldEdge: boolean }> = [];
  let i = 0;
  while (i < valid.length) {
    let j = i;
    while (
      j + 1 < valid.length &&
      Math.abs(valid[j + 1].movieTime - valid[i].movieTime) <= HOLD_MOVIE_EPSILON
    ) {
      j++;
    }
    if (j > i) {
      collapsed.push({
        reactionTime: valid[i].reactionTime,
        movieTime: valid[i].movieTime,
        isHoldEdge: true,
      });
      collapsed.push({
        reactionTime: valid[j].reactionTime,
        movieTime: valid[j].movieTime,
        isHoldEdge: true,
      });
    } else {
      collapsed.push({
        reactionTime: valid[i].reactionTime,
        movieTime: valid[i].movieTime,
        isHoldEdge: false,
      });
    }
    i = j + 1;
  }

  // Step 2: Keep first, last, all hold edges, and any point whose linear offset deviates > 0.8s
  const anchors: Anchor[] = [];
  const pushAnchor = (pt: { reactionTime: number; movieTime: number }) => {
    const prev = anchors[anchors.length - 1];
    if (
      prev &&
      Math.abs(prev.reactionTime - pt.reactionTime) <= TIME_EPSILON &&
      Math.abs(prev.movieTime - pt.movieTime) <= TIME_EPSILON
    ) {
      return;
    }
    anchors.push({
      id: `ocr-${anchors.length}`,
      reactionTime: pt.reactionTime,
      movieTime: pt.movieTime,
    });
  };

  pushAnchor(collapsed[0]);

  for (let k = 1; k < collapsed.length - 1; k++) {
    const curr = collapsed[k];
    if (curr.isHoldEdge) {
      pushAnchor(curr);
      continue;
    }

    const prev = anchors[anchors.length - 1];
    const next = collapsed[k + 1];
    const dtPrev = curr.reactionTime - prev.reactionTime;
    const predictedFromPrev = prev.movieTime + dtPrev;
    const offsetDrift = Math.abs(curr.movieTime - predictedFromPrev);

    // Also keep if next point starts a skip/offset jump
    const dtNext = next.reactionTime - curr.reactionTime;
    const dmNext = next.movieTime - curr.movieTime;
    const nextIsJump = dtNext > 0 && Math.abs(dmNext - dtNext) > 1.2;

    if (offsetDrift > 0.8 || nextIsJump) {
      pushAnchor(curr);
    }
  }

  pushAnchor(collapsed[collapsed.length - 1]);
  return anchors;
}

export function isRiskyContainer(filename: string): boolean {
  return /\.(mkv|avi|wmv)$/i.test(filename.trim());
}

export function getPairStorageKey(
  movie: { name: string; size: number },
  reaction: { name: string; size: number },
): string {
  return `syncview-lab:anchors:${movie.name}:${movie.size}__${reaction.name}:${reaction.size}`;
}
