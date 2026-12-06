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

export class NoSubjectError extends Error {
  constructor() {
    super("No distinct subject found");
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

export function brushValue(d: number, r: number, h: number): number {
  if (h >= 1) return clamp01(r - d + 0.5);
  const s = clamp01((d / r - h) / (1 - h));
  return 1 - s * s * (3 - 2 * s);
}

export function stampPositions(points: Point[], diameter: number): Point[] {
  const step = Math.max(0.75, 0.1 * diameter);
  const out: Point[] = [[points[0][0], points[0][1]]];
  for (let i = 1; i < points.length; i += 1) {
    const x0 = points[i - 1][0];
    const y0 = points[i - 1][1];
    const x1 = points[i][0];
    const y1 = points[i][1];
    const len = Math.hypot(x1 - x0, y1 - y0);
    const k = Math.max(1, Math.ceil(len / step));
    for (let j = 1; j <= k; j += 1) {
      const t = j / k;
      out.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
    }
  }
  return out;
}

function stampCircle(out: Gray, w: number, h: number, cx: number, cy: number, radius: number): void {
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(w, Math.ceil(cx + radius) + 1);
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(h, Math.ceil(cy + radius) + 1);
  const r2 = radius * radius;
  for (let y = y0; y < y1; y += 1) {
    const dy = y + 0.5 - cy;
    for (let x = x0; x < x1; x += 1) {
      const dx = x + 0.5 - cx;
      if (dx * dx + dy * dy <= r2) out[y * w + x] = 255;
    }
  }
}

function stampCapsule(out: Gray, w: number, h: number, a: Point, b: Point, radius: number): void {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - radius));
  const x1 = Math.min(w, Math.ceil(Math.max(a[0], b[0]) + radius) + 1);
  const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - radius));
  const y1 = Math.min(h, Math.ceil(Math.max(a[1], b[1]) + radius) + 1);
  const r2 = radius * radius;
  for (let y = y0; y < y1; y += 1) {
    const py = y + 0.5;
    for (let x = x0; x < x1; x += 1) {
      const px = x + 0.5;
      let t = len2 > 0 ? ((px - a[0]) * vx + (py - a[1]) * vy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = px - (a[0] + vx * t);
      const dy = py - (a[1] + vy * t);
      if (dx * dx + dy * dy <= r2) out[y * w + x] = 255;
    }
  }
}

export function rasterizeStroke(w: number, h: number, points: Point[], thickness: number): Gray {
  const out = new Uint8Array(w * h);
  const radius = Math.max(0.5, thickness / 2);
  if (points.length === 1) {
    stampCircle(out, w, h, points[0][0], points[0][1], radius);
    return out;
  }
  for (let i = 1; i < points.length; i += 1) {
    stampCapsule(out, w, h, points[i - 1], points[i], radius);
  }
  return out;
}

export function computeStrokeMask(entry: Entry, params: StrokeParams): Gray {
  const W = entry.meta.width;
  const H = entry.meta.height;
  const r = params.diameter / 2;
  const h = clamp01(params.hardness / 100);
  const strength = clamp01(params.opacity / 100);
  const stamps = stampPositions(params.points, params.diameter);
  let minX = W;
  let minY = H;
  let maxX = 0;
  let maxY = 0;
  for (const [cx, cy] of stamps) {
    const x0 = Math.max(0, Math.floor(cx - r - 1));
    const x1 = Math.min(W, Math.ceil(cx + r + 1) + 1);
    const y0 = Math.max(0, Math.floor(cy - r - 1));
    const y1 = Math.min(H, Math.ceil(cy + r + 1) + 1);
    if (x1 <= x0 || y1 <= y0) continue;
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x1 > maxX) maxX = x1;
    if (y1 > maxY) maxY = y1;
  }
  const mask = entry.mask.slice();
  if (maxX <= minX || maxY <= minY) return mask;
  const bw = maxX - minX;
  const bh = maxY - minY;
  const cov = new Float32Array(bw * bh);
  for (const [cx, cy] of stamps) {
    const x0 = Math.max(minX, Math.floor(cx - r - 1));
    const x1 = Math.min(maxX, Math.ceil(cx + r + 1) + 1);
    const y0 = Math.max(minY, Math.floor(cy - r - 1));
    const y1 = Math.min(maxY, Math.ceil(cy + r + 1) + 1);
    for (let y = y0; y < y1; y += 1) {
      const dy = y + 0.5 - cy;
      const row = (y - minY) * bw - minX;
      for (let x = x0; x < x1; x += 1) {
        const dx = x + 0.5 - cx;
        const v = brushValue(Math.sqrt(dx * dx + dy * dy), r, h);
        const idx = row + x;
        if (v > cov[idx]) cov[idx] = v;
      }
    }
  }
  const a0 = entry.origAlpha;
  for (let y = minY; y < maxY; y += 1) {
    const row = (y - minY) * bw - minX;
    for (let x = minX; x < maxX; x += 1) {
      const s = cov[row + x] * strength;
      if (s <= 0) continue;
      const idx = y * W + x;
      const a = mask[idx];
      const v = params.mode === "erase" ? a * (1 - s) : a + (a0[idx] - a) * s;
      mask[idx] = clampByte(Math.floor(v + 0.5));
    }
  }
  return mask;
}

