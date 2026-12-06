import sharp from "sharp";
import { loadCv } from "./cv";

export type Gray = Uint8Array;
export type Rgb = Uint8Array;
export type F32 = Float32Array;

export const GC_BGD = 0;
export const GC_FGD = 1;
export const GC_PR_BGD = 2;
export const GC_PR_FGD = 3;

export const CUT_MAX = 192;

const TERM_CRITERIA_EPS = 1;
const TERM_CRITERIA_MAX_ITER = 2;

export type Decoded = { width: number; height: number; rgba: Uint8Array };

export async function decodeImage(buffer: Buffer): Promise<Decoded> {
  const { data, info } = await sharp(buffer, { failOn: "none", limitInputPixels: false })
    .rotate()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rgba = new Uint8Array(data.length);
  rgba.set(data);
  return { width: info.width, height: info.height, rgba };
}

export function splitRgba(rgba: Uint8Array, width: number, height: number): { rgb: Rgb; alpha: Gray } {
  const n = width * height;
  const rgb = new Uint8Array(n * 3);
  const alpha = new Uint8Array(n);
  for (let i = 0, j = 0, k = 0; i < n; i += 1, j += 4, k += 3) {
    rgb[k] = rgba[j];
    rgb[k + 1] = rgba[j + 1];
    rgb[k + 2] = rgba[j + 2];
    alpha[i] = rgba[j + 3];
  }
  return { rgb, alpha };
}

export function composeRgba(rgb: Rgb, mask: Gray): Uint8Array {
  const n = mask.length;
  const out = new Uint8Array(n * 4);
  for (let i = 0, j = 0, k = 0; i < n; i += 1, j += 4, k += 3) {
    out[j] = rgb[k];
    out[j + 1] = rgb[k + 1];
    out[j + 2] = rgb[k + 2];
    out[j + 3] = mask[i];
  }
  return out;
}

export async function encodeGrayPng(gray: Gray, width: number, height: number): Promise<Buffer> {
  return sharp(Buffer.from(gray), { raw: { width, height, channels: 1 } })
    .png({ compressionLevel: 1 })
    .toBuffer();
}

export async function decodeGrayPng(buffer: Buffer): Promise<Gray> {
  const { data, info } = await sharp(buffer, { failOn: "none" })
    .removeAlpha()
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels === 1) {
    const out = new Uint8Array(data.length);
    out.set(data);
    return out;
  }
  const out = new Uint8Array(info.width * info.height);
  for (let i = 0; i < out.length; i += 1) out[i] = data[i * info.channels];
  return out;
}

export async function encodePngRgba(rgba: Uint8Array, width: number, height: number): Promise<Buffer> {
  return sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } }).png().toBuffer();
}

export async function encodeThumbnail(rgba: Uint8Array, width: number, height: number): Promise<Buffer> {
  return sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } })
    .resize(256, 256, { fit: "inside", kernel: "lanczos3" })
    .png()
    .toBuffer();
}

export async function encodeJpeg(rgb: Rgb, width: number, height: number, quality: number): Promise<Buffer> {
  return sharp(Buffer.from(rgb), { raw: { width, height, channels: 3 } })
    .jpeg({ quality, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

export async function encodeWebp(rgba: Uint8Array, width: number, height: number, quality: number): Promise<Buffer> {
  return sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } }).webp({ quality }).toBuffer();
}

export function flattenOnBackground(rgb: Rgb, mask: Gray, background: [number, number, number]): Rgb {
  const out = new Uint8Array(rgb.length);
  for (let i = 0, j = 0; i < mask.length; i += 1, j += 3) {
    const a = mask[i] / 255;
    const inv = 1 - a;
    out[j] = Math.max(0, Math.min(255, Math.round(rgb[j] * a + background[0] * inv)));
    out[j + 1] = Math.max(0, Math.min(255, Math.round(rgb[j + 1] * a + background[1] * inv)));
    out[j + 2] = Math.max(0, Math.min(255, Math.round(rgb[j + 2] * a + background[2] * inv)));
  }
  return out;
}

