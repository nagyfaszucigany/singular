import { applySelection, assistBrushSelection, assistTapSelection } from "@/lib/ops";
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
    const method = body.method === "tap" || body.method === "brush" ? body.method : null;
    if (!method) throw new HttpError(422, "Invalid method");
    const action = body.action === "erase" || body.action === "restore" ? body.action : null;
    if (!action) throw new HttpError(422, "Invalid action");
    const toleranceRaw = body.tolerance === undefined ? 30 : num(body.tolerance, "tolerance");
    if (toleranceRaw < 0 || toleranceRaw > 100) throw new HttpError(422, "Invalid tolerance");
    const diameterRaw = body.diameter === undefined ? 25 : num(body.diameter, "diameter");
    if (diameterRaw <= 0) throw new HttpError(422, "Invalid diameter");
    const points = parsePoints(body.points);
    const result = await withProject(id, async (entry) => {
      const selection =
        method === "tap"
          ? await assistTapSelection(entry, points[0][0], points[0][1], toleranceRaw)
          : await assistBrushSelection(entry, points, diameterRaw);
      const next = applySelection(entry, selection, action);
      const changed = await commitMask(entry, next);
      return { summary: toSummary(entry), changed };
    });
    if (!result) return fail(404, "Project not found");
    return Response.json({ ...result.summary, changed: result.changed });
  });
}
