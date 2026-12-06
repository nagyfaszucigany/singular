import { gotoHistory, isValidId, toSummary, withProject } from "@/lib/store";
import { fail, handle, HttpError, readJson } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const body = await readJson(req);
    const action = body.action;
    if (action !== "undo" && action !== "redo" && action !== "goto") {
      throw new HttpError(422, "Invalid action");
    }
    let target = 0;
    if (action === "undo") target = -1;
    else if (action === "redo") target = 1;
    else {
      if (typeof body.index !== "number" || !Number.isInteger(body.index)) {
        throw new HttpError(422, "Invalid index");
      }
      target = body.index;
    }
    const result = await withProject(id, async (entry) => {
      const before = entry.meta.historyIndex;
      let after = before;
      if (action === "undo") after = Math.max(0, before - 1);
      else if (action === "redo") after = Math.min(entry.meta.historyLength - 1, before + 1);
      else after = Math.max(0, Math.min(entry.meta.historyLength - 1, target));
      const moved = await gotoHistory(entry, after);
      return { summary: toSummary(entry), changed: moved && after !== before };
    });
    if (!result) return fail(404, "Project not found");
    return Response.json({ ...result.summary, changed: result.changed });
  });
}
