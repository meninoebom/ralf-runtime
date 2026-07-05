const server = Bun.serve({
  port: parseInt(process.env.RALF_TRANSLATOR_PORT ?? "3200", 10),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(Bun.file(import.meta.dir + "/../index.html"), {
        headers: { "Content-Type": "text/html" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`Ralf Tone.js Translator UI at http://localhost:${server.port}`);
