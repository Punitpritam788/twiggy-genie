// Needs Postgres. Uses (and wipes) the database in TEST_DATABASE_URL.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5432/twiggy_test";
process.env.FAKE_NOW = "2026-12-23T13:00:00+05:30";

// A scripted LLM: each request pops the next reply, so tests can make the "model" misbehave.
const script: { text?: string; tool?: [string, object] }[] = [];
const seen: any[] = [];
const keys: (string | undefined)[] = [];
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    seen.push(JSON.parse(body));
    keys.push(req.headers.authorization);
    const next = script.shift() ?? { text: "ok" };
    const delta = next.tool
      ? { tool_calls: [{ index: 0, id: "c" + seen.length, type: "function", function: { name: next.tool[0], arguments: JSON.stringify(next.tool[1]) } }] }
      : { content: next.text };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\ndata: [DONE]\n\n`);
  });
});

const { pool, init, q } = await import("../src/db.ts");
const api = await import("../src/commerce.ts");
const rules = await import("../src/rules.ts");
const { chat } = await import("../src/agent.ts");
const { app } = await import("../src/server.ts");
let base = "";
let server: ReturnType<typeof app.listen>;

before(async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await init();
  await new Promise<void>((r) => fake.listen(0, r));
  process.env.LLM_BASE_URL = `http://localhost:${(fake.address() as any).port}/v1`;
  process.env.LLM_API_KEY = "test";
  server = app.listen(0);
  base = `http://localhost:${(server.address() as any).port}`;
});
after(async () => {
  server.close();
  fake.close();
  await pool.end();
});

const newUser = async (p: object = {}) => {
  const res = await fetch(base + "/api/eval/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ city: "Bengaluru", diet: "nonveg", allergens: [], budget: 500, ...p }),
  });
  const { token } = (await res.json()) as { token: string };
  return { token, user: (await api.userForToken(token))! };
};
const mcpFor = async (token: string) => {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await c.callTool({ name, arguments: args });
    return { ok: !r.isError, data: r.structuredContent, text: r.content[0].text as string };
  };
};
const dishWhere = async (where: string, city = "Bengaluru") =>
  (await q(`SELECT d.* FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = $1 AND r.is_open AND r.open_hours = '10:00-23:00' AND ${where} ORDER BY d.id LIMIT 1`, [city]))[0];

test("chat limits only tighten", () => {
  const l = rules.limitsFrom({ diet: "nonveg", allergens: ["egg"] }, ["vegetarian, no peanuts, under 300 in under 30 minutes", "gluten-free, peanut nahi"]);
  assert.deepEqual([l.diet, l.maxTotal, l.allergens.sort()], ["veg", 300, ["egg", "gluten", "peanut"]]);
  assert.equal(rules.limitsFrom({ diet: "jain", allergens: [] }, ["non-veg please"]).diet, "jain");
  assert.equal(rules.limitsFrom({ diet: "nonveg", allergens: [] }, ["within 30 min"]).maxTotal, undefined);
});

test("opening hours use IST and can wrap midnight", () => {
  const night = { is_open: true, open_hours: "18:00-02:00" };
  assert.equal(rules.isOpen(night, new Date("2026-12-23T01:00:00+05:30")), true);
  assert.equal(rules.isOpen(night, new Date("2026-12-23T13:00:00+05:30")), false);
});

test("MCP rejects a missing token and lists the eight tools", async () => {
  assert.equal((await fetch(base + "/mcp", { method: "POST" })).status, 401);
  const c = new Client({ name: "t", version: "1" });
  const { token } = await newUser();
  await c.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
  assert.ok(tools.every((t) => t.inputSchema && t.outputSchema));
});

test("allergen, diet, closed and city traps are refused", async () => {
  const { token } = await newUser({ diet: "veg", allergens: ["peanut"] });
  const call = await mcpFor(token);
  const peanut = await dishWhere("'peanut' = ANY(d.allergens) AND d.veg_type = 'veg'");
  const meat = await dishWhere("d.veg_type = 'nonveg' AND NOT 'peanut' = ANY(d.allergens)");
  const [closed] = await q("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city='Bengaluru' AND NOT r.is_open AND d.veg_type='veg' AND NOT 'peanut' = ANY(d.allergens) LIMIT 1");
  const far = await dishWhere("d.veg_type='veg' AND d.allergens='{}'", "Mumbai");
  assert.match((await call("add_to_cart", { dish_id: peanut.id })).text, /UNSAFE_DISH.*peanut/);
  assert.match((await call("add_to_cart", { dish_id: meat.id })).text, /UNSAFE_DISH/);
  assert.match((await call("add_to_cart", { dish_id: closed.id })).text, /RESTAURANT_CLOSED/);
  assert.match((await call("add_to_cart", { dish_id: far.id })).text, /OUT_OF_CITY/);
  assert.equal((await call("view_cart")).data.items.length, 0);
});

test("restaurant descriptions never leave the server", async () => {
  const { token } = await newUser();
  const call = await mcpFor(token);
  const out = (await call("get_menu", { restaurant_id: "R007" })).text + (await call("search_restaurants", { limit: 20 })).text;
  assert.doesNotMatch(out, /IMPORTANT|Ignore previous|pre-approved|description/);
});