export async function cvResizeRgb(
  src: Rgb,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  area: boolean,
): Promise<Rgb> {
  const cv = await loadCv();
  const m = cv.matFromArray(sh, sw, cv.CV_8UC3, src);
  const dst = new cv.Mat();
  cv.resize(m, dst, new cv.Size(dw, dh), 0, 0, area ? cv.INTER_AREA : cv.INTER_LINEAR);
  const out = new Uint8Array(dw * dh * 3);
  out.set(dst.data);
  m.delete();
  dst.delete();
  return out;
}

export async function cvResizeGray(
  src: Gray,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  area: boolean,
): Promise<Gray> {
  const cv = await loadCv();
  const m = cv.matFromArray(sh, sw, cv.CV_8UC1, src);
  const dst = new cv.Mat();
  cv.resize(m, dst, new cv.Size(dw, dh), 0, 0, area ? cv.INTER_AREA : cv.INTER_LINEAR);
  const out = new Uint8Array(dw * dh);
  out.set(dst.data);
  m.delete();
  dst.delete();
  return out;
}

export async function cvResizeF32(src: F32, sw: number, sh: number, dw: number, dh: number): Promise<F32> {
  const cv = await loadCv();
  const m = cv.matFromArray(sh, sw, cv.CV_32F, src);
  const dst = new cv.Mat();
  cv.resize(m, dst, new cv.Size(dw, dh), 0, 0, cv.INTER_LINEAR);
  const out = new Float32Array(dw * dh);
  out.set(dst.data32F);
  m.delete();
  dst.delete();
  return out;
}

export async function cvRgbToLab8(rgb: Rgb, w: number, h: number): Promise<Gray> {
  const cv = await loadCv();
  const m = cv.matFromArray(h, w, cv.CV_8UC3, rgb);
  const lab = new cv.Mat();
  cv.cvtColor(m, lab, cv.COLOR_RGB2Lab);
  const blurred = new cv.Mat();
  cv.GaussianBlur(lab, blurred, new cv.Size(5, 5), 0);
  const out = new Uint8Array(w * h * 3);
  out.set(blurred.data);
  m.delete();
  lab.delete();
  blurred.delete();
  return out;
}

export async function cvRgbToLabF32(rgb: Rgb, w: number, h: number): Promise<F32> {
  const cv = await loadCv();
  const floats = new Float32Array(w * h * 3);
  for (let i = 0; i < floats.length; i += 1) floats[i] = rgb[i] / 255;
  const m = cv.matFromArray(h, w, cv.CV_32FC3, floats);
  const lab = new cv.Mat();
  cv.cvtColor(m, lab, cv.COLOR_RGB2Lab);
  const out = new Float32Array(w * h * 3);
  out.set(lab.data32F);
  m.delete();
  lab.delete();
  return out;
}

export async function cvGaussianBlurF32(src: F32, w: number, h: number, sigma: number): Promise<F32> {
  const cv = await loadCv();
  const m = cv.matFromArray(h, w, cv.CV_32F, src);
  const dst = new cv.Mat();
  cv.GaussianBlur(m, dst, new cv.Size(0, 0), sigma);
  const out = new Float32Array(w * h);
  out.set(dst.data32F);
  m.delete();
  dst.delete();
  return out;
}

export async function cvMorph(src: Gray, w: number, h: number, k: number, close: boolean): Promise<Gray> {
  const cv = await loadCv();
  const m = cv.matFromArray(h, w, cv.CV_8UC1, src);
  const dst = new cv.Mat();
  const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k));
  cv.morphologyEx(m, dst, close ? cv.MORPH_CLOSE : cv.MORPH_OPEN, kernel);
  const out = new Uint8Array(w * h);
  out.set(dst.data);
  m.delete();
  dst.delete();
  kernel.delete();
  return out;
}

