import { binaryResponse } from "@/lib/http";
import { composeRgba, encodeJpeg, encodePngRgba, encodeWebp, flattenOnBackground } from "@/lib/imaging";
import { isValidId, withProject } from "@/lib/store";
import { fail, handle, HttpError, sanitizeFilename } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

function parseHex(value: string): [number, number, number] {
  const clean = value.replace("#", "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) throw new HttpError(422, "Invalid background");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export async function GET(req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const url = new URL(req.url);
    const rawFormat = (url.searchParams.get("format") || "png").toLowerCase();
    const format = rawFormat === "jpg" ? "jpeg" : rawFormat;
    if (format !== "png" && format !== "webp" && format !== "jpeg") {
      throw new HttpError(422, "Invalid format");
    }
    const rawQuality = Number(url.searchParams.get("quality") ?? "92");
    const quality = Number.isFinite(rawQuality) ? Math.max(1, Math.min(100, Math.round(rawQuality))) : 92;
    const background = parseHex(url.searchParams.get("background") || "ffffff");
    const requested = url.searchParams.get("filename");
    const ext = format === "jpeg" ? "jpg" : format;
    const result = await withProject(id, async (entry) => {
      const base = sanitizeFilename(requested && requested.length > 0 ? requested : entry.meta.name);
      const rgba = composeRgba(entry.rgb, entry.mask);
      let buffer: Buffer;
      let contentType: string;
      if (format === "png") {
        buffer = await encodePngRgba(rgba, entry.meta.width, entry.meta.height);
        contentType = "image/png";
      } else if (format === "webp") {
        buffer = await encodeWebp(rgba, entry.meta.width, entry.meta.height, quality);
        contentType = "image/webp";
      } else {
        const flat = flattenOnBackground(entry.rgb, entry.mask, background);
        buffer = await encodeJpeg(flat, entry.meta.width, entry.meta.height, quality);
        contentType = "image/jpeg";
      }
      return {
        buffer,
        contentType,
        ascii: base.replace(/[^\x20-\x7e]/g, "_"),
        encoded: encodeURIComponent(base + "." + ext),
      };
    });
    if (!result) return fail(404, "Project not found");
    return binaryResponse(result.buffer, result.contentType, "no-store", {
      "Content-Disposition": `attachment; filename="${result.ascii}.${ext}"; filename*=UTF-8''${result.encoded}`,
    });
  });
}
