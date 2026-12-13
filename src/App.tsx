import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Film,
  FolderOpen,
  Plus,
  Trash2,
  Video,
} from 'lucide-react';
import {
  type Anchor,
  isRiskyContainer,
  sortAnchors,
} from './syncMap';
import {
  DEFAULT_STAGE_OVERLAY,
  getReactionLayoutStorageKey,
  getSeriesStorageKey,
  sanitizeStageOverlay,
  type StageOverlayConfig,
} from './movieTimeline';
import { type LayoutMode, PlayerWorkspace } from './components/PlayerWorkspace';

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

interface SavedPairData {
  anchors: Anchor[];
  offsetSec: number;
  stageOverlay: StageOverlayConfig | null;
}

function loadSavedPairData(key: string): SavedPairData {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return { anchors: [], offsetSec: 0, stageOverlay: null };
    const parsed = JSON.parse(raw);
    const rawList = Array.isArray(parsed) ? parsed : parsed?.anchors;
    const offsetSec =
      !Array.isArray(parsed) &&
      typeof parsed?.offsetSec === 'number' &&
      Number.isFinite(parsed.offsetSec)
        ? Number(parsed.offsetSec.toFixed(2))
        : 0;
    const stageOverlay =
      !Array.isArray(parsed) && parsed?.stageOverlay && typeof parsed.stageOverlay === 'object'
        ? sanitizeStageOverlay(parsed.stageOverlay)
        : null;
    if (!Array.isArray(rawList)) return { anchors: [], offsetSec, stageOverlay };
    return {
      anchors: sortAnchors(
        rawList.filter(
          (a): a is Anchor =>
            a &&
            typeof a.id === 'string' &&
            typeof a.reactionTime === 'number' &&
            typeof a.movieTime === 'number',
        ),
      ),
      offsetSec,
      stageOverlay,
    };
  } catch {
    return { anchors: [], offsetSec: 0, stageOverlay: null };
  }
}

function loadSavedReactionLayout(key: string): StageOverlayConfig {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return { ...DEFAULT_STAGE_OVERLAY };
    return sanitizeStageOverlay(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_STAGE_OVERLAY };
  }
}

function savePairData(
  key: string,
  anchors: Anchor[],
  offsetSec: number,
  stageOverlay: StageOverlayConfig,
): void {
  try {
    window.localStorage.setItem(key, JSON.stringify({ anchors, offsetSec, stageOverlay }));
  } catch {
    // Ignore quota or storage restriction errors
  }
}

function saveReactionLayout(key: string, stageOverlay: StageOverlayConfig): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(stageOverlay));
  } catch {
    // Ignore quota or storage restriction errors
  }
}

