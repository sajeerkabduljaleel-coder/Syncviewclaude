import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Maximize2,
  Minimize2,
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
import {
  DEFAULT_STAGE_OVERLAY,
  getTotalDuration,
  globalToLocal,
  localToGlobal,
  type OverlayFit,
  type OverlayShape,
  type StageOverlayConfig,
} from '../movieTimeline';
import { AnchorPanel } from './AnchorPanel';

export type LayoutMode = 'stage' | 'side-by-side' | 'movie-focus' | 'reaction-focus';

interface PlayerWorkspaceProps {
  movieUrls: string[];
  reactionUrl: string;
  movieFiles: File[];
  reactionFile: File;
  anchors: Anchor[];
  onChangeAnchors: (next: Anchor[]) => void;
  offsetSec: number;
  onChangeOffsetSec: (next: number) => void;
  stageOverlay: StageOverlayConfig;
  onChangeStageOverlay: (next: StageOverlayConfig) => void;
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

type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

export function PlayerWorkspace({
  movieUrls,
  reactionUrl,
  movieFiles,
  reactionFile,
  anchors,
  onChangeAnchors,
  offsetSec,
  onChangeOffsetSec,
  stageOverlay,
  onChangeStageOverlay,
  layout,
  warnings,
}: PlayerWorkspaceProps) {
  const movieRefs = useRef<Array<HTMLVideoElement | null>>([]);
  const reactionRef = useRef<HTMLVideoElement | null>(null);
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const stageFrameRef = useRef<HTMLDivElement | null>(null);

  const [activeEpisodeIndex, setActiveEpisodeIndex] = useState(0);
  const activeEpisodeRef = useRef(0);
  const [episodeDurations, setEpisodeDurations] = useState<number[]>(() =>
    movieFiles.map(() => 0),
  );
  const episodeDurationsRef = useRef<number[]>(episodeDurations);
  episodeDurationsRef.current = episodeDurations;

  const [isPlaying, setIsPlaying] = useState(false);
  const wantsPlayRef = useRef(false);
  const bufferingRef = useRef({ movie: false, reaction: false, pausedForBuffer: false });

  const [reactionTime, setReactionTime] = useState(0);
  const [reactionDuration, setReactionDuration] = useState(0);
  const [movieTime, setMovieTime] = useState(0);

  const [movieVolume, setMovieVolume] = useState(0.8);
  const [movieMuted, setMovieMuted] = useState(false);
  const [reactionVolume, setReactionVolume] = useState(1.0);
  const [reactionMuted, setReactionMuted] = useState(false);

  const [movieErrors, setMovieErrors] = useState<Record<number, string | null>>({});
  const [reactionError, setReactionError] = useState<string | null>(null);

  const [jumpInput, setJumpInput] = useState('');
  const [jumpError, setJumpError] = useState<string | null>(null);

  const [config, setConfig] = useState<SyncConfig>(DEFAULT_SYNC_CONFIG);
  const [showDiagnostics, setShowDiagnostics] = useState(true);
  const [showTuning, setShowTuning] = useState(false);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fsControlsVisible, setFsControlsVisible] = useState(true);
  const fsHideTimerRef = useRef<number | null>(null);

  // Overlay drag/resize interaction state
  const overlayDragRef = useRef<{
    kind: 'move' | ResizeCorner;
    startClientX: number;
    startClientY: number;
    frameWidth: number;
    frameHeight: number;
    startOverlay: StageOverlayConfig;
  } | null>(null);
  const [isAdjustingOverlay, setIsAdjustingOverlay] = useState(false);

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
  const movieVolumeRef = useRef(movieVolume);
  movieVolumeRef.current = movieVolume;
  const movieMutedRef = useRef(movieMuted);
  movieMutedRef.current = movieMuted;
  const lastSeekRef = useRef<{ timeMs: number; targetSec: number; episodeIndex: number }>({
    timeMs: -Infinity,
    targetSec: NaN,
    episodeIndex: -1,
  });

  // Keep episodeDurations array aligned when movieFiles list changes
  useEffect(() => {
    setEpisodeDurations((prev) =>
      movieFiles.map((_, idx) => (Number.isFinite(prev[idx]) ? prev[idx] : 0)),
    );
    setMovieErrors({});
    if (activeEpisodeRef.current >= movieFiles.length) {
      activeEpisodeRef.current = 0;
      setActiveEpisodeIndex(0);
    }
  }, [movieFiles]);

  const totalMovieDuration = useMemo(
    () => getTotalDuration(episodeDurations),
    [episodeDurations],
  );

  // Apply volume & mute changes to all episode video elements
  useEffect(() => {
    for (const vid of movieRefs.current) {
      if (vid) {
        vid.volume = movieVolume;
        vid.muted = movieMuted;
      }
    }
  }, [movieVolume, movieMuted, movieUrls.length, activeEpisodeIndex]);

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

  const getActiveMovieEl = () => movieRefs.current[activeEpisodeRef.current] ?? null;

