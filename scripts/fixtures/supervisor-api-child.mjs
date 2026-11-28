import http from "node:http";
process.on("SIGUSR2", () => { while (true) {} });
http.createServer((req, res) => {
  if (req.url === "/api/ping") { res.writeHead(204); res.end(); return; }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ environment: process.env.NODE_ENV, gcEnabled: typeof global.gc === "function" }));
}).listen(Number(process.env.PORT), "127.0.0.1");
