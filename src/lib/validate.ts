import { NoSubjectError, type Point } from "./ops";

export class HttpError extends Error {
  status: number;

  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
  }
}

export function fail(status: number, detail: string): Response {
  return Response.json({ detail }, { status });
}

export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) return fail(err.status, err.message);
    if (err instanceof NoSubjectError) return fail(422, err.message);
    return fail(500, "Internal error");
  }
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new HttpError(422, "Invalid JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(422, "Invalid JSON body");
  }
  return body as Record<string, unknown>;
}

export function num(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpError(422, `Invalid ${name}`);
  }
  return value;
}

export function parsePoints(value: unknown): Point[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new HttpError(422, "Invalid points");
  }
  const out: Point[] = [];
  for (const item of value) {
    if (!Array.isArray(item) || item.length < 2) throw new HttpError(422, "Invalid points");
    const x = Number(item[0]);
    const y = Number(item[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new HttpError(422, "Invalid points");
    out.push([x, y]);
  }
  return out;
}

export function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._ -]/g, "_").trim();
  return cleaned.length > 0 ? cleaned : "image";
}
