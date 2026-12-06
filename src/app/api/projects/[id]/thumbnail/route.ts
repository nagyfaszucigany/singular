import { binaryResponse } from "@/lib/http";
import { composeRgba, encodeThumbnail } from "@/lib/imaging";
import { isValidId, withProject } from "@/lib/store";
import { fail, handle } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const buffer = await withProject(id, async (entry) => {
      const rgba = composeRgba(entry.rgb, entry.mask);
      return encodeThumbnail(rgba, entry.meta.width, entry.meta.height);
    });
    if (!buffer) return fail(404, "Project not found");
    return binaryResponse(buffer, "image/png", "no-store");
  });
}
