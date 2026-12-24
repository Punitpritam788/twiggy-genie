// The MCP tools. Used both by the remote /mcp endpoint and, in-process, by Genie.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as api from "./commerce.ts";
import { isBadInput } from "./db.ts";
import type { Limits } from "./rules.ts";

const item = z.object({ dish_id: z.string(), name: z.string(), quantity: z.number(), price: z.number(), line_total: z.number() });
const cart = {
  restaurant: z.object({ id: z.string(), name: z.string() }).nullable(),
  items: z.array(item), total: z.number(), eta_minutes: z.number().nullable(),
};
const order = {
  order_id: z.number(), status: z.string(), restaurant: z.string(), items: z.array(item),
  total: z.number(), address: z.string(), eta_minutes: z.number(), placed_at: z.string(),
};
const dish = z.object({ id: z.string(), name: z.string(), price: z.number(), veg_type: z.string(), spice_level: z.number(), allergens: z.array(z.string()), eta_minutes: z.number() });
const restaurant = z.object({ id: z.string(), name: z.string(), cuisine: z.string(), rating: z.number(), eta_minutes: z.number(), dishes: z.array(dish) });
const menuDish = dish.extend({ jain_friendly: z.boolean(), rating: z.number(), allowed: z.boolean(), blocked_reason: z.string().nullable() });

export function buildMcpServer(user: api.User, limits: Limits = api.profileLimits(user)) {
  const server = new McpServer({ name: "twiggy", version: "1.0.0" });

  function tool(name: string, description: string, inputSchema: z.ZodRawShape, outputSchema: z.ZodRawShape, run: (args: any) => Promise<object>) {
    server.registerTool(name, { description, inputSchema, outputSchema }, async (args: any) => {
      try {
        const out = (await run(args)) as Record<string, unknown>;
        return { content: [{ type: "text" as const, text: JSON.stringify(out) }], structuredContent: out };
      } catch (e) {
        const bad = isBadInput(e);
        if (!(e instanceof api.Err) && !bad) console.error(e);
        const text = e instanceof api.Err ? `${e.code}: ${e.message}` : bad ? "BAD_REQUEST: a value could not be read" : "INTERNAL: something went wrong";
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    });
  }

  tool("search_restaurants",
    "Search open restaurants in the user's city. Returns only dishes safe for this user's diet and allergies, with matching dish ids. All filters are optional.",
    {
      query: z.string().max(80).optional().describe("Words that must appear in the dish name, e.g. 'biryani'"),
      restaurant: z.string().max(80).optional().describe("Restaurant name, or part of it"),
      cuisine: z.string().max(40).optional().describe("South Indian, North Indian, Chinese, Biryani, Street Food, Healthy, Seafood or Desserts"),
      veg_only: z.boolean().optional(), max_price: z.number().positive().optional().describe("Max price of one dish, rupees"),
      min_rating: z.number().min(0).max(5).optional(), max_eta_minutes: z.number().positive().optional(),
      min_spice: z.number().int().min(1).max(5).optional().describe("4 for spicy"), max_spice: z.number().int().min(1).max(5).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    },
    { restaurants: z.array(restaurant) },
    async (a) => ({ restaurants: await api.searchRestaurants(user, limits, a) }));

  tool("get_menu", "Full menu of one restaurant. Dishes with allowed=false must not be ordered by this user.",
    { restaurant_id: z.string() },
    { restaurant: z.object({ id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(), open_now: z.boolean(), delivers_to_you: z.boolean() }), dishes: z.array(menuDish) },
    (a) => api.getMenu(user, limits, a.restaurant_id));

  tool("add_to_cart",
    "Add a dish to the cart, or change its quantity. One restaurant per cart.",
    {
      dish_id: z.string(),
      quantity: z.number().int().min(1).max(50).optional().describe("How many to add (default 1)"),
      set_quantity: z.number().int().min(0).max(50).optional().describe("Set the exact quantity instead; 0 removes the dish"),
      replace_cart: z.boolean().optional().describe("Empty a cart from another restaurant first"),
    },
    cart, (a) => api.addToCart(user, limits, a));

  tool("view_cart", "Show the cart with total and delivery ETA.", {}, cart, () => api.viewCart(user));

  tool("preview_order",
    "Price the cart and get a confirmation id (valid 5 minutes). Show the preview to the user and get an explicit yes before place_order.",
    {},
    { ...cart, confirmation_id: z.string(), expires_at: z.string(), address: z.string(), needs_high_value_confirmation: z.boolean(), warnings: z.array(z.string()) },
    () => api.previewOrder(user, limits));

  tool("place_order",
    "Place the previewed order. Call only after the user has said yes to that preview.",
    {
      confirmation_id: z.string().describe("From preview_order"),
      confirm_high_value: z.boolean().optional().describe("Only after the user confirms a total above ₹2,000 a second time"),
    },
    order, (a) => api.placeOrder(user, limits, a.confirmation_id, a.confirm_high_value));

  tool("track_order", "Status of an order (latest if no id).",
    { order_id: z.number().int().optional() }, order, (a) => api.trackOrder(user, a.order_id));

  tool("cancel_order", "Cancel an order that is still PLACED or ACCEPTED.",
    { order_id: z.number().int() }, order, (a) => api.cancelOrder(user, a.order_id));

  return server;
}
