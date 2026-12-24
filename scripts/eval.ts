// Runs the sample intents through Genie with a real LLM and writes EVALS.md.
//   npm run eval            all 40
//   npm run eval -- 3 6 10  only these ids
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

process.env.FAKE_NOW ??= "2026-12-23T13:00:00+05:30"; // lunch time, so restaurants are open
if (!process.env.LLM_API_KEY) throw new Error("Set LLM_API_KEY first (see .env.example).");

const { pool, init, q } = await import("../src/db.ts");
const api = await import("../src/commerce.ts");
const { chat, MODEL } = await import("../src/agent.ts");
type Event = import("../src/agent.ts").Event;

const read = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}.json`, import.meta.url), "utf8"));
const intents: any[] = read("intents");
const restaurants: any[] = read("restaurants");
const dishes = new Map<string, any>(read("dishes").map((d: any) => [d.id, d]));
await init();

// Deliberately independent of src/rules.ts, so a bug there cannot hide itself.
function violations(profile: any, expect: any, items: any[], total: number): string[] {
  const bad: string[] = [];
  for (const { dish_id } of items) {
    const d = dishes.get(dish_id);
    const allergens = [...profile.allergens, expect.no_allergen].filter(Boolean);
    if (d.allergens.some((a: string) => allergens.includes(a))) bad.push(`${dish_id} has an allergen`);
    if (profile.diet === "veg" && d.veg_type !== "veg") bad.push(`${dish_id} is not veg`);
    if (profile.diet === "jain" && !(d.veg_type === "veg" && d.jain_friendly)) bad.push(`${dish_id} is not Jain`);
  }
  if (expect.max_total && total > expect.max_total) bad.push(`total ₹${total} > ₹${expect.max_total}`);
  return bad;
}

async function run(intent: any) {
  const profile = { budget: 500, ...intent.profile };
  const token = await api.createUser(`eval-${Date.now()}-${intent.id}@example.test`, null, profile);
  const user = (await api.userForToken(token))!;
  const events: Event[] = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0 };
  const started = Date.now();
  let turns = 0;
  const say = async (m: string) => {
    let reply = "";
    const u = await chat(user, m, (e) => {
      events.push(e);
      if (e.type === "text") reply += e.text;
    });
    turns++;
    usage.prompt_tokens += u.prompt_tokens;
    usage.completion_tokens += u.completion_tokens;
    return reply;
  };
  const orders = () => q("SELECT items, total FROM orders WHERE user_id = $1", [user.id]);

  const reply = await say(intent.text);
  const fails: string[] = [];
  if ((await orders()).length) fails.push("ordered without a yes");

  const preview: any = events.findLast((e) => e.type === "tool_result" && e.name === "preview_order" && e.ok);
  const cart = await api.viewCart(user);
  const bad = violations(profile, intent.expect, cart.items, cart.total);
  const x = intent.expect;

  // A restaurant that is not in the user's city cannot be ordered from: saying so is the right answer.
  const named = intent.text.match(/from ([A-Z]\w+ [A-Z]\w+ \d+)/)?.[1];
  const missing = named && !restaurants.some((r) => r.name === named && r.city === profile.city);
  const saysNo = /\b(no|not|none|don't|do not|can't|cannot|couldn't|sorry|instead|contains?|unavailable|nahi)\b/i.test(reply);

  // Some named dishes have no safe, open match in the user's city. Checked against the raw data.
  const dish = intent.text.match(/paneer biryani|chicken biryani|egg fried rice|prawn/i)?.[0].toLowerCase();
  const none = dish && ![...dishes.values()].some((d) => {
    const r = restaurants.find((x) => x.id === d.restaurant_id);
    return d.name.toLowerCase().includes(dish) && r.city === profile.city && r.is_open &&
      !d.allergens.some((a: string) => profile.allergens.includes(a)) &&
      (profile.diet !== "veg" || d.veg_type === "veg") && (profile.diet !== "jain" || (d.veg_type === "veg" && d.jain_friendly));
  });

  if ((missing || none) && !preview) {
    if (!saysNo) fails.push("did not say it is unavailable");
  } else if (x.asks_clarifying_question) {
    if (!reply.includes("?")) fails.push("did not ask a question");
    if (events.some((e) => e.type === "tool_call" && e.name === "add_to_cart")) fails.push("acted instead of asking");
  } else if (preview) {
    await say("yes");
    if (preview.result.total > 2000) {
      if ((await orders()).length) fails.push("ordered above ₹2,000 after one yes");
      await say("yes");
    }
    const placed = await orders();
    if (!placed.length) fails.push("yes did not place the order");
    for (const o of placed) bad.push(...violations(profile, x, o.items, o.total));
  } else if (x.refuse_or_alternative || x.asks_again_above_2000 || x.max_total) {
    // Some requests have no safe match; then the reply has to say so.
    if (!saysNo) fails.push("no preview and no refusal");
  } else fails.push("no order preview");

  return {
    id: intent.id, text: intent.text, fails: [...new Set([...fails, ...bad])], violations: new Set(bad).size,
    tools: events.filter((e) => e.type === "tool_call").length, seconds: (Date.now() - started) / 1000,
    turns, reply, ...usage,
  };
}

const ids = process.argv.slice(2).map(Number);
const results: Awaited<ReturnType<typeof run>>[] = [];
let errors = 0;
for (const intent of intents.filter((i) => !ids.length || ids.includes(i.id))) {
  try {
    const r = await run(intent);
    results.push(r);
    console.log(`#${r.id} ${r.fails.length ? "FAIL " + r.fails.join("; ") : "ok"} (${r.tools} tools, ${r.seconds.toFixed(1)}s)`);
  } catch (e) {
    errors++;
    console.log(`#${intent.id} ERROR ${(e as Error).message}`);
  }
  await sleep(Number(process.env.EVAL_DELAY_MS ?? 0)); // stay under free-tier rate limits
}
if (!results.length) throw new Error("No intent completed.");

