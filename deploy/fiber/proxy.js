const http = require("http");

const FIBER_HOST = "127.0.0.1";
const FIBER_PORT = 8229;
const LISTEN_PORT = 8227;

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }
  const options = {
    hostname: FIBER_HOST,
    port: FIBER_PORT,
    path: req.url,
    method: req.method,
    headers: req.headers
  };
  const proxyReq = http.request(options, (fiberRes) => {
    res.writeHead(fiberRes.statusCode, fiberRes.headers);
    fiberRes.pipe(res);
  });
  proxyReq.on("error", (err) => {
    res.writeHead(502, { "Content-Type": "text/plain" });
    res.end(err.message);
  });
  req.pipe(proxyReq);
});

server.listen(LISTEN_PORT, "0.0.0.0", () => {
  console.log("Fiber RPC proxy listening on 0.0.0.0:" + LISTEN_PORT);
});