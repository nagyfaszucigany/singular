import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  decodeGrayPng,
  decodeImage,
  encodeGrayPng,
  encodePngRgba,
  splitRgba,
  type Gray,
  type Rgb,
} from "./imaging";

export type Meta = {
  id: string;
  name: string;
  width: number;
  height: number;
  createdAt: number;
  updatedAt: number;
  historyIndex: number;
  historyLength: number;
};

export type Summary = Meta & { canUndo: boolean; canRedo: boolean };

export type Entry = {
  meta: Meta;
  dir: string;
  rgb: Rgb;
  origAlpha: Gray;
  mask: Gray;
  lock: Lock;
};

const ID_RE = /^[0-9a-f]{24}$/;
const ROOT = path.join(process.cwd(), "data", "projects");

class Lock {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

const cache = new Map<string, Entry>();

ensureRoot();

function ensureRoot(): void {
  fs.mkdirSync(ROOT, { recursive: true });
}

export function isValidId(id: string): boolean {
  return ID_RE.test(id);
}

export function toSummary(entry: Entry): Summary {
  const { meta } = entry;
  return {
    id: meta.id,
    name: meta.name,
    width: meta.width,
    height: meta.height,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    historyIndex: meta.historyIndex,
    historyLength: meta.historyLength,
    canUndo: meta.historyIndex > 0,
    canRedo: meta.historyIndex < meta.historyLength - 1,
  };
}

function projectName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const withoutExt = base.replace(/\.[^.]+$/, "");
  const trimmed = withoutExt.trim().slice(0, 120);
  return trimmed.length > 0 ? trimmed : "Untitled Project";
}

async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

async function writeMeta(entry: Entry): Promise<void> {
  await writeAtomic(path.join(entry.dir, "meta.json"), JSON.stringify(entry.meta));
}

async function readMaskFile(entry: Entry, index: number): Promise<Gray> {
  const buf = await fsp.readFile(path.join(entry.dir, "masks", `${index}.png`));
  return decodeGrayPng(buf);
}

