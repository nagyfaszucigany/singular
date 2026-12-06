import { deleteProject, isValidId, renameProject, toSummary, withProject } from "@/lib/store";
import { fail, handle, HttpError, readJson } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const summary = await withProject(id, async (entry) => toSummary(entry));
    if (!summary) return fail(404, "Project not found");
    return Response.json(summary);
  });
}

export async function PATCH(req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const body = await readJson(req);
    const raw = body.name;
    if (typeof raw !== "string") throw new HttpError(422, "Invalid name");
    const name = raw.trim();
    if (name.length < 1 || name.length > 120) throw new HttpError(422, "Invalid name");
    const summary = await withProject(id, async (entry) => {
      await renameProject(entry, name);
      return toSummary(entry);
    });
    if (!summary) return fail(404, "Project not found");
    return Response.json(summary);
  });
}

export async function DELETE(_req: Request, ctx: Ctx) {
  return handle(async () => {
    const { id } = await ctx.params;
    if (!isValidId(id)) return fail(404, "Project not found");
    const found = await withProject(id, async () => true);
    if (!found) return fail(404, "Project not found");
    await deleteProject(id);
    return new Response(null, { status: 204 });
  });
}
