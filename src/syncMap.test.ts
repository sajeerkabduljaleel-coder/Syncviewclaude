import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type Anchor,
  analyzeOcrReadings,
  classifySegments,
  computeSyncAction,
  DEFAULT_SYNC_CONFIG,
  extractTimestampFromOcr,
  findSecondTickTransition,
  formatTime,
  isRiskyContainer,
  mapMovieToReaction,
  mapReactionToMovie,
  parseTime,
  readingsToAnchors,
} from './syncMap';

const a = (reactionTime: number, movieTime: number, id = ''): Anchor => ({
  id: id || `a-${reactionTime}-${movieTime}`,
  reactionTime,
  movieTime,
});

test('linear interpolation between anchors', () => {
  const anchors = [a(10, 0), a(70, 60)];
  const mid = mapReactionToMovie(40, anchors);
  assert.equal(mid.movieTime, 30);
  assert.equal(mid.mode, 'playing');
  assert.equal(mid.rate, 1);

  // Non-1:1 linear rate (e.g. slight 1.05x drift correction between anchors)
  const scaled = [a(0, 0), a(100, 105)];
  const res = mapReactionToMovie(50, scaled);
  assert.equal(res.movieTime, 52.5);
  assert.equal(res.mode, 'playing');
  assert.equal(res.rate, 1.05);
});

test('hold segment keeps movie paused at constant movieTime while reaction plays', () => {
  const anchors = [a(0, 0), a(30, 30), a(75, 30), a(105, 60)];
  const segs = classifySegments(anchors);
  assert.equal(segs[0].type, 'linear');
  assert.equal(segs[1].type, 'hold');
  assert.equal(segs[2].type, 'linear');

  const duringHold = mapReactionToMovie(50, anchors);
  assert.equal(duringHold.movieTime, 30);
  assert.equal(duringHold.mode, 'hold');
  assert.equal(duringHold.rate, 0);

  const afterHold = mapReactionToMovie(90, anchors);
  assert.equal(afterHold.movieTime, 45);
  assert.equal(afterHold.mode, 'playing');
});

test('skip segment detects movie jump while reaction barely moves', () => {
  const anchors = [a(0, 0), a(60, 60), a(60.5, 180), a(120.5, 240)];
  const segs = classifySegments(anchors);
  assert.equal(segs[1].type, 'skip');

  const inSkip = mapReactionToMovie(60.25, anchors);
  assert.equal(inSkip.mode, 'skip');
  assert.equal(inSkip.movieTime, 60.25);

  const afterSkip = mapReactionToMovie(90.5, anchors);
  assert.equal(afterSkip.mode, 'playing');
  assert.equal(afterSkip.movieTime, 210);

  // Short 1.2s skip in 0.2s of reaction
  const shortSkip = classifySegments([a(0, 0), a(2, 1), a(2.2, 2.2)]);
  assert.equal(shortSkip[1].type, 'skip');
});

test('extrapolates 1:1 before first anchor and after last anchor', () => {
  const anchors = [a(50, 100), a(110, 160)];

  // Before first anchor (offset = +50)
  const before = mapReactionToMovie(20, anchors);
  assert.equal(before.movieTime, 70);
  assert.equal(before.mode, 'playing');
  assert.equal(before.rate, 1);

  // After last anchor (offset = +50)
  const after = mapReactionToMovie(150, anchors);
  assert.equal(after.movieTime, 200);
  assert.equal(after.mode, 'playing');
  assert.equal(after.rate, 1);

  // Before first anchor when movie hasn't started yet clamps to 0 in hold mode
  const preRollAnchors = [a(40, 10)];
  const preRoll = mapReactionToMovie(15, preRollAnchors);
  assert.equal(preRoll.movieTime, 0);
  assert.equal(preRoll.mode, 'hold');
});

