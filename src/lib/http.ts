export function binaryResponse(
  data: Buffer,
  contentType: string,
  cacheControl: string,
  extra?: Record<string, string>,
): Response {
  const body = new Uint8Array(data.byteLength);
  body.set(data);
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
  };
  if (extra) {
    for (const key of Object.keys(extra)) headers[key] = extra[key];
  }
  return new Response(body, { headers });
}
