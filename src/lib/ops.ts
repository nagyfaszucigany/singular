import {
  cvConnectedComponents,
  cvFloodFill,
  cvGaussianBlurF32,
  cvGrabCut,
  cvKmeans,
  cvMorph,
  cvResizeF32,
  cvResizeRgb,
  cvRgbToLab8,
  cvRgbToLabF32,
  GC_BGD,
  GC_FGD,
  GC_PR_BGD,
  GC_PR_FGD,
  type F32,
  type Gray,
} from "./imaging";
import type { Entry } from "./store";

export type Point = [number, number];

export type StrokeParams = {
  mode: "erase" | "restore";
  diameter: number;
  opacity: number;
  hardness: number;
  points: Point[];
};

export type AssistOptions = {
  signal?: AbortSignal;
};

const MAX_PIXELS = 1 << 26;
const MAX_COORD = 1e9;
const MAX_STAMPS = 200000;
const BAND_ROWS = 64;
const MIN_SEED_SAMPLES = 8;
const FAR_DISTANCE = 1e9;
const CHAMFER_AXIAL = 0.96194;
const CHAMFER_DIAGONAL = 1.36039;

export class NoSubjectError extends Error {
  constructor() {
    super("No distinct subject found");
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "NoSubjectError";
  }
}

export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "InvalidInputError";
  }
}

export class OperationAbortedError extends Error {
  constructor() {
    super("Operation aborted");
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "OperationAbortedError";
  }
}

export class ImagingOperationError extends Error {
  readonly reason: unknown;

  constructor(operation: string, reason: unknown) {
    super(
      `Imaging operation failed: ${operation}${reason instanceof Error ? ` (${reason.message})` : ""}`,
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "ImagingOperationError";
    this.reason = reason;
  }
}

function contractViolation(operation: string, message: string): ImagingOperationError {
  return new ImagingOperationError(operation, new Error(message));
}

function clamp01(v: number): number {
  if (!(v > 0)) return 0;
  return v > 1 ? 1 : v;
}

function clampByte(v: number): number {
  if (!(v > 0)) return 0;
  return v > 255 ? 255 : v;
}

function toByte(v: number): number {
  return clampByte(Math.floor(v + 0.5));
}

function tick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal !== undefined && signal.aborted) throw new OperationAbortedError();
}

async function yieldPhase(signal: AbortSignal | undefined): Promise<void> {
  throwIfAborted(signal);
  await tick();
  throwIfAborted(signal);
}

async function cvCall<T>(
  operation: string,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    if (
      error instanceof OperationAbortedError ||
      error instanceof NoSubjectError ||
      error instanceof InvalidInputError
    ) {
      throw error;
    }
    throw new ImagingOperationError(operation, error);
  }
  throwIfAborted(signal);
  return result;
}

function expectLength(buffer: { readonly length: number }, expected: number, operation: string): void {
  if (buffer.length !== expected) {
    throw contractViolation(
      operation,
      `Unexpected buffer length ${buffer.length}, expected ${expected}`,
    );
  }
}

function expectMultiple(buffer: { readonly length: number }, unit: number, operation: string): void {
  if (buffer.length === 0 || buffer.length % unit !== 0) {
    throw contractViolation(
      operation,
      `Unexpected buffer length ${buffer.length}, expected a positive multiple of ${unit}`,
    );
  }
}

function requireDims(w: number, h: number): void {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new InvalidInputError("Dimensions must be positive integers");
  }
  if (w * h > MAX_PIXELS) {
    throw new InvalidInputError("Image is too large to process");
  }
}

function readDims(entry: Entry): { W: number; H: number } {
  const W = entry.meta.width;
  const H = entry.meta.height;
  requireDims(W, H);
  const n = W * H;
  if (entry.rgb.length !== n * 3) {
    throw new InvalidInputError("RGB buffer length does not match image dimensions");
  }
  if (entry.mask.length !== n) {
    throw new InvalidInputError("Mask length does not match image dimensions");
  }
  if (entry.origAlpha.length !== n) {
    throw new InvalidInputError("Original alpha length does not match image dimensions");
  }
  return { W, H };
}

function isCoord(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
}

function sanitizePoints(points: Point[]): Point[] {
  if (!Array.isArray(points)) throw new InvalidInputError("Stroke points must be an array");
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (!p || !isCoord(p[0]) || !isCoord(p[1])) {
      throw new InvalidInputError("Stroke coordinates must be finite numbers");
    }
  }
  return points;
}

type Segments = {
  ax: Float64Array;
  ay: Float64Array;
  bx: Float64Array;
  by: Float64Array;
  count: number;
};

function buildSegments(points: Point[]): Segments {
  const capacity = Math.max(1, points.length - 1);
  const ax = new Float64Array(capacity);
  const ay = new Float64Array(capacity);
  const bx = new Float64Array(capacity);
  const by = new Float64Array(capacity);
  let prev = points[0];
  if (!prev) return { ax, ay, bx, by, count: 0 };
  let count = 0;
  for (let i = 1; i < points.length; i += 1) {
    const cur = points[i];
    if (!cur) continue;
    if (cur[0] === prev[0] && cur[1] === prev[1]) continue;
    ax[count] = prev[0];
    ay[count] = prev[1];
    bx[count] = cur[0];
    by[count] = cur[1];
    count += 1;
    prev = cur;
  }
  if (count === 0) {
    ax[0] = prev[0];
    ay[0] = prev[1];
    bx[0] = prev[0];
    by[0] = prev[1];
    count = 1;
  }
  return { ax, ay, bx, by, count };
}

function distSqToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  vx: number,
  vy: number,
  len2: number,
): number {
  let t = len2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = px - (ax + vx * t);
  const dy = py - (ay + vy * t);
  return dx * dx + dy * dy;
}

