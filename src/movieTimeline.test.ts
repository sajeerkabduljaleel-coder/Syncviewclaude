import test from 'node:test';
import assert from 'node:assert/strict';
import {
  convertAndAnalyzeSeriesOcr,
  DEFAULT_STAGE_OVERLAY,
  detectEpisodeBoundaries,
  getEpisodeOffsets,
  getSeriesStorageKey,
  getTotalDuration,
  globalToLocal,
  localToGlobal,
  type RawOcrSample,
  sanitizeStageOverlay,
} from './movieTimeline';
import { formatTime, mapReactionToMovie, readingsToAnchors } from './syncMap';

test('globalToLocal, localToGlobal, getEpisodeOffsets, and getTotalDuration handle multi-episode timelines', () => {
  const durations = [1200, 1500, 900]; // 20m, 25m, 15m -> total 3600s
  assert.equal(getTotalDuration(durations), 3600);
  assert.deepEqual(getEpisodeOffsets(durations), [0, 1200, 2700]);

  // Inside episode 1
  assert.deepEqual(globalToLocal(0, durations), { index: 0, localTime: 0 });
  assert.deepEqual(globalToLocal(500, durations), { index: 0, localTime: 500 });
  assert.deepEqual(globalToLocal(1199.5, durations), { index: 0, localTime: 1199.5 });

  // Exact boundary -> episode 2 start
  assert.deepEqual(globalToLocal(1200, durations), { index: 1, localTime: 0 });
  assert.deepEqual(globalToLocal(1550, durations), { index: 1, localTime: 350 });

  // Exact boundary -> episode 3 start
  assert.deepEqual(globalToLocal(2700, durations), { index: 2, localTime: 0 });
  assert.deepEqual(globalToLocal(3599, durations), { index: 2, localTime: 899 });

  // Clamping at ends
  assert.deepEqual(globalToLocal(-10, durations), { index: 0, localTime: 0 });
  assert.deepEqual(globalToLocal(4000, durations), { index: 2, localTime: 900 });

  // Inverse localToGlobal
  assert.equal(localToGlobal(0, 420, durations), 420);
  assert.equal(localToGlobal(1, 350, durations), 1550);
  assert.equal(localToGlobal(2, 120, durations), 2820);

  // Single episode works identically to flat time
  assert.deepEqual(globalToLocal(645, [1800]), { index: 0, localTime: 645 });
  assert.equal(localToGlobal(0, 645, [1800]), 645);
});

test('getSeriesStorageKey preserves exact legacy key for single movie and extends for multi-episode', () => {
  const reaction = { name: 'react.mp4', size: 5000 };
  const ep1 = { name: 'ep1.mp4', size: 1000 };
  const ep2 = { name: 'ep2.mp4', size: 2000 };

  assert.equal(
    getSeriesStorageKey([ep1], reaction),
    'syncview-lab:anchors:ep1.mp4:1000__react.mp4:5000',
  );
  assert.equal(
    getSeriesStorageKey([ep1, ep2], reaction),
    'syncview-lab:anchors:ep1.mp4:1000|ep2.mp4:2000__react.mp4:5000',
  );
});