export function applySelection(entry: Entry, selection: F32, action: "erase" | "restore"): Gray {
  const out = entry.mask.slice();
  const a0 = entry.origAlpha;
  for (let i = 0; i < out.length; i += 1) {
    const s = selection[i];
    if (s <= 0) continue;
    const a = out[i];
    const v = action === "erase" ? a * (1 - s) : a + (a0[i] - a) * s;
    out[i] = clampByte(Math.floor(v + 0.5));
  }
  return out;
}

export async function assistTapSelection(
  entry: Entry,
  x: number,
  y: number,
  tolerance: number,
): Promise<F32> {
  const W = entry.meta.width;
  const H = entry.meta.height;
  const scale = Math.min(1, 1024 / Math.max(W, H));
  const sw = Math.max(1, Math.round(W * scale));
  const sh = Math.max(1, Math.round(H * scale));
  const small = scale < 1 ? await cvResizeRgb(entry.rgb, W, H, sw, sh, true) : entry.rgb;
  const lab = await cvRgbToLab8(small, sw, sh);
  const tol = 2 + tolerance * 0.58;
  const sx = Math.min(sw - 1, Math.max(0, Math.round((x * sw) / W)));
  const sy = Math.min(sh - 1, Math.max(0, Math.round((y * sh) / H)));
  const filled = await cvFloodFill(lab, sw, sh, sx, sy, tol);
  const closed = await cvMorph(filled, sw, sh, 3, true);
  const floats = new Float32Array(sw * sh);
  for (let i = 0; i < floats.length; i += 1) floats[i] = closed[i] / 255;
  const blurred = await cvGaussianBlurF32(floats, sw, sh, 1);
  const full = await cvResizeF32(blurred, sw, sh, W, H);
  for (let i = 0; i < full.length; i += 1) full[i] = clamp01(full[i]);
  return full;
}