  const switchEpisodeTo = useCallback(
    (nextIndex: number, targetLocalTime: number, shouldPlay: boolean) => {
      const clampedIndex = Math.max(0, Math.min(movieUrls.length - 1, nextIndex));
      const prevIndex = activeEpisodeRef.current;

      if (prevIndex !== clampedIndex) {
        const prevVid = movieRefs.current[prevIndex];
        if (prevVid) {
          prevVid.pause();
          prevVid.playbackRate = 1;
        }
        activeEpisodeRef.current = clampedIndex;
        setActiveEpisodeIndex(clampedIndex);
        bufferingRef.current.movie = false;
      }

      const nextVid = movieRefs.current[clampedIndex];
      if (!nextVid) return;

      nextVid.volume = movieVolumeRef.current;
      nextVid.muted = movieMutedRef.current;
      nextVid.playbackRate = 1;

      const clampedLocal = clampToDuration(targetLocalTime, nextVid.duration);
      if (Math.abs((nextVid.currentTime || 0) - clampedLocal) > 0.02) {
        nextVid.currentTime = clampedLocal;
      }
      lastSeekRef.current = {
        timeMs: performance.now(),
        targetSec: clampedLocal,
        episodeIndex: clampedIndex,
      };

      if (shouldPlay && clampedLocal < (nextVid.duration || Infinity) - 0.1) {
        safePlay(nextVid);
      } else if (!shouldPlay && !nextVid.paused) {
        nextVid.pause();
      }
    },
    [movieUrls.length],
  );