function selectKth(values: Float64Array, k: number): number {
  let lo = 0;
  let hi = values.length - 1;
  while (lo < hi) {
    const pivot = values[(lo + hi) >> 1] ?? 0;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while ((values[i] ?? 0) < pivot) i += 1;
      while ((values[j] ?? 0) > pivot) j -= 1;
      if (i <= j) {
        const tmp = values[i] ?? 0;
        values[i] = values[j] ?? 0;
        values[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return values[k] ?? 0;
  }
  return values[k] ?? 0;
}

function percentile(values: ArrayLike<number>, p: number): number {
  const q = clamp01(p);
  const buffer = new Float64Array(values.length);
  let n = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i] ?? Number.NaN;
    if (Number.isFinite(v)) {
      buffer[n] = v;
      n += 1;
    }
  }
  if (n === 0) return 0;
  const k = Math.min(n - 1, Math.floor(q * (n - 1)));
  return selectKth(buffer.subarray(0, n), k);
}

function binarize(source: ArrayLike<number>, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (source[i] ?? 0) !== 0 ? 255 : 0;
  return out;
}

type SeedStats = {
  hardFg: number;
  hardBg: number;
  fgLike: number;
  bgLike: number;
};

function seedStats(seeds: Uint8Array): SeedStats {
  const stats: SeedStats = { hardFg: 0, hardBg: 0, fgLike: 0, bgLike: 0 };
  for (let i = 0; i < seeds.length; i += 1) {
    const v = seeds[i];
    if (v === GC_FGD) {
      stats.hardFg += 1;
      stats.fgLike += 1;
    } else if (v === GC_PR_FGD) {
      stats.fgLike += 1;
    } else if (v === GC_BGD) {
      stats.hardBg += 1;
      stats.bgLike += 1;
    } else {
      stats.bgLike += 1;
    }
  }
  return stats;
}

function seedsUsable(stats: SeedStats): boolean {
  return (
    stats.hardFg > 0 &&
    stats.hardBg > 0 &&
    stats.fgLike >= MIN_SEED_SAMPLES &&
    stats.bgLike >= MIN_SEED_SAMPLES
  );
}

function distanceToMask(mask: Uint8Array, w: number, h: number): Float32Array {
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i += 1) d[i] = (mask[i] ?? 0) !== 0 ? 0 : FAR_DISTANCE;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      let v = d[i] ?? FAR_DISTANCE;
      if (v === 0) continue;
      if (x > 0) v = Math.min(v, (d[i - 1] ?? FAR_DISTANCE) + CHAMFER_AXIAL);
      if (y > 0) {
        v = Math.min(v, (d[i - w] ?? FAR_DISTANCE) + CHAMFER_AXIAL);
        if (x > 0) v = Math.min(v, (d[i - w - 1] ?? FAR_DISTANCE) + CHAMFER_DIAGONAL);
        if (x < w - 1) v = Math.min(v, (d[i - w + 1] ?? FAR_DISTANCE) + CHAMFER_DIAGONAL);
      }
      d[i] = v;
    }
  }
  for (let y = h - 1; y >= 0; y -= 1) {
    for (let x = w - 1; x >= 0; x -= 1) {
      const i = y * w + x;
      let v = d[i] ?? FAR_DISTANCE;
      if (v === 0) continue;
      if (x < w - 1) v = Math.min(v, (d[i + 1] ?? FAR_DISTANCE) + CHAMFER_AXIAL);
      if (y < h - 1) {
        v = Math.min(v, (d[i + w] ?? FAR_DISTANCE) + CHAMFER_AXIAL);
        if (x < w - 1) v = Math.min(v, (d[i + w + 1] ?? FAR_DISTANCE) + CHAMFER_DIAGONAL);
        if (x > 0) v = Math.min(v, (d[i + w - 1] ?? FAR_DISTANCE) + CHAMFER_DIAGONAL);
      }
      d[i] = v;
    }
  }
  return d;
}

function boxFilter(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let sum = 0;
    const init = Math.min(r, w - 1);
    for (let x = 0; x <= init; x += 1) sum += src[row + x] ?? 0;
    for (let x = 0; x < w; x += 1) {
      const lo = Math.max(0, x - r);
      const hi = Math.min(w - 1, x + r);
      tmp[row + x] = sum / (hi - lo + 1);
      const add = x + r + 1;
      if (add < w) sum += src[row + add] ?? 0;
      const sub = x - r;
      if (sub >= 0) sum -= src[row + sub] ?? 0;
    }
  }
  for (let x = 0; x < w; x += 1) {
    let sum = 0;
    const init = Math.min(r, h - 1);
    for (let y = 0; y <= init; y += 1) sum += tmp[y * w + x] ?? 0;
    for (let y = 0; y < h; y += 1) {
      const lo = Math.max(0, y - r);
      const hi = Math.min(h - 1, y + r);
      out[y * w + x] = sum / (hi - lo + 1);
      const add = y + r + 1;
      if (add < h) sum += tmp[add * w + x] ?? 0;
      const sub = y - r;
      if (sub >= 0) sum -= tmp[sub * w + x] ?? 0;
    }
  }
  return out;
}

function guidedFilter(
  guide: Float32Array,
  input: Float32Array,
  w: number,
  h: number,
  radius: number,
  eps: number,
): Float32Array {
  const n = w * h;
  const ii = new Float32Array(n);
  const ip = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const g = guide[i] ?? 0;
    const p = input[i] ?? 0;
    ii[i] = g * g;
    ip[i] = g * p;
  }
  const meanI = boxFilter(guide, w, h, radius);
  const meanP = boxFilter(input, w, h, radius);
  const corrI = boxFilter(ii, w, h, radius);
  const corrIP = boxFilter(ip, w, h, radius);
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const mi = meanI[i] ?? 0;
    const mp = meanP[i] ?? 0;
    const variance = (corrI[i] ?? 0) - mi * mi;
    const covariance = (corrIP[i] ?? 0) - mi * mp;
    const ai = covariance / (Math.max(0, variance) + eps);
    a[i] = ai;
    b[i] = mp - ai * mi;
  }
  const meanA = boxFilter(a, w, h, radius);
  const meanB = boxFilter(b, w, h, radius);
  const q = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    q[i] = clamp01((meanA[i] ?? 0) * (guide[i] ?? 0) + (meanB[i] ?? 0));
  }
  return q;
}

