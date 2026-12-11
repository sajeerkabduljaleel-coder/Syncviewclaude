import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Film, FolderOpen, Video } from 'lucide-react';
import {
  type Anchor,
  getPairStorageKey,
  isRiskyContainer,
  sortAnchors,
} from './syncMap';
import { type LayoutMode, PlayerWorkspace } from './components/PlayerWorkspace';

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

interface SavedPairData {
  anchors: Anchor[];
  offsetSec: number;
}

function loadSavedPairData(key: string): SavedPairData {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return { anchors: [], offsetSec: 0 };
    const parsed = JSON.parse(raw);
    const rawList = Array.isArray(parsed) ? parsed : parsed?.anchors;
    const offsetSec =
      !Array.isArray(parsed) &&
      typeof parsed?.offsetSec === 'number' &&
      Number.isFinite(parsed.offsetSec)
        ? Number(parsed.offsetSec.toFixed(2))
        : 0;
    if (!Array.isArray(rawList)) return { anchors: [], offsetSec };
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
    };
  } catch {
    return { anchors: [], offsetSec: 0 };
  }
}

function savePairData(key: string, anchors: Anchor[], offsetSec: number): void {
  try {
    window.localStorage.setItem(key, JSON.stringify({ anchors, offsetSec }));
  } catch {
    // Ignore quota or storage restriction errors
  }
}

export default function App() {
  const [movieFile, setMovieFile] = useState<File | null>(null);
  const [reactionFile, setReactionFile] = useState<File | null>(null);
  const [movieUrl, setMovieUrl] = useState<string | null>(null);
  const [reactionUrl, setReactionUrl] = useState<string | null>(null);

  const [inWorkspace, setInWorkspace] = useState(false);
  const [layout, setLayout] = useState<LayoutMode>('side-by-side');
  const [anchors, setAnchors] = useState<Anchor[]>([]);
  const [offsetSec, setOffsetSec] = useState(0);

  // Manage object URLs cleanly
  useEffect(() => {
    if (!movieFile) {
      setMovieUrl(null);
      return;
    }
    const url = URL.createObjectURL(movieFile);
    setMovieUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [movieFile]);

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
    if (!movieFile || !reactionFile) return null;
    return getPairStorageKey(movieFile, reactionFile);
  }, [movieFile, reactionFile]);

  // Load saved anchors and offset when file pair changes
  useEffect(() => {
    if (!storageKey) {
      setAnchors([]);
      setOffsetSec(0);
      return;
    }
    const saved = loadSavedPairData(storageKey);
    setAnchors(saved.anchors);
    setOffsetSec(saved.offsetSec);
  }, [storageKey]);

  const handleChangeAnchors = (next: Anchor[]) => {
    const sorted = sortAnchors(next);
    setAnchors(sorted);
    if (storageKey) {
      savePairData(storageKey, sorted, offsetSec);
    }
  };

  const handleChangeOffsetSec = (next: number) => {
    const rounded = Number(next.toFixed(2));
    setOffsetSec(rounded);
    if (storageKey) {
      savePairData(storageKey, anchors, rounded);
    }
  };

  const containerWarnings = useMemo(() => {
    const list: string[] = [];
    if (movieFile && isRiskyContainer(movieFile.name)) {
      list.push(`Movie (${movieFile.name}): audio may not play in browsers`);
    }
    if (reactionFile && isRiskyContainer(reactionFile.name)) {
      list.push(`Reaction (${reactionFile.name}): audio may not play in browsers`);
    }
    return list;
  }, [movieFile, reactionFile]);

  const readyToOpen = Boolean(movieFile && reactionFile && movieUrl && reactionUrl);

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
        {inWorkspace && readyToOpen && movieFile && reactionFile && movieUrl && reactionUrl ? (
          <PlayerWorkspace
            movieUrl={movieUrl}
            reactionUrl={reactionUrl}
            movieFile={movieFile}
            reactionFile={reactionFile}
            anchors={anchors}
            onChangeAnchors={handleChangeAnchors}
            offsetSec={offsetSec}
            onChangeOffsetSec={handleChangeOffsetSec}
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
                Select both video files from your computer. The reaction stays the master clock
                while the movie automatically holds on creator pauses, skips across edits, and
                corrects drift.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5 items-stretch">
              {/* Movie Picker */}
              <div className="bg-[#12151c] border border-[#232937] rounded-lg p-6 flex flex-col justify-between gap-5">
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-zinc-100">
                    <Film className="w-4 h-4 text-sky-400" />
                    <h2 className="text-base font-semibold">Movie file</h2>
                  </div>
                  <p className="text-xs text-zinc-400">
                    Follower playback. Automatically seeks, nudges, and pauses to match anchors.
                  </p>
                </div>

                <div className="space-y-3">
                  <label
                    htmlFor="movie-file-input"
                    className="block w-full text-center px-4 py-3 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-dashed border-[#343d52] rounded-md cursor-pointer transition-colors"
                  >
                    {movieFile ? 'Replace movie file' : 'Choose movie video'}
                  </label>
                  <input
                    id="movie-file-input"
                    type="file"
                    accept="video/*,.mkv,.avi,.wmv"
                    onChange={(e) => setMovieFile(e.target.files?.[0] ?? null)}
                    className="sr-only"
                  />

                  {movieFile ? (
                    <div className="text-xs space-y-1">
                      <p className="font-medium text-zinc-200 truncate" title={movieFile.name}>
                        {movieFile.name}
                      </p>
                      <p className="font-mono tabular-nums text-zinc-400">
                        {formatFileSize(movieFile.size)}
                      </p>
                      {isRiskyContainer(movieFile.name) && (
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
