// Fault-injecting reverse proxy for the e2e resume test (not used in prod).
// Forwards to the cliproxy; MODE (read from MODE_FILE on every request):
//   pass            forward everything
//   drop1           kill the first streaming response after a few chunks
//   outage:<sec>    kill every request for <sec> seconds from first hit
import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";

const PORT = Number(process.env.PORT || 18080);
const UPSTREAM = new URL(process.env.UPSTREAM || "https://cliproxy.agenteconecta.store");
const MODE_FILE = process.env.MODE_FILE || "/tmp/fault-proxy.mode";
let dropped = false;
let outageUntil = 0;
let outageMode = "";

function mode() {
  try {
    return readFileSync(MODE_FILE, "utf8").trim();
  } catch {
    return "pass";
  }
}

http
  .createServer((req, res) => {
    const m = mode();
    const stamp = new Date().toISOString();
    if (m.startsWith("outage:")) {
      if (outageMode !== m) {
        outageMode = m;
        outageUntil = Date.now() + Number(m.split(":")[1]) * 1000;
      }
      if (Date.now() < outageUntil) {
        console.log(`${stamp} OUTAGE kill ${req.method} ${req.url}`);
        req.socket.destroy();
        return;
      }
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const up = https.request(
        {
          hostname: UPSTREAM.hostname,
          port: 443,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: UPSTREAM.hostname, "content-length": body.length },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          const streaming = String(upRes.headers["content-type"] || "").includes("event-stream");
          let n = 0;
          upRes.on("data", (c) => {
            n += 1;
            res.write(c);
            if (streaming && m === "drop1" && !dropped && n >= 3) {
              dropped = true;
              console.log(`${stamp} DROP stream after ${n} chunks ${req.url}`);
              upRes.destroy();
              res.socket?.destroy();
            }
          });
          upRes.on("end", () => res.end());
          upRes.on("error", () => res.socket?.destroy());
        },
      );
      up.on("error", (e) => {
        console.log(`${stamp} upstream error ${e.message}`);
        res.socket?.destroy();
      });
      up.end(body);
      console.log(`${stamp} ${m} ${req.method} ${req.url}`);
    });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`fault-proxy on ${PORT} -> ${UPSTREAM.href}`));