function grabCutIterations(pixels: number): number {
  if (pixels <= 262144) return 8;
  if (pixels <= 600000) return 6;
  return 5;
}

type Components = { labels: ArrayLike<number>; count: number };

async function components(
  operation: string,
  signal: AbortSignal | undefined,
  binary: Uint8Array,
  w: number,
  h: number,
): Promise<Components> {
  const result = await cvCall(operation, signal, () => cvConnectedComponents(binary, w, h));
  const n = w * h;
  if (!result || !Number.isInteger(result.count) || result.count < 1) {
    throw contractViolation(operation, "Invalid component count");
  }
  expectLength(result.labels, n, operation);
  for (let i = 0; i < n; i += 1) {
    const l = result.labels[i] ?? -1;
    if (!Number.isInteger(l) || l < 0 || l >= result.count) {
      throw contractViolation(operation, "Component label out of range");
    }
  }
  return { labels: result.labels, count: result.count };
}

export function brushValue(d: number, r: number, h: number): number {
  if (!Number.isFinite(d) || !Number.isFinite(r) || !Number.isFinite(h)) return 0;
  if (r <= 0) return 0;
  const hardness = clamp01(h);
  const inner = Math.max(0, Math.min(hardness * r, r - 0.5));
  const outer = r + 0.5;
  const s = clamp01((Math.max(0, d) - inner) / (outer - inner));
  return 1 - s * s * (3 - 2 * s);
}

export function stampPositions(points: Point[], diameter: number): Point[] {
  if (!Number.isFinite(diameter) || diameter <= 0) {
    throw new InvalidInputError("Brush diameter must be a positive finite number");
  }
  const pts = sanitizePoints(points);
  const first = pts[0];
  if (!first) return [];
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const p = pts[i - 1];
    const q = pts[i];
    if (p && q) total += Math.hypot(q[0] - p[0], q[1] - p[1]);
  }
  const step = Math.max(0.25, 0.1 * diameter, total / MAX_STAMPS);
  const out: Point[] = [[first[0], first[1]]];
  let prev: Point = first;
  for (let i = 1; i < pts.length; i += 1) {
    const cur = pts[i];
    if (!cur) continue;
    const x0 = prev[0];
    const y0 = prev[1];
    const x1 = cur[0];
    const y1 = cur[1];
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len === 0) continue;
    const k = Math.max(1, Math.ceil(len / step));
    for (let j = 1; j <= k; j += 1) {
      const t = j / k;
      out.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
    }
    prev = cur;
  }
  return out;
}

export function rasterizeStroke(w: number, h: number, points: Point[], thickness: number): Gray {
  requireDims(w, h);
  if (!Number.isFinite(thickness) || thickness <= 0) {
    throw new InvalidInputError("Stroke thickness must be a positive finite number");
  }
  const pts = sanitizePoints(points);
  const out = new Uint8Array(w * h);
  if (pts.length === 0) return out;
  const radius = Math.max(0.5, thickness / 2);
  const r2 = radius * radius;
  const seg = buildSegments(pts);
  for (let s = 0; s < seg.count; s += 1) {
    const ax = seg.ax[s] ?? 0;
    const ay = seg.ay[s] ?? 0;
    const bx = seg.bx[s] ?? 0;
    const by = seg.by[s] ?? 0;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - radius));
    const x1 = Math.min(w, Math.ceil(Math.max(ax, bx) + radius) + 1);
    const y0 = Math.max(0, Math.floor(Math.min(ay, by) - radius));
    const y1 = Math.min(h, Math.ceil(Math.max(ay, by) + radius) + 1);
    if (x1 <= x0 || y1 <= y0) continue;
    const vx = bx - ax;
    const vy = by - ay;
    const len2 = vx * vx + vy * vy;
    for (let y = y0; y < y1; y += 1) {
      const py = y + 0.5;
      const row = y * w;
      for (let x = x0; x < x1; x += 1) {
        if (out[row + x] === 255) continue;
        if (distSqToSegment(x + 0.5, py, ax, ay, vx, vy, len2) <= r2) out[row + x] = 255;
      }
    }
  }
  return out;
}

