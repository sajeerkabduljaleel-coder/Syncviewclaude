import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  type Anchor,
  classifySegments,
  computeSyncAction,
  DEFAULT_SYNC_CONFIG,
  formatTime,
  mapMovieToReaction,
  mapReactionToMovie,
  parseTime,
  sortAnchors,
  type SyncConfig,
  type SyncMode,
} from '../syncMap';
import { AnchorPanel } from './AnchorPanel';

export type LayoutMode = 'side-by-side' | 'movie-focus' | 'reaction-focus';

interface PlayerWorkspaceProps {
  movieUrl: string;
  reactionUrl: string;
  movieFile: File;
  reactionFile: File;
  anchors: Anchor[];
  onChangeAnchors: (next: Anchor[]) => void;
  offsetSec: number;
  onChangeOffsetSec: (next: number) => void;
  layout: LayoutMode;
  warnings: string[];
}

interface DiagnosticsState {
  driftMs: number;
  mappedMovieTime: number;
  mode: SyncMode;
  buffering: boolean;
  movieRate: number;
}

export function PlayerWorkspace({
  movieUrl,
  reactionUrl,
  movieFile,
  reactionFile,
  anchors,
  onChangeAnchors,
  offsetSec,
  onChangeOffsetSec,
  layout,
  warnings,
}: PlayerWorkspaceProps) {
  const movieRef = useRef<HTMLVideoElement | null>(null);
  const reactionRef = useRef<HTMLVideoElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const wantsPlayRef = useRef(false);
  const bufferingRef = useRef({ movie: false, reaction: false, pausedForBuffer: false });

  const [reactionTime, setReactionTime] = useState(0);
  const [reactionDuration, setReactionDuration] = useState(0);
  const [movieTime, setMovieTime] = useState(0);
  const [movieDuration, setMovieDuration] = useState(0);

  const [movieVolume, setMovieVolume] = useState(0.8);
  const [movieMuted, setMovieMuted] = useState(false);
  const [reactionVolume, setReactionVolume] = useState(1.0);
  const [reactionMuted, setReactionMuted] = useState(false);

  const [movieError, setMovieError] = useState<string | null>(null);
  const [reactionError, setReactionError] = useState<string | null>(null);

  const [jumpInput, setJumpInput] = useState('');
  const [jumpError, setJumpError] = useState<string | null>(null);

  const [config, setConfig] = useState<SyncConfig>(DEFAULT_SYNC_CONFIG);
  const [showTuning, setShowTuning] = useState(false);

  const [diagnostics, setDiagnostics] = useState<DiagnosticsState>({
    driftMs: 0,
    mappedMovieTime: 0,
    mode: 'playing',
    buffering: false,
    movieRate: 1,
  });

  const anchorsRef = useRef(anchors);
  anchorsRef.current = anchors;
  const configRef = useRef(config);
  configRef.current = config;
  const offsetSecRef = useRef(offsetSec);
  offsetSecRef.current = offsetSec;
  const lastSeekRef = useRef<{ timeMs: number; targetSec: number }>({
    timeMs: -Infinity,
    targetSec: NaN,
  });

  // Apply volume & mute changes directly to video elements
  useEffect(() => {
    if (movieRef.current) {
      movieRef.current.volume = movieVolume;
      movieRef.current.muted = movieMuted;
    }
  }, [movieVolume, movieMuted]);

  useEffect(() => {
    if (reactionRef.current) {
      reactionRef.current.volume = reactionVolume;
      reactionRef.current.muted = reactionMuted;
    }
  }, [reactionVolume, reactionMuted]);

  const safePlay = (video: HTMLVideoElement | null) => {
    if (!video || !video.paused) return;
    const p = video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        // Ignore autoplay/abort promise rejections
      });
    }
  };

  const clampToDuration = (t: number, duration: number) => {
    if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, t);
    return Math.max(0, Math.min(duration, t));
  };

  const runSyncStep = useCallback((forceSeek = false) => {
    const reaction = reactionRef.current;
    const movie = movieRef.current;
    if (!reaction || !movie) return;

    const rTime = reaction.currentTime || 0;
    const mTime = movie.currentTime || 0;
    setReactionTime(rTime);
    setMovieTime(mTime);

    const action = computeSyncAction(
      rTime,
      mTime,
      anchorsRef.current,
      configRef.current,
      offsetSecRef.current,
    );
    const clampedTarget = clampToDuration(action.targetMovieTime, movie.duration);
    const isBuf = bufferingRef.current.movie || bufferingRef.current.reaction;

    if (isBuf || (!wantsPlayRef.current && !forceSeek)) {
      setDiagnostics({
        driftMs: Math.round((clampedTarget - mTime) * 1000),
        mappedMovieTime: clampedTarget,
        mode: action.mode,
        buffering: isBuf,
        movieRate: movie.playbackRate,
      });
      return;
    }

    const nowMs = performance.now();

    if (action.kind === 'hold') {
      if (!movie.paused) {
        movie.pause();
      }
      movie.playbackRate = 1;
      if (Math.abs(clampedTarget - mTime) > configRef.current.deadbandSec || forceSeek) {
        const recentlySoughtSameTarget =
          !forceSeek &&
          nowMs - lastSeekRef.current.timeMs < 400 &&
          Math.abs(lastSeekRef.current.targetSec - clampedTarget) <= 0.05;
        if (!recentlySoughtSameTarget) {
          movie.currentTime = clampedTarget;
          lastSeekRef.current = { timeMs: nowMs, targetSec: clampedTarget };
        }
      }
    } else if (forceSeek || action.kind === 'seek') {
      movie.playbackRate = 1;
      const recentlySoughtSameTarget =
        !forceSeek &&
        nowMs - lastSeekRef.current.timeMs < 400 &&
        Math.abs(lastSeekRef.current.targetSec - clampedTarget) <= 0.05;
      if (!recentlySoughtSameTarget && Math.abs(clampedTarget - mTime) > 0.02) {
        movie.currentTime = clampedTarget;
        lastSeekRef.current = { timeMs: nowMs, targetSec: clampedTarget };
      }
      if (wantsPlayRef.current && !reaction.paused && movie.paused && clampedTarget < (movie.duration || Infinity) - 0.1) {
        safePlay(movie);
      }
    } else if (action.kind === 'nudge') {
      movie.playbackRate = action.playbackRate;
      if (wantsPlayRef.current && !reaction.paused && movie.paused) {
        safePlay(movie);
      }
    } else {
      if (movie.playbackRate !== 1) {
        movie.playbackRate = 1;
      }
      if (wantsPlayRef.current && !reaction.paused && movie.paused && clampedTarget < (movie.duration || Infinity) - 0.1) {
        safePlay(movie);
      }
    }

    setDiagnostics({
      driftMs: Math.round((clampedTarget - (movie.currentTime || 0)) * 1000),
      mappedMovieTime: clampedTarget,
      mode: action.mode,
      buffering: false,
      movieRate: movie.playbackRate,
    });
  }, []);

  // Playback loop: runs every ~config.intervalMs using requestVideoFrameCallback + interval fallback
  useEffect(() => {
    let lastRun = 0;
    let rvfcId: number | null = null;
    const reaction = reactionRef.current as
      | (HTMLVideoElement & {
          requestVideoFrameCallback?: (cb: () => void) => number;
          cancelVideoFrameCallback?: (id: number) => void;
        })
      | null;

    const tick = () => {
      const now = performance.now();
      if (now - lastRun >= Math.max(50, configRef.current.intervalMs - 15)) {
        lastRun = now;
        runSyncStep(false);
      }
    };

    const scheduleRvfc = () => {
      if (reaction && typeof reaction.requestVideoFrameCallback === 'function') {
        rvfcId = reaction.requestVideoFrameCallback(() => {
          tick();
          scheduleRvfc();
        });
      }
    };

    scheduleRvfc();
    const intervalId = window.setInterval(tick, Math.max(50, config.intervalMs));

    return () => {
      window.clearInterval(intervalId);
      if (
        rvfcId !== null &&
        reaction &&
        typeof reaction.cancelVideoFrameCallback === 'function'
      ) {
        reaction.cancelVideoFrameCallback(rvfcId);
      }
    };
  }, [config.intervalMs, runSyncStep]);

  // Buffering coordination: if either video buffers, pause both and resume together
  const handleBufferingStart = (which: 'movie' | 'reaction') => {
    bufferingRef.current[which] = true;
    if (wantsPlayRef.current) {
      bufferingRef.current.pausedForBuffer = true;
      reactionRef.current?.pause();
      movieRef.current?.pause();
      setDiagnostics((prev) => ({ ...prev, buffering: true }));
    }
  };

  const handleBufferingEnd = (which: 'movie' | 'reaction') => {
    bufferingRef.current[which] = false;
    if (
      !bufferingRef.current.movie &&
      !bufferingRef.current.reaction &&
      bufferingRef.current.pausedForBuffer
    ) {
      bufferingRef.current.pausedForBuffer = false;
      if (wantsPlayRef.current) {
        const reaction = reactionRef.current;
        const movie = movieRef.current;
        safePlay(reaction);
        const mapped = mapReactionToMovie(reaction?.currentTime || 0, anchorsRef.current);
        if (mapped.mode !== 'hold') {
          safePlay(movie);
        }
      }
      setDiagnostics((prev) => ({ ...prev, buffering: false }));
    }
  };

  const togglePlayPause = useCallback(() => {
    const reaction = reactionRef.current;
    const movie = movieRef.current;
    if (!reaction || !movie) return;

    if (wantsPlayRef.current) {
      wantsPlayRef.current = false;
      setIsPlaying(false);
      reaction.pause();
      movie.pause();
    } else {
      wantsPlayRef.current = true;
      setIsPlaying(true);
      const mapped = mapReactionToMovie(reaction.currentTime || 0, anchorsRef.current);
      const targetMovie = clampToDuration(mapped.movieTime + offsetSecRef.current, movie.duration);
      if (Math.abs((movie.currentTime || 0) - targetMovie) > configRef.current.deadbandSec) {
        movie.currentTime = targetMovie;
        lastSeekRef.current = { timeMs: performance.now(), targetSec: targetMovie };
      }
      safePlay(reaction);
      if (mapped.mode !== 'hold') {
        safePlay(movie);
      } else {
        movie.pause();
      }
    }
  }, []);

  const seekReactionTo = useCallback(
    (targetReactionSec: number) => {
      const reaction = reactionRef.current;
      const movie = movieRef.current;
      if (!reaction || !movie) return;

      const clampedR = clampToDuration(targetReactionSec, reaction.duration);
      reaction.currentTime = clampedR;
      setReactionTime(clampedR);

      const mapped = mapReactionToMovie(clampedR, anchorsRef.current);
      const clampedM = clampToDuration(mapped.movieTime + offsetSecRef.current, movie.duration);
      movie.playbackRate = 1;
      movie.currentTime = clampedM;
      lastSeekRef.current = { timeMs: performance.now(), targetSec: clampedM };
      setMovieTime(clampedM);

      if (wantsPlayRef.current) {
        safePlay(reaction);
        if (mapped.mode === 'hold') {
          movie.pause();
        } else {
          safePlay(movie);
        }
      }

      setDiagnostics({
        driftMs: 0,
        mappedMovieTime: clampedM,
        mode: mapped.mode,
        buffering: false,
        movieRate: 1,
      });
    },
    [],
  );

  const nudgeReaction = useCallback(
    (deltaSec: number) => {
      const current = reactionRef.current?.currentTime || 0;
      seekReactionTo(current + deltaSec);
    },
    [seekReactionTo],
  );

  const handleJumpMovie = (e: React.FormEvent) => {
    e.preventDefault();
    setJumpError(null);
    const parsed = parseTime(jumpInput);
    if (parsed === null) {
      setJumpError('Enter time as h:mm:ss or mm:ss');
      return;
    }

    const movie = movieRef.current;
    const reaction = reactionRef.current;
    if (!movie || !reaction) return;

    const clampedM = clampToDuration(parsed, movie.duration);
    const targetR = clampToDuration(
      mapMovieToReaction(Math.max(0, clampedM - offsetSecRef.current), anchorsRef.current),
      reaction.duration,
    );

    movie.playbackRate = 1;
    movie.currentTime = clampedM;
    lastSeekRef.current = { timeMs: performance.now(), targetSec: clampedM };
    reaction.currentTime = targetR;
    setMovieTime(clampedM);
    setReactionTime(targetR);

    const mapped = mapReactionToMovie(targetR, anchorsRef.current);
    const mappedWithOffset = clampToDuration(
      mapped.movieTime + offsetSecRef.current,
      movie.duration,
    );
    if (wantsPlayRef.current) {
      safePlay(reaction);
      if (mapped.mode === 'hold') {
        movie.pause();
      } else {
        safePlay(movie);
      }
    }

    setDiagnostics({
      driftMs: Math.round((mappedWithOffset - clampedM) * 1000),
      mappedMovieTime: mappedWithOffset,
      mode: mapped.mode,
      buffering: false,
      movieRate: 1,
    });
  };

  // Keyboard shortcuts: Space (play/pause), ArrowLeft (-10s), ArrowRight (+10s)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        nudgeReaction(-10);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        nudgeReaction(10);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlayPause, nudgeReaction]);

  // Re-sync immediately when anchors or fine-tune offset are edited
  useEffect(() => {
    runSyncStep(true);
  }, [anchors, offsetSec, runSyncStep]);

  const sortedAnchors = sortAnchors(anchors);
  const segments = classifySegments(sortedAnchors);
  const safeDuration = reactionDuration > 0 ? reactionDuration : 1;
  const progressPct = Math.min(100, Math.max(0, (reactionTime / safeDuration) * 100));

  const getCurrentTimes = () => ({
    reactionTime: reactionRef.current?.currentTime || 0,
    movieTime: movieRef.current?.currentTime || 0,
  });

  const videoGridClass =
    layout === 'side-by-side'
      ? 'grid-cols-1 lg:grid-cols-2'
      : layout === 'movie-focus'
        ? 'grid-cols-1 lg:grid-cols-[2.2fr_1fr]'
        : 'grid-cols-1 lg:grid-cols-[1fr_2.2fr]';

  const modeColor =
    diagnostics.mode === 'hold'
      ? 'text-amber-400'
      : diagnostics.mode === 'skip'
        ? 'text-rose-400'
        : 'text-emerald-400';

  return (
    <div className="max-w-[1600px] mx-auto px-4 lg:px-6 py-4 space-y-4">
      {warnings.length > 0 && (
        <div
          role="status"
          className="px-3.5 py-2.5 text-xs text-amber-200 bg-amber-950/35 border border-amber-500/35 rounded-md flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>{warnings.join(' · ')}</span>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-[1fr_340px] gap-4 items-start">
        {/* Left main stage: videos + transport + diagnostics */}
        <div className="space-y-4 min-w-0">
          {/* Dual video grid */}
          <div className={`grid ${videoGridClass} gap-3 items-stretch`}>
            {/* Movie pane */}
            <section
              aria-label="Movie video"
              className="flex flex-col bg-[#12151c] border border-[#232937] rounded-lg overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[#232937] text-xs">
                <div className="min-w-0 flex items-center gap-2">
                  <span className="font-semibold text-zinc-100 whitespace-nowrap">Movie</span>
                  <span className="text-zinc-500" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-zinc-400 truncate" title={movieFile.name}>
                    {movieFile.name}
                  </span>
                </div>
                <span className="font-mono tabular-nums text-zinc-300 whitespace-nowrap shrink-0">
                  {formatTime(movieTime)} / {formatTime(movieDuration)}
                </span>
              </div>

              <div className="relative flex-1 bg-black aspect-video flex items-center justify-center">
                <video
                  ref={movieRef}
                  src={movieUrl}
                  playsInline
                  preload="auto"
                  onLoadedMetadata={(e) => {
                    setMovieDuration(e.currentTarget.duration || 0);
                    setMovieError(null);
                  }}
                  onLoadedData={(e) => {
                    if (e.currentTarget.videoWidth === 0 || e.currentTarget.videoHeight === 0) {
                      setMovieError(
                        'Movie file loaded with no decodable video picture. This codec may not be supported by your browser.',
                      );
                    }
                  }}
                  onError={() => {
                    setMovieError(
                      'Could not play the movie file. The codec or container may be unsupported in Chrome.',
                    );
                  }}
                  onWaiting={() => handleBufferingStart('movie')}
                  onStalled={() => handleBufferingStart('movie')}
                  onCanPlay={() => handleBufferingEnd('movie')}
                  onPlaying={() => handleBufferingEnd('movie')}
                  className="w-full h-full object-contain"
                />

                {diagnostics.mode === 'hold' && !movieError && (
                  <div className="absolute top-3 left-3 px-2.5 py-1 rounded bg-black/80 border border-amber-400/50 text-xs font-medium text-amber-300">
                    Hold · movie paused while reaction continues
                  </div>
                )}

                {movieError && (
                  <div
                    role="alert"
                    className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-6 text-center"
                  >
                    <AlertTriangle className="w-6 h-6 text-rose-400 mb-2" />
                    <p className="text-sm font-medium text-rose-200 max-w-sm">{movieError}</p>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-3 px-3 py-2 border-t border-[#232937] bg-[#0f1218]">
                <span className="text-[11px] text-zinc-400 font-mono tabular-nums">
                  Follower · {diagnostics.movieRate.toFixed(2)}x
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setMovieMuted((m) => !m)}
                    aria-label={movieMuted ? 'Unmute movie' : 'Mute movie'}
                    className="p-1 text-zinc-300 hover:text-white"
                  >
                    {movieMuted || movieVolume === 0 ? (
                      <VolumeX className="w-4 h-4 text-zinc-500" />
                    ) : (
                      <Volume2 className="w-4 h-4" />
                    )}
                  </button>
                  <input
                    type="range"
                    aria-label="Movie volume"
                    min={0}
                    max={1}
                    step={0.05}
                    value={movieMuted ? 0 : movieVolume}
                    onChange={(e) => {
                      setMovieVolume(Number(e.target.value));
                      if (movieMuted) setMovieMuted(false);
                    }}
                    className="w-24 accent-sky-400"
                  />
                </div>
              </div>
            </section>

            {/* Reaction pane */}
            <section
              aria-label="Reaction video"
              className="flex flex-col bg-[#12151c] border border-[#232937] rounded-lg overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[#232937] text-xs">
                <div className="min-w-0 flex items-center gap-2">
                  <span className="font-semibold text-zinc-100 whitespace-nowrap">Reaction</span>
                  <span className="text-zinc-500" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-zinc-400 truncate" title={reactionFile.name}>
                    {reactionFile.name}
                  </span>
                </div>
                <span className="font-mono tabular-nums text-zinc-300 whitespace-nowrap shrink-0">
                  {formatTime(reactionTime)} / {formatTime(reactionDuration)}
                </span>
              </div>

              <div className="relative flex-1 bg-black aspect-video flex items-center justify-center">
                <video
                  ref={reactionRef}
                  src={reactionUrl}
                  playsInline
                  preload="auto"
                  onLoadedMetadata={(e) => {
                    setReactionDuration(e.currentTarget.duration || 0);
                    setReactionError(null);
                  }}
                  onLoadedData={(e) => {
                    if (e.currentTarget.videoWidth === 0 || e.currentTarget.videoHeight === 0) {
                      setReactionError(
                        'Reaction file loaded with no decodable video picture. This codec may not be supported by your browser.',
                      );
                    }
                  }}
                  onError={() => {
                    setReactionError(
                      'Could not play the reaction file. The codec or container may be unsupported in Chrome.',
                    );
                  }}
                  onEnded={() => {
                    wantsPlayRef.current = false;
                    setIsPlaying(false);
                    movieRef.current?.pause();
                  }}
                  onWaiting={() => handleBufferingStart('reaction')}
                  onStalled={() => handleBufferingStart('reaction')}
                  onCanPlay={() => handleBufferingEnd('reaction')}
                  onPlaying={() => handleBufferingEnd('reaction')}
                  className="w-full h-full object-contain"
                />

                {reactionError && (
                  <div
                    role="alert"
                    className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-6 text-center"
                  >
                    <AlertTriangle className="w-6 h-6 text-rose-400 mb-2" />
                    <p className="text-sm font-medium text-rose-200 max-w-sm">{reactionError}</p>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-3 px-3 py-2 border-t border-[#232937] bg-[#0f1218]">
                <span className="text-[11px] text-zinc-400 font-mono">Master clock</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setReactionMuted((m) => !m)}
                    aria-label={reactionMuted ? 'Unmute reaction' : 'Mute reaction'}
                    className="p-1 text-zinc-300 hover:text-white"
                  >
                    {reactionMuted || reactionVolume === 0 ? (
                      <VolumeX className="w-4 h-4 text-zinc-500" />
                    ) : (
                      <Volume2 className="w-4 h-4" />
                    )}
                  </button>
                  <input
                    type="range"
                    aria-label="Reaction volume"
                    min={0}
                    max={1}
                    step={0.05}
                    value={reactionMuted ? 0 : reactionVolume}
                    onChange={(e) => {
                      setReactionVolume(Number(e.target.value));
                      if (reactionMuted) setReactionMuted(false);
                    }}
                    className="w-24 accent-sky-400"
                  />
                </div>
              </div>
            </section>
          </div>

          {/* Master Transport & Timeline Bar */}
          <section
            aria-label="Playback controls"
            className="bg-[#12151c] border border-[#232937] rounded-lg p-4 space-y-3.5"
          >
            {/* Reaction Timeline Seek Bar with Hold & Skip overlays */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-3 text-zinc-400">
                  <span className="font-mono tabular-nums text-zinc-100">
                    {formatTime(reactionTime)}
                  </span>
                  <span aria-hidden="true">/</span>
                  <span className="font-mono tabular-nums">{formatTime(reactionDuration)}</span>
                </div>
                <div className="flex items-center gap-4 text-[11px] text-zinc-400">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-3 h-1.5 rounded-xs bg-amber-400 inline-block" />
                    Hold
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-3 h-1.5 rounded-xs bg-rose-400 inline-block" />
                    Skip
                  </span>
                </div>
              </div>

              <div className="relative h-7 flex items-center select-none">
                {/* Base rail */}
                <div className="relative w-full h-2.5 bg-[#1e2432] rounded-full overflow-hidden">
                  {/* Played progress */}
                  <div
                    className="absolute inset-y-0 left-0 bg-sky-500/45"
                    style={{ width: `${progressPct}%` }}
                  />

                  {/* Hold and skip segment markers */}
                  {segments.map((seg) => {
                    if (seg.type === 'linear') return null;
                    const leftPct = Math.min(100, (seg.startReaction / safeDuration) * 100);
                    const widthPct = Math.max(
                      seg.type === 'skip' ? 0.6 : 0.4,
                      ((seg.endReaction - seg.startReaction) / safeDuration) * 100,
                    );
                    return (
                      <div
                        key={`seg-${seg.index}`}
                        data-segment-type={seg.type}
                        title={
                          seg.type === 'hold'
                            ? `Hold at ${formatTime(seg.startMovie)} (${formatTime(seg.startReaction)} – ${formatTime(seg.endReaction)})`
                            : `Skip ${formatTime(seg.startMovie)} → ${formatTime(seg.endMovie)}`
                        }
                        className={`absolute inset-y-0 ${
                          seg.type === 'hold' ? 'bg-amber-400/85' : 'bg-rose-500'
                        }`}
                        style={{
                          left: `${leftPct}%`,
                          width: `${Math.min(100 - leftPct, widthPct)}%`,
                        }}
                      />
                    );
                  })}

                  {/* Anchor tick marks */}
                  {sortedAnchors.map((anc) => (
                    <div
                      key={`tick-${anc.id}`}
                      className="absolute top-0 bottom-0 w-px bg-zinc-200/75"
                      style={{
                        left: `${Math.min(100, (anc.reactionTime / safeDuration) * 100)}%`,
                      }}
                    />
                  ))}
                </div>

                {/* Playhead thumb visual */}
                <div
                  className="pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-sky-400 border-2 border-[#0b0d11]"
                  style={{ left: `${progressPct}%` }}
                />

                {/* Native accessible range slider */}
                <input
                  type="range"
                  aria-label="Reaction timeline"
                  min={0}
                  max={Math.max(0.1, reactionDuration)}
                  step={0.1}
                  value={Math.min(reactionTime, Math.max(0.1, reactionDuration))}
                  onChange={(e) => seekReactionTo(Number(e.target.value))}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                />
              </div>
            </div>

            {/* Control row: Play/Pause, -10s/+10s, Jump movie to time */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={togglePlayPause}
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-zinc-950 bg-sky-400 hover:bg-sky-300 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                  {isPlaying ? 'Pause' : 'Play'}
                </button>
                <button
                  type="button"
                  onClick={() => nudgeReaction(-10)}
                  aria-label="Back 10 seconds"
                  className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  -10s
                </button>
                <button
                  type="button"
                  onClick={() => nudgeReaction(10)}
                  aria-label="Forward 10 seconds"
                  className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  +10s
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
                <span className="hidden md:inline text-[11px] text-zinc-500 ml-1">
                  Space play/pause · ←/→ 10s
                </span>
              </div>

              <form onSubmit={handleJumpMovie} className="flex items-center gap-2">
                <label
                  htmlFor="jump-movie-input"
                  className="text-xs text-zinc-400 whitespace-nowrap"
                >
                  Jump movie to
                </label>
                <input
                  id="jump-movie-input"
                  type="text"
                  value={jumpInput}
                  onChange={(e) => {
                    setJumpInput(e.target.value);
                    if (jumpError) setJumpError(null);
                  }}
                  placeholder="h:mm:ss"
                  className={`w-28 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-[#0c0e13] border rounded-md text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-sky-400 ${
                    jumpError ? 'border-rose-500' : 'border-[#2a3142]'
                  }`}
                />
                <button
                  type="submit"
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-zinc-100 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  Jump
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </form>
            </div>
            {jumpError && (
              <p role="alert" className="text-xs text-rose-400 text-right">
                {jumpError}
              </p>
            )}
          </section>

          {/* Compact Diagnostics & Configurable Sync Loop Thresholds */}
          <section
            aria-label="Sync diagnostics"
            className="bg-[#12151c] border border-[#232937] rounded-lg px-4 py-3 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                <div>
                  <span className="text-zinc-500 mr-2">Drift</span>
                  <span
                    data-testid="diag-drift"
                    className={`font-mono tabular-nums font-medium ${
                      Math.abs(diagnostics.driftMs) > config.hardSeekSec * 1000
                        ? 'text-rose-400'
                        : Math.abs(diagnostics.driftMs) >= config.deadbandSec * 1000
                          ? 'text-amber-300'
                          : 'text-zinc-100'
                    }`}
                  >
                    {diagnostics.driftMs >= 0 ? `+${diagnostics.driftMs}` : diagnostics.driftMs} ms
                  </span>
                </div>

                <div>
                  <span className="text-zinc-500 mr-2">Mapped movie</span>
                  <span
                    data-testid="diag-mapped"
                    className="font-mono tabular-nums font-medium text-zinc-100"
                  >
                    {formatTime(diagnostics.mappedMovieTime, true)}
                  </span>
                </div>

                <div>
                  <span className="text-zinc-500 mr-2">Mode</span>
                  <span
                    data-testid="diag-mode"
                    className={`font-mono font-medium capitalize ${
                      diagnostics.buffering ? 'text-amber-300' : modeColor
                    }`}
                  >
                    {diagnostics.buffering ? 'buffering' : diagnostics.mode}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-zinc-500 mr-0.5">Fine-tune</span>
                  <button
                    type="button"
                    aria-label="Fine-tune -0.1s"
                    onClick={() =>
                      onChangeOffsetSec(Math.round((offsetSec - 0.1) * 10) / 10)
                    }
                    className="px-2 py-0.5 text-[11px] font-mono text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded transition-colors whitespace-nowrap"
                  >
                    -0.1s
                  </button>
                  <span
                    data-testid="fine-tune-offset"
                    className="font-mono tabular-nums font-medium text-zinc-100 min-w-[3.4rem] text-center"
                  >
                    {offsetSec >= 0 ? `+${offsetSec.toFixed(1)}s` : `${offsetSec.toFixed(1)}s`}
                  </span>
                  <button
                    type="button"
                    aria-label="Fine-tune +0.1s"
                    onClick={() =>
                      onChangeOffsetSec(Math.round((offsetSec + 0.1) * 10) / 10)
                    }
                    className="px-2 py-0.5 text-[11px] font-mono text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded transition-colors whitespace-nowrap"
                  >
                    +0.1s
                  </button>
                  <button
                    type="button"
                    aria-label="Reset fine-tune offset"
                    disabled={offsetSec === 0}
                    onClick={() => onChangeOffsetSec(0)}
                    className="px-2 py-0.5 text-[11px] text-zinc-400 hover:text-zinc-100 disabled:opacity-35 transition-colors whitespace-nowrap"
                  >
                    Reset
                  </button>
                </div>
              </div>

              <button
                type="button"
                aria-expanded={showTuning}
                onClick={() => setShowTuning((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-100 transition-colors whitespace-nowrap"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                Sync thresholds
              </button>
            </div>

            {showTuning && (
              <div className="pt-3 border-t border-[#232937] grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                <label className="space-y-1">
                  <span className="block text-zinc-400">Deadband (s)</span>
                  <input
                    type="number"
                    step={0.01}
                    min={0.02}
                    max={0.4}
                    value={config.deadbandSec}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        deadbandSec: Math.max(0.02, Number(e.target.value) || 0.1),
                      }))
                    }
                    className="w-full px-2 py-1 font-mono tabular-nums bg-[#0c0e13] border border-[#2a3142] rounded text-zinc-100"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-zinc-400">Hard seek (s)</span>
                  <input
                    type="number"
                    step={0.05}
                    min={0.15}
                    max={3}
                    value={config.hardSeekSec}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        hardSeekSec: Math.max(0.15, Number(e.target.value) || 0.5),
                      }))
                    }
                    className="w-full px-2 py-1 font-mono tabular-nums bg-[#0c0e13] border border-[#2a3142] rounded text-zinc-100"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-zinc-400">Nudge rate (±)</span>
                  <input
                    type="number"
                    step={0.01}
                    min={0.01}
                    max={0.25}
                    value={config.nudgeDelta}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        nudgeDelta: Math.max(0.01, Math.min(0.25, Number(e.target.value) || 0.05)),
                      }))
                    }
                    className="w-full px-2 py-1 font-mono tabular-nums bg-[#0c0e13] border border-[#2a3142] rounded text-zinc-100"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-zinc-400">Loop interval (ms)</span>
                  <input
                    type="number"
                    step={25}
                    min={50}
                    max={1000}
                    value={config.intervalMs}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        intervalMs: Math.max(50, Number(e.target.value) || 200),
                      }))
                    }
                    className="w-full px-2 py-1 font-mono tabular-nums bg-[#0c0e13] border border-[#2a3142] rounded text-zinc-100"
                  />
                </label>
              </div>
            )}
          </section>
        </div>

        {/* Right column: Anchor Panel */}
        <AnchorPanel
          anchors={anchors}
          onChangeAnchors={onChangeAnchors}
          offsetSec={offsetSec}
          onChangeOffsetSec={onChangeOffsetSec}
          getCurrentTimes={getCurrentTimes}
          onSeekToReaction={seekReactionTo}
          reactionUrl={reactionUrl}
          reactionDuration={reactionDuration}
          movieName={movieFile.name}
          reactionName={reactionFile.name}
        />
      </div>
    </div>
  );
}
