import { createServer } from "node:http";

export function formatOrderTotal(subtotal, items) {
  if (items >= 5) {
    return subtotal - 20;
  }
  if (subtotal >= 100) {
    return subtotal - 10;
  }
  return subtotal;
}

export function isValidOrderId(id) {
  if (typeof id !== "string") {
    return false;
  }
  return id.length >= 6 && id.length <= 20;
}

export function routeStatus(pathname) {
  if (pathname === "/health") {
    return 200;
  }
  if (pathname === "/orders") {
    return 200;
  }
  return 404;
}

export function shippingFee(total, express) {
  if (express) {
    return total >= 150 ? 5 : 15;
  }
  return total >= 75 ? 0 : 8;
}

export function createApp(repo) {
  return createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/orders") {
      const rows = await repo.listOrders();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ orders: rows }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}