test('mapMovieToReaction handles linear, hold (returns START of hold), skip, and both ends', () => {
  const anchors = [
    a(30, 100),   // before first: offset +70
    a(60, 130),   // hold starts at r=60, m=130
    a(100, 130),  // hold ends at r=100, m=130
    a(120, 150),  // linear to r=120, m=150
    a(121, 250),  // skip 150 -> 250
    a(151, 280),  // linear to r=151, m=280
  ];

  // Before first anchor
  assert.equal(mapMovieToReaction(80, anchors), 10);

  // Linear region
  assert.equal(mapMovieToReaction(115, anchors), 45);

  // Hold window MUST return START of the hold (r=60, not r=100)
  assert.equal(mapMovieToReaction(130, anchors), 60);

  // Linear after hold
  assert.equal(mapMovieToReaction(140, anchors), 110);

  // Inside skip jump
  assert.equal(mapMovieToReaction(200, anchors), 120.5);

  // After last anchor
  assert.equal(mapMovieToReaction(300, anchors), 171);
});

test('mapMovieToReaction returns start of hold when hold is the very first segment', () => {
  const anchors = [a(15, 20), a(45, 20), a(65, 40)];
  assert.equal(mapMovieToReaction(20, anchors), 15);
});

test('computeSyncAction applies deadband, nudge, hard seek, and hold thresholds', () => {
  const anchors = [a(0, 0), a(100, 100), a(140, 100)];

  // Under 0.10s: noop
  const noop = computeSyncAction(50, 49.95, anchors, DEFAULT_SYNC_CONFIG);
  assert.equal(noop.kind, 'noop');
  assert.equal(noop.playbackRate, 1);

  // 0.10 to 0.50s behind: nudge up to 1.05
  const nudgeUp = computeSyncAction(50, 49.75, anchors, DEFAULT_SYNC_CONFIG);
  assert.equal(nudgeUp.kind, 'nudge');
  assert.equal(nudgeUp.playbackRate, 1.05);

  // 0.10 to 0.50s ahead: nudge down to 0.95
  const nudgeDown = computeSyncAction(50, 50.25, anchors, DEFAULT_SYNC_CONFIG);
  assert.equal(nudgeDown.kind, 'nudge');
  assert.equal(nudgeDown.playbackRate, 0.95);

  // Over 0.50s: hard seek
  const seek = computeSyncAction(50, 48.0, anchors, DEFAULT_SYNC_CONFIG);
  assert.equal(seek.kind, 'seek');
  assert.equal(seek.targetMovieTime, 50);

  // Hold segment
  const hold = computeSyncAction(120, 100, anchors, DEFAULT_SYNC_CONFIG);
  assert.equal(hold.kind, 'hold');
  assert.equal(hold.mode, 'hold');
});

test('parseTime, formatTime, extractTimestampFromOcr, and risky container warnings', () => {
  assert.equal(parseTime('1:05:30'), 3930);
  assert.equal(parseTime('05:30'), 330);
  assert.equal(parseTime('0:00:09.5'), 9.5);
  assert.equal(parseTime('invalid'), null);
  assert.equal(parseTime('1:75:00'), null);

  assert.equal(formatTime(3930), '1:05:30');
  assert.equal(formatTime(65.4, true), '0:01:05.4');

  assert.equal(extractTimestampFromOcr('  01:12:08  '), 4328);
  assert.equal(extractTimestampFromOcr('12:34'), 754);
  assert.equal(extractTimestampFromOcr(':::'), null);

  assert.equal(isRiskyContainer('movie.mkv'), true);
  assert.equal(isRiskyContainer('clip.AVI'), true);
  assert.equal(isRiskyContainer('old.wmv'), true);
  assert.equal(isRiskyContainer('movie.mp4'), false);
  assert.equal(isRiskyContainer('reaction.webm'), false);
});

