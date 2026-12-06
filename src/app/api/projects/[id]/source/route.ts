import { binaryResponse } from "@/lib/http";
import { isValidId, sourcePng, withProject } from "@/lib/store";
import { fail, handle } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const buffer = await withProject(id, async (entry) => sourcePng(entry));
    if (!buffer) return fail(404, "Project not found");
    return binaryResponse(buffer, "image/png", "public, max-age=31536000, immutable");
  });
}
