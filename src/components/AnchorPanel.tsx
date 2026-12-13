import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  Plus,
  ScanText,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  type Anchor,
  classifySegments,
  formatTime,
  type OcrReading,
  parseTime,
  readingsToAnchors,
  sortAnchors,
} from '../syncMap';
import {
  drawUpscaledCrop,
  type NormalizedRect,
  refineAnchorsSubSecond,
  type ScanProgress,
  scanReactionRawSamples,
} from '../ocrScanner';
import {
  convertAndAnalyzeSeriesOcr,
  type EpisodeBoundary,
  globalToLocal,
  type RawOcrSample,
  sanitizeStageOverlay,
  type StageOverlayConfig,
  type TimestampMode,
} from '../movieTimeline';

interface AnchorPanelProps {
  anchors: Anchor[];
  onChangeAnchors: (next: Anchor[]) => void;
  offsetSec: number;
  onChangeOffsetSec: (next: number) => void;
  stageOverlay: StageOverlayConfig;
  onChangeStageOverlay: (next: StageOverlayConfig) => void;
  episodeDurations: number[];
  episodeCount: number;
  getCurrentTimes: () => { reactionTime: number; movieTime: number };
  onSeekToReaction: (reactionTime: number) => void;
  reactionUrl: string;
  reactionDuration: number;
  movieName: string;
  reactionName: string;
}