test('analyzeOcrReadings flags backwards, odd jumps, low confidence, and readingsToAnchors builds hold segments', () => {
  const analyzed = analyzeOcrReadings(
    [
      { id: '1', reactionTime: 0, rawText: '00:10', parsedMovieTime: 10, confidence: 92 },
      { id: '2', reactionTime: 5, rawText: '00:15', parsedMovieTime: 15, confidence: 90 },
      { id: '3', reactionTime: 10, rawText: '00:15', parsedMovieTime: 15, confidence: 88 },
      { id: '4', reactionTime: 15, rawText: '00:15', parsedMovieTime: 15, confidence: 91 },
      { id: '5', reactionTime: 20, rawText: '00:12', parsedMovieTime: 12, confidence: 85 }, // backwards
      { id: '6', reactionTime: 25, rawText: '05:00', parsedMovieTime: 300, confidence: 82 }, // odd jump
      { id: '7', reactionTime: 30, rawText: '00:30', parsedMovieTime: 30, confidence: 40 }, // low conf
      { id: '8', reactionTime: 35, rawText: '00:35', parsedMovieTime: 35, confidence: 95 },
    ],
    5,
  );

  assert.equal(analyzed[4].flagged, true);
  assert.match(analyzed[4].flagReason ?? '', /backwards/i);
  assert.equal(analyzed[5].flagged, true);
  assert.match(analyzed[5].flagReason ?? '', /jump/i);
  assert.equal(analyzed[6].flagged, true);
  assert.match(analyzed[6].flagReason ?? '', /confidence/i);

  const anchors = readingsToAnchors(analyzed);
  // Expect hold between r=5 and r=15 at movieTime=15
  const segs = classifySegments(anchors);
  const holdSeg = segs.find((s) => s.type === 'hold');
  assert.ok(holdSeg, 'Expected repeated identical timestamps to form a hold segment');
  assert.equal(holdSeg.startReaction, 5);
  assert.equal(holdSeg.endReaction, 15);
  assert.equal(holdSeg.startMovie, 15);
});

test('analyzeOcrReadings recovers after forward and backward creator skips and emits skip boundary anchors', () => {
  // Readings every 5s from 0 to 300:
  // 0..95: movie = r (1:1)
  // at r=100: +120s forward skip -> movie = r + 120 (220, 225, ..., 315)
  // at r=200: -60s backward skip -> movie = r + 60 (260, 265, ..., 360)
  const truth = (r: number) => {
    if (r < 100) return r;
    if (r < 200) return r + 120;
    return r + 60;
  };

  const raw = [];
  for (let r = 0; r <= 300; r += 5) {
    const m = truth(r);
    raw.push({
      id: `r-${r}`,
      reactionTime: r,
      rawText: formatTime(m),
      parsedMovieTime: m,
      confidence: 92,
    });
  }

  const analyzed = analyzeOcrReadings(raw, 5);
  const flaggedCount = analyzed.filter((x) => x.flagged).length;
  assert.ok(
    flaggedCount <= 2,
    `Expected at most 1 flagged reading per skip (<=2 total), got ${flaggedCount}`,
  );

  const forwardSkipReading = analyzed.find((x) => x.reactionTime === 100);
  const backwardSkipReading = analyzed.find((x) => x.reactionTime === 200);
  assert.equal(forwardSkipReading?.included, true);
  assert.equal(forwardSkipReading?.flagReason, 'Skip detected');
  assert.equal(backwardSkipReading?.included, true);
  assert.equal(backwardSkipReading?.flagReason, 'Skip detected');

  const anchors = readingsToAnchors(analyzed);
  const segs = classifySegments(anchors);
  const skipSegs = segs.filter((s) => s.type === 'skip');
  assert.equal(skipSegs.length, 2, 'Expected both forward and backward skips to classify as skip');
  assert.equal(skipSegs[0].startReaction, 95);
  assert.equal(skipSegs[0].endReaction, 100);
  assert.equal(skipSegs[1].startReaction, 195);
  assert.equal(skipSegs[1].endReaction, 200);

  // Verify mapReactionToMovie stays within 1s of the truth everywhere
  for (let r = 0; r <= 300; r += 1) {
    const mapped = mapReactionToMovie(r, anchors);
    const err = Math.abs(mapped.movieTime - truth(r));
    assert.ok(
      err <= 1.0,
      `Expected mapping within 1s of truth at r=${r}, got ${mapped.movieTime} vs ${truth(r)}`,
    );
  }
});