export default function App() {
  const [movieFiles, setMovieFiles] = useState<File[]>([]);
  const [reactionFile, setReactionFile] = useState<File | null>(null);
  const [movieUrls, setMovieUrls] = useState<string[]>([]);
  const [reactionUrl, setReactionUrl] = useState<string | null>(null);

  const [inWorkspace, setInWorkspace] = useState(false);
  const [layout, setLayout] = useState<LayoutMode>('stage');
  const [anchors, setAnchors] = useState<Anchor[]>([]);
  const [offsetSec, setOffsetSec] = useState(0);
  const [stageOverlay, setStageOverlay] = useState<StageOverlayConfig>({
    ...DEFAULT_STAGE_OVERLAY,
  });

  const addEpisodeInputRef = useRef<HTMLInputElement | null>(null);

  // Manage object URLs cleanly for all movie episodes
  useEffect(() => {
    if (movieFiles.length === 0) {
      setMovieUrls([]);
      return;
    }
    const urls = movieFiles.map((file) => URL.createObjectURL(file));
    setMovieUrls(urls);
    return () => {
      for (const u of urls) {
        URL.revokeObjectURL(u);
      }
    };
  }, [movieFiles]);

  useEffect(() => {
    if (!reactionFile) {
      setReactionUrl(null);
      return;
    }
    const url = URL.createObjectURL(reactionFile);
    setReactionUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [reactionFile]);

  const storageKey = useMemo(() => {
    if (movieFiles.length === 0 || !reactionFile) return null;
    return getSeriesStorageKey(movieFiles, reactionFile);
  }, [movieFiles, reactionFile]);

  const reactionLayoutKey = useMemo(() => {
    if (!reactionFile) return null;
    return getReactionLayoutStorageKey(reactionFile);
  }, [reactionFile]);

  // Load saved anchors, offset, and stage overlay when file pair changes
  useEffect(() => {
    if (!storageKey) {
      setAnchors([]);
      setOffsetSec(0);
      setStageOverlay(
        reactionLayoutKey ? loadSavedReactionLayout(reactionLayoutKey) : { ...DEFAULT_STAGE_OVERLAY },
      );
      return;
    }
    const saved = loadSavedPairData(storageKey);
    setAnchors(saved.anchors);
    setOffsetSec(saved.offsetSec);
    if (saved.stageOverlay) {
      setStageOverlay(saved.stageOverlay);
    } else if (reactionLayoutKey) {
      setStageOverlay(loadSavedReactionLayout(reactionLayoutKey));
    } else {
      setStageOverlay({ ...DEFAULT_STAGE_OVERLAY });
    }
  }, [storageKey, reactionLayoutKey]);

  const handleChangeAnchors = (next: Anchor[]) => {
    const sorted = sortAnchors(next);
    setAnchors(sorted);
    if (storageKey) {
      savePairData(storageKey, sorted, offsetSec, stageOverlay);
    }
  };

  const handleChangeOffsetSec = (next: number) => {
    const rounded = Number(next.toFixed(2));
    setOffsetSec(rounded);
    if (storageKey) {
      savePairData(storageKey, anchors, rounded, stageOverlay);
    }
  };

  const handleChangeStageOverlay = (next: StageOverlayConfig) => {
    const sanitized = sanitizeStageOverlay(next);
    setStageOverlay(sanitized);
    if (storageKey) {
      savePairData(storageKey, anchors, offsetSec, sanitized);
    }
    if (reactionLayoutKey) {
      saveReactionLayout(reactionLayoutKey, sanitized);
    }
  };

  const handleSelectMovieFiles = (fileList: FileList | null, append: boolean) => {
    if (!fileList || fileList.length === 0) return;
    const picked = Array.from(fileList);
    setMovieFiles((prev) => (append ? [...prev, ...picked] : picked));
  };

  const handleMoveEpisode = (index: number, delta: -1 | 1) => {
    setMovieFiles((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const handleRemoveEpisode = (index: number) => {
    setMovieFiles((prev) => prev.filter((_, idx) => idx !== index));
  };

  const containerWarnings = useMemo(() => {
    const list: string[] = [];
    movieFiles.forEach((file, idx) => {
      if (isRiskyContainer(file.name)) {
        const prefix = movieFiles.length > 1 ? `Episode ${idx + 1}` : 'Movie';
        list.push(`${prefix} (${file.name}): audio may not play in browsers`);
      }
    });
    if (reactionFile && isRiskyContainer(reactionFile.name)) {
      list.push(`Reaction (${reactionFile.name}): audio may not play in browsers`);
    }
    return list;
  }, [movieFiles, reactionFile]);

  const readyToOpen = Boolean(
    movieFiles.length > 0 &&
      movieUrls.length === movieFiles.length &&
      reactionFile &&
      reactionUrl,
  );

  return (
    <div className="min-h-screen bg-[#0b0d11] text-zinc-100 flex flex-col">
      {/* Top Bar: 3-zone single row */}
      <header className="h-14 border-b border-[#232937] bg-[#0f1218] px-4 lg:px-6 flex items-center justify-between gap-8">
        <span className="text-base font-bold tracking-tight text-zinc-100 whitespace-nowrap shrink-0">
          SyncView Lab
        </span>

        {inWorkspace && readyToOpen && (
          <nav
            aria-label="Layout modes"
            className="flex items-center gap-1 p-1 bg-[#161a24] border border-[#232937] rounded-md"
          >
            {(
              [
                ['stage', 'Stage'],
                ['side-by-side', 'Side by side'],
                ['movie-focus', 'Movie focus'],
                ['reaction-focus', 'Reaction focus'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={layout === id}
                onClick={() => setLayout(id)}
                className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  layout === id
                    ? 'bg-sky-400 text-zinc-950 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>
        )}

        <div className="shrink-0">
          {inWorkspace && readyToOpen ? (
            <button
              type="button"
              onClick={() => setInWorkspace(false)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              Change files
            </button>
          ) : (
            <span className="text-xs text-zinc-400 whitespace-nowrap">
              Local files only · never leaves your device
            </span>
          )}
        </div>
      </header>

      <main className="flex-1">
        {inWorkspace && readyToOpen && reactionFile && reactionUrl ? (
          <PlayerWorkspace
            movieUrls={movieUrls}
            reactionUrl={reactionUrl}
            movieFiles={movieFiles}
            reactionFile={reactionFile}
            anchors={anchors}
            onChangeAnchors={handleChangeAnchors}
            offsetSec={offsetSec}
            onChangeOffsetSec={handleChangeOffsetSec}
            stageOverlay={stageOverlay}
            onChangeStageOverlay={handleChangeStageOverlay}
            layout={layout}
            warnings={containerWarnings}
          />
        ) : (
          <div className="max-w-4xl mx-auto px-6 py-16 space-y-10">
            <div className="space-y-3 max-w-2xl">
              <h1 className="text-3xl font-bold tracking-tight text-zinc-100 [text-wrap:balance]">
                Sync a local movie with a reaction video
              </h1>
              <p className="text-sm text-zinc-400 leading-relaxed">
                Select a movie or ordered series episodes and a reaction video from your computer.
                The reaction stays the master clock while the movie automatically holds on creator
                pauses, skips across edits, and corrects drift.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5 items-stretch">
              {/* Movie / Episodes Picker */}
              <div className="bg-[#12151c] border border-[#232937] rounded-lg p-6 flex flex-col justify-between gap-5">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-zinc-100">
                      <Film className="w-4 h-4 text-sky-400" />
                      <h2 className="text-base font-semibold">
                        {movieFiles.length > 1
                          ? `Movie episodes (${movieFiles.length})`
                          : 'Movie file'}
                      </h2>
                    </div>
                  </div>
                  <p className="text-xs text-zinc-400">
                    Follower playback. Choose a single movie or add multiple episodes in order.
                  </p>
                </div>

                <div className="space-y-3">
                  <input
                    id="movie-file-input"
                    type="file"
                    multiple
                    accept="video/*,.mkv,.avi,.wmv"
                    onChange={(e) => {
                      handleSelectMovieFiles(e.target.files, false);
                      e.target.value = '';
                    }}
                    className="sr-only"
                  />
                  <input
                    ref={addEpisodeInputRef}
                    id="add-episode-input"
                    type="file"
                    multiple
                    accept="video/*,.mkv,.avi,.wmv"
                    onChange={(e) => {
                      handleSelectMovieFiles(e.target.files, true);
                      e.target.value = '';
                    }}
                    className="sr-only"
                  />

                  {movieFiles.length === 0 ? (
                    <>
                      <label
                        htmlFor="movie-file-input"
                        className="block w-full text-center px-4 py-3 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-dashed border-[#343d52] rounded-md cursor-pointer transition-colors"
                      >
                        Choose movie video
                      </label>
                      <p className="text-xs text-zinc-500">MP4 or WebM recommended for Chrome.</p>
                    </>
                  ) : (
                    <>
                      <ul
                        aria-label="Selected movie episodes"
                        className="divide-y divide-[#1e2432] border border-[#232937] rounded-md bg-[#0e1117] max-h-52 overflow-y-auto"
                      >
                        {movieFiles.map((file, idx) => (
                          <li
                            key={`${file.name}-${file.size}-${idx}`}
                            className="px-3 py-2 flex items-start justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex items-center gap-2 min-w-0">
                                {movieFiles.length > 1 && (
                                  <span className="font-mono text-[11px] text-sky-400 shrink-0">
                                    E{idx + 1}
                                  </span>
                                )}
                                <p className="font-medium text-zinc-200 truncate" title={file.name}>
                                  {file.name}
                                </p>
                              </div>
                              <p className="font-mono tabular-nums text-[11px] text-zinc-400">
                                {formatFileSize(file.size)}
                              </p>
                              {isRiskyContainer(file.name) && (
                                <p
                                  role="alert"
                                  className="pt-0.5 text-amber-300 flex items-center gap-1.5"
                                >
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                  <span>Audio may not play in browsers</span>
                                </p>
                              )}
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              {movieFiles.length > 1 && (
                                <>
                                  <button
                                    type="button"
                                    disabled={idx === 0}
                                    onClick={() => handleMoveEpisode(idx, -1)}
                                    aria-label={`Move episode ${idx + 1} up`}
                                    className="p-1 text-zinc-400 hover:text-zinc-100 disabled:opacity-30"
                                  >
                                    <ArrowUp className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === movieFiles.length - 1}
                                    onClick={() => handleMoveEpisode(idx, 1)}
                                    aria-label={`Move episode ${idx + 1} down`}
                                    className="p-1 text-zinc-400 hover:text-zinc-100 disabled:opacity-30"
                                  >
                                    <ArrowDown className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => handleRemoveEpisode(idx)}
                                aria-label={`Remove ${file.name}`}
                                className="p-1 text-zinc-500 hover:text-rose-400"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </li>
                        ))}
                      </ul>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => addEpisodeInputRef.current?.click()}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-dashed border-[#343d52] rounded-md transition-colors whitespace-nowrap"
                        >
                          <Plus className="w-3.5 h-3.5 text-sky-400" />
                          Add episode
                        </button>
                        <label
                          htmlFor="movie-file-input"
                          className="px-3 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-100 bg-[#141821] hover:bg-[#1c2230] border border-[#232937] rounded-md cursor-pointer transition-colors whitespace-nowrap"
                        >
                          Replace
                        </label>
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* Reaction Picker */}
              <div className="bg-[#12151c] border border-[#232937] rounded-lg p-6 flex flex-col justify-between gap-5">
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-zinc-100">
                    <Video className="w-4 h-4 text-sky-400" />
                    <h2 className="text-base font-semibold">Reaction file</h2>
                  </div>
                  <p className="text-xs text-zinc-400">
                    Master clock. Contains the creator’s commentary and optional burned-in movie
                    timestamp.
                  </p>
                </div>

                <div className="space-y-3">
                  <label
                    htmlFor="reaction-file-input"
                    className="block w-full text-center px-4 py-3 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-dashed border-[#343d52] rounded-md cursor-pointer transition-colors"
                  >
                    {reactionFile ? 'Replace reaction file' : 'Choose reaction video'}
                  </label>
                  <input
                    id="reaction-file-input"
                    type="file"
                    accept="video/*,.mkv,.avi,.wmv"
                    onChange={(e) => setReactionFile(e.target.files?.[0] ?? null)}
                    className="sr-only"
                  />

                  {reactionFile ? (
                    <div className="text-xs space-y-1">
                      <p className="font-medium text-zinc-200 truncate" title={reactionFile.name}>
                        {reactionFile.name}
                      </p>
                      <p className="font-mono tabular-nums text-zinc-400">
                        {formatFileSize(reactionFile.size)}
                      </p>
                      {isRiskyContainer(reactionFile.name) && (
                        <p
                          role="alert"
                          className="pt-1 text-amber-300 flex items-center gap-1.5"
                        >
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          <span>Audio may not play in browsers</span>
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-zinc-500">MP4 or WebM recommended for Chrome.</p>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-[#232937]">
              <div className="text-xs text-zinc-400">
                {readyToOpen && anchors.length > 0 ? (
                  <span className="text-sky-300 font-mono tabular-nums">
                    Found {anchors.length} saved {anchors.length === 1 ? 'anchor' : 'anchors'} for
                    this file pair.
                  </span>
                ) : (
                  <span>
                    Your videos never leave your device. The first OCR run downloads text-recognition
                    data.
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={!readyToOpen}
                onClick={() => setInWorkspace(true)}
                className="px-6 py-2.5 text-sm font-semibold text-zinc-950 bg-sky-400 hover:bg-sky-300 disabled:opacity-40 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                Start Sync Session
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
