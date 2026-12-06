export const dynamic = "force-static";

const manifest = {
  name: "Image Eraser",
  short_name: "Eraser",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#0e0e11",
  theme_color: "#0e0e11",
  icons: [
    {
      src: "/icon.svg",
      sizes: "any",
      type: "image/svg+xml",
      purpose: "any",
    },
  ],
};

export function GET() {
  return new Response(JSON.stringify(manifest), {
    headers: {
      "Content-Type": "application/manifest+json",
      "Cache-Control": "no-cache",
    },
  });
}
