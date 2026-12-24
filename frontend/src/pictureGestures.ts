/**
 * Zoom and pan of the browser picture on a touch screen, as pure functions: the layout of the
 * zoomed picture inside its container, and the gesture rules that turn touches into a pan, a
 * pinch or a tap. No DOM here, so it can be tested on its own; `BrowserView` applies the results.
 */

/** A width and height in CSS pixels (or, for the framebuffer, agent pixels). */
export type Size = { w: number; h: number };

/**
 * What the picture looks like: `zoom` 1 is the whole screen fitted into the container, and
 * `x`/`y` are the container's scroll offsets (only non-zero on an axis where the zoomed picture
 * is larger than the container).
 */
export type View = { zoom: number; x: number; y: number };

/** The ±buttons zoom by this factor. */
export const ZOOM_STEP = 1.5;
/** At most zoom, one agent pixel is this many CSS pixels. */
const MAX_CSS_PER_PIXEL = 2;

export const FIT_VIEW: View = { zoom: 1, x: 0, y: 0 };

/** The scale that fits the whole framebuffer into the container. */
export function fitScale(box: Size, fb: Size): number {
  return Math.min(box.w / fb.w, box.h / fb.h);
}

/** The highest zoom: one agent pixel is 2 CSS pixels (never below 1, so fit is always allowed). */
export function maxZoom(box: Size, fb: Size): number {
  return Math.max(1, MAX_CSS_PER_PIXEL / fitScale(box, fb));
}

/** Where the picture sits: its size, and its offset inside the scrolled area (centred where smaller). */
export function pictureLayout(zoom: number, box: Size, fb: Size) {
  const scale = zoom * fitScale(box, fb);
  const w = fb.w * scale;
  const h = fb.h * scale;
  return { w, h, left: Math.max(0, (box.w - w) / 2), top: Math.max(0, (box.h - h) / 2) };
}

/** The zoom kept in [1, max] and the offset kept inside the picture's edges. */
export function clampView(view: View, box: Size, fb: Size): View {
  const zoom = Math.min(Math.max(view.zoom, 1), maxZoom(box, fb));
  const { w, h } = pictureLayout(zoom, box, fb);
  return {
    zoom,
    x: Math.min(Math.max(view.x, 0), Math.max(0, w - box.w)),
    y: Math.min(Math.max(view.y, 0), Math.max(0, h - box.h)),
  };
}

/** Moves the picture by dx/dy (the finger's movement: the picture follows it). */
export function panBy(view: View, dx: number, dy: number, box: Size, fb: Size): View {
  return clampView({ ...view, x: view.x - dx, y: view.y - dy }, box, fb);
}

/** The point of the picture under (px, py) in the container, as fractions of its width and height. */
function pointAt(view: View, px: number, py: number, box: Size, fb: Size) {
  const { w, h, left, top } = pictureLayout(view.zoom, box, fb);
  return { fx: (view.x + px - left) / w, fy: (view.y + py - top) / h };
}

/** The view, at `zoom`, that puts the picture's point (fx, fy) at (px, py) in the container. */
function placeAt(zoom: number, fx: number, fy: number, px: number, py: number, box: Size, fb: Size): View {
  const clamped = clampView({ zoom, x: 0, y: 0 }, box, fb).zoom;
  const { w, h, left, top } = pictureLayout(clamped, box, fb);
  return clampView({ zoom: clamped, x: fx * w + left - px, y: fy * h + top - py }, box, fb);
}

/** Zooms by `ratio` keeping the picture's point under (px, py), container coordinates, where it is. */
export function zoomAbout(view: View, ratio: number, px: number, py: number, box: Size, fb: Size): View {
  const { fx, fy } = pointAt(view, px, py, box, fb);
  return placeAt(view.zoom * ratio, fx, fy, px, py, box, fb);
}

/** After the container changed size: same zoom, the point that was at the centre stays at the centre. */
export function resizeView(view: View, before: Size, after: Size, fb: Size): View {
  const { fx, fy } = pointAt(view, before.w / 2, before.h / 2, before, fb);
  return placeAt(view.zoom, fx, fy, after.w / 2, after.h / 2, after, fb);
}