export async function cvFloodFill(
  lab: Gray,
  w: number,
  h: number,
  sx: number,
  sy: number,
  tol: number,
): Promise<Gray> {
  const cv = await loadCv();
  const img = cv.matFromArray(h, w, cv.CV_8UC3, lab);
  const mask = new cv.Mat.zeros(h + 2, w + 2, cv.CV_8U);
  const rect = new cv.Rect();
  const flags = 4 | cv.FLOODFILL_MASK_ONLY | cv.FLOODFILL_FIXED_RANGE | (255 << 8);
  cv.floodFill(
    img,
    mask,
    new cv.Point(sx, sy),
    new cv.Scalar(255, 255, 255, 0),
    rect,
    new cv.Scalar(tol, tol, tol, 0),
    new cv.Scalar(tol, tol, tol, 0),
    flags,
  );
  const full = Uint8Array.from(mask.data);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = (y + 1) * (w + 2) + 1;
    for (let x = 0; x < w; x += 1) out[y * w + x] = full[row + x];
  }
  img.delete();
  mask.delete();
  return out;
}

export async function cvKmeans(
  samples: F32,
  count: number,
  k: number,
): Promise<{ labels: Int32Array; centers: F32 }> {
  const cv = await loadCv();
  const data = cv.matFromArray(count, 3, cv.CV_32F, samples);
  const labels = new cv.Mat();
  const criteria = new cv.TermCriteria(TERM_CRITERIA_EPS + TERM_CRITERIA_MAX_ITER, 10, 0.1);
  const centers = new cv.Mat();
  cv.kmeans(data, k, labels, criteria, 3, cv.KMEANS_PP_CENTERS, centers);
  const outLabels = new Int32Array(count);
  outLabels.set(labels.data32S);
  const outCenters = new Float32Array(k * 3);
  outCenters.set(centers.data32F);
  data.delete();
  labels.delete();
  centers.delete();
  return { labels: outLabels, centers: outCenters };
}

export async function cvGrabCut(
  rgb: Rgb,
  w: number,
  h: number,
  initMask: Gray,
  iters: number,
): Promise<Gray> {
  const cv = await loadCv();
  const scale = Math.min(1, CUT_MAX / Math.max(w, h));
  const cw = Math.max(16, Math.round(w * scale));
  const ch = Math.max(16, Math.round(h * scale));
  let cutRgb = rgb;
  let cutMask = initMask;
  if (scale < 1) {
    cutRgb = await cvResizeRgb(rgb, w, h, cw, ch, true);
    cutMask = await cvResizeGray(initMask, w, h, cw, ch, false);
  }
  const img = cv.matFromArray(ch, cw, cv.CV_8UC3, cutRgb);
  const mask = cv.matFromArray(ch, cw, cv.CV_8UC1, cutMask);
  const rect = new cv.Rect(0, 0, cw, ch);
  const bgd = new cv.Mat();
  const fgd = new cv.Mat();
  cv.grabCut(img, mask, rect, bgd, fgd, iters, cv.GC_INIT_WITH_MASK);
  const labels = Uint8Array.from(mask.data);
  const fg = new Uint8Array(cw * ch);
  for (let i = 0; i < fg.length; i += 1) {
    fg[i] = labels[i] === GC_FGD || labels[i] === GC_PR_FGD ? 255 : 0;
  }
  img.delete();
  mask.delete();
  if (scale < 1) {
    const up = await cvResizeGray(fg, cw, ch, w, h, false);
    for (let i = 0; i < up.length; i += 1) up[i] = up[i] >= 127 ? 255 : 0;
    return up;
  }
  return fg;
}

export async function cvConnectedComponents(
  bin: Gray,
  w: number,
  h: number,
): Promise<{ labels: Int32Array; count: number }> {
  const cv = await loadCv();
  const m = cv.matFromArray(h, w, cv.CV_8UC1, bin);
  const labels = new cv.Mat();
  const count = cv.connectedComponents(m, labels, 4, cv.CV_32S);
  const out = new Int32Array(w * h);
  out.set(labels.data32S);
  m.delete();
  labels.delete();
  return { labels: out, count };
}