  const runSyncStep = useCallback(
    (forceSeek = false) => {
      const reaction = reactionRef.current;
      const movie = getActiveMovieEl();
      if (!reaction || !movie) return;

      const rTime = reaction.currentTime || 0;
      const durations = episodeDurationsRef.current;
      const totalDur = getTotalDuration(durations);
      const currentGlobalMovieTime = localToGlobal(
        activeEpisodeRef.current,
        movie.currentTime || 0,
        durations,
      );

      setReactionTime(rTime);
      setMovieTime(currentGlobalMovieTime);

      const action = computeSyncAction(
        rTime,
        currentGlobalMovieTime,
        anchorsRef.current,
        configRef.current,
        offsetSecRef.current,
      );
      const clampedGlobalTarget = clampToDuration(action.targetMovieTime, totalDur);
      const isBuf = bufferingRef.current.movie || bufferingRef.current.reaction;

      if (isBuf || (!wantsPlayRef.current && !forceSeek)) {
        setDiagnostics({
          driftMs: Math.round((clampedGlobalTarget - currentGlobalMovieTime) * 1000),
          mappedMovieTime: clampedGlobalTarget,
          mode: action.mode,
          buffering: isBuf,
          movieRate: movie.playbackRate,
        });
        return;
      }

      const targetPos = globalToLocal(clampedGlobalTarget, durations);
      const shouldPlay =
        action.kind !== 'hold' && wantsPlayRef.current && !reaction.paused;

      // Cross-episode switch: seamlessly swap to target episode and continue playing
      if (targetPos.index !== activeEpisodeRef.current) {
        switchEpisodeTo(targetPos.index, targetPos.localTime, shouldPlay);
        setMovieTime(clampedGlobalTarget);
        setDiagnostics({
          driftMs: 0,
          mappedMovieTime: clampedGlobalTarget,
          mode: action.mode,
          buffering: false,
          movieRate: 1,
        });
        return;
      }

      const nowMs = performance.now();
      const targetLocal = clampToDuration(targetPos.localTime, movie.duration);
      const mLocal = movie.currentTime || 0;

      if (action.kind === 'hold') {
        if (!movie.paused) {
          movie.pause();
        }
        movie.playbackRate = 1;
        if (Math.abs(targetLocal - mLocal) > configRef.current.deadbandSec || forceSeek) {
          const recentlySoughtSameTarget =
            !forceSeek &&
            nowMs - lastSeekRef.current.timeMs < 400 &&
            lastSeekRef.current.episodeIndex === activeEpisodeRef.current &&
            Math.abs(lastSeekRef.current.targetSec - targetLocal) <= 0.05;
          if (!recentlySoughtSameTarget) {
            movie.currentTime = targetLocal;
            lastSeekRef.current = {
              timeMs: nowMs,
              targetSec: targetLocal,
              episodeIndex: activeEpisodeRef.current,
            };
          }
        }
      } else if (forceSeek || action.kind === 'seek') {
        movie.playbackRate = 1;
        const recentlySoughtSameTarget =
          !forceSeek &&
          nowMs - lastSeekRef.current.timeMs < 400 &&
          lastSeekRef.current.episodeIndex === activeEpisodeRef.current &&
          Math.abs(lastSeekRef.current.targetSec - targetLocal) <= 0.05;
        if (!recentlySoughtSameTarget && Math.abs(targetLocal - mLocal) > 0.02) {
          movie.currentTime = targetLocal;
          lastSeekRef.current = {
            timeMs: nowMs,
            targetSec: targetLocal,
            episodeIndex: activeEpisodeRef.current,
          };
        }
        if (
          wantsPlayRef.current &&
          !reaction.paused &&
          movie.paused &&
          targetLocal < (movie.duration || Infinity) - 0.1
        ) {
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
        if (
          wantsPlayRef.current &&
          !reaction.paused &&
          movie.paused &&
          targetLocal < (movie.duration || Infinity) - 0.1
        ) {
          safePlay(movie);
        }
      }

      const updatedGlobalMovie = localToGlobal(
        activeEpisodeRef.current,
        movie.currentTime || 0,
        durations,
      );
      setDiagnostics({
        driftMs: Math.round((clampedGlobalTarget - updatedGlobalMovie) * 1000),
        mappedMovieTime: clampedGlobalTarget,
        mode: action.mode,
        buffering: false,
        movieRate: movie.playbackRate,
      });
    },
    [switchEpisodeTo],
  );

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

  // Buffering coordination: if active episode or reaction buffers, pause both and resume together
  const handleBufferingStart = (which: 'movie' | 'reaction', epIndex?: number) => {
    if (which === 'movie' && epIndex !== undefined && epIndex !== activeEpisodeRef.current) {
      return;
    }
    bufferingRef.current[which] = true;
    if (wantsPlayRef.current) {
      bufferingRef.current.pausedForBuffer = true;
      reactionRef.current?.pause();
      getActiveMovieEl()?.pause();
      setDiagnostics((prev) => ({ ...prev, buffering: true }));
    }
  };

  const handleBufferingEnd = (which: 'movie' | 'reaction', epIndex?: number) => {
    if (which === 'movie' && epIndex !== undefined && epIndex !== activeEpisodeRef.current) {
      return;
    }
    bufferingRef.current[which] = false;
    if (
      !bufferingRef.current.movie &&
      !bufferingRef.current.reaction &&
      bufferingRef.current.pausedForBuffer
    ) {
      bufferingRef.current.pausedForBuffer = false;
      if (wantsPlayRef.current) {
        const reaction = reactionRef.current;
        const movie = getActiveMovieEl();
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
    const activeMovie = getActiveMovieEl();
    if (!reaction || !activeMovie) return;

    if (wantsPlayRef.current) {
      wantsPlayRef.current = false;
      setIsPlaying(false);
      reaction.pause();
      for (const vid of movieRefs.current) {
        vid?.pause();
      }
    } else {
      wantsPlayRef.current = true;
      setIsPlaying(true);
      const durations = episodeDurationsRef.current;
      const totalDur = getTotalDuration(durations);
      const mapped = mapReactionToMovie(reaction.currentTime || 0, anchorsRef.current);
      const targetGlobal = clampToDuration(mapped.movieTime + offsetSecRef.current, totalDur);
      const targetPos = globalToLocal(targetGlobal, durations);

      safePlay(reaction);
      if (targetPos.index !== activeEpisodeRef.current) {
        switchEpisodeTo(targetPos.index, targetPos.localTime, mapped.mode !== 'hold');
      } else {
        const targetLocal = clampToDuration(targetPos.localTime, activeMovie.duration);
        if (Math.abs((activeMovie.currentTime || 0) - targetLocal) > configRef.current.deadbandSec) {
          activeMovie.currentTime = targetLocal;
          lastSeekRef.current = {
            timeMs: performance.now(),
            targetSec: targetLocal,
            episodeIndex: activeEpisodeRef.current,
          };
        }
        if (mapped.mode !== 'hold') {
          safePlay(activeMovie);
        } else {
          activeMovie.pause();
        }
      }
    }
  }, [switchEpisodeTo]);

  const seekReactionTo = useCallback(
    (targetReactionSec: number) => {
      const reaction = reactionRef.current;
      if (!reaction) return;

      const clampedR = clampToDuration(targetReactionSec, reaction.duration);
      reaction.currentTime = clampedR;
      setReactionTime(clampedR);

      const durations = episodeDurationsRef.current;
      const totalDur = getTotalDuration(durations);
      const mapped = mapReactionToMovie(clampedR, anchorsRef.current);
      const clampedGlobalM = clampToDuration(mapped.movieTime + offsetSecRef.current, totalDur);
      const targetPos = globalToLocal(clampedGlobalM, durations);

      const shouldPlayMovie = wantsPlayRef.current && mapped.mode !== 'hold';
      switchEpisodeTo(targetPos.index, targetPos.localTime, shouldPlayMovie);
      setMovieTime(clampedGlobalM);

      if (wantsPlayRef.current) {
        safePlay(reaction);
      }

      setDiagnostics({
        driftMs: 0,
        mappedMovieTime: clampedGlobalM,
        mode: mapped.mode,
        buffering: false,
        movieRate: 1,
      });
    },
    [switchEpisodeTo],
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

    const reaction = reactionRef.current;
    if (!reaction) return;

    const durations = episodeDurationsRef.current;
    const totalDur = getTotalDuration(durations);
    const clampedGlobalM = clampToDuration(parsed, totalDur);
    const targetR = clampToDuration(
      mapMovieToReaction(Math.max(0, clampedGlobalM - offsetSecRef.current), anchorsRef.current),
      reaction.duration,
    );

    const targetPos = globalToLocal(clampedGlobalM, durations);
    const mapped = mapReactionToMovie(targetR, anchorsRef.current);
    const mappedWithOffset = clampToDuration(mapped.movieTime + offsetSecRef.current, totalDur);

    reaction.currentTime = targetR;
    setReactionTime(targetR);
    setMovieTime(clampedGlobalM);

    const shouldPlayMovie = wantsPlayRef.current && mapped.mode !== 'hold';
    switchEpisodeTo(targetPos.index, targetPos.localTime, shouldPlayMovie);
    if (wantsPlayRef.current) {
      safePlay(reaction);
    }

    setDiagnostics({
      driftMs: Math.round((mappedWithOffset - clampedGlobalM) * 1000),
      mappedMovieTime: mappedWithOffset,
      mode: mapped.mode,
      buffering: false,
      movieRate: 1,
    });
  };

  // Fullscreen management (whole stage goes fullscreen)
  const toggleFullscreen = useCallback(() => {
    const el = stageContainerRef.current;
    if (!el) return;

    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else if (el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    }
  }, []);

  useEffect(() => {
    const onFullscreenChange = () => {
      const active = document.fullscreenElement === stageContainerRef.current;
      setIsFullscreen(active);
      setFsControlsVisible(true);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const bumpFullscreenControls = useCallback(() => {
    setFsControlsVisible(true);
    if (fsHideTimerRef.current !== null) {
      window.clearTimeout(fsHideTimerRef.current);
    }
    if (isFullscreen && isPlaying) {
      fsHideTimerRef.current = window.setTimeout(() => {
        setFsControlsVisible(false);
      }, 2500);
    }
  }, [isFullscreen, isPlaying]);

  useEffect(() => {
    if (!isFullscreen) {
      if (fsHideTimerRef.current !== null) {
        window.clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
      setFsControlsVisible(true);
      return;
    }
    bumpFullscreenControls();
    return () => {
      if (fsHideTimerRef.current !== null) {
        window.clearTimeout(fsHideTimerRef.current);
      }
    };
  }, [isFullscreen, isPlaying, bumpFullscreenControls]);

  // Keyboard shortcuts: Space (play/pause), ArrowLeft (-10s), ArrowRight (+10s), F (fullscreen)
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
      } else if (
        (e.key === 'f' || e.key === 'F') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        e.preventDefault();
        toggleFullscreen();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlayPause, nudgeReaction, toggleFullscreen]);

  // Re-sync immediately when anchors or fine-tune offset are edited
  useEffect(() => {
    runSyncStep(true);
  }, [anchors, offsetSec, runSyncStep]);

  // Stage overlay pointer drag & corner resize handlers
  const startOverlayInteraction = (
    kind: 'move' | ResizeCorner,
    e: React.PointerEvent<HTMLElement>,
  ) => {
    if (layout !== 'stage') return;
    e.stopPropagation();
    const frame = stageFrameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    e.currentTarget.setPointerCapture(e.pointerId);
    overlayDragRef.current = {
      kind,
      startClientX: e.clientX,
      startClientY: e.clientY,
      frameWidth: rect.width,
      frameHeight: rect.height,
      startOverlay: { ...stageOverlay },
    };
    setIsAdjustingOverlay(true);
  };

  const handleOverlayPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const drag = overlayDragRef.current;
    if (!drag) return;

    const dxPct = ((e.clientX - drag.startClientX) / drag.frameWidth) * 100;
    const dyPct = ((e.clientY - drag.startClientY) / drag.frameHeight) * 100;
    const start = drag.startOverlay;

    if (drag.kind === 'move') {
      const nextX = Math.max(0, Math.min(100 - start.width, start.x + dxPct));
      const nextY = Math.max(0, Math.min(100 - start.height, start.y + dyPct));
      onChangeStageOverlay({
        ...start,
        x: Number(nextX.toFixed(2)),
        y: Number(nextY.toFixed(2)),
      });
      return;
    }

    const minSize = 12;
    const keepAspect = !e.shiftKey;
    const ratio = start.width / Math.max(1, start.height);

    const anchorRight = start.x + start.width;
    const anchorBottom = start.y + start.height;

    let nextW = start.width;
    let nextH = start.height;

    if (drag.kind === 'se' || drag.kind === 'ne') {
      nextW = Math.max(minSize, Math.min(100 - start.x, start.width + dxPct));
    } else {
      nextW = Math.max(minSize, Math.min(anchorRight, start.width - dxPct));
    }

    if (drag.kind === 'se' || drag.kind === 'sw') {
      nextH = Math.max(minSize, Math.min(100 - start.y, start.height + dyPct));
    } else {
      nextH = Math.max(minSize, Math.min(anchorBottom, start.height - dyPct));
    }

    if (keepAspect) {
      // Drive both dimensions from the axis with larger relative movement
      if (Math.abs(dxPct) >= Math.abs(dyPct)) {
        nextH = nextW / ratio;
      } else {
        nextW = nextH * ratio;
      }

      const maxW = drag.kind === 'se' || drag.kind === 'ne' ? 100 - start.x : anchorRight;
      const maxH = drag.kind === 'se' || drag.kind === 'sw' ? 100 - start.y : anchorBottom;
      if (nextW > maxW) {
        nextW = maxW;
        nextH = nextW / ratio;
      }
      if (nextH > maxH) {
        nextH = maxH;
        nextW = nextH * ratio;
      }
      if (nextW < minSize) {
        nextW = minSize;
        nextH = nextW / ratio;
      }
      if (nextH < minSize) {
        nextH = minSize;
        nextW = nextH * ratio;
      }
    }

    const nextX =
      drag.kind === 'nw' || drag.kind === 'sw'
        ? Math.max(0, anchorRight - nextW)
        : start.x;
    const nextY =
      drag.kind === 'nw' || drag.kind === 'ne'
        ? Math.max(0, anchorBottom - nextH)
        : start.y;

    onChangeStageOverlay({
      ...start,
      x: Number(nextX.toFixed(2)),
      y: Number(nextY.toFixed(2)),
      width: Number(nextW.toFixed(2)),
      height: Number(nextH.toFixed(2)),
    });
  };

  const endOverlayInteraction = () => {
    overlayDragRef.current = null;
    setIsAdjustingOverlay(false);
  };

  const sortedAnchors = sortAnchors(anchors);
  const segments = classifySegments(sortedAnchors);
  const safeDuration = reactionDuration > 0 ? reactionDuration : 1;
  const progressPct = Math.min(100, Math.max(0, (reactionTime / safeDuration) * 100));

  const getCurrentTimes = () => {
    const activeMovie = getActiveMovieEl();
    const globalM = activeMovie
      ? localToGlobal(
          activeEpisodeRef.current,
          activeMovie.currentTime || 0,
          episodeDurationsRef.current,
        )
      : 0;
    return {
      reactionTime: reactionRef.current?.currentTime || 0,
      movieTime: globalM,
    };
  };

  const isStage = layout === 'stage';
  const activeMovieFile = movieFiles[activeEpisodeIndex] ?? movieFiles[0];
  const activeMovieError = movieErrors[activeEpisodeIndex] ?? null;
  const isSeries = movieFiles.length > 1;
  const mappedEpisodeIndex = globalToLocal(diagnostics.mappedMovieTime, episodeDurations).index;

  const splitGridClass =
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

  const overlayBorderRadius =
    stageOverlay.shape === 'oval'
      ? '50%'
      : stageOverlay.shape === 'rounded'
        ? '14px'
        : '0px';

  const overlayFeatherStyle: React.CSSProperties = useMemo(() => {
    const f = stageOverlay.feather;
    if (!isStage || f <= 0) return {};
    if (stageOverlay.shape === 'oval') {
      const radial = `radial-gradient(ellipse closest-side, black calc(100% - ${f}px), transparent 100%)`;
      return {
        maskImage: radial,
        WebkitMaskImage: radial,
      };
    }
    const hGrad = `linear-gradient(to right, transparent 0px, black ${f}px, black calc(100% - ${f}px), transparent 100%)`;
    const vGrad = `linear-gradient(to bottom, transparent 0px, black ${f}px, black calc(100% - ${f}px), transparent 100%)`;
    return {
      maskImage: `${hGrad}, ${vGrad}`,
      WebkitMaskImage: `${hGrad}, ${vGrad}`,
      maskComposite: 'intersect',
      WebkitMaskComposite: 'source-in',
    };
  }, [isStage, stageOverlay.feather, stageOverlay.shape]);

  const renderTimelineSlider = (ariaLabel: string) => (
    <div className="relative h-7 flex items-center select-none">
      <div className="relative w-full h-2.5 bg-[#1e2432] rounded-full overflow-hidden">
        <div
          className="absolute inset-y-0 left-0 bg-sky-500/45"
          style={{ width: `${progressPct}%` }}
        />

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

      <div
        className="pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-sky-400 border-2 border-[#0b0d11]"
        style={{ left: `${progressPct}%` }}
      />

      <input
        type="range"
        aria-label={ariaLabel}
        min={0}
        max={Math.max(0.1, reactionDuration)}
        step={0.1}
        value={Math.min(reactionTime, Math.max(0.1, reactionDuration))}
        onChange={(e) => seekReactionTo(Number(e.target.value))}
        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
      />
    </div>
  );

  const renderFineTuneControl = (compact = false) => (
    <div className="flex items-center gap-1.5">
      <span className="text-zinc-400 text-xs mr-0.5 whitespace-nowrap">Fine-tune</span>
      <button
        type="button"
        aria-label="Fine-tune -0.1s"
        onClick={() => onChangeOffsetSec(Math.round((offsetSec - 0.1) * 10) / 10)}
        className="px-2 py-0.5 text-[11px] font-mono text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded transition-colors whitespace-nowrap"
      >
        -0.1s
      </button>
      <span
        data-testid={compact ? 'fs-fine-tune-offset' : 'fine-tune-offset'}
        className="font-mono tabular-nums text-xs font-medium text-zinc-100 min-w-[3.2rem] text-center"
      >
        {offsetSec >= 0 ? `+${offsetSec.toFixed(1)}s` : `${offsetSec.toFixed(1)}s`}
      </span>
      <button
        type="button"
        aria-label="Fine-tune +0.1s"
        onClick={() => onChangeOffsetSec(Math.round((offsetSec + 0.1) * 10) / 10)}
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
  );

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
        {/* Left main stage: videos + overlay controls + transport + diagnostics */}
        <div className="space-y-4 min-w-0">
          {/* Fullscreenable Stage / Split Video Container (single DOM tree preserves video elements across layout switches) */}
          <div
            ref={stageContainerRef}
            onMouseMove={isFullscreen ? bumpFullscreenControls : undefined}
            className={
              isFullscreen
                ? 'w-screen h-screen bg-black flex items-center justify-center relative select-none'
                : 'relative'
            }
          >
            <div
              ref={stageFrameRef}
              data-testid={isStage ? 'unified-stage' : 'split-stage'}
              className={
                isStage
                  ? isFullscreen
                    ? 'relative w-full max-w-[177.78vh] max-h-screen aspect-video bg-black overflow-hidden'
                    : 'relative w-full aspect-video bg-black border border-[#232937] rounded-lg overflow-hidden'
                  : isFullscreen
                    ? `w-full max-w-[1600px] px-4 grid ${splitGridClass} gap-3 items-stretch`
                    : `grid ${splitGridClass} gap-3 items-stretch`
              }
            >
              {/* Reaction Video Pane (background layer in Stage, column 2 in Split) */}
              <section
                aria-label="Reaction video"
                className={
                  isStage
                    ? 'absolute inset-0 bg-black flex items-center justify-center'
                    : 'order-2 flex flex-col bg-[#12151c] border border-[#232937] rounded-lg overflow-hidden'
                }
              >
                {!isStage && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[#232937] text-xs">
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="font-semibold text-zinc-100 whitespace-nowrap">
                        Reaction
                      </span>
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
                )}

                <div
                  className={
                    isStage
                      ? 'relative w-full h-full bg-black flex items-center justify-center'
                      : 'relative flex-1 bg-black aspect-video flex items-center justify-center'
                  }
                >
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
                      if (
                        e.currentTarget.videoWidth === 0 ||
                        e.currentTarget.videoHeight === 0
                      ) {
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
                      for (const vid of movieRefs.current) {
                        vid?.pause();
                      }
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
                      <p className="text-sm font-medium text-rose-200 max-w-sm">
                        {reactionError}
                      </p>
                    </div>
                  )}
                </div>

                {!isStage && (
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
                )}
              </section>

              {/* Movie Video Pane (draggable/resizable overlay in Stage, column 1 in Split) */}
              <section
                aria-label="Movie video"
                data-testid={isStage ? 'stage-movie-overlay' : 'split-movie-pane'}
                style={
                  isStage
                    ? {
                        left: `${stageOverlay.x}%`,
                        top: `${stageOverlay.y}%`,
                        width: `${stageOverlay.width}%`,
                        height: `${stageOverlay.height}%`,
                      }
                    : undefined
                }
                className={
                  isStage
                    ? 'absolute z-10 group select-none'
                    : 'order-1 flex flex-col bg-[#12151c] border border-[#232937] rounded-lg overflow-hidden'
                }
              >
                {!isStage && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[#232937] text-xs">
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="font-semibold text-zinc-100 whitespace-nowrap">
                        {isSeries ? `Movie · E${activeEpisodeIndex + 1}` : 'Movie'}
                      </span>
                      <span className="text-zinc-500" aria-hidden="true">
                        ·
                      </span>
                      <span
                        className="text-zinc-400 truncate"
                        title={activeMovieFile?.name ?? ''}
                      >
                        {activeMovieFile?.name ?? ''}
                      </span>
                    </div>
                    <span className="font-mono tabular-nums text-zinc-300 whitespace-nowrap shrink-0">
                      {formatTime(movieTime)} / {formatTime(totalMovieDuration)}
                    </span>
                  </div>
                )}

                <div
                  onPointerDown={
                    isStage ? (e) => startOverlayInteraction('move', e) : undefined
                  }
                  onPointerMove={isStage ? handleOverlayPointerMove : undefined}
                  onPointerUp={isStage ? endOverlayInteraction : undefined}
                  onPointerCancel={isStage ? endOverlayInteraction : undefined}
                  style={
                    isStage
                      ? {
                          borderRadius: overlayBorderRadius,
                          ...overlayFeatherStyle,
                        }
                      : undefined
                  }
                  className={
                    isStage
                      ? `relative w-full h-full bg-black overflow-hidden flex items-center justify-center touch-none ${
                          isAdjustingOverlay ? 'cursor-grabbing' : 'cursor-grab'
                        }`
                      : 'relative flex-1 bg-black aspect-video flex items-center justify-center overflow-hidden'
                  }
                >
                  {movieUrls.map((url, idx) => {
                    const isActive = idx === activeEpisodeIndex;
                    const preloadMode =
                      idx === activeEpisodeIndex || idx === activeEpisodeIndex + 1
                        ? 'auto'
                        : 'metadata';

                    return (
                      <video
                        key={`${url}-${idx}`}
                        ref={(el) => {
                          movieRefs.current[idx] = el;
                        }}
                        src={url}
                        playsInline
                        preload={preloadMode}
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration || 0;
                          setEpisodeDurations((prev) => {
                            const next = [...prev];
                            next[idx] = dur;
                            return next;
                          });
                          setMovieErrors((prev) => ({ ...prev, [idx]: null }));
                        }}
                        onLoadedData={(e) => {
                          if (
                            e.currentTarget.videoWidth === 0 ||
                            e.currentTarget.videoHeight === 0
                          ) {
                            setMovieErrors((prev) => ({
                              ...prev,
                              [idx]:
                                'Movie file loaded with no decodable video picture. This codec may not be supported by your browser.',
                            }));
                          }
                        }}
                        onError={() => {
                          setMovieErrors((prev) => ({
                            ...prev,
                            [idx]:
                              'Could not play the movie file. The codec or container may be unsupported in Chrome.',
                          }));
                        }}
                        onEnded={() => {
                          if (
                            idx === activeEpisodeRef.current &&
                            idx + 1 < movieUrls.length &&
                            wantsPlayRef.current
                          ) {
                            runSyncStep(true);
                          }
                        }}
                        onWaiting={() => handleBufferingStart('movie', idx)}
                        onStalled={() => handleBufferingStart('movie', idx)}
                        onCanPlay={() => handleBufferingEnd('movie', idx)}
                        onPlaying={() => handleBufferingEnd('movie', idx)}
                        style={
                          isStage && stageOverlay.zoom !== 1
                            ? { transform: `scale(${stageOverlay.zoom})` }
                            : undefined
                        }
                        className={
                          isActive
                            ? `w-full h-full ${
                                isStage && stageOverlay.fit === 'cover'
                                  ? 'object-cover'
                                  : 'object-contain'
                              }`
                            : 'hidden'
                        }
                      />
                    );
                  })}

