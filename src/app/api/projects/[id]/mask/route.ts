import { binaryResponse } from "@/lib/http";
import { isValidId, maskPng, withProject } from "@/lib/store";
import { fail, handle, HttpError } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const url = new URL(req.url);
    const raw = url.searchParams.get("index");
    const buffer = await withProject(id, async (entry) => {
      let index = entry.meta.historyIndex;
      if (raw !== null && raw !== "") {
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed >= entry.meta.historyLength) {
          throw new HttpError(422, "Invalid index");
        }
        index = parsed;
      }
      return maskPng(entry, index);
    });
    if (!buffer) return fail(404, "Project not found");
    return binaryResponse(buffer, "image/png", "no-store");
  });
}
