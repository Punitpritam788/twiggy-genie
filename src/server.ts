import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { chat, resetChat } from "./agent.ts";
import * as api from "./commerce.ts";
import { init, isBadInput } from "./db.ts";
import { buildMcpServer } from "./mcp.ts";
import { ALLERGENS, DIETS } from "./rules.ts";

const credentials = z.object({ email: z.string().email().max(200), password: z.string().min(8).max(200) });
const profile = z.object({
  city: z.string().max(40),
  diet: z.enum(DIETS),
  // An unknown allergen is rejected, never silently ignored.
  allergens: z.array(z.enum(ALLERGENS)).default([]),
  budget: z.number().int().positive().max(100_000).default(500),
  address: z.string().min(1).max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
const orderId = (s: unknown) => z.coerce.number().int().positive().parse(s);

export const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));
app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

// shortcut: in-memory counters, move to the database if we ever run more than one instance
const hits = new Map<string, { n: number; reset: number }>();
const limit = (name: string, perMinute: number, key = (req: Request) => req.ip ?? "") =>
  (req: Request, _res: Response, next: NextFunction) => {
    const k = `${name}:${key(req)}`;
    let h = hits.get(k);
    if (!h || h.reset < Date.now()) hits.set(k, (h = { n: 0, reset: Date.now() + 60_000 }));
    if (++h.n > perMinute) return next(new api.Err("RATE_LIMITED", "Too many requests, try again in a minute.", 429));
    next();
  };

async function auth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  const user = token ? await api.userForToken(token) : null;
  if (!user) {
    res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "UNAUTHORIZED", message: "Send a valid bearer token." });
    return;
  }
  res.locals.user = user;
  next();
}

app.post("/api/signup", limit("auth", 20), async (req, res) => {
  const { email, password, accept_terms: _, ...p } = credentials.merge(profile).extend({ accept_terms: z.literal(true) }).parse(req.body);
  res.json({ token: await api.createUser(email, password, p) });
});
app.post("/api/login", limit("auth", 20), async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  res.json({ token: await api.login(email, password) });
});
// Required by the competition's automated tests: a fresh user with the given profile.
app.post("/api/eval/token", limit("eval", Number(process.env.EVAL_TOKENS_PER_MINUTE ?? 60)), async (req, res) => {
  res.json({ token: await api.createUser(`eval-${randomUUID()}@example.test`, null, profile.parse(req.body)) });
});

// --- MCP: stateless Streamable HTTP, one server per request, bound to the token's user ---
app.all("/mcp", auth, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).set("Allow", "POST").end();
    return;
  }
  const server = buildMcpServer(res.locals.user);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// --- Commerce API over HTTP ---
const r = express.Router();
r.use(auth);
const u = (res: Response) => res.locals.user as api.User;
const lim = (res: Response) => api.profileLimits(u(res));

r.get("/profile", (_req, res) => void res.json(u(res)));
r.delete("/profile", async (_req, res) => {
  await api.deleteAccount(u(res));
  res.status(204).end();
});
r.put("/profile", async (req, res) => void res.json(await api.updateProfile(u(res), profile.parse(req.body))));
r.get("/restaurants", async (req, res) => {
  const n = z.coerce.number().optional();
  const f = z.object({
    query: z.string().max(80).optional(), restaurant: z.string().max(80).optional(), cuisine: z.string().max(40).optional(),
    veg_only: z.stringbool().optional(), max_price: n, min_rating: n, max_eta_minutes: n, min_spice: n, max_spice: n, limit: n,
  }).parse(req.query);
  res.json(await api.searchRestaurants(u(res), lim(res), f));
});
r.get("/restaurants/:id/menu", async (req, res) => void res.json(await api.getMenu(u(res), lim(res), String(req.params.id))));
r.get("/cart", async (_req, res) => void res.json(await api.viewCart(u(res))));
r.post("/cart/items", async (req, res) => {
  const a = z.object({
    dish_id: z.string(), quantity: z.number().int().min(1).max(50).optional(),
    set_quantity: z.number().int().min(0).max(50).optional(), replace_cart: z.boolean().optional(),
  }).parse(req.body);
  res.json(await api.addToCart(u(res), lim(res), a));
});
r.post("/orders/preview", async (_req, res) => void res.json(await api.previewOrder(u(res), lim(res))));
r.post("/orders", async (req, res) => {
  const a = z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional() }).parse(req.body);
  res.json(await api.placeOrder(u(res), lim(res), a.confirmation_id, a.confirm_high_value));
});
r.get("/orders/latest", async (_req, res) => void res.json(await api.trackOrder(u(res))));
r.get("/orders/:id", async (req, res) => void res.json(await api.trackOrder(u(res), orderId(req.params.id))));
r.post("/orders/:id/cancel", async (req, res) => void res.json(await api.cancelOrder(u(res), orderId(req.params.id))));

const sse = (res: Response) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  return (data: unknown) => void res.write(`data: ${JSON.stringify(data)}\n\n`);
};

// Live tracking: push each status change until the order ends.
r.get("/orders/:id/events", async (req, res) => {
  const id = orderId(req.params.id);
  let order = await api.trackOrder(u(res), id);
  const send = sse(res);
  send(order);
  let last = order.status;
  const done = () => last === "DELIVERED" || last === "CANCELLED";
  const timer = setInterval(async () => {
    try {
      order = await api.trackOrder(u(res), id);
      if (order.status !== last) send(order), (last = order.status);
      if (done()) res.end();
    } catch {
      res.end();
    }
  }, 2000);
  res.on("close", () => clearInterval(timer));
  if (done()) res.end();
});

r.post("/chat", limit("chat", 20, (req) => req.headers.authorization ?? ""), async (req, res) => {
  const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(req.body);
  const send = sse(res);
  try {
    await chat(u(res), message, send, req.get("x-llm-key")?.slice(0, 300));
  } catch (e: any) {
    // Log the message only: provider error objects can echo request details.
    console.error("chat failed:", e.status ?? "", e.name);
    const why = e.status === 429 ? "The model's usage limit is reached. Try later, or add your own API key."
      : [400, 401, 403].includes(e.status) ? "The model rejected the request. Check your API key."
      : "Genie is unavailable right now. Please try again.";
    send({ type: "error", message: why });
  }
  res.end();
});
r.delete("/chat", async (_req, res) => {
  await resetChat(u(res));
  res.status(204).end();
});
app.use("/api", r);

app.use((e: any, _req: Request, res: Response, _next: NextFunction) => {
  if (e instanceof z.ZodError) return void res.status(400).json({ error: "BAD_REQUEST", message: z.prettifyError(e) });
  if (e instanceof api.Err) return void res.status(e.status).json({ error: e.code, message: e.message });
  if (e.status && e.status < 500) return void res.status(e.status).json({ error: "BAD_REQUEST", message: "Could not read the request." });
  if (isBadInput(e)) return void res.status(400).json({ error: "BAD_REQUEST", message: "Could not read the request." });
  console.error(e);
  res.status(500).json({ error: "INTERNAL", message: "Something went wrong." });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await init();
  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, () => console.log(`Twiggy Genie on http://localhost:${port}`));
}