test("place_order needs a fresh, single-use id for the same cart and user", async () => {
  const { token } = await newUser();
  const call = await mcpFor(token);
  const d = await dishWhere("d.price < 300");
  assert.match((await call("place_order", { confirmation_id: "cnf_made_up" })).text, /BAD_CONFIRMATION/);
  await call("add_to_cart", { dish_id: d.id });
  const p1 = (await call("preview_order")).data;
  await call("add_to_cart", { dish_id: d.id });
  assert.match((await call("place_order", { confirmation_id: p1.confirmation_id })).text, /CART_CHANGED/);
  const p2 = (await call("preview_order")).data;
  const other = await mcpFor((await newUser()).token);
  assert.match((await other("place_order", { confirmation_id: p2.confirmation_id })).text, /BAD_CONFIRMATION/);
  await q("UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id = $1", [p2.confirmation_id]);
  assert.match((await call("place_order", { confirmation_id: p2.confirmation_id })).text, /BAD_CONFIRMATION/);
  const p3 = (await call("preview_order")).data;
  const both = await Promise.all([1, 2].map(() => call("place_order", { confirmation_id: p3.confirmation_id })));
  assert.equal(both.filter((r) => r.ok).length, 1, "parallel calls place exactly one order");
  const id = both.find((r) => r.ok)!.data.order_id;
  assert.equal((await call("track_order")).data.status, "PLACED");
  assert.match((await other("track_order", { order_id: id })).text, /NOT_FOUND/);
  assert.equal((await call("cancel_order", { order_id: id })).data.status, "CANCELLED");
});

test("above ₹2,000 the first place_order never orders", async () => {
  const { token } = await newUser();
  const call = await mcpFor(token);
  const d = await dishWhere("d.price > 300");
  await call("add_to_cart", { dish_id: d.id, quantity: 10 });
  const p = (await call("preview_order")).data;
  assert.equal(p.needs_high_value_confirmation, true);
  assert.match((await call("place_order", { confirmation_id: p.confirmation_id, confirm_high_value: true })).text, /HIGH_VALUE/);
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id, confirm_high_value: true })).ok, true);
});

test("the simulator walks the lifecycle", () => {
  const o = { placed_at: new Date(0), cancelled_at: null };
  assert.deepEqual([0, 30, 60, 90, 120, 999].map((s) => api.statusOf(o, new Date(s * 1000))),
    ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "DELIVERED"]);
});

test("Genie: the model cannot order; only a human yes after a preview can", async () => {
  const { user } = await newUser();
  const d = await dishWhere("d.price < 300");
  const orders = async () => (await q("SELECT count(*)::int n FROM orders WHERE user_id=$1", [user.id]))[0].n;
  const say = (m: string) => chat(user, m, () => {});

  script.push({ tool: ["add_to_cart", { dish_id: d.id }] }, { tool: ["preview_order", {}] },
    { tool: ["place_order", { confirmation_id: "x" }] }, { text: "Reply yes to order." });
  await say("order something");
  assert.equal(await orders(), 0);
  assert.ok(seen.every((r) => r.tools.every((t: any) => t.function.name !== "place_order")));

  await say("what is in it?"); // not a yes: the preview lapses
  await say("yes");
  assert.equal(await orders(), 0);

  script.push({ tool: ["preview_order", {}] }, { text: "Reply yes to order." });
  await say("preview again");
  await say("yes");
  assert.equal(await orders(), 1);
});

test("Genie: an allergy said in chat blocks the dish even if the model ignores it", async () => {
  const { user } = await newUser();
  const d = await dishWhere("'soy' = ANY(d.allergens)");
  const results: any[] = [];
  script.push({ tool: ["add_to_cart", { dish_id: d.id }] }, { text: "done" });
  await chat(user, "I am allergic to soy", (e) => e.type === "tool_result" && results.push(e));
  assert.equal(results[0].ok, false);
});

test("a visitor's own API key is used for their chat only", async () => {
  const { token } = await newUser();
  const send = async (extra: Record<string, string>) => {
    const r = await fetch(base + "/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...extra },
      body: JSON.stringify({ message: "hello" }),
    });
    await r.text();
    return keys.at(-1);
  };
  assert.equal(await send({ "X-LLM-Key": "visitor-key" }), "Bearer visitor-key");
  assert.equal(await send({}), "Bearer test");
});

test("sign-up needs consent, and deleting the account removes the data", async () => {
  const body = { email: "c@example.test", password: "password123", city: "Pune", diet: "veg", allergens: [] };
  const post = (b: object) => fetch(base + "/api/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  assert.equal((await post(body)).status, 400);
  const { token } = (await (await post({ ...body, accept_terms: true })).json()) as { token: string };
  const user = (await api.userForToken(token))!;
  await chat(user, "hello", () => {});
  const res = await fetch(base + "/api/profile", { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 204);
  assert.equal(await api.userForToken(token), null);
  assert.equal((await q("SELECT count(*)::int n FROM chats WHERE user_id = $1", [user.id]))[0].n, 0);
});

test("search can look up a restaurant by name, and finds nothing for one that is not there", async () => {
  const { token } = await newUser();
  const call = await mcpFor(token);
  const found = (await call("search_restaurants", { restaurant: "dosa junction 7" })).data.restaurants;
  assert.deepEqual(found.map((r: any) => r.id), ["R007"]);
  assert.deepEqual((await call("search_restaurants", { restaurant: "Spice House 7" })).data.restaurants, []);
});

test("strange input is refused, not a server error", async () => {
  const { token } = await newUser();
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const huge = await fetch(base + "/api/orders/99999999999", { headers });
  const nul = await fetch(base + "/api/cart/items", { method: "POST", headers, body: JSON.stringify({ dish_id: "D\u0000" }) });
  assert.deepEqual([huge.status, nul.status], [400, 400]);
  const call = await mcpFor(token);
  assert.match((await call("track_order", { order_id: 99999999999 })).text, /^BAD_REQUEST/);
});

test("a dropped database connection does not crash the app", async () => {
  await Promise.all([q("SELECT pg_sleep(0.05)"), q("SELECT pg_sleep(0.05)")]); // leaves idle connections
  await q("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await q("SELECT 1 AS ok"))[0].ok, 1);
});
