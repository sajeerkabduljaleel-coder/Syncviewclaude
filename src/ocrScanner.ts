import { createWorker, PSM } from 'tesseract.js';
import {
  type Anchor,
  analyzeOcrReadings,
  classifySegments,
  extractTimestampFromOcr,
  findSecondTickTransition,
  type OcrReading,
} from './syncMap';
import { globalToLocal, localToGlobal, type RawOcrSample } from './movieTimeline';

export interface NormalizedRect {
  x: number; // 0..1
  y: number; // 0..1
  width: number; // 0..1
  height: number; // 0..1
}

export interface ScanProgress {
  phase?: 'scan' | 'refine';
  current: number;
  total: number;
  percent: number;
  reactionTime: number;
  lastText: string;
}

export interface ScanOptions {
  reactionUrl: string;
  rect: NormalizedRect;
  intervalSec: number;
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
}

export interface RefineOptions {
  reactionUrl: string;
  rect: NormalizedRect;
  anchors: Anchor[];
  episodeDurations?: number[];
  timestampResetsPerEpisode?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
}

function waitForEvent(
  target: EventTarget,
  eventName: string,
  timeoutMs = 8000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${eventName}`));
    }, timeoutMs);

    const onSuccess = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Hidden video failed to load or seek frame'));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      target.removeEventListener(eventName, onSuccess);
      target.removeEventListener('error', onError);
    };

    target.addEventListener(eventName, onSuccess, { once: true });
    target.addEventListener('error', onError, { once: true });
  });
}

export function drawUpscaledCrop(
  source: HTMLVideoElement,
  rect: NormalizedRect,
  canvas: HTMLCanvasElement,
): void {
  const vw = source.videoWidth;
  const vh = source.videoHeight;
  if (!vw || !vh) return;

  const sx = Math.max(0, Math.floor(rect.x * vw));
  const sy = Math.max(0, Math.floor(rect.y * vh));
  const sw = Math.max(4, Math.min(vw - sx, Math.ceil(rect.width * vw)));
  const sh = Math.max(4, Math.min(vh - sy, Math.ceil(rect.height * vh)));

  const scale = Math.min(4, Math.max(2, Math.ceil(96 / sh)));
  const dw = Math.min(720, sw * scale);
  const dh = Math.min(280, sh * scale);

  canvas.width = dw;
  canvas.height = dh;

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);

  // Convert to high-contrast grayscale, auto-inverting dark backgrounds so text is dark-on-light for Tesseract
  const imgData = ctx.getImageData(0, 0, dw, dh);
  const data = imgData.data;
  let lumSum = 0;
  const pixelCount = dw * dh;

  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    lumSum += lum;
  }

  const avgLum = lumSum / Math.max(1, pixelCount);
  const invert = avgLum < 128;

  for (let i = 0; i < data.length; i += 4) {
    let lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (invert) lum = 255 - lum;
    // Gentle contrast stretch around midpoint
    const stretched = Math.max(0, Math.min(255, (lum - 128) * 1.85 + 128));
    data[i] = stretched;
    data[i + 1] = stretched;
    data[i + 2] = stretched;
    data[i + 3] = 255;
  }

  ctx.putImageData(imgData, 0, 0);
}

export async function scanReactionRawSamples(options: ScanOptions): Promise<RawOcrSample[]> {
  const { reactionUrl, rect, signal, onProgress } = options;
  const intervalSec = Math.max(1, Math.min(120, options.intervalSec));

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = reactionUrl;

  const canvas = document.createElement('canvas');
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;

  try {
    if (video.readyState < 1) {
      await waitForEvent(video, 'loadedmetadata', 10000);
    }

    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0 || video.videoWidth === 0) {
      throw new Error('Reaction video has no decodable video frames for OCR scanning.');
    }

    const timestamps: number[] = [];
    for (let t = 0; t < duration; t += intervalSec) {
      timestamps.push(Number(t.toFixed(2)));
    }
    if (timestamps.length === 0) {
      timestamps.push(0);
    }

    worker = await createWorker('eng');
    await worker.setParameters({
      tessedit_char_whitelist: '0123456789:',
      tessedit_pageseg_mode: PSM.SINGLE_LINE,
    });

    const rawReadings: RawOcrSample[] = [];

    for (let i = 0; i < timestamps.length; i++) {
      if (signal?.aborted) {
        break;
      }

      const t = Math.min(timestamps[i], Math.max(0, duration - 0.05));
      if (Math.abs(video.currentTime - t) > 0.01) {
        video.currentTime = t;
        await waitForEvent(video, 'seeked', 8000);
      } else if (video.readyState < 2) {
        await waitForEvent(video, 'loadeddata', 8000);
      }

      if (signal?.aborted) {
        break;
      }

      drawUpscaledCrop(video, rect, canvas);
      const res = await worker.recognize(canvas);
      const rawText = (res.data.text || '').trim().replace(/\s+/g, '');
      const confidence = Number.isFinite(res.data.confidence) ? res.data.confidence : 0;
      const parsedMovieTime = extractTimestampFromOcr(rawText);

      rawReadings.push({
        id: `scan-${i}`,
        reactionTime: t,
        rawText,
        parsedMovieTime,
        confidence,
      });

      onProgress?.({
        phase: 'scan',
        current: i + 1,
        total: timestamps.length,
        percent: Math.round(((i + 1) / timestamps.length) * 100),
        reactionTime: t,
        lastText: rawText || '—',
      });
    }

    return rawReadings;
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // Ignore worker termination errors
      }
    }
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
}

export async function scanReactionTimestamps(options: ScanOptions): Promise<OcrReading[]> {
  const intervalSec = Math.max(1, Math.min(120, options.intervalSec));
  const rawReadings = await scanReactionRawSamples(options);
  return analyzeOcrReadings(rawReadings, intervalSec);
}

export async function refineAnchorsSubSecond(options: RefineOptions): Promise<Anchor[]> {
  const { reactionUrl, rect, anchors, signal, onProgress } = options;
  if (anchors.length === 0) return [];

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = reactionUrl;

  const canvas = document.createElement('canvas');
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;

  try {
    if (video.readyState < 1) {
      await waitForEvent(video, 'loadedmetadata', 10000);
    }

    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0 || video.videoWidth === 0) {
      return anchors;
    }

    worker = await createWorker('eng');
    await worker.setParameters({
      tessedit_char_whitelist: '0123456789:',
      tessedit_pageseg_mode: PSM.SINGLE_LINE,
    });

    // Identify hold anchor indices so we never break equal movieTime pairs on holds
    const segments = classifySegments(anchors);
    const holdAnchorIndices = new Set<number>();
    for (const seg of segments) {
      if (seg.type === 'hold') {
        holdAnchorIndices.add(seg.index);
        holdAnchorIndices.add(seg.index + 1);
      }
    }

    const refined: Anchor[] = [...anchors];
    const totalAnchors = anchors.length;

    for (let idx = 0; idx < totalAnchors; idx++) {
      if (signal?.aborted) break;

      const anchor = anchors[idx];
      if (holdAnchorIndices.has(idx)) {
        onProgress?.({
          phase: 'refine',
          current: idx + 1,
          total: totalAnchors,
          percent: Math.round(((idx + 1) / totalAnchors) * 100),
          reactionTime: anchor.reactionTime,
          lastText: 'hold kept',
        });
        continue;
      }

      const startT = Math.max(0, anchor.reactionTime - 1);
      const endT = Math.min(Math.max(0, duration - 0.05), anchor.reactionTime + 1);
      const samples: Array<{ reactionTime: number; movieTime: number | null }> = [];
      let lastText = '—';

      for (let t = startT; t <= endT + 0.001; t += 0.1) {
        if (signal?.aborted) break;
        const clampedT = Number(Math.min(endT, t).toFixed(2));

        if (Math.abs(video.currentTime - clampedT) > 0.005) {
          video.currentTime = clampedT;
          await waitForEvent(video, 'seeked', 8000);
        } else if (video.readyState < 2) {
          await waitForEvent(video, 'loadeddata', 8000);
        }

        if (signal?.aborted) break;

        drawUpscaledCrop(video, rect, canvas);
        const res = await worker.recognize(canvas);
        const rawText = (res.data.text || '').trim().replace(/\s+/g, '');
        const parsedMovieTime = extractTimestampFromOcr(rawText);
        if (rawText) lastText = rawText;

        samples.push({
          reactionTime: clampedT,
          movieTime: parsedMovieTime,
        });
      }

      const transition = findSecondTickTransition(samples, anchor.reactionTime);
      if (transition) {
        let globalMovieTime = transition.movieTime;
        if (
          options.timestampResetsPerEpisode &&
          options.episodeDurations &&
          options.episodeDurations.length > 1
        ) {
          const ep = globalToLocal(anchor.movieTime, options.episodeDurations);
          const epOffset = localToGlobal(ep.index, 0, options.episodeDurations);
          if (epOffset > 0 && Math.abs(anchor.movieTime - (epOffset + transition.movieTime)) < 10) {
            globalMovieTime = Number((epOffset + transition.movieTime).toFixed(2));
          }
        }
        refined[idx] = {
          ...anchor,
          reactionTime: transition.reactionTime,
          movieTime: globalMovieTime,
        };
      }

      onProgress?.({
        phase: 'refine',
        current: idx + 1,
        total: totalAnchors,
        percent: Math.round(((idx + 1) / totalAnchors) * 100),
        reactionTime: refined[idx].reactionTime,
        lastText,
      });
    }

    return refined;
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // Ignore worker termination errors
      }
    }
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
}