                  {diagnostics.mode === 'hold' && !activeMovieError && (
                    <div className="pointer-events-none absolute top-2.5 left-2.5 px-2.5 py-1 rounded bg-black/80 border border-amber-400/50 text-[11px] font-medium text-amber-300">
                      Hold · movie paused
                    </div>
                  )}

                  {activeMovieError && (
                    <div
                      role="alert"
                      className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-4 text-center"
                    >
                      <AlertTriangle className="w-6 h-6 text-rose-400 mb-2" />
                      <p className="text-xs font-medium text-rose-200 max-w-sm">
                        {activeMovieError}
                      </p>
                    </div>
                  )}
                </div>

                {/* Stage overlay hover border + corner resize handles */}
                {isStage && (
                  <>
                    <div
                      style={{ borderRadius: overlayBorderRadius }}
                      className={`pointer-events-none absolute inset-0 border transition-opacity ${
                        isAdjustingOverlay
                          ? 'border-sky-400 opacity-100'
                          : 'border-sky-400/60 opacity-0 group-hover:opacity-100'
                      }`}
                    />
                    {(
                      [
                        ['nw', '-top-1.5 -left-1.5 cursor-nwse-resize', 'Resize top-left'],
                        ['ne', '-top-1.5 -right-1.5 cursor-nesw-resize', 'Resize top-right'],
                        ['sw', '-bottom-1.5 -left-1.5 cursor-nesw-resize', 'Resize bottom-left'],
                        ['se', '-bottom-1.5 -right-1.5 cursor-nwse-resize', 'Resize bottom-right'],
                      ] as const
                    ).map(([corner, posClass, label]) => (
                      <button
                        key={corner}
                        type="button"
                        aria-label={label}
                        data-resize-handle={corner}
                        onPointerDown={(e) => startOverlayInteraction(corner, e)}
                        onPointerMove={handleOverlayPointerMove}
                        onPointerUp={endOverlayInteraction}
                        onPointerCancel={endOverlayInteraction}
                        className={`absolute ${posClass} w-3.5 h-3.5 rounded-xs bg-sky-400 border border-[#0b0d11] touch-none transition-opacity ${
                          isAdjustingOverlay
                            ? 'opacity-100'
                            : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                        }`}
                      />
                    ))}
                  </>
                )}

