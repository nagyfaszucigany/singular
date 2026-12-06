import { computeStrokeMask } from "@/lib/ops";
import { commitMask, isValidId, toSummary, withProject } from "@/lib/store";
import { fail, handle, HttpError, num, parsePoints, readJson } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const body = await readJson(req);
    const mode = body.mode === "erase" || body.mode === "restore" ? body.mode : null;
    if (!mode) throw new HttpError(422, "Invalid mode");
    const diameter = num(body.diameter, "diameter");
    if (diameter <= 0) throw new HttpError(422, "Invalid diameter");
    const opacity = num(body.opacity, "opacity");
    if (opacity < 0 || opacity > 100) throw new HttpError(422, "Invalid opacity");
    const hardness = num(body.hardness, "hardness");
    if (hardness < 1 || hardness > 100) throw new HttpError(422, "Invalid hardness");
    const points = parsePoints(body.points);
    const result = await withProject(id, async (entry) => {
      const next = computeStrokeMask(entry, { mode, diameter, opacity, hardness, points });
      const changed = await commitMask(entry, next);
      return { summary: toSummary(entry), changed };
    });
    if (!result) return fail(404, "Project not found");
    return Response.json({ ...result.summary, changed: result.changed });
  });
}