export function AnchorPanel({
  anchors,
  onChangeAnchors,
  offsetSec,
  onChangeOffsetSec,
  stageOverlay,
  onChangeStageOverlay,
  episodeDurations,
  episodeCount,
  getCurrentTimes,
  onSeekToReaction,
  reactionUrl,
  reactionDuration,
  movieName,
  reactionName,
}: AnchorPanelProps) {
  const [importError, setImportError] = useState<string | null>(null);
  const [editingDrafts, setEditingDrafts] = useState<
    Record<string, { reaction: string; movie: string; invalid?: boolean }>
  >({});
  const importInputRef = useRef<HTMLInputElement>(null);

  // OCR Modal state
  const [ocrOpen, setOcrOpen] = useState(false);
  const [sampleTime, setSampleTime] = useState(0);
  const [intervalSec, setIntervalSec] = useState(5);
  const [timestampMode, setTimestampMode] = useState<TimestampMode>('auto');
  const [cropRect, setCropRect] = useState<NormalizedRect | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const frameVideoRef = useRef<HTMLVideoElement | null>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cropPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [scanning, setScanning] = useState(false);
  const [refining, setRefining] = useState(false);
  const [refineSubSecond, setRefineSubSecond] = useState(true);
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [rawSamples, setRawSamples] = useState<RawOcrSample[] | null>(null);
  const [detectedBoundaries, setDetectedBoundaries] = useState<EpisodeBoundary[]>([]);
  const [effectiveOcrMode, setEffectiveOcrMode] = useState<'resets' | 'continuous'>('continuous');
  const [readings, setReadings] = useState<OcrReading[] | null>(null);
  const [readingInputs, setReadingInputs] = useState<Record<string, string>>({});
  const abortControllerRef = useRef<AbortController | null>(null);

  const sorted = sortAnchors(anchors);
  const segments = classifySegments(sorted);

  const handleAddAnchorHere = () => {
    const { reactionTime, movieTime } = getCurrentTimes();
    const next: Anchor = {
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      reactionTime: Number(reactionTime.toFixed(2)),
      movieTime: Number(movieTime.toFixed(2)),
    };
    onChangeAnchors(sortAnchors([...anchors, next]));
  };

  const handleDeleteAnchor = (id: string) => {
    onChangeAnchors(anchors.filter((a) => a.id !== id));
  };

  const startOrUpdateDraft = (anchor: Anchor, field: 'reaction' | 'movie', value: string) => {
    setEditingDrafts((prev) => {
      const current = prev[anchor.id] ?? {
        reaction: formatTime(anchor.reactionTime, true),
        movie: formatTime(anchor.movieTime, true),
      };
      return {
        ...prev,
        [anchor.id]: { ...current, [field]: value, invalid: false },
      };
    });
  };

  const commitDraft = (anchor: Anchor) => {
    const draft = editingDrafts[anchor.id];
    if (!draft) return;

    const rParsed = parseTime(draft.reaction);
    const mParsed = parseTime(draft.movie);
    if (rParsed === null || mParsed === null) {
      setEditingDrafts((prev) => ({
        ...prev,
        [anchor.id]: { ...draft, invalid: true },
      }));
      return;
    }

    const updated = anchors.map((item) =>
      item.id === anchor.id
        ? {
            ...item,
            reactionTime: Number(rParsed.toFixed(2)),
            movieTime: Number(mParsed.toFixed(2)),
          }
        : item,
    );
    onChangeAnchors(sortAnchors(updated));
    setEditingDrafts((prev) => {
      const copy = { ...prev };
      delete copy[anchor.id];
      return copy;
    });
  };

  const handleExportJson = () => {
    const payload = {
      version: 1,
      movieName,
      reactionName,
      offsetSec,
      stageOverlay,
      anchors: sorted.map(({ reactionTime, movieTime }) => ({
        reactionTime,
        movieTime,
      })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `syncview-anchors.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportJson = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportError(null);

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const rawList = Array.isArray(parsed) ? parsed : parsed?.anchors;
      if (!Array.isArray(rawList)) {
        throw new Error('JSON must be an array of anchors or an object with an "anchors" array.');
      }

      const imported: Anchor[] = rawList
        .map((item, idx) => {
          const r =
            typeof item?.reactionTime === 'number'
              ? item.reactionTime
              : typeof item?.reactionTime === 'string'
                ? parseTime(item.reactionTime)
                : null;
          const m =
            typeof item?.movieTime === 'number'
              ? item.movieTime
              : typeof item?.movieTime === 'string'
                ? parseTime(item.movieTime)
                : null;
          if (r === null || m === null || r < 0 || m < 0) return null;
          return {
            id: `imp-${Date.now()}-${idx}`,
            reactionTime: Number(r.toFixed(2)),
            movieTime: Number(m.toFixed(2)),
          };
        })
        .filter((x): x is Anchor => x !== null);

      if (imported.length === 0) {
        throw new Error('No valid { reactionTime, movieTime } entries found in JSON.');
      }
      onChangeAnchors(sortAnchors(imported));
      if (
        !Array.isArray(parsed) &&
        typeof parsed?.offsetSec === 'number' &&
        Number.isFinite(parsed.offsetSec)
      ) {
        onChangeOffsetSec(Number(parsed.offsetSec.toFixed(2)));
      }
      if (!Array.isArray(parsed) && parsed?.stageOverlay && typeof parsed.stageOverlay === 'object') {
        onChangeStageOverlay(sanitizeStageOverlay(parsed.stageOverlay));
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to parse JSON file.');
    }
  };

  // Draw the current frame in the OCR modal whenever sampleTime or cropRect updates
  const renderFrameCanvas = () => {
    const video = frameVideoRef.current;
    const canvas = frameCanvasRef.current;
    if (!video || !canvas || !video.videoWidth || !video.videoHeight) return;

    const maxW = 760;
    const scale = Math.min(1, maxW / video.videoWidth);
    const cw = Math.round(video.videoWidth * scale);
    const ch = Math.round(video.videoHeight * scale);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, cw, ch);

    if (cropRect && cropRect.width > 0.005 && cropRect.height > 0.005) {
      const rx = cropRect.x * cw;
      const ry = cropRect.y * ch;
      const rw = cropRect.width * cw;
      const rh = cropRect.height * ch;

      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.fillRect(0, 0, cw, ry);
      ctx.fillRect(0, ry + rh, cw, ch - (ry + rh));
      ctx.fillRect(0, ry, rx, rh);
      ctx.fillRect(rx + rw, ry, cw - (rx + rw), rh);

      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.strokeRect(rx, ry, rw, rh);

      if (cropPreviewCanvasRef.current) {
        drawUpscaledCrop(video, cropRect, cropPreviewCanvasRef.current);
      }
    }
  };

  useEffect(() => {
    if (!ocrOpen) return;
    const { reactionTime } = getCurrentTimes();
    setSampleTime(reactionTime);
    setScanError(null);
    setScanProgress(null);
    setRawSamples(null);
    setDetectedBoundaries([]);
    setReadings(null);
  }, [ocrOpen]);

  useEffect(() => {
    if (!ocrOpen) return;
    const video = frameVideoRef.current;
    if (!video) return;
    if (Math.abs(video.currentTime - sampleTime) > 0.05) {
      video.currentTime = sampleTime;
    } else {
      renderFrameCanvas();
    }
  }, [ocrOpen, sampleTime, cropRect]);

  const getPointerNormalized = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (scanning) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getPointerNormalized(e);
    dragStartRef.current = pt;
    setIsDragging(true);
    setCropRect({ x: pt.x, y: pt.y, width: 0, height: 0 });
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDragging || !dragStartRef.current) return;
    const pt = getPointerNormalized(e);
    const start = dragStartRef.current;
    setCropRect({
      x: Math.min(start.x, pt.x),
      y: Math.min(start.y, pt.y),
      width: Math.abs(pt.x - start.x),
      height: Math.abs(pt.y - start.y),
    });
  };

  const handleCanvasPointerUp = () => {
    setIsDragging(false);
    dragStartRef.current = null;
  };

  const applySeriesAnalysis = (samples: RawOcrSample[], mode: TimestampMode) => {
    const analyzed = convertAndAnalyzeSeriesOcr(
      samples,
      episodeDurations,
      intervalSec,
      mode,
    );
    setEffectiveOcrMode(analyzed.effectiveMode);
    setDetectedBoundaries(analyzed.boundaries);
    setReadings(analyzed.readings);
    const drafts: Record<string, string> = {};
    for (const r of analyzed.readings) {
      drafts[r.id] = r.parsedMovieTime !== null ? formatTime(r.parsedMovieTime) : r.rawText;
    }
    setReadingInputs(drafts);
  };

  const handleTimestampModeChange = (nextMode: TimestampMode) => {
    setTimestampMode(nextMode);
    if (rawSamples) {
      applySeriesAnalysis(rawSamples, nextMode);
    }
  };

  const handleStartOcrScan = async () => {
    if (!cropRect || cropRect.width < 0.01 || cropRect.height < 0.01) {
      setScanError('Draw a rectangle over the burned-in timestamp first.');
      return;
    }
    setScanError(null);
    setScanning(true);
    setRawSamples(null);
    setDetectedBoundaries([]);
    setReadings(null);
    setScanProgress({ current: 0, total: 1, percent: 0, reactionTime: 0, lastText: 'Starting…' });

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const samples = await scanReactionRawSamples({
        reactionUrl,
        rect: cropRect,
        intervalSec,
        signal: controller.signal,
        onProgress: (p) => setScanProgress(p),
      });
      setRawSamples(samples);
      applySeriesAnalysis(samples, timestampMode);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'OCR scan failed.');
    } finally {
      setScanning(false);
      abortControllerRef.current = null;
    }
  };

  const handleCancelScan = () => {
    abortControllerRef.current?.abort();
  };

  const handleReadingTimeEdit = (id: string, val: string) => {
    setReadingInputs((prev) => ({ ...prev, [id]: val }));
    const parsed = parseTime(val);
    setReadings((prev) =>
      prev
        ? prev.map((r) =>
            r.id === id
              ? {
                  ...r,
                  parsedMovieTime: parsed,
                  included: parsed !== null ? true : false,
                  flagged: parsed === null,
                  flagReason: parsed === null ? 'Invalid time format' : null,
                }
              : r,
          )
        : prev,
    );
  };

  const handleToggleReading = (id: string) => {
    setReadings((prev) =>
      prev
        ? prev.map((r) => (r.id === id ? { ...r, included: !r.included } : r))
        : prev,
    );
  };

  const handleAcceptOcrAnchors = async () => {
    if (!readings || scanning || refining) return;
    const generated = readingsToAnchors(readings);
    if (generated.length === 0) {
      setScanError('Select at least one valid reading before accepting.');
      return;
    }

    if (!refineSubSecond || !cropRect || cropRect.width < 0.01 || cropRect.height < 0.01) {
      onChangeAnchors(sortAnchors(generated));
      setOcrOpen(false);
      return;
    }

    setScanError(null);
    setRefining(true);
    setScanProgress({
      phase: 'refine',
      current: 0,
      total: generated.length,
      percent: 0,
      reactionTime: generated[0].reactionTime,
      lastText: 'Starting…',
    });

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const refined = await refineAnchorsSubSecond({
        reactionUrl,
        rect: cropRect,
        anchors: generated,
        episodeDurations,
        timestampResetsPerEpisode: effectiveOcrMode === 'resets',
        signal: controller.signal,
        onProgress: (p) => setScanProgress(p),
      });
      if (!controller.signal.aborted) {
        onChangeAnchors(sortAnchors(refined));
        setOcrOpen(false);
      }
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'Sub-second refinement failed.');
    } finally {
      setRefining(false);
      abortControllerRef.current = null;
    }
  };

  const segmentTypeAfterAnchor = (index: number) => {
    const seg = segments[index];
    if (!seg) return null;
    return seg.type;
  };

  return (
    <aside
      aria-label="Sync anchors"
      className="flex flex-col bg-[#12151c] border border-[#232937] rounded-lg overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-[#232937]">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Sync Anchors</h2>
          <p className="text-xs text-zinc-400 font-mono tabular-nums mt-0.5">
            {sorted.length} {sorted.length === 1 ? 'anchor' : 'anchors'} · saved locally
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleExportJson}
            disabled={sorted.length === 0}
            title="Export anchors as JSON"
            aria-label="Export anchors as JSON"
            className="p-2 rounded-md border border-[#232937] text-zinc-300 hover:text-white hover:bg-[#1a1f2b] disabled:opacity-40 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            title="Import anchors from JSON"
            aria-label="Import anchors from JSON"
            className="p-2 rounded-md border border-[#232937] text-zinc-300 hover:text-white hover:bg-[#1a1f2b] transition-colors"
          >
            <Upload className="w-3.5 h-3.5" />
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            onChange={handleImportJson}
            className="sr-only"
            aria-label="Import anchor JSON file"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-[#232937] bg-[#0f1218]">
        <button
          type="button"
          onClick={handleAddAnchorHere}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-zinc-950 bg-sky-400 hover:bg-sky-300 rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          Add anchor here
        </button>
        <button
          type="button"
          onClick={() => setOcrOpen(true)}
          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          <ScanText className="w-3.5 h-3.5 text-sky-400" />
          Auto-detect OCR
        </button>
      </div>

      {importError && (
        <div
          role="alert"
          className="mx-4 mt-3 px-3 py-2 text-xs text-rose-200 bg-rose-950/50 border border-rose-500/40 rounded-md flex items-center justify-between gap-2"
        >
          <span>{importError}</span>
          <button
            type="button"
            onClick={() => setImportError(null)}
            aria-label="Dismiss import error"
            className="text-rose-300 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto max-h-[420px] xl:max-h-[560px]">
        {sorted.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <p className="text-sm text-zinc-300 font-medium">No anchors yet</p>
            <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">
              Align both videos manually and click “Add anchor here”, import a JSON map, or scan
              the burned-in timestamp with OCR.
            </p>
          </div>
        ) : (
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#232937] text-[11px] font-medium text-zinc-400 bg-[#0f1218]">
                <th className="py-2 pl-4 pr-2 font-medium">Reaction</th>
                <th className="py-2 px-2 font-medium">Movie</th>
                <th className="py-2 px-2 font-medium">Next</th>
                <th className="py-2 pl-1 pr-3 text-right font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1d222e] text-xs font-mono tabular-nums">
              {sorted.map((anchor, idx) => {
                const draft = editingDrafts[anchor.id];
                const nextType = segmentTypeAfterAnchor(idx);
                return (
                  <tr
                    key={anchor.id}
                    className="hover:bg-[#171b24] transition-colors group"
                  >
                    <td className="py-2 pl-4 pr-1.5">
                      <input
                        type="text"
                        aria-label={`Anchor ${idx + 1} reaction time`}
                        value={draft ? draft.reaction : formatTime(anchor.reactionTime, true)}
                        onChange={(e) => startOrUpdateDraft(anchor, 'reaction', e.target.value)}
                        onBlur={() => commitDraft(anchor)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur();
                          }
                        }}
                        className={`w-[84px] px-1.5 py-1 rounded bg-[#0c0e13] border text-zinc-100 focus:outline-none focus:border-sky-400 ${
                          draft?.invalid ? 'border-rose-500' : 'border-[#232937]'
                        }`}
                      />
                    </td>
                    <td className="py-2 px-1.5">
                      <div className="flex items-center gap-1">
                        {episodeCount > 1 && (
                          <span
                            data-testid={`anchor-ep-${idx}`}
                            className="text-[11px] font-mono text-sky-400 shrink-0"
                          >
                            E{globalToLocal(anchor.movieTime, episodeDurations).index + 1}
                          </span>
                        )}
                        <input
                          type="text"
                          aria-label={`Anchor ${idx + 1} movie time`}
                          value={draft ? draft.movie : formatTime(anchor.movieTime, true)}
                          onChange={(e) => startOrUpdateDraft(anchor, 'movie', e.target.value)}
                          onBlur={() => commitDraft(anchor)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.currentTarget.blur();
                            }
                          }}
                          className={`w-[80px] px-1.5 py-1 rounded bg-[#0c0e13] border text-zinc-100 focus:outline-none focus:border-sky-400 ${
                            draft?.invalid ? 'border-rose-500' : 'border-[#232937]'
                          }`}
                        />
                      </div>
                    </td>
                    <td className="py-2 px-2 font-sans text-[11px]">
                      {nextType === 'hold' && (
                        <span className="text-amber-400 font-medium">Hold</span>
                      )}
                      {nextType === 'skip' && (
                        <span className="text-rose-400 font-medium">Skip</span>
                      )}
                      {nextType === 'linear' && <span className="text-zinc-500">1:1</span>}
                      {nextType === null && <span className="text-zinc-600">—</span>}
                    </td>
                    <td className="py-2 pl-1 pr-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onSeekToReaction(anchor.reactionTime)}
                        title={`Seek to anchor ${idx + 1}`}
                        aria-label={`Seek to anchor ${idx + 1}`}
                        className="text-[11px] font-sans text-sky-400 hover:text-sky-300 mr-2"
                      >
                        Go
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteAnchor(anchor.id)}
                        title={`Delete anchor ${idx + 1}`}
                        aria-label={`Delete anchor ${idx + 1}`}
                        className="text-zinc-500 hover:text-rose-400 align-middle transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5 inline" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* OCR Auto-Detect Modal */}
      {ocrOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="ocr-modal-title"
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
        >
          <div className="bg-[#12151c] border border-[#272e3d] rounded-lg w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#232937]">
              <div>
                <h3 id="ocr-modal-title" className="text-base font-semibold text-zinc-100">
                  Auto-detect burned-in movie timestamp
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Drag a tight rectangle around the movie timestamp on the reaction frame, then
                  scan and review.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  handleCancelScan();
                  setOcrOpen(false);
                }}
                aria-label="Close OCR dialog"
                className="p-1.5 rounded-md text-zinc-400 hover:text-white hover:bg-[#1c212d]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              {/* Hidden video used for frame preview */}
              <video
                ref={frameVideoRef}
                src={reactionUrl}
                muted
                playsInline
                preload="auto"
                onLoadedData={renderFrameCanvas}
                onSeeked={renderFrameCanvas}
                className="hidden"
              />

              {/* Step 1: Frame & crop selection */}
              <div className="grid grid-cols-1 lg:grid-cols-[1fr_240px] gap-4 items-start">
                <div className="space-y-2.5">
                  <div className="bg-black border border-[#232937] rounded-md overflow-hidden flex items-center justify-center">
                    <canvas
                      ref={frameCanvasRef}
                      data-testid="ocr-frame-canvas"
                      onPointerDown={handleCanvasPointerDown}
                      onPointerMove={handleCanvasPointerMove}
                      onPointerUp={handleCanvasPointerUp}
                      className="max-w-full max-h-[340px] w-auto h-auto cursor-crosshair touch-none select-none"
                    />
                  </div>
                  <div className="flex items-center gap-3">
                    <label
                      htmlFor="ocr-preview-scrub"
                      className="text-xs text-zinc-400 whitespace-nowrap"
                    >
                      Preview frame
                    </label>
                    <input
                      id="ocr-preview-scrub"
                      type="range"
                      min={0}
                      max={Math.max(0.1, reactionDuration)}
                      step={0.5}
                      value={sampleTime}
                      onChange={(e) => setSampleTime(Number(e.target.value))}
                      className="flex-1 accent-sky-400"
                    />
                    <span className="text-xs font-mono tabular-nums text-zinc-300 w-16 text-right">
                      {formatTime(sampleTime)}
                    </span>
                  </div>
                </div>

                <div className="space-y-3 bg-[#0e1117] border border-[#232937] rounded-md p-3.5">
                  <div>
                    <p className="text-xs font-medium text-zinc-300">Upscaled OCR Crop</p>
                    <div className="mt-2 h-20 p-2 bg-black border border-[#232937] rounded flex items-center justify-center overflow-hidden">
                      {cropRect && cropRect.width > 0.01 ? (
                        <canvas
                          ref={cropPreviewCanvasRef}
                          className="max-w-full max-h-full object-contain"
                        />
                      ) : (
                        <span className="text-[11px] text-zinc-500 px-2 text-center">
                          Drag on frame to select timestamp box
                        </span>
                      )}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="ocr-interval"
                      className="block text-xs font-medium text-zinc-300"
                    >
                      Sample every (seconds)
                    </label>
                    <input
                      id="ocr-interval"
                      type="number"
                      min={1}
                      max={60}
                      value={intervalSec}
                      disabled={scanning || refining}
                      onChange={(e) => setIntervalSec(Math.max(1, Number(e.target.value) || 5))}
                      className="mt-1.5 w-full px-2.5 py-1.5 text-sm font-mono tabular-nums bg-[#12151c] border border-[#2a3142] rounded text-zinc-100 focus:outline-none focus:border-sky-400"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="ocr-timestamp-mode"
                      className="block text-xs font-medium text-zinc-300"
                    >
                      Timestamp mode
                    </label>
                    <select
                      id="ocr-timestamp-mode"
                      value={timestampMode}
                      disabled={scanning || refining}
                      onChange={(e) =>
                        handleTimestampModeChange(e.target.value as TimestampMode)
                      }
                      className="mt-1.5 w-full px-2.5 py-1.5 text-xs bg-[#12151c] border border-[#2a3142] rounded text-zinc-100 focus:outline-none focus:border-sky-400"
                    >
                      <option value="auto">Auto</option>
                      <option value="resets">Resets each episode</option>
                      <option value="continuous">Continuous</option>
                    </select>
                  </div>

                  <label className="flex items-start gap-2 text-xs text-zinc-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={refineSubSecond}
                      disabled={scanning || refining}
                      onChange={(e) => setRefineSubSecond(e.target.checked)}
                      className="mt-0.5 accent-sky-400"
                    />
                    <span>Refine to sub-second accuracy</span>
                  </label>

                  {!(scanning || refining) ? (
                    <button
                      type="button"
                      onClick={handleStartOcrScan}
                      disabled={!cropRect || cropRect.width < 0.01}
                      className="w-full py-2 px-3 text-xs font-semibold text-zinc-950 bg-sky-400 hover:bg-sky-300 disabled:opacity-40 rounded-md transition-colors whitespace-nowrap"
                    >
                      Run Timestamp Scan
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleCancelScan}
                      className="w-full py-2 px-3 text-xs font-semibold text-rose-100 bg-rose-600 hover:bg-rose-500 rounded-md transition-colors whitespace-nowrap"
                    >
                      {refining ? 'Cancel Refinement' : 'Cancel Scan'}
                    </button>
                  )}
                </div>
              </div>

              {/* Progress bar */}
              {scanProgress && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-zinc-300 font-mono tabular-nums">
                    <span>
                      {scanProgress.phase === 'refine' ? 'Refining anchor' : 'Scanning frame'}{' '}
                      {scanProgress.current} / {scanProgress.total} (
                      {formatTime(scanProgress.reactionTime)}) · OCR: {scanProgress.lastText}
                    </span>
                    <span>{scanProgress.percent}%</span>
                  </div>
                  <div className="h-2 w-full bg-[#1a1f2b] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-sky-400 transition-[width] duration-150"
                      style={{ width: `${scanProgress.percent}%` }}
                    />
                  </div>
                </div>
              )}

              {scanError && (
                <div
                  role="alert"
                  className="px-3 py-2 text-xs text-rose-200 bg-rose-950/50 border border-rose-500/40 rounded-md flex items-center gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
                  <span>{scanError}</span>
                </div>
              )}

              {detectedBoundaries.length > 0 && (
                <div className="px-3 py-2 text-xs text-sky-200 bg-sky-950/40 border border-sky-500/35 rounded-md font-mono tabular-nums">
                  {detectedBoundaries
                    .map((b) => `Detected episode change at ${formatTime(b.reactionTime)}`)
                    .join(' · ')}
                </div>
              )}

              {/* Step 2: Review & Edit Readings */}
              {readings && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-zinc-200">
                      Review detected readings ({readings.filter((r) => r.included).length} of{' '}
                      {readings.length} selected · repeated identical times become holds)
                    </h4>
                  </div>
                  <div className="border border-[#232937] rounded-md overflow-hidden max-h-60 overflow-y-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-[#0e1117] border-b border-[#232937] text-zinc-400">
                          <th className="py-2 pl-3 pr-2 w-10">Use</th>
                          <th className="py-2 px-2">Reaction</th>
                          <th className="py-2 px-2">Raw OCR</th>
                          <th className="py-2 px-2">Movie time (edit)</th>
                          <th className="py-2 px-2">Conf</th>
                          <th className="py-2 px-3">Flag</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1d222e] font-mono tabular-nums">
                        {readings.map((r) => (
                          <tr
                            key={r.id}
                            className={r.flagged ? 'bg-amber-950/20' : 'bg-transparent'}
                          >
                            <td className="py-1.5 pl-3 pr-2">
                              <input
                                type="checkbox"
                                aria-label={`Include reading at ${formatTime(r.reactionTime)}`}
                                checked={r.included}
                                onChange={() => handleToggleReading(r.id)}
                                className="accent-sky-400"
                              />
                            </td>
                            <td className="py-1.5 px-2 text-zinc-300">
                              {formatTime(r.reactionTime)}
                            </td>
                            <td className="py-1.5 px-2 text-zinc-400">{r.rawText || '—'}</td>
                            <td className="py-1.5 px-2">
                              <input
                                type="text"
                                aria-label={`Edit movie time for ${formatTime(r.reactionTime)}`}
                                value={readingInputs[r.id] ?? ''}
                                onChange={(e) => handleReadingTimeEdit(r.id, e.target.value)}
                                placeholder="h:mm:ss"
                                className="w-24 px-2 py-0.5 bg-[#0c0e13] border border-[#2a3142] rounded text-zinc-100 focus:outline-none focus:border-sky-400"
                              />
                            </td>
                            <td className="py-1.5 px-2 text-zinc-400">
                              {Math.round(r.confidence)}%
                            </td>
                            <td className="py-1.5 px-3 font-sans">
                              {r.isSkipEdge ? (
                                <span className="text-sky-400">{r.flagReason}</span>
                              ) : r.flagReason ? (
                                <span className="text-amber-400">{r.flagReason}</span>
                              ) : (
                                <span className="text-emerald-400">OK</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 border-t border-[#232937] bg-[#0f1218]">
              <button
                type="button"
                onClick={() => {
                  handleCancelScan();
                  setOcrOpen(false);
                }}
                className="px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white rounded-md border border-[#2a3142] hover:bg-[#1a1f2b] whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!readings || scanning || refining}
                onClick={handleAcceptOcrAnchors}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-zinc-950 bg-sky-400 hover:bg-sky-300 disabled:opacity-40 rounded-md whitespace-nowrap"
              >
                <Check className="w-3.5 h-3.5" />
                {refining ? 'Refining…' : 'Accept Anchors'}
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