export async function listProjects(): Promise<Summary[]> {
  ensureRoot();
  let names: string[] = [];
  try {
    names = await fsp.readdir(ROOT);
  } catch {
    names = [];
  }
  const out: Summary[] = [];
  for (const name of names) {
    if (!ID_RE.test(name)) continue;
    try {
      const raw = await fsp.readFile(path.join(ROOT, name, "meta.json"), "utf8");
      const meta = JSON.parse(raw) as Meta;
      if (
        typeof meta.id !== "string" ||
        typeof meta.name !== "string" ||
        typeof meta.width !== "number" ||
        typeof meta.height !== "number" ||
        typeof meta.historyIndex !== "number" ||
        typeof meta.historyLength !== "number"
      ) {
        continue;
      }
      out.push({
        id: meta.id,
        name: meta.name,
        width: meta.width,
        height: meta.height,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        historyIndex: meta.historyIndex,
        historyLength: meta.historyLength,
        canUndo: meta.historyIndex > 0,
        canRedo: meta.historyIndex < meta.historyLength - 1,
      });
    } catch {
      continue;
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

export async function createProject(buffer: Buffer, filename: string): Promise<Entry> {
  ensureRoot();
  const decoded = await decodeImage(buffer);
  const { rgb, alpha } = splitRgba(decoded.rgba, decoded.width, decoded.height);
  const id = crypto.randomBytes(12).toString("hex");
  const dir = path.join(ROOT, id);
  await fsp.mkdir(path.join(dir, "masks"), { recursive: true });
  const now = Date.now();
  const meta: Meta = {
    id,
    name: projectName(filename),
    width: decoded.width,
    height: decoded.height,
    createdAt: now,
    updatedAt: now,
    historyIndex: 0,
    historyLength: 1,
  };
  await writeAtomic(path.join(dir, "source.png"), await encodePngRgba(decoded.rgba, decoded.width, decoded.height));
  await writeAtomic(path.join(dir, "masks", "0.png"), await encodeGrayPng(alpha, decoded.width, decoded.height));
  await writeMeta({ meta, dir, rgb, origAlpha: alpha, mask: alpha, lock: new Lock() });
  const entry: Entry = {
    meta,
    dir,
    rgb,
    origAlpha: alpha,
    mask: alpha.slice(),
    lock: new Lock(),
  };
  cache.set(id, entry);
  return entry;
}

export async function getEntry(id: string): Promise<Entry | null> {
  const hit = cache.get(id);
  if (hit) return hit;
  if (!isValidId(id)) return null;
  const dir = path.join(ROOT, id);
  try {
    const raw = await fsp.readFile(path.join(dir, "meta.json"), "utf8");
    const meta = JSON.parse(raw) as Meta;
    const sourceBuf = await fsp.readFile(path.join(dir, "source.png"));
    const decoded = await decodeImage(sourceBuf);
    const { rgb, alpha } = splitRgba(decoded.rgba, decoded.width, decoded.height);
    const mask = await readMaskFile({ meta, dir, rgb, origAlpha: alpha, mask: alpha, lock: new Lock() }, meta.historyIndex);
    const entry: Entry = { meta, dir, rgb, origAlpha: alpha, mask, lock: new Lock() };
    cache.set(id, entry);
    return entry;
  } catch {
    return null;
  }
}

export async function withProject<T>(id: string, fn: (entry: Entry) => Promise<T>): Promise<T | null> {
  const entry = await getEntry(id);
  if (!entry) return null;
  return entry.lock.run(() => fn(entry));
}

export async function commitMask(entry: Entry, next: Gray): Promise<boolean> {
  const current = entry.mask;
  if (current.length === next.length) {
    let same = true;
    for (let i = 0; i < current.length; i += 1) {
      if (current[i] !== next[i]) {
        same = false;
        break;
      }
    }
    if (same) return false;
  }
  const { historyIndex } = entry.meta;
  const masksDir = path.join(entry.dir, "masks");
  let files: string[] = [];
  try {
    files = await fsp.readdir(masksDir);
  } catch {
    files = [];
  }
  for (const file of files) {
    const n = Number(file.replace(/\.png$/, ""));
    if (Number.isInteger(n) && n > historyIndex) {
      await fsp.unlink(path.join(masksDir, file)).catch(() => undefined);
    }
  }
  const index = historyIndex + 1;
  await writeAtomic(
    path.join(masksDir, `${index}.png`),
    await encodeGrayPng(next, entry.meta.width, entry.meta.height),
  );
  entry.meta.historyIndex = index;
  entry.meta.historyLength = index + 1;
  entry.meta.updatedAt = Date.now();
  entry.mask = next;
  await writeMeta(entry);
  return true;
}

export async function gotoHistory(entry: Entry, target: number): Promise<boolean> {
  const clamped = Math.max(0, Math.min(entry.meta.historyLength - 1, Math.round(target)));
  if (clamped === entry.meta.historyIndex) return false;
  entry.meta.historyIndex = clamped;
  entry.meta.updatedAt = Date.now();
  entry.mask = await readMaskFile(entry, clamped);
  await writeMeta(entry);
  return true;
}

export async function renameProject(entry: Entry, name: string): Promise<void> {
  entry.meta.name = name;
  entry.meta.updatedAt = Date.now();
  await writeMeta(entry);
}

export async function deleteProject(id: string): Promise<void> {
  cache.delete(id);
  await fsp.rm(path.join(ROOT, id), { recursive: true, force: true }).catch(() => undefined);
}

export async function maskPng(entry: Entry, index: number): Promise<Buffer> {
  const buf = await fsp.readFile(path.join(entry.dir, "masks", `${index}.png`));
  return buf;
}

export async function sourcePng(entry: Entry): Promise<Buffer> {
  return fsp.readFile(path.join(entry.dir, "source.png"));
}