export async function assistBrushSelection(
  entry: Entry,
  points: Point[],
  diameter: number,
): Promise<F32> {
  const W = entry.meta.width;
  const H = entry.meta.height;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of points) {
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const margin = Math.max(1.5 * diameter, 0.08 * Math.min(W, H));
  const x0 = Math.max(0, Math.floor(minX - margin));
  const y0 = Math.max(0, Math.floor(minY - margin));
  const x1 = Math.min(W, Math.ceil(maxX + margin) + 1);
  const y1 = Math.min(H, Math.ceil(maxY + margin) + 1);
  const ww = Math.max(1, x1 - x0);
  const wh = Math.max(1, y1 - y0);
  const crop = new Uint8Array(ww * wh * 3);
  for (let y = 0; y < wh; y += 1) {
    const src = ((y + y0) * W + x0) * 3;
    crop.set(entry.rgb.subarray(src, src + ww * 3), y * ww * 3);
  }
  const scale = Math.min(1, 640 / Math.max(ww, wh));
  const cw = Math.max(1, Math.round(ww * scale));
  const ch = Math.max(1, Math.round(wh * scale));
  const small = await cvResizeRgb(crop, ww, wh, cw, ch, true);
  const scaledPoints: Point[] = points.map(([px, py]) => [(px - x0) * scale, (py - y0) * scale]);
  const thickness = Math.max(1, Math.round(diameter * scale));
  const stroke = rasterizeStroke(cw, ch, scaledPoints, thickness);
  const dilateRadius = Math.round(0.75 * diameter * scale) + 2;
  const dilated = rasterizeStroke(cw, ch, scaledPoints, thickness + 2 * dilateRadius);
  const gcMask = new Uint8Array(cw * ch);
  gcMask.fill(GC_PR_BGD);
  for (let i = 0; i < gcMask.length; i += 1) if (dilated[i]) gcMask[i] = GC_PR_FGD;
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      if (x < 2 || y < 2 || x >= cw - 2 || y >= ch - 2) gcMask[y * cw + x] = GC_BGD;
    }
  }
  const band = Math.round(0.25 * Math.max(cw, ch));
  const near = rasterizeStroke(cw, ch, scaledPoints, thickness + 2 * (dilateRadius + band));
  for (let i = 0; i < gcMask.length; i += 1) if (!near[i]) gcMask[i] = GC_BGD;
  for (let i = 0; i < gcMask.length; i += 1) if (stroke[i]) gcMask[i] = GC_FGD;
  let hasBgd = false;
  let hasFgd = false;
  for (let i = 0; i < gcMask.length; i += 1) {
    if (gcMask[i] === GC_BGD) hasBgd = true;
    if (gcMask[i] === GC_FGD) hasFgd = true;
  }
  if (!hasBgd) gcMask[0] = GC_BGD;
  if (!hasFgd) gcMask[gcMask.length - 1] = GC_FGD;
  const fg = await cvGrabCut(small, cw, ch, gcMask, 4);
  const closed = await cvMorph(fg, cw, ch, 3, true);
  const { labels, count } = await cvConnectedComponents(closed, cw, ch);
  const keep = new Uint8Array(count);
  for (let i = 0; i < labels.length; i += 1) {
    if (closed[i] && stroke[i]) keep[labels[i]] = 1;
  }
  for (let i = 0; i < closed.length; i += 1) closed[i] = keep[labels[i]] ? 255 : 0;
  const floats = new Float32Array(cw * ch);
  for (let i = 0; i < floats.length; i += 1) floats[i] = closed[i] / 255;
  const up = await cvResizeF32(floats, cw, ch, ww, wh);
  const sigma = Math.max(0.7, 0.0012 * Math.max(W, H));
  const blurred = await cvGaussianBlurF32(up, ww, wh, sigma);
  const full = new Float32Array(W * H);
  for (let y = 0; y < wh; y += 1) {
    for (let x = 0; x < ww; x += 1) {
      full[(y + y0) * W + (x + x0)] = clamp01(blurred[y * ww + x]);
    }
  }
  return full;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