test('detectEpisodeBoundaries and convertAndAnalyzeSeriesOcr convert resetting timestamps to global time', () => {
  // Episode 1 = 600s (10 min), Episode 2 = 600s (10 min)
  const durations = [600, 600];
  const raw: RawOcrSample[] = [];

  // Reaction 0..550s watches Episode 1 from 0..550s (over 5 min = 300s)
  for (let r = 0; r <= 550; r += 50) {
    raw.push({
      id: `e1-${r}`,
      reactionTime: r,
      rawText: formatTime(r),
      parsedMovieTime: r,
      confidence: 94,
    });
  }

  // Reaction 600..900s switches to Episode 2 where overlay resets to 0:10, 1:00, ...
  for (let r = 600; r <= 900; r += 50) {
    const localM = r - 590; // 10, 60, 110, 160, 210, 260, 310
    raw.push({
      id: `e2-${r}`,
      reactionTime: r,
      rawText: formatTime(localM),
      parsedMovieTime: localM,
      confidence: 93,
    });
  }

  // Auto mode should detect the episode boundary at reactionTime=600
  const boundaries = detectEpisodeBoundaries(raw, 2);
  assert.equal(boundaries.length, 1);
  assert.equal(boundaries[0].reactionTime, 600);
  assert.equal(boundaries[0].fromEpisode, 0);
  assert.equal(boundaries[0].toEpisode, 1);

  const autoRes = convertAndAnalyzeSeriesOcr(raw, durations, 50, 'auto');
  assert.equal(autoRes.effectiveMode, 'resets');
  assert.equal(autoRes.boundaries.length, 1);

  const boundaryReading = autoRes.readings[boundaries[0].readingIndex];
  assert.equal(boundaryReading.flagged, false, 'Boundary reading must not be flagged');
  assert.equal(boundaryReading.included, true, 'Boundary reading must be included');
  assert.equal(boundaryReading.parsedMovieTime, 610, 'E2 0:10 should convert to global 610s');

  const lastReading = autoRes.readings[autoRes.readings.length - 1];
  assert.equal(lastReading.parsedMovieTime, 910, 'E2 5:10 (310s) should convert to global 910s');

  // Anchors built from converted readings map accurately across both episodes
  const anchors = readingsToAnchors(autoRes.readings);
  const inEp1 = mapReactionToMovie(300, anchors);
  assert.equal(inEp1.movieTime, 300);
  const inEp2 = mapReactionToMovie(750, anchors);
  assert.ok(
    Math.abs(inEp2.movieTime - 760) <= 0.5,
    `Expected global movieTime ~760 at r=750, got ${inEp2.movieTime}`,
  );
  assert.deepEqual(globalToLocal(inEp2.movieTime, durations), { index: 1, localTime: 160 });
});

test('detectEpisodeBoundaries ignores isolated near-zero OCR glitches and auto uses continuous when timestamps do not reset', () => {
  const durations = [600, 600];

  // Continuous timestamps across episodes (no reset to < 2 min)
  const continuousRaw: RawOcrSample[] = [
    { id: '1', reactionTime: 0, rawText: '00:00', parsedMovieTime: 0, confidence: 95 },
    { id: '2', reactionTime: 350, rawText: '05:50', parsedMovieTime: 350, confidence: 95 },
    { id: '3', reactionTime: 650, rawText: '10:50', parsedMovieTime: 650, confidence: 95 },
    { id: '4', reactionTime: 700, rawText: '11:40', parsedMovieTime: 700, confidence: 95 },
  ];
  const contRes = convertAndAnalyzeSeriesOcr(continuousRaw, durations, 50, 'auto');
  assert.equal(contRes.effectiveMode, 'continuous');
  assert.equal(contRes.boundaries.length, 0);
  assert.equal(contRes.readings[2].parsedMovieTime, 650);

  // Single glitch frame back to 0:05 while still inside E1 (> 5 min before and after)
  const glitchRaw: RawOcrSample[] = [
    { id: '1', reactionTime: 340, rawText: '05:40', parsedMovieTime: 340, confidence: 95 },
    { id: '2', reactionTime: 345, rawText: '00:05', parsedMovieTime: 5, confidence: 90 },
    { id: '3', reactionTime: 350, rawText: '05:50', parsedMovieTime: 350, confidence: 95 },
  ];
  assert.equal(detectEpisodeBoundaries(glitchRaw, 2).length, 0);
});

test('sanitizeStageOverlay clamps and defaults legacy or partial configs cleanly', () => {
  assert.deepEqual(sanitizeStageOverlay(undefined), DEFAULT_STAGE_OVERLAY);
  const clamped = sanitizeStageOverlay({
    x: 90,
    y: -5,
    width: 40,
    height: 40,
    shape: 'oval',
    fit: 'cover',
    zoom: 3.5,
    feather: 25,
  });
  assert.equal(clamped.x, 60);
  assert.equal(clamped.y, 0);
  assert.equal(clamped.shape, 'oval');
  assert.equal(clamped.fit, 'cover');
  assert.equal(clamped.zoom, 2);
  assert.equal(clamped.feather, 20);
});
