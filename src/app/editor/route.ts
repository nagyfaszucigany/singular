import { shellResponse } from "@/lib/shell";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET() {
  return shellResponse();
}