// Gestures

/** A tap moves no further than this, in CSS pixels. */
export const TAP_SLOP = 10;
/** A tap lifts within this many milliseconds. */
export const TAP_MS = 500;

export type Point = { id: number; x: number; y: number };

/**
 * One touch event: `touches` are the fingers still down after it (the event's `touches`),
 * `changed` those it is about (its `changedTouches`). Positions are client coordinates.
 */
export type TouchInput = {
  type: 'start' | 'move' | 'end' | 'cancel';
  time: number;
  touches: Point[];
  changed: Point[];
};

export type GestureAction =
  | { kind: 'pan'; dx: number; dy: number }
  | { kind: 'zoom'; ratio: number; x: number; y: number }
  | { kind: 'tap'; x: number; y: number };

type GestureState = {
  /** Where each finger was at the last event. */
  last: Map<number, Point>;
  start?: Point;
  startTime: number;
  /** The most fingers down at once in this gesture. */
  most: number;
  /** Moved past the tap slop: never a tap. */
  moved: boolean;
};

/**
 * Reads touches into pan, zoom and tap actions. A tap is one finger that moves no more than
 * `TAP_SLOP` and lifts within `TAP_MS`, with no second finger ever down. One finger past the slop
 * pans; two pinch (zoom by the change in spacing about their midpoint, which also pans by the
 * midpoint's movement). Three or more do nothing.
 */
export function createGestures() {
  const state: GestureState = { last: new Map(), startTime: 0, most: 0, moved: false };

  const remember = (touches: Point[]) => {
    state.last = new Map(touches.map((t) => [t.id, t]));
  };

  return (input: TouchInput): GestureAction[] => {
    const actions: GestureAction[] = [];
    const { touches } = input;

    if (input.type === 'start') {
      if (state.last.size === 0 || !state.start) {
        state.start = input.changed[0] ?? touches[0];
        state.startTime = input.time;
        state.most = 0;
        state.moved = false;
      }
      state.most = Math.max(state.most, touches.length);
      remember(touches);
      return actions;
    }

    if (input.type === 'move') {
      const prev = touches.map((t) => state.last.get(t.id));
      if (touches.length === 1 && prev[0]) {
        const t = touches[0];
        if (!state.moved && state.most === 1 && state.start) {
          if (Math.hypot(t.x - state.start.x, t.y - state.start.y) > TAP_SLOP) {
            state.moved = true;
            // From where it landed, so the picture catches up with the finger.
            actions.push({ kind: 'pan', dx: t.x - state.start.x, dy: t.y - state.start.y });
          }
        } else {
          state.moved = true;
          actions.push({ kind: 'pan', dx: t.x - prev[0].x, dy: t.y - prev[0].y });
        }
      } else if (touches.length === 2 && prev[0] && prev[1]) {
        state.moved = true;
        const [a, b] = touches;
        const [pa, pb] = [prev[0], prev[1]];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const pmid = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
        const before = Math.hypot(pa.x - pb.x, pa.y - pb.y);
        const after = Math.hypot(a.x - b.x, a.y - b.y);
        if (mid.x !== pmid.x || mid.y !== pmid.y) actions.push({ kind: 'pan', dx: mid.x - pmid.x, dy: mid.y - pmid.y });
        if (before > 0 && after > 0 && after !== before) actions.push({ kind: 'zoom', ratio: after / before, x: mid.x, y: mid.y });
      }
      remember(touches);
      return actions;
    }

    // end or cancel
    if (touches.length === 0) {
      const lifted = input.changed[0];
      if (
        input.type === 'end' &&
        state.most === 1 &&
        !state.moved &&
        state.start &&
        lifted &&
        input.time - state.startTime <= TAP_MS &&
        Math.hypot(lifted.x - state.start.x, lifted.y - state.start.y) <= TAP_SLOP
      ) {
        actions.push({ kind: 'tap', x: lifted.x, y: lifted.y });
      }
      state.start = undefined;
    }
    remember(touches);
    return actions;
  };
}