export function computeStrokeMask(entry: Entry, params: StrokeParams): Gray {
  const { W, H } = readDims(entry);
  if (params.mode !== "erase" && params.mode !== "restore") {
    throw new InvalidInputError("Unknown stroke mode");
  }
  if (!Number.isFinite(params.diameter) || params.diameter <= 0) {
    throw new InvalidInputError("Brush diameter must be a positive finite number");
  }
  if (!Number.isFinite(params.hardness) || !Number.isFinite(params.opacity)) {
    throw new InvalidInputError("Brush hardness and opacity must be finite numbers");
  }
  const points = sanitizePoints(params.points);
  const mask = entry.mask.slice();
  if (points.length === 0) return mask;
  const r = params.diameter / 2;
  const hardness = clamp01(params.hardness / 100);
  const strength = clamp01(params.opacity / 100);
  if (strength <= 0) return mask;
  const reach = r + 0.5;
  const reach2 = reach * reach;
  const seg = buildSegments(points);
  const count = seg.count;
  const sx0 = new Int32Array(count);
  const sx1 = new Int32Array(count);
  const sy0 = new Int32Array(count);
  const sy1 = new Int32Array(count);
  let minX = W;
  let minY = H;
  let maxX = 0;
  let maxY = 0;
  let any = false;
  for (let s = 0; s < count; s += 1) {
    const ax = seg.ax[s] ?? 0;
    const ay = seg.ay[s] ?? 0;
    const bx = seg.bx[s] ?? 0;
    const by = seg.by[s] ?? 0;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - reach));
    const x1 = Math.min(W, Math.ceil(Math.max(ax, bx) + reach) + 1);
    const y0 = Math.max(0, Math.floor(Math.min(ay, by) - reach));
    const y1 = Math.min(H, Math.ceil(Math.max(ay, by) + reach) + 1);
    if (x1 <= x0 || y1 <= y0) continue;
    sx0[s] = x0;
    sx1[s] = x1;
    sy0[s] = y0;
    sy1[s] = y1;
    any = true;
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x1 > maxX) maxX = x1;
    if (y1 > maxY) maxY = y1;
  }
  if (!any) return mask;
  const bw = maxX - minX;
  const bandCount = Math.ceil((maxY - minY) / BAND_ROWS);
  const buckets: number[][] = [];
  for (let b = 0; b < bandCount; b += 1) buckets.push([]);
  for (let s = 0; s < count; s += 1) {
    const x0 = sx0[s] ?? 0;
    const x1 = sx1[s] ?? 0;
    if (x1 <= x0) continue;
    const b0 = Math.floor(((sy0[s] ?? 0) - minY) / BAND_ROWS);
    const b1 = Math.floor(((sy1[s] ?? 0) - 1 - minY) / BAND_ROWS);
    for (let b = b0; b <= b1; b += 1) {
      const bucket = buckets[b];
      if (bucket) bucket.push(s);
    }
  }
  const dist2 = new Float32Array(bw * BAND_ROWS);
  const a0 = entry.origAlpha;
  for (let b = 0; b < bandCount; b += 1) {
    const list = buckets[b];
    if (!list || list.length === 0) continue;
    const by0 = minY + b * BAND_ROWS;
    const by1 = Math.min(maxY, by0 + BAND_ROWS);
    dist2.fill(Infinity, 0, (by1 - by0) * bw);
    for (const s of list) {
      const ax = seg.ax[s] ?? 0;
      const ay = seg.ay[s] ?? 0;
      const vx = (seg.bx[s] ?? 0) - ax;
      const vy = (seg.by[s] ?? 0) - ay;
      const len2 = vx * vx + vy * vy;
      const ys = Math.max(by0, sy0[s] ?? 0);
      const ye = Math.min(by1, sy1[s] ?? 0);
      if (ye <= ys) continue;
      let xs = sx0[s] ?? 0;
      let xe = sx1[s] ?? 0;
      if (vy !== 0) {
        const ta = (ys - reach - ay) / vy;
        const tb = (ye + reach - ay) / vy;
        const tlo = clamp01(Math.min(ta, tb));
        const thi = clamp01(Math.max(ta, tb));
        const xa = ax + vx * tlo;
        const xb = ax + vx * thi;
        xs = Math.max(xs, Math.floor(Math.min(xa, xb) - reach));
        xe = Math.min(xe, Math.ceil(Math.max(xa, xb) + reach) + 1);
      }
      if (xe <= xs) continue;
      for (let y = ys; y < ye; y += 1) {
        const py = y + 0.5;
        const row = (y - by0) * bw - minX;
        for (let x = xs; x < xe; x += 1) {
          const d = distSqToSegment(x + 0.5, py, ax, ay, vx, vy, len2);
          const idx = row + x;
          if (d < (dist2[idx] ?? Infinity)) dist2[idx] = d;
        }
      }
    }
    for (let y = by0; y < by1; y += 1) {
      const row = (y - by0) * bw - minX;
      for (let x = minX; x < maxX; x += 1) {
        const d2 = dist2[row + x] ?? Infinity;
        if (!(d2 <= reach2)) continue;
        const s = brushValue(Math.sqrt(d2), r, hardness) * strength;
        if (s <= 0) continue;
        const idx = y * W + x;
        const a = mask[idx] ?? 0;
        let v = a;
        if (params.mode === "erase") {
          v = a * (1 - s);
        } else {
          const original = a0[idx] ?? 0;
          if (original > a) v = a + (original - a) * s;
        }
        mask[idx] = toByte(v);
      }
    }
  }
  return mask;
}

export function applySelection(entry: Entry, selection: F32, action: "erase" | "restore"): Gray {
  const { W, H } = readDims(entry);
  if (action !== "erase" && action !== "restore") {
    throw new InvalidInputError("Unknown selection action");
  }
  if (selection.length !== W * H) {
    throw new InvalidInputError("Selection length does not match mask length");
  }
  const out = entry.mask.slice();
  const a0 = entry.origAlpha;
  for (let i = 0; i < out.length; i += 1) {
    const s = clamp01(selection[i] ?? 0);
    if (s <= 0) continue;
    const a = out[i] ?? 0;
    let v = a;
    if (action === "erase") {
      v = a * (1 - s);
    } else {
      const original = a0[i] ?? 0;
      if (original > a) v = a + (original - a) * s;
    }
    out[i] = toByte(v);
  }
  return out;
}