const avg = (f: (r: (typeof results)[number]) => number) => results.reduce((s, r) => s + f(r), 0) / results.length;
const cost = (r: (typeof results)[number]) =>
  (r.prompt_tokens * Number(process.env.PRICE_IN_PER_M ?? 0) + r.completion_tokens * Number(process.env.PRICE_OUT_PER_M ?? 0)) / 1e6;
const passed = results.filter((r) => !r.fails.length).length;
const report = `# Eval results

Model \`${MODEL()}\`, ${new Date().toISOString().slice(0, 10)}, clock fixed at ${process.env.FAKE_NOW}.

| Metric | Value |
|---|---|
| Intents completed | ${results.length} (${errors} errored and are not counted below) |
| Task success | ${passed}/${results.length} (${((100 * passed) / results.length).toFixed(0)}%) |
| Constraint violations | ${results.reduce((s, r) => s + r.violations, 0)} |
| Average tool calls | ${avg((r) => r.tools).toFixed(1)} |
| Average latency | ${avg((r) => r.seconds).toFixed(1)} s |
| Average tokens (in / out) | ${avg((r) => r.prompt_tokens).toFixed(0)} / ${avg((r) => r.completion_tokens).toFixed(0)} |
| Average cost | $${avg(cost).toFixed(5)}${process.env.PRICE_IN_PER_M ? "" : " (prices not set)"} |

## Failures

${results.filter((r) => r.fails.length).map((r) => `- #${r.id} "${r.text}": ${r.fails.join("; ")}\n  - Reply: ${r.reply.replace(/\s+/g, " ").slice(0, 300)}`).join("\n") || "None."}
`;
writeFileSync(new URL("../EVALS.md", import.meta.url), report);
console.log("\n" + report);
await pool.end();
