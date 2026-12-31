import { existsSync } from "node:fs";

// Preview the static export against the checkout's original archive.
if (!existsSync("out/index.html")) throw new Error("Run bun run build first");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const path = pathname === "/" ? "/index.html" : pathname;
    const raw = /^\/runs\/(?:index\.json|[\w.-]+\/(?:evidence\/\d+\.json|[\w.-]+\.(?:json|jsonl|csv)))$/.test(path);
    const file = Bun.file((raw ? "public" : "out") + path);
    if (await file.exists()) {
      if (path === "/opengraph-image") return new Response(file, { headers: { "Content-Type": "image/png" } });
      return new Response(file);
    }
    const html = Bun.file("out" + path + ".html");
    if (await html.exists()) return new Response(html);
    return new Response(Bun.file("out/404.html"), { status: 404 });
  },
});
console.log(server.url.href);