export async function assistTapSelection(
  entry: Entry,
  x: number,
  y: number,
  tolerance: number,
  options?: AssistOptions,
): Promise<F32> {
  const signal = options?.signal;
  const { W, H } = readDims(entry);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new InvalidInputError("Tap coordinates must be finite numbers");
  }
  if (!Number.isFinite(tolerance)) {
    throw new InvalidInputError("Tap tolerance must be a finite number");
  }
  if (x < 0 || y < 0 || x >= W || y >= H) return new Float32Array(W * H);
  const rgb = entry.rgb.slice();
  const alpha = entry.origAlpha.slice();
  const scale = Math.min(1, 1024 / Math.max(W, H));
  const sw = Math.max(1, Math.round(W * scale));
  const sh = Math.max(1, Math.round(H * scale));
  const resized = sw !== W || sh !== H;
  const small = resized
    ? await cvCall("resize", signal, () => cvResizeRgb(rgb, W, H, sw, sh, true))
    : rgb;
  expectLength(small, sw * sh * 3, "resize");
  const lab = await cvCall("lab conversion", signal, () => cvRgbToLab8(small, sw, sh));
  expectMultiple(lab, sw * sh, "lab conversion");
  const tol = Math.min(100, Math.max(0, tolerance)) * 0.58;
  const sx = Math.min(sw - 1, Math.max(0, Math.floor(((Math.floor(x) + 0.5) * sw) / W)));
  const sy = Math.min(sh - 1, Math.max(0, Math.floor(((Math.floor(y) + 0.5) * sh) / H)));
  const filled = await cvCall("flood fill", signal, () => cvFloodFill(lab, sw, sh, sx, sy, tol));
  expectLength(filled, sw * sh, "flood fill");
  const closed = await cvCall("morphology", signal, () => cvMorph(filled, sw, sh, 3, true));
  expectLength(closed, sw * sh, "morphology");
  const floats = new Float32Array(sw * sh);
  for (let i = 0; i < floats.length; i += 1) floats[i] = (closed[i] ?? 0) / 255;
  const sigmaFull = Math.max(0.7, 0.0012 * Math.max(W, H));
  const sigma = Math.max(0.5, sigmaFull * scale);
  const blurred = await cvCall("blur", signal, () => cvGaussianBlurF32(floats, sw, sh, sigma));
  expectLength(blurred, sw * sh, "blur");
  const full = resized
    ? await cvCall("resize selection", signal, () => cvResizeF32(blurred, sw, sh, W, H))
    : blurred;
  expectLength(full, W * H, "resize selection");
  for (let i = 0; i < full.length; i += 1) {
    full[i] = (alpha[i] ?? 0) === 0 ? 0 : clamp01(full[i] ?? 0);
  }
  return full;
}

export async function assistBrushSelection(
  entry: Entry,
  points: Point[],
  diameter: number,
  options?: AssistOptions,
): Promise<F32> {
  const signal = options?.signal;
  const { W, H } = readDims(entry);
  if (!Number.isFinite(diameter) || diameter <= 0) {
    throw new InvalidInputError("Brush diameter must be a positive finite number");
  }
  const pts = sanitizePoints(points);
  if (pts.length === 0) return new Float32Array(W * H);
  const alpha = entry.origAlpha.slice();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of pts) {
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const margin = Math.max(2 * diameter, 0.15 * Math.min(W, H));
  const x0 = Math.max(0, Math.floor(minX - margin));
  const y0 = Math.max(0, Math.floor(minY - margin));
  const x1 = Math.min(W, Math.ceil(maxX + margin) + 1);
  const y1 = Math.min(H, Math.ceil(maxY + margin) + 1);
  if (x1 <= x0 || y1 <= y0) return new Float32Array(W * H);
  const ww = x1 - x0;
  const wh = y1 - y0;
  const crop = new Uint8Array(ww * wh * 3);
  for (let y = 0; y < wh; y += 1) {
    const src = ((y + y0) * W + x0) * 3;
    crop.set(entry.rgb.subarray(src, src + ww * 3), y * ww * 3);
  }
  const scale = Math.min(1, 640 / Math.max(ww, wh));
  const cw = Math.max(1, Math.round(ww * scale));
  const ch = Math.max(1, Math.round(wh * scale));
  const rx = cw / ww;
  const ry = ch / wh;
  const rs = (rx + ry) / 2;
  const resized = cw !== ww || ch !== wh;
  const small = resized
    ? await cvCall("resize", signal, () => cvResizeRgb(crop, ww, wh, cw, ch, true))
    : crop;
  expectLength(small, cw * ch * 3, "resize");
  const scaledPoints: Point[] = pts.map(([px, py]): Point => [(px - x0) * rx, (py - y0) * ry]);
  const thickness = Math.max(1, diameter * rs);
  const stroke = rasterizeStroke(cw, ch, scaledPoints, thickness);
  let strokeCount = 0;
  for (let i = 0; i < stroke.length; i += 1) if (stroke[i]) strokeCount += 1;
  if (strokeCount === 0) return new Float32Array(W * H);
  const dist = distanceToMask(stroke, cw, ch);
  const dilateRadius = 0.75 * diameter * rs + 2;
  const band = Math.round(0.25 * Math.max(cw, ch));
  const edgeL = x0 > 0;
  const edgeR = x1 < W;
  const edgeT = y0 > 0;
  const edgeB = y1 < H;
  const edgeWidth = Math.max(1, Math.min(2, Math.floor(Math.min(cw, ch) / 6)));
  const gcMask = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      const i = y * cw + x;
      const d = dist[i] ?? FAR_DISTANCE;
      let v: number = GC_PR_BGD;
      if (d <= dilateRadius) v = GC_PR_FGD;
      else if (d > dilateRadius + band) v = GC_BGD;
      if (
        (edgeL && x < edgeWidth) ||
        (edgeR && x >= cw - edgeWidth) ||
        (edgeT && y < edgeWidth) ||
        (edgeB && y >= ch - edgeWidth)
      ) {
        v = GC_BGD;
      }
      if (stroke[i]) v = GC_FGD;
      gcMask[i] = v;
    }
  }
  let stats = seedStats(gcMask);
  if (stats.hardBg === 0) {
    let maxDist = 0;
    for (let i = 0; i < dist.length; i += 1) {
      const d = dist[i] ?? 0;
      if (d < FAR_DISTANCE && d > maxDist) maxDist = d;
    }
    const cut = Math.max(0.85 * maxDist, thickness / 2 + 1);
    for (let i = 0; i < gcMask.length; i += 1) {
      if (!stroke[i] && (dist[i] ?? 0) >= cut) gcMask[i] = GC_BGD;
    }
    stats = seedStats(gcMask);
  }
  let fg: Uint8Array;
  if (seedsUsable(stats)) {
    const result = await cvCall("grabcut", signal, () =>
      cvGrabCut(small, cw, ch, gcMask, grabCutIterations(cw * ch)),
    );
    expectLength(result, cw * ch, "grabcut");
    fg = binarize(result, cw * ch);
    let any = false;
    for (let i = 0; i < fg.length; i += 1) {
      if (fg[i]) {
        any = true;
        break;
      }
    }
    if (!any) throw new NoSubjectError();
  } else {
    fg = stroke.slice();
  }
  const closed = await cvCall("morphology", signal, () => cvMorph(fg, cw, ch, 3, true));
  expectLength(closed, cw * ch, "morphology");
  const comps = await components("components", signal, binarize(closed, cw * ch), cw, ch);
  const keep = new Uint8Array(comps.count);
  for (let i = 0; i < cw * ch; i += 1) {
    if ((closed[i] ?? 0) !== 0 && (dist[i] ?? FAR_DISTANCE) <= dilateRadius) {
      keep[comps.labels[i] ?? 0] = 1;
    }
  }
  const floats = new Float32Array(cw * ch);
  for (let i = 0; i < floats.length; i += 1) {
    const kept = (closed[i] ?? 0) !== 0 && (keep[comps.labels[i] ?? 0] ?? 0) !== 0;
    floats[i] = kept || (stroke[i] ?? 0) !== 0 ? 1 : 0;
  }
  const sigmaCrop = Math.max(0.7, 0.0012 * Math.max(ww, wh));
  const sigma = resized ? Math.max(0.5, sigmaCrop * rs) : sigmaCrop;
  const blurredLow = await cvCall("blur", signal, () => cvGaussianBlurF32(floats, cw, ch, sigma));
  expectLength(blurredLow, cw * ch, "blur");
  const blurred = resized
    ? await cvCall("resize selection", signal, () => cvResizeF32(blurredLow, cw, ch, ww, wh))
    : blurredLow;
  expectLength(blurred, ww * wh, "resize selection");
  const fullStroke = rasterizeStroke(
    ww,
    wh,
    pts.map(([px, py]): Point => [px - x0, py - y0]),
    Math.max(1, diameter),
  );
  const full = new Float32Array(W * H);
  for (let y = 0; y < wh; y += 1) {
    for (let x = 0; x < ww; x += 1) {
      const local = y * ww + x;
      const target = (y + y0) * W + (x + x0);
      let v = clamp01(blurred[local] ?? 0);
      if (fullStroke[local]) v = 1;
      if ((alpha[target] ?? 0) === 0) v = 0;
      full[target] = v;
    }
  }
  return full;
}

