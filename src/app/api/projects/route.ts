import { createProject, listProjects, toSummary } from "@/lib/store";
import { handle, HttpError } from "@/lib/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return handle(async () => Response.json(await listProjects()));
}

export async function POST(req: Request) {
  return handle(async () => {
    const form = await req.formData().catch(() => null);
    const file = form ? form.get("file") : null;
    if (!file || typeof file === "string") throw new HttpError(400, "Empty upload");
    const buffer = Buffer.from(await file.arrayBuffer());
    if (buffer.length === 0) throw new HttpError(400, "Empty upload");
    try {
      const entry = await createProject(buffer, file.name || "Untitled Project");
      return Response.json(toSummary(entry), { status: 201 });
    } catch {
      throw new HttpError(415, "Unsupported or unreadable image");
    }
  });
}
