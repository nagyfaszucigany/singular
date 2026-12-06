import { computeRemoveBackgroundMask } from "@/lib/ops";
import { commitMask, isValidId, toSummary, withProject } from "@/lib/store";
import { fail, handle } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(_req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const result = await withProject(id, async (entry) => {
      const next = await computeRemoveBackgroundMask(entry);
      const changed = await commitMask(entry, next);
      return { summary: toSummary(entry), changed };
    });
    if (!result) return fail(404, "Project not found");
    return Response.json({ ...result.summary, changed: result.changed });
  });
}
