import { createRequire } from "node:module";
import path from "node:path";

type CvModule = Record<string, any>;

let cached: CvModule | null = null;
let pending: Promise<CvModule> | null = null;

function isCv(value: any): boolean {
  return !!value && typeof value === "object" && typeof value.Mat === "function";
}

async function unwrap(value: any, depth: number): Promise<CvModule | null> {
  if (isCv(value)) return value as CvModule;
  if (!value || depth > 4) return null;
  if (typeof value === "function") {
    try {
      const produced = await value();
      const inner = await unwrap(produced, depth + 1);
      if (inner) return inner;
    } catch {
      return null;
    }
    return null;
  }
  if (typeof value === "object") {
    if (value.default !== undefined) {
      const fromDefault = await unwrap(value.default, depth + 1);
      if (fromDefault) return fromDefault;
    }
    if (typeof value.then === "function" && value.default === undefined) {
      try {
        const awaited = await value;
        const inner = await unwrap(awaited, depth + 1);
        if (inner) return inner;
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function resolveModule(mod: any): Promise<CvModule> {
  const resolved = await unwrap(mod, 0);
  if (resolved) return resolved;
  throw new Error("OpenCV runtime unavailable");
}

function loadViaRequire(): any {
  const nodeRequire = createRequire(path.join(process.cwd(), "package.json"));
  return nodeRequire("@techstark/opencv-js");
}

export function loadCv(): Promise<CvModule> {
  if (cached) return Promise.resolve(cached);
  if (!pending) {
    pending = (async () => {
      let mod: any = null;
      try {
        mod = loadViaRequire();
      } catch {
        mod = await import("@techstark/opencv-js");
      }
      const resolved = await resolveModule(mod);
      cached = resolved;
      return resolved;
    })().catch((err) => {
      pending = null;
      throw err;
    });
  }
  return pending;
}
