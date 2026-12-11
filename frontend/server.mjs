// ArisanVault frontend server — zero dependencies, Node >= 18.
//
//   just frontend            (from the repo root, or: node frontend/server.mjs)
//
// Serves index.html and /deployment.json (the repo-root
// deployment-preprod.json written by the deploy script; a "pending"
// placeholder until then). The page itself talks straight to Koios' public
// preprod API, so no API key is needed to view live circle state.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const deploymentPath = join(here, "..", "deployment-preprod.json");
const port = Number(process.env.PORT ?? 4173);

const server = createServer((req, res) => {
  if (req.url === "/deployment.json") {
    const body = existsSync(deploymentPath)
      ? readFileSync(deploymentPath, "utf-8")
      : JSON.stringify({ network: "preprod", pending: true });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
    return;
  }
  if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(readFileSync(join(here, "index.html"), "utf-8"));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

server.listen(port, () => {
  console.log(`ArisanVault frontend → http://localhost:${port} (Cardano preprod)`);
});