export async function computeRemoveBackgroundMask(
  entry: Entry,
  options?: AssistOptions,
): Promise<Gray> {
  const signal = options?.signal;
  const { W, H } = readDims(entry);
  const rgb = entry.rgb.slice();
  const baseMask = entry.mask.slice();
  const baseAlpha = entry.origAlpha.slice();
  const scale = Math.min(1, 768 / Math.max(W, H));
  const w = Math.max(1, Math.round(W * scale));
  const h = Math.max(1, Math.round(H * scale));
  if (Math.min(w, h) < 8) throw new InvalidInputError("Image is too small for background removal");
  const total = w * h;
  const resized = w !== W || h !== H;
  const small = resized
    ? await cvCall("resize", signal, () => cvResizeRgb(rgb, W, H, w, h, true))
    : rgb;
  expectLength(small, total * 3, "resize");
  const lab = await cvCall("lab conversion", signal, () => cvRgbToLabF32(small, w, h));
  expectLength(lab, total * 3, "lab conversion");

  const visible = new Uint8Array(total);
  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(H - 1, Math.floor(((y + 0.5) * H) / h));
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(W - 1, Math.floor(((x + 0.5) * W) / w));
      visible[y * w + x] = (baseAlpha[sy * W + sx] ?? 0) > 0 ? 1 : 0;
    }
  }

  const minSide = Math.min(w, h);
  const b = Math.max(2, Math.min(Math.round(0.04 * minSide), Math.floor(minSide / 4)));
  const ringCount = total - (w - 2 * b) * (h - 2 * b);
  const ringAll = new Int32Array(ringCount);
  let rc = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x < b || y < b || x >= w - b || y >= h - b) {
        ringAll[rc] = y * w + x;
        rc += 1;
      }
    }
  }
  let visibleRing = 0;
  for (let k = 0; k < ringCount; k += 1) {
    if (visible[ringAll[k] ?? 0]) visibleRing += 1;
  }
  const useVisible = visibleRing >= 16;
  const sampleIdx = new Int32Array(ringCount);
  let sampleCount = 0;
  for (let k = 0; k < ringCount; k += 1) {
    const i = ringAll[k] ?? 0;
    if (useVisible && !visible[i]) continue;
    const li = i * 3;
    if (
      !Number.isFinite(lab[li] ?? Number.NaN) ||
      !Number.isFinite(lab[li + 1] ?? Number.NaN) ||
      !Number.isFinite(lab[li + 2] ?? Number.NaN)
    ) {
      continue;
    }
    sampleIdx[sampleCount] = i;
    sampleCount += 1;
  }
  if (sampleCount < 3) throw new NoSubjectError();
  const clusters = 3;
  const samples = new Float32Array(sampleCount * 3);
  for (let k = 0; k < sampleCount; k += 1) {
    const i = (sampleIdx[k] ?? 0) * 3;
    samples[k * 3] = lab[i] ?? 0;
    samples[k * 3 + 1] = lab[i + 1] ?? 0;
    samples[k * 3 + 2] = lab[i + 2] ?? 0;
  }
  const km = await cvCall("kmeans", signal, () => cvKmeans(samples, sampleCount, clusters));
  expectLength(km.labels, sampleCount, "kmeans");
  if (km.centers.length < clusters * 3) {
    throw contractViolation("kmeans", "Center buffer is too small");
  }
  const counts = new Int32Array(clusters);
  for (let k = 0; k < sampleCount; k += 1) {
    const l = km.labels[k] ?? -1;
    if (!Number.isInteger(l) || l < 0 || l >= clusters) {
      throw contractViolation("kmeans", "Cluster label out of range");
    }
    counts[l] = (counts[l] ?? 0) + 1;
  }
  let largest = 0;
  for (let k = 1; k < clusters; k += 1) {
    if ((counts[k] ?? 0) > (counts[largest] ?? 0)) largest = k;
  }
  const kept: number[] = [];
  for (let k = 0; k < clusters; k += 1) {
    if ((counts[k] ?? 0) > 0 && ((counts[k] ?? 0) >= 0.1 * sampleCount || k === largest)) {
      kept.push(k);
    }
  }
  const keptCenters = new Float64Array(kept.length * 3);
  for (let j = 0; j < kept.length; j += 1) {
    const k = kept[j] ?? 0;
    for (let c = 0; c < 3; c += 1) {
      const v = km.centers[k * 3 + c] ?? Number.NaN;
      if (!Number.isFinite(v)) {
        throw contractViolation("kmeans", "Non-finite cluster center");
      }
      keptCenters[j * 3 + c] = v;
    }
  }
  if (kept.length === 0) throw contractViolation("kmeans", "No populated cluster");
  await yieldPhase(signal);

  const dist = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    if (!visible[i]) continue;
    const li = i * 3;
    const l0 = lab[li] ?? Number.NaN;
    const l1 = lab[li + 1] ?? Number.NaN;
    const l2 = lab[li + 2] ?? Number.NaN;
    if (!Number.isFinite(l0) || !Number.isFinite(l1) || !Number.isFinite(l2)) continue;
    let best = Infinity;
    for (let j = 0; j < kept.length; j += 1) {
      const dx = l0 - (keptCenters[j * 3] ?? 0);
      const dy = l1 - (keptCenters[j * 3 + 1] ?? 0);
      const dz = l2 - (keptCenters[j * 3 + 2] ?? 0);
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < best) best = d;
    }
    dist[i] = Number.isFinite(best) ? best : 0;
  }
  const borderDist = new Float64Array(sampleCount);
  for (let k = 0; k < sampleCount; k += 1) borderDist[k] = dist[sampleIdx[k] ?? 0] ?? 0;
  const thr = Math.min(60, Math.max(8, 1.2 * percentile(borderDist, 0.95)));

  const minSubject = Math.max(16, Math.round(0.002 * total));
  const subjectBin = new Uint8Array(total);
  let subjectPixels = 0;
  for (let i = 0; i < total; i += 1) {
    if ((dist[i] ?? 0) >= thr) {
      subjectBin[i] = 255;
      subjectPixels += 1;
    }
  }
  if (subjectPixels < minSubject) throw new NoSubjectError();
  const subjectComps = await components("components", signal, subjectBin, w, h);
  const subjectAreas = new Int32Array(subjectComps.count);
  for (let i = 0; i < total; i += 1) {
    if (subjectBin[i]) {
      const l = subjectComps.labels[i] ?? 0;
      subjectAreas[l] = (subjectAreas[l] ?? 0) + 1;
    }
  }
  let maxSubjectArea = 0;
  for (let k = 0; k < subjectComps.count; k += 1) {
    if ((subjectAreas[k] ?? 0) > maxSubjectArea) maxSubjectArea = subjectAreas[k] ?? 0;
  }
  if (maxSubjectArea < minSubject) throw new NoSubjectError();
  const keepSubject = new Uint8Array(subjectComps.count);
  const subjectAreaLimit = Math.max(minSubject, 0.25 * maxSubjectArea);
  for (let k = 0; k < subjectComps.count; k += 1) {
    if ((subjectAreas[k] ?? 0) >= subjectAreaLimit) keepSubject[k] = 1;
  }

  const seeds = new Uint8Array(total);
  seeds.fill(GC_PR_BGD);
  for (let i = 0; i < total; i += 1) if ((dist[i] ?? 0) >= thr) seeds[i] = GC_PR_FGD;
  const lowBin = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    lowBin[i] = visible[i] && (dist[i] ?? 0) < 0.5 * thr ? 255 : 0;
  }
  const lowComps = await components("components", signal, lowBin, w, h);
  const touches = new Uint8Array(lowComps.count);
  for (let k = 0; k < ringCount; k += 1) {
    const i = ringAll[k] ?? 0;
    if (lowBin[i]) touches[lowComps.labels[i] ?? 0] = 1;
  }
  for (let i = 0; i < total; i += 1) {
    if (lowBin[i] && touches[lowComps.labels[i] ?? 0]) seeds[i] = GC_BGD;
  }
  for (let k = 0; k < ringCount; k += 1) {
    const i = ringAll[k] ?? 0;
    if ((dist[i] ?? 0) < thr) seeds[i] = GC_BGD;
  }
  for (let i = 0; i < total; i += 1) if (!visible[i]) seeds[i] = GC_BGD;

  const strong = 1.5 * thr;
  let fgSeeds = 0;
  for (let i = 0; i < total; i += 1) {
    if (seeds[i] === GC_BGD) continue;
    if (!keepSubject[subjectComps.labels[i] ?? 0]) continue;
    if (!subjectBin[i]) continue;
    if ((dist[i] ?? 0) >= strong) {
      seeds[i] = GC_FGD;
      fgSeeds += 1;
    }
  }
  if (fgSeeds < MIN_SEED_SAMPLES) {
    let candidates = 0;
    for (let i = 0; i < total; i += 1) {
      if (seeds[i] !== GC_BGD && subjectBin[i] && keepSubject[subjectComps.labels[i] ?? 0]) {
        candidates += 1;
      }
    }
    if (candidates === 0) throw new NoSubjectError();
    const values = new Float64Array(candidates);
    let vi = 0;
    for (let i = 0; i < total; i += 1) {
      if (seeds[i] !== GC_BGD && subjectBin[i] && keepSubject[subjectComps.labels[i] ?? 0]) {
        values[vi] = dist[i] ?? 0;
        vi += 1;
      }
    }
    const wanted = Math.max(MIN_SEED_SAMPLES, Math.ceil(0.2 * candidates));
    const cutoff = percentile(values, 1 - Math.min(candidates, wanted) / candidates);
    for (let i = 0; i < total; i += 1) {
      if (
        seeds[i] !== GC_BGD &&
        subjectBin[i] &&
        keepSubject[subjectComps.labels[i] ?? 0] &&
        (dist[i] ?? 0) >= cutoff
      ) {
        seeds[i] = GC_FGD;
      }
    }
  }
  if (!seedsUsable(seedStats(seeds))) throw new NoSubjectError();

  const grab = await cvCall("grabcut", signal, () =>
    cvGrabCut(small, w, h, seeds, grabCutIterations(total)),
  );
  expectLength(grab, total, "grabcut");
  const fg = binarize(grab, total);
  const closed = await cvCall("morphology", signal, () => cvMorph(fg, w, h, 3, true));
  expectLength(closed, total, "morphology");
  const closedBin = binarize(closed, total);
  const comps = await components("components", signal, closedBin, w, h);
  const areas = new Int32Array(comps.count);
  for (let i = 0; i < total; i += 1) {
    if (closedBin[i]) {
      const l = comps.labels[i] ?? 0;
      areas[l] = (areas[l] ?? 0) + 1;
    }
  }
  let maxArea = 0;
  for (let k = 0; k < comps.count; k += 1) {
    if ((areas[k] ?? 0) > maxArea) maxArea = areas[k] ?? 0;
  }
  const minArea = Math.max(4, 0.01 * maxArea, 0.0002 * total);
  const refined = new Uint8Array(total);
  let subjectArea = 0;
  for (let i = 0; i < total; i += 1) {
    if (closedBin[i] && (areas[comps.labels[i] ?? 0] ?? 0) >= minArea) {
      refined[i] = 255;
      subjectArea += 1;
    }
  }
  if (subjectArea < minSubject) throw new NoSubjectError();

  const bgBin = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) bgBin[i] = refined[i] ? 0 : 255;
  const bgComps = await components("components", signal, bgBin, w, h);
  const bgAreas = new Int32Array(bgComps.count);
  const bgDistSum = new Float64Array(bgComps.count);
  const borderBg = new Uint8Array(bgComps.count);
  for (let i = 0; i < total; i += 1) {
    if (bgBin[i]) {
      const l = bgComps.labels[i] ?? 0;
      bgAreas[l] = (bgAreas[l] ?? 0) + 1;
      bgDistSum[l] = (bgDistSum[l] ?? 0) + (dist[i] ?? 0);
    }
  }
  for (let x = 0; x < w; x += 1) {
    borderBg[bgComps.labels[x] ?? 0] = 1;
    borderBg[bgComps.labels[(h - 1) * w + x] ?? 0] = 1;
  }
  for (let y = 0; y < h; y += 1) {
    borderBg[bgComps.labels[y * w] ?? 0] = 1;
    borderBg[bgComps.labels[y * w + w - 1] ?? 0] = 1;
  }
  const holeLimit = Math.max(16, 0.02 * subjectArea);
  for (let i = 0; i < total; i += 1) {
    if (!bgBin[i]) continue;
    const l = bgComps.labels[i] ?? 0;
    const area = bgAreas[l] ?? 0;
    if (borderBg[l] || area >= holeLimit || area === 0) continue;
    if ((bgDistSum[l] ?? 0) / area >= 0.5 * thr) refined[i] = 255;
  }

  const guide = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const r = small[i * 3] ?? 0;
    const g = small[i * 3 + 1] ?? 0;
    const bl = small[i * 3 + 2] ?? 0;
    guide[i] = (0.299 * r + 0.587 * g + 0.114 * bl) / 255;
  }
  const alphaInput = new Float32Array(total);
  for (let i = 0; i < total; i += 1) alphaInput[i] = (refined[i] ?? 0) / 255;
  const guidedRadius = Math.max(2, Math.round(0.004 * Math.max(w, h)));
  await yieldPhase(signal);
  const guided = guidedFilter(guide, alphaInput, w, h, guidedRadius, 0.001);
  await yieldPhase(signal);

  const up = resized
    ? await cvCall("resize alpha", signal, () => cvResizeF32(guided, w, h, W, H))
    : guided;
  expectLength(up, W * H, "resize alpha");
  const sigma = Math.max(0.6, 0.001 * Math.max(W, H));
  const smooth = resized
    ? up
    : await cvCall("blur", signal, () => cvGaussianBlurF32(up, W, H, sigma));
  expectLength(smooth, W * H, "blur");

  const out = new Uint8Array(W * H);
  let anyBase = false;
  let anyOut = false;
  for (let i = 0; i < out.length; i += 1) {
    const base = baseMask[i] ?? 0;
    if (base > 0) anyBase = true;
    const m = clamp01(((smooth[i] ?? 0) - 0.03) / 0.94);
    const target = toByte((baseAlpha[i] ?? 0) * m);
    const value = Math.min(base, target);
    out[i] = value;
    if (value > 0) anyOut = true;
  }
  if (anyBase && !anyOut) throw new NoSubjectError();
  return out;
}

export function invertMask(entry: Entry): Gray {
  const { W, H } = readDims(entry);
  const out = new Uint8Array(W * H);
  const a0 = entry.origAlpha;
  const mask = entry.mask;
  for (let i = 0; i < out.length; i += 1) {
    out[i] = clampByte((a0[i] ?? 0) - (mask[i] ?? 0));
  }
  return out;
}

export function resetMask(entry: Entry): Gray {
  readDims(entry);
  return entry.origAlpha.slice();
}