                {!isStage && (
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
                )}
              </section>
            </div>

            {/* Auto-hiding Minimal Fullscreen Control Bar */}
            {isFullscreen && (
              <div
                onMouseEnter={() => setFsControlsVisible(true)}
                className={`absolute bottom-4 left-1/2 -translate-x-1/2 z-30 w-[min(94vw,980px)] bg-[#0f1218]/90 backdrop-blur-md border border-[#2a3142] rounded-lg px-4 py-3 space-y-2 transition-opacity duration-200 ${
                  fsControlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
                }`}
              >
                {renderTimelineSlider('Fullscreen timeline')}
                <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={togglePlayPause}
                      aria-label={isPlaying ? 'Pause' : 'Play'}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-zinc-950 bg-sky-400 hover:bg-sky-300 rounded-md whitespace-nowrap"
                    >
                      {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                      {isPlaying ? 'Pause' : 'Play'}
                    </button>
                    <span className="font-mono tabular-nums text-zinc-300 whitespace-nowrap">
                      {formatTime(reactionTime)} / {formatTime(reactionDuration)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-zinc-400">Movie</span>
                      <button
                        type="button"
                        onClick={() => setMovieMuted((m) => !m)}
                        aria-label={movieMuted ? 'Unmute movie' : 'Mute movie'}
                        className="p-0.5 text-zinc-300 hover:text-white"
                      >
                        {movieMuted || movieVolume === 0 ? (
                          <VolumeX className="w-3.5 h-3.5 text-zinc-500" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <input
                        type="range"
                        aria-label="Fullscreen movie volume"
                        min={0}
                        max={1}
                        step={0.05}
                        value={movieMuted ? 0 : movieVolume}
                        onChange={(e) => {
                          setMovieVolume(Number(e.target.value));
                          if (movieMuted) setMovieMuted(false);
                        }}
                        className="w-20 accent-sky-400"
                      />
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-zinc-400">Reaction</span>
                      <button
                        type="button"
                        onClick={() => setReactionMuted((m) => !m)}
                        aria-label={reactionMuted ? 'Unmute reaction' : 'Mute reaction'}
                        className="p-0.5 text-zinc-300 hover:text-white"
                      >
                        {reactionMuted || reactionVolume === 0 ? (
                          <VolumeX className="w-3.5 h-3.5 text-zinc-500" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <input
                        type="range"
                        aria-label="Fullscreen reaction volume"
                        min={0}
                        max={1}
                        step={0.05}
                        value={reactionMuted ? 0 : reactionVolume}
                        onChange={(e) => {
                          setReactionVolume(Number(e.target.value));
                          if (reactionMuted) setReactionMuted(false);
                        }}
                        className="w-20 accent-sky-400"
                      />
                    </div>

                    {renderFineTuneControl(true)}

                    <button
                      type="button"
                      onClick={toggleFullscreen}
                      aria-label="Exit fullscreen"
                      className="p-1.5 rounded-md border border-[#2a3142] text-zinc-200 hover:text-white hover:bg-[#1a1f2b]"
                    >
                      <Minimize2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Stage Overlay Controls Bar (visible in Stage layout) */}
          {isStage && (
            <section
              aria-label="Stage overlay controls"
              className="bg-[#12151c] border border-[#232937] rounded-lg px-4 py-3 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 text-xs">
                {/* Shape */}
                <div className="flex items-center gap-2">
                  <span className="text-zinc-400 whitespace-nowrap">Shape</span>
                  <div className="flex items-center gap-0.5 p-0.5 bg-[#0c0e13] border border-[#232937] rounded-md">
                    {(
                      [
                        ['oval', 'Oval'],
                        ['rounded', 'Rounded'],
                        ['rectangle', 'Rectangle'],
                      ] as Array<[OverlayShape, string]>
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={stageOverlay.shape === val}
                        onClick={() => onChangeStageOverlay({ ...stageOverlay, shape: val })}
                        className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap ${
                          stageOverlay.shape === val
                            ? 'bg-sky-400 text-zinc-950 font-semibold'
                            : 'text-zinc-400 hover:text-zinc-100'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Fit */}
                <div className="flex items-center gap-2">
                  <span className="text-zinc-400 whitespace-nowrap">Fit</span>
                  <div className="flex items-center gap-0.5 p-0.5 bg-[#0c0e13] border border-[#232937] rounded-md">
                    {(
                      [
                        ['contain', 'Contain'],
                        ['cover', 'Cover'],
                      ] as Array<[OverlayFit, string]>
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={stageOverlay.fit === val}
                        onClick={() => onChangeStageOverlay({ ...stageOverlay, fit: val })}
                        className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap ${
                          stageOverlay.fit === val
                            ? 'bg-sky-400 text-zinc-950 font-semibold'
                            : 'text-zinc-400 hover:text-zinc-100'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Zoom */}
                <label className="flex items-center gap-2">
                  <span className="text-zinc-400 whitespace-nowrap">Zoom</span>
                  <input
                    type="range"
                    aria-label="Overlay zoom"
                    min={1}
                    max={2}
                    step={0.05}
                    value={stageOverlay.zoom}
                    onChange={(e) =>
                      onChangeStageOverlay({
                        ...stageOverlay,
                        zoom: Number(e.target.value),
                      })
                    }
                    className="w-24 accent-sky-400"
                  />
                  <span className="font-mono tabular-nums text-zinc-200 w-10">
                    {stageOverlay.zoom.toFixed(2)}x
                  </span>
                </label>

                {/* Edge Feather */}
                <label className="flex items-center gap-2">
                  <span className="text-zinc-400 whitespace-nowrap">Feather</span>
                  <input
                    type="range"
                    aria-label="Overlay edge feather"
                    min={0}
                    max={20}
                    step={1}
                    value={stageOverlay.feather}
                    onChange={(e) =>
                      onChangeStageOverlay({
                        ...stageOverlay,
                        feather: Number(e.target.value),
                      })
                    }
                    className="w-20 accent-sky-400"
                  />
                  <span className="font-mono tabular-nums text-zinc-200 w-9">
                    {stageOverlay.feather}px
                  </span>
                </label>

                <button
                  type="button"
                  onClick={() => onChangeStageOverlay({ ...DEFAULT_STAGE_OVERLAY })}
                  className="px-2.5 py-1 text-[11px] font-medium text-zinc-300 hover:text-white bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded-md transition-colors whitespace-nowrap"
                >
                  Reset layout
                </button>
              </div>

              {/* Per-video audio row + episode indicator in Stage mode */}
              <div className="pt-2 border-t border-[#1e2432] flex flex-wrap items-center justify-between gap-4 text-xs">
                <div className="flex flex-wrap items-center gap-4">
                  <div className="flex items-center gap-2">
                    <span className="text-zinc-400 whitespace-nowrap">
                      {isSeries ? `Movie (E${activeEpisodeIndex + 1})` : 'Movie'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setMovieMuted((m) => !m)}
                      aria-label={movieMuted ? 'Unmute movie' : 'Mute movie'}
                      className="p-0.5 text-zinc-300 hover:text-white"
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

                  <div className="flex items-center gap-2">
                    <span className="text-zinc-400 whitespace-nowrap">Reaction</span>
                    <button
                      type="button"
                      onClick={() => setReactionMuted((m) => !m)}
                      aria-label={reactionMuted ? 'Unmute reaction' : 'Mute reaction'}
                      className="p-0.5 text-zinc-300 hover:text-white"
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

                <span className="text-[11px] text-zinc-500">
                  Drag overlay to move · Drag corners to resize (Shift for free aspect)
                </span>
              </div>
            </section>
          )}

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
                  <span aria-hidden="true" className="text-zinc-600">
                    ·
                  </span>
                  <span className="font-mono tabular-nums text-zinc-400">
                    {isSeries ? `E${activeEpisodeIndex + 1} · ` : ''}
                    {formatTime(movieTime)} / {formatTime(totalMovieDuration)}
                  </span>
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

              {renderTimelineSlider('Reaction timeline')}
            </div>

            {/* Control row: Play/Pause, -10s/+10s, Fullscreen, Jump movie to time */}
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
                <button
                  type="button"
                  onClick={toggleFullscreen}
                  aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen stage'}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-zinc-200 bg-[#181d28] hover:bg-[#222838] border border-[#2a3142] rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  {isFullscreen ? (
                    <Minimize2 className="w-3.5 h-3.5" />
                  ) : (
                    <Maximize2 className="w-3.5 h-3.5" />
                  )}
                  Fullscreen
                </button>
                <span className="hidden lg:inline text-[11px] text-zinc-500 ml-1">
                  Space · ←/→ · F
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

          {/* Collapsible Diagnostics & Fine-tune Panel */}
          <section
            aria-label="Sync diagnostics"
            className="bg-[#12151c] border border-[#232937] rounded-lg px-4 py-3 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <button
                type="button"
                aria-expanded={showDiagnostics}
                onClick={() => setShowDiagnostics((v) => !v)}
                className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-200 hover:text-white transition-colors whitespace-nowrap"
              >
                {showDiagnostics ? (
                  <ChevronUp className="w-3.5 h-3.5 text-zinc-400" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />
                )}
                Diagnostics
              </button>

              {renderFineTuneControl(false)}
            </div>

            {showDiagnostics && (
              <div className="pt-2.5 border-t border-[#1e2432] space-y-3">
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
                        {diagnostics.driftMs >= 0 ? `+${diagnostics.driftMs}` : diagnostics.driftMs}{' '}
                        ms
                      </span>
                    </div>

                    <div>
                      <span className="text-zinc-500 mr-2">Mapped movie</span>
                      <span
                        data-testid="diag-mapped"
                        className="font-mono tabular-nums font-medium text-zinc-100"
                      >
                        {isSeries ? `E${mappedEpisodeIndex + 1} ` : ''}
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
                            nudgeDelta: Math.max(
                              0.01,
                              Math.min(0.25, Number(e.target.value) || 0.05),
                            ),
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
          stageOverlay={stageOverlay}
          onChangeStageOverlay={onChangeStageOverlay}
          episodeDurations={episodeDurations}
          episodeCount={movieFiles.length}
          getCurrentTimes={getCurrentTimes}
          onSeekToReaction={seekReactionTo}
          reactionUrl={reactionUrl}
          reactionDuration={reactionDuration}
          movieName={movieFiles.map((f) => f.name).join(' + ')}
          reactionName={reactionFile.name}
        />
      </div>
    </div>
  );
}
