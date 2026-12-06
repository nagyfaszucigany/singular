import fs from "node:fs";
import path from "node:path";

const SHELL_PATH = path.join(process.cwd(), "public", "app.html");

export function readShell(): string {
  return fs.readFileSync(SHELL_PATH, "utf8");
}

export function shellResponse(): Response {
  return new Response(readShell(), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}
