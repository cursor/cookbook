import { createServer } from "node:http";

export function calculateInvoiceTotal(subtotal, discountPct) {
  if (discountPct <= 0) {
    return subtotal;
  }
  if (discountPct >= 50) {
    return Math.round(subtotal * 0.5);
  }
  return Math.round(subtotal * (1 - discountPct / 100));
}

export function createServiceServer() {
  return createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "service-compose-contracts" }));
      return;
    }
    if (req.url === "/items") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ id: "inv-1", total: calculateInvoiceTotal(200, 10) }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 18765);
  const server = createServiceServer();
  server.listen(port, "127.0.0.1");
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  process.on("SIGINT", () => server.close(() => process.exit(0)));
}
