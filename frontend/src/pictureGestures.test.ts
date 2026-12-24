import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampView,
  createGestures,
  fitScale,
  maxZoom,
  panBy,
  pictureLayout,
  resizeView,
  zoomAbout,
  type GestureAction,
  type Point,
  type TouchInput,
} from './pictureGestures';

const fb = { w: 1280, h: 800 };
const box = { w: 390, h: 700 };
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≈ ${b}`);

/** The picture's point (as fractions) shown at (px, py) in the container. */
function pointAt(view: { zoom: number; x: number; y: number }, px: number, py: number, size = box) {
  const l = pictureLayout(view.zoom, size, fb);
  return { fx: (view.x + px - l.left) / l.w, fy: (view.y + py - l.top) / l.h };
}

test('fit size and max zoom on a 390×700 phone', () => {
  const l = pictureLayout(1, box, fb);
  near(l.w, 390);
  near(l.h, 243.75);
  near(l.left, 0);
  near(l.top, (700 - 243.75) / 2);
  near(maxZoom(box, fb), 2 / fitScale(box, fb));
  near(maxZoom(box, fb), 2 / (390 / 1280));
  assert.ok(maxZoom(box, fb) > 6.5 && maxZoom(box, fb) < 6.6);
});

test('zoom is kept in [1, max] and the offset inside the picture', () => {
  assert.deepEqual(clampView({ zoom: 0.5, x: 30, y: 30 }, box, fb), { zoom: 1, x: 0, y: 0 });
  const max = maxZoom(box, fb);
  assert.equal(clampView({ zoom: 100, x: 0, y: 0 }, box, fb).zoom, max);
  const v = clampView({ zoom: 4, x: -50, y: 1e6 }, box, fb);
  const l = pictureLayout(4, box, fb);
  assert.equal(v.x, 0);
  near(v.y, l.h - box.h);
  const far = clampView({ zoom: 4, x: 1e6, y: -5 }, box, fb);
  near(far.x, l.w - box.w);
  assert.equal(far.y, 0);
  // Panning past the edge stops at it.
  assert.equal(panBy({ zoom: 4, x: 10, y: 0 }, 500, 0, box, fb).x, 0);
});

test('zooming ×1.5 about the centre keeps the centre point, and zooming out to 1 resets the offset', () => {
  let v = { zoom: 2, x: 100, y: 0 };
  v = clampView(v, box, fb);
  const before = pointAt(v, box.w / 2, box.h / 2);
  const after = zoomAbout(v, 1.5, box.w / 2, box.h / 2, box, fb);
  near(after.zoom, 3);
  const p = pointAt(after, box.w / 2, box.h / 2);
  near(p.fx, before.fx);
  near(p.fy, before.fy);
  const out = zoomAbout(after, 1 / 10, box.w / 2, box.h / 2, box, fb);
  assert.deepEqual(out, { zoom: 1, x: 0, y: 0 });
});

test('a pinch point stays under the fingers', () => {
  const v = clampView({ zoom: 3, x: 200, y: 100 }, box, fb);
  const before = pointAt(v, 120, 300);
  const after = zoomAbout(v, 1.2, 120, 300, box, fb);
  const p = pointAt(after, 120, 300);
  near(p.fx, before.fx);
  near(p.fy, before.fy);
});

test('a rotation keeps the zoom and the centre point, then clamps', () => {
  const portrait = box;
  const landscape = { w: 780, h: 330 };
  const v = clampView({ zoom: 3, x: 600, y: 200 }, portrait, fb);
  const centre = pointAt(v, portrait.w / 2, portrait.h / 2, portrait);
  const r = resizeView(v, portrait, landscape, fb);
  near(r.zoom, 3);
  const p = pointAt(r, landscape.w / 2, landscape.h / 2, landscape);
  near(p.fx, centre.fx);
  near(p.fy, centre.fy);
  // Near an edge the result is clamped back inside the picture.
  const edge = clampView({ zoom: 6, x: 1e6, y: 1e6 }, portrait, fb);
  const re = resizeView(edge, portrait, landscape, fb);
  assert.deepEqual(re, clampView(re, landscape, fb));
  assert.ok(re.zoom <= maxZoom(landscape, fb));
});

/** Runs a list of touch events through a fresh gesture reader and gathers the actions. */
function run(events: TouchInput[]): GestureAction[] {
  const read = createGestures();
  return events.flatMap(read);
}
const pt = (id: number, x: number, y: number): Point => ({ id, x, y });

test('one finger that barely moves and lifts quickly is a tap at the touch point', () => {
  const actions = run([
    { type: 'start', time: 0, touches: [pt(1, 100, 100)], changed: [pt(1, 100, 100)] },
    { type: 'move', time: 50, touches: [pt(1, 104, 103)], changed: [pt(1, 104, 103)] },
    { type: 'end', time: 200, touches: [], changed: [pt(1, 105, 104)] },
  ]);
  assert.deepEqual(actions, [{ kind: 'tap', x: 105, y: 104 }]);
});

test('a long press is not a tap', () => {
  const actions = run([
    { type: 'start', time: 0, touches: [pt(1, 100, 100)], changed: [pt(1, 100, 100)] },
    { type: 'end', time: 600, touches: [], changed: [pt(1, 100, 100)] },
  ]);
  assert.deepEqual(actions, []);
});

test('moving past 10 px pans with the finger and is never a tap', () => {
  const actions = run([
    { type: 'start', time: 0, touches: [pt(1, 100, 100)], changed: [pt(1, 100, 100)] },
    { type: 'move', time: 20, touches: [pt(1, 106, 100)], changed: [pt(1, 106, 100)] },
    { type: 'move', time: 40, touches: [pt(1, 115, 100)], changed: [pt(1, 115, 100)] },
    { type: 'move', time: 60, touches: [pt(1, 120, 90)], changed: [pt(1, 120, 90)] },
    { type: 'move', time: 80, touches: [pt(1, 101, 100)], changed: [pt(1, 101, 100)] },
    { type: 'end', time: 100, touches: [], changed: [pt(1, 101, 100)] },
  ]);
  assert.deepEqual(actions, [
    { kind: 'pan', dx: 15, dy: 0 },
    { kind: 'pan', dx: 5, dy: -10 },
    { kind: 'pan', dx: -19, dy: 10 },
  ]);
});

test('two fingers zoom by the change in spacing about their midpoint; lifting one never taps', () => {
  const actions = run([
    { type: 'start', time: 0, touches: [pt(1, 100, 100)], changed: [pt(1, 100, 100)] },
    { type: 'start', time: 10, touches: [pt(1, 100, 100), pt(2, 200, 100)], changed: [pt(2, 200, 100)] },
    { type: 'move', time: 30, touches: [pt(1, 50, 100), pt(2, 250, 100)], changed: [pt(1, 50, 100), pt(2, 250, 100)] },
    { type: 'end', time: 40, touches: [pt(1, 50, 100)], changed: [pt(2, 250, 100)] },
    { type: 'end', time: 50, touches: [], changed: [pt(1, 50, 100)] },
  ]);
  assert.deepEqual(actions, [{ kind: 'zoom', ratio: 2, x: 150, y: 100 }]);
});

test('a second finger that lands and lifts without moving still makes no tap', () => {
  const actions = run([
    { type: 'start', time: 0, touches: [pt(1, 100, 100)], changed: [pt(1, 100, 100)] },
    { type: 'start', time: 10, touches: [pt(1, 100, 100), pt(2, 200, 100)], changed: [pt(2, 200, 100)] },
    { type: 'end', time: 20, touches: [pt(1, 100, 100)], changed: [pt(2, 200, 100)] },
    { type: 'end', time: 30, touches: [], changed: [pt(1, 100, 100)] },
  ]);
  assert.deepEqual(actions, []);
});

test('three or more fingers do nothing', () => {
  const three = [pt(1, 100, 100), pt(2, 200, 100), pt(3, 150, 200)];
  const moved = [pt(1, 50, 80), pt(2, 260, 120), pt(3, 150, 300)];
  const actions = run([
    { type: 'start', time: 0, touches: three, changed: three },
    { type: 'move', time: 20, touches: moved, changed: moved },
    { type: 'end', time: 40, touches: [], changed: moved },
  ]);
  assert.deepEqual(actions, []);
});

test('a new gesture after a pan can be a tap again', () => {
  const actions = run([
    { type: 'start', time: 0, touches: [pt(1, 100, 100)], changed: [pt(1, 100, 100)] },
    { type: 'move', time: 20, touches: [pt(1, 150, 100)], changed: [pt(1, 150, 100)] },
    { type: 'end', time: 40, touches: [], changed: [pt(1, 150, 100)] },
    { type: 'start', time: 1000, touches: [pt(2, 10, 10)], changed: [pt(2, 10, 10)] },
    { type: 'end', time: 1100, touches: [], changed: [pt(2, 10, 10)] },
  ]);
  assert.deepEqual(actions, [
    { kind: 'pan', dx: 50, dy: 0 },
    { kind: 'tap', x: 10, y: 10 },
  ]);
});