test('skip segment from (95,95) to (100,220) simulated at 200ms ticks produces at most 1 hard seek', () => {
  const anchors = [a(0, 0), a(95, 95), a(100, 220), a(150, 270)];

  let movieTime = 95;
  let playbackRate = 1;
  let hardSeeks = 0;

  for (let step = 0; step <= 50; step++) {
    const reactionTime = Number((95 + step * 0.2).toFixed(2));
    if (step > 0) {
      movieTime = Number((movieTime + 0.2 * playbackRate).toFixed(4));
    }

    const action = computeSyncAction(reactionTime, movieTime, anchors, DEFAULT_SYNC_CONFIG);
    if (action.kind === 'seek') {
      hardSeeks++;
      movieTime = action.targetMovieTime;
      playbackRate = 1;
    } else if (action.kind === 'nudge') {
      playbackRate = action.playbackRate;
    } else {
      playbackRate = 1;
    }
  }

  assert.ok(hardSeeks <= 1, `Expected at most 1 hard seek across skip, got ${hardSeeks}`);
  assert.equal(hardSeeks, 1, 'Expected exactly 1 hard seek when reaching endReaction=100');
  assert.ok(
    Math.abs(movieTime - 225) < 0.05,
    `Expected movieTime to reach ~225 at r=105, got ${movieTime}`,
  );
});

test('findSecondTickTransition, 0.3s anchor thinning tolerance, and fine-tune offsetSec', () => {
  // Sub-second tick transition: timestamp flips from 41 -> 42 at reactionTime 10.4
  const samples = [
    { reactionTime: 9.8, movieTime: 41 },
    { reactionTime: 10.0, movieTime: 41 },
    { reactionTime: 10.2, movieTime: 41 },
    { reactionTime: 10.3, movieTime: 41 },
    { reactionTime: 10.4, movieTime: 42 },
    { reactionTime: 10.5, movieTime: 42 },
    { reactionTime: 10.6, movieTime: 42 },
  ];
  const tick = findSecondTickTransition(samples, 10.0);
  assert.deepEqual(tick, { reactionTime: 10.4, movieTime: 42 });

  // 0.3s thinning tolerance keeps a 0.5s drift point that 0.8s previously dropped
  const driftedReadings = [
    {
      id: '1',
      reactionTime: 0,
      rawText: '00:00',
      parsedMovieTime: 0,
      confidence: 95,
      flagged: false,
      flagReason: null,
      included: true,
    },
    {
      id: '2',
      reactionTime: 10,
      rawText: '00:10.5',
      parsedMovieTime: 10.5,
      confidence: 95,
      flagged: false,
      flagReason: null,
      included: true,
    },
    {
      id: '3',
      reactionTime: 20,
      rawText: '00:20.5',
      parsedMovieTime: 20.5,
      confidence: 95,
      flagged: false,
      flagReason: null,
      included: true,
    },
  ];
  const thinned = readingsToAnchors(driftedReadings);
  assert.equal(thinned.length, 3, 'Expected 0.5s deviation to be preserved under 0.3s tolerance');

  // Fine-tune offsetSec shifts targetMovieTime in computeSyncAction
  const offsetAction = computeSyncAction(50, 50, [a(0, 0), a(100, 100)], DEFAULT_SYNC_CONFIG, 0.3);
  assert.equal(offsetAction.targetMovieTime, 50.3);
  assert.equal(offsetAction.kind, 'nudge');
  assert.equal(offsetAction.playbackRate, 1.05);
});