export async function computeRemoveBackgroundMask(entry: Entry): Promise<Gray> {
  const W = entry.meta.width;
  const H = entry.meta.height;
  const scale = Math.min(1, 768 / Math.max(W, H));
  const w = Math.max(1, Math.round(W * scale));
  const h = Math.max(1, Math.round(H * scale));
  const small = scale < 1 ? await cvResizeRgb(entry.rgb, W, H, w, h, true) : entry.rgb;
  const lab = await cvRgbToLabF32(small, w, h);
  const b = Math.max(2, Math.round(0.04 * Math.min(w, h)));
  const ring: number[] = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x < b || y < b || x >= w - b || y >= h - b) ring.push(y * w + x);
    }
  }
  const samples = new Float32Array(ring.length * 3);
  for (let k = 0; k < ring.length; k += 1) {
    const i = ring[k] * 3;
    samples[k * 3] = lab[i];
    samples[k * 3 + 1] = lab[i + 1];
    samples[k * 3 + 2] = lab[i + 2];
  }
  const { labels, centers } = await cvKmeans(samples, ring.length, 3);
  const counts = new Int32Array(3);
  for (let k = 0; k < labels.length; k += 1) counts[labels[k]] += 1;
  let largest = 0;
  for (let k = 1; k < 3; k += 1) if (counts[k] > counts[largest]) largest = k;
  const kept: number[] = [];
  for (let k = 0; k < 3; k += 1) {
    if (counts[k] >= 0.15 * ring.length || k === largest) kept.push(k);
  }
  const dist = new Float32Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    const li = i * 3;
    let best = Infinity;
    for (const k of kept) {
      const dx = lab[li] - centers[k * 3];
      const dy = lab[li + 1] - centers[k * 3 + 1];
      const dz = lab[li + 2] - centers[k * 3 + 2];
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < best) best = d;
    }
    dist[i] = best;
  }
  const borderDist: number[] = [];
  for (const i of ring) borderDist.push(dist[i]);
  const thr = Math.max(10, 1.2 * percentile(borderDist, 0.95));
  let hasSubject = false;
  for (let i = 0; i < dist.length; i += 1) {
    if (dist[i] >= thr) {
      hasSubject = true;
      break;
    }
  }
  if (!hasSubject) throw new NoSubjectError();
  const mask = new Uint8Array(w * h);
  mask.fill(GC_PR_FGD);
  for (let i = 0; i < mask.length; i += 1) if (dist[i] < thr) mask[i] = GC_PR_BGD;
  const lowBin = new Uint8Array(w * h);
  for (let i = 0; i < lowBin.length; i += 1) lowBin[i] = dist[i] < 0.5 * thr ? 255 : 0;
  const low = await cvConnectedComponents(lowBin, w, h);
  const touches = new Uint8Array(low.count);
  for (const i of ring) {
    if (lowBin[i]) touches[low.labels[i]] = 1;
  }
  for (let i = 0; i < mask.length; i += 1) {
    if (lowBin[i] && touches[low.labels[i]]) mask[i] = GC_BGD;
  }
  for (const i of ring) mask[i] = GC_BGD;
  const cx0 = Math.floor(w * 0.35);
  const cx1 = Math.ceil(w * 0.65);
  const cy0 = Math.floor(h * 0.35);
  const cy1 = Math.ceil(h * 0.65);
  let fgCount = 0;
  for (let y = cy0; y < cy1; y += 1) {
    for (let x = cx0; x < cx1; x += 1) {
      const i = y * w + x;
      if (dist[i] >= thr) {
        mask[i] = GC_FGD;
        fgCount += 1;
      }
    }
  }
  if (fgCount === 0) {
    const order = new Array<number>(w * h);
    for (let i = 0; i < order.length; i += 1) order[i] = i;
    order.sort((p, q) => dist[q] - dist[p]);
    for (let k = 0; k < Math.min(200, order.length); k += 1) mask[order[k]] = GC_FGD;
  }
  const fg = await cvGrabCut(small, w, h, mask, 5);
  const opened = await cvMorph(fg, w, h, 3, false);
  const closed = await cvMorph(opened, w, h, 5, true);
  const comps = await cvConnectedComponents(closed, w, h);
  const areas = new Int32Array(comps.count);
  for (let i = 0; i < comps.labels.length; i += 1) {
    if (closed[i]) areas[comps.labels[i]] += 1;
  }
  let maxArea = 0;
  for (let k = 1; k < comps.count; k += 1) if (areas[k] > maxArea) maxArea = areas[k];
  const minArea = 0.05 * maxArea;
  for (let i = 0; i < closed.length; i += 1) {
    closed[i] = closed[i] && areas[comps.labels[i]] >= minArea ? 255 : 0;
  }
  const bg = new Uint8Array(w * h);
  for (let i = 0; i < bg.length; i += 1) bg[i] = closed[i] ? 0 : 255;
  const bgComps = await cvConnectedComponents(bg, w, h);
  const bgAreas = new Int32Array(bgComps.count);
  for (let i = 0; i < bgComps.labels.length; i += 1) {
    if (bg[i]) bgAreas[bgComps.labels[i]] += 1;
  }
  const borderBg = new Uint8Array(bgComps.count);
  for (let x = 0; x < w; x += 1) {
    borderBg[bgComps.labels[x]] = 1;
    borderBg[bgComps.labels[(h - 1) * w + x]] = 1;
  }
  for (let y = 0; y < h; y += 1) {
    borderBg[bgComps.labels[y * w]] = 1;
    borderBg[bgComps.labels[y * w + w - 1]] = 1;
  }
  const holeLimit = 0.015 * w * h;
  for (let i = 0; i < bg.length; i += 1) {
    const label = bgComps.labels[i];
    if (bg[i] && !borderBg[label] && bgAreas[label] < holeLimit) closed[i] = 255;
  }
  const floats = new Float32Array(w * h);
  for (let i = 0; i < floats.length; i += 1) floats[i] = closed[i] / 255;
  const up = await cvResizeF32(floats, w, h, W, H);
  const sigma = Math.max(0.8, 0.0015 * Math.max(W, H));
  const blurred = await cvGaussianBlurF32(up, W, H, sigma);
  const out = entry.mask.slice();
  for (let i = 0; i < out.length; i += 1) {
    const m = clamp01((blurred[i] - 0.5) * 1.6 + 0.5);
    out[i] = clampByte(Math.floor(out[i] * m + 0.5));
  }
  return out;
}

export function invertMask(entry: Entry): Gray {
  const out = new Uint8Array(entry.mask.length);
  for (let i = 0; i < out.length; i += 1) out[i] = 255 - entry.mask[i];
  return out;
}

export function resetMask(entry: Entry): Gray {
  return entry.origAlpha.slice();
}


