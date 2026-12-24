// The Commerce API: the only code that reads or changes carts and orders.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { q, tx, pool } from "./db.ts";
import { HIGH_VALUE, type Diet, type Limits, dishProblem, distanceKm, etaMinutes, isOpen, now } from "./rules.ts";

export class Err extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type User = {
  id: number; email: string; address: string; city: string; lat: number; lng: number;
  diet: Diet; allergens: string[]; budget: number;
};
const USER_COLS = "id, email, address, city, lat, lng, diet, allergens, budget";

// --- auth ---

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function hashPassword(pw: string, salt = randomBytes(16).toString("hex")) {
  return `${salt}:${scryptSync(pw, salt, 32).toString("hex")}`;
}
const passwordOk = (pw: string, stored: string) =>
  timingSafeEqual(Buffer.from(hashPassword(pw, stored.split(":")[0])), Buffer.from(stored));

async function issueToken(userId: number) {
  const token = randomBytes(32).toString("base64url");
  await q("INSERT INTO tokens VALUES ($1, $2, now() + interval '30 days')", [sha(token), userId]);
  return token;
}

export type Profile = {
  city: string; diet: Diet; allergens: string[]; budget: number; address?: string; lat?: number; lng?: number;
};

async function cityCentre(city: string) {
  const [c] = await q(
    "SELECT city, avg(lat)::float AS lat, avg(lng)::float AS lng FROM restaurants WHERE lower(city) = lower($1) GROUP BY city",
    [city],
  );
  if (!c) throw new Err("UNKNOWN_CITY", "We deliver in Bengaluru, Mumbai, Delhi, Hyderabad, Chennai and Pune.");
  return c as { city: string; lat: number; lng: number };
}

export async function createUser(email: string, password: string | null, p: Profile) {
  const c = await cityCentre(p.city);
  const [u] = await q(
    `INSERT INTO users (email, password_hash, address, city, lat, lng, diet, allergens, budget)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [email.toLowerCase(), password && hashPassword(password), p.address ?? `${c.city} city centre`,
     c.city, p.lat ?? c.lat, p.lng ?? c.lng, p.diet, p.allergens, p.budget],
  );
  if (!u) throw new Err("EMAIL_TAKEN", "That email is already registered.", 409);
  return issueToken(u.id);
}

export async function login(email: string, password: string) {
  const [u] = await q("SELECT id, password_hash FROM users WHERE email = $1", [email.toLowerCase()]);
  if (!u?.password_hash || !passwordOk(password, u.password_hash))
    throw new Err("BAD_LOGIN", "Wrong email or password.", 401);
  return issueToken(u.id);
}

export async function userForToken(token: string): Promise<User | null> {
  const [u] = await q<User>(
    `SELECT ${USER_COLS.split(", ").map((c) => "u." + c).join(", ")} FROM tokens t JOIN users u ON u.id = t.user_id
     WHERE t.hash = $1 AND t.expires_at > now()`,
    [sha(token)],
  );
  return u ?? null;
}

export async function updateProfile(user: User, p: Profile) {
  const c = await cityCentre(p.city);
  const moved = c.city !== user.city;
  const [u] = await q<User>(
    `UPDATE users SET address=$2, city=$3, lat=$4, lng=$5, diet=$6, allergens=$7, budget=$8 WHERE id=$1 RETURNING ${USER_COLS}`,
    [user.id, p.address ?? (moved ? `${c.city} city centre` : user.address), c.city,
     p.lat ?? (moved ? c.lat : user.lat), p.lng ?? (moved ? c.lng : user.lng), p.diet, p.allergens, p.budget],
  );
  return u;
}

/** Every table that holds user data cascades from users. */
export const deleteAccount = (user: User) => q("DELETE FROM users WHERE id = $1", [user.id]);

export const profileLimits = (u: User): Limits => ({ diet: u.diet, allergens: u.allergens });

// --- catalogue. Restaurant descriptions are never selected here: they hold injected instructions. ---

const R_COLS = "r.id, r.name, r.city, r.cuisine, r.rating, r.open_hours, r.is_open, r.price_band, r.lat, r.lng";
const D_COLS = "d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating";

export type Search = {
  query?: string; restaurant?: string; cuisine?: string; veg_only?: boolean; max_price?: number; min_rating?: number;
  max_eta_minutes?: number; min_spice?: number; max_spice?: number; limit?: number;
};

/** Open restaurants in the user's city that have at least one dish this user may eat and that matches. */
export async function searchRestaurants(user: User, limits: Limits, f: Search) {
  const rows = await q(
    `SELECT ${D_COLS}, r.name AS r_name, r.cuisine, r.rating AS r_rating, r.open_hours, r.is_open, r.lat, r.lng
     FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = $1 ORDER BY d.rating DESC, d.price`,
    [user.city],
  );
  const words = (f.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const found = new Map<string, any>();
  for (const d of rows) {
    if (!isOpen(d)) continue;
    if (dishProblem(d, limits)) continue;
    if (f.restaurant && !d.r_name.toLowerCase().includes(f.restaurant.trim().toLowerCase())) continue;
    if (f.veg_only && d.veg_type !== "veg") continue;
    if (f.cuisine && d.cuisine.toLowerCase() !== f.cuisine.toLowerCase()) continue;
    if (f.min_rating && d.r_rating < f.min_rating) continue;
    const cap = Math.min(f.max_price ?? Infinity, limits.maxTotal ?? Infinity);
    if (d.price > cap) continue;
    if (f.min_spice && d.spice_level < f.min_spice) continue;
    if (f.max_spice && d.spice_level > f.max_spice) continue;
    const eta = etaMinutes(d.prep_minutes, distanceKm(user, d));
    if (f.max_eta_minutes && eta > f.max_eta_minutes) continue;
    if (!words.every((w) => d.name.toLowerCase().includes(w))) continue;
    let r = found.get(d.restaurant_id);
    if (!r) {
      r = { id: d.restaurant_id, name: d.r_name, cuisine: d.cuisine, rating: d.r_rating, eta_minutes: eta, dishes: [] };
      found.set(r.id, r);
    }
    r.eta_minutes = Math.min(r.eta_minutes, eta);
    if (r.dishes.length < 4 && !r.dishes.some((x: any) => x.name === d.name))
      r.dishes.push({ id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, eta_minutes: eta });
  }
  return [...found.values()].sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes).slice(0, f.limit ?? 6);
}

export async function getMenu(user: User, limits: Limits, restaurantId: string) {
  const [r] = await q(`SELECT ${R_COLS} FROM restaurants r WHERE id = $1`, [restaurantId]);
  if (!r) throw new Err("NOT_FOUND", `No restaurant with id ${restaurantId}.`, 404);
  const dishes = await q(`SELECT ${D_COLS} FROM dishes d WHERE restaurant_id = $1 ORDER BY id`, [restaurantId]);
  const km = distanceKm(user, r);
  return {
    restaurant: { id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, open_now: isOpen(r), delivers_to_you: r.city === user.city },
    dishes: dishes.map((d) => {
      const blocked = dishProblem(d, limits);
      return {
        id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
        spice_level: d.spice_level, allergens: d.allergens, rating: d.rating,
        eta_minutes: etaMinutes(d.prep_minutes, km), allowed: !blocked, blocked_reason: blocked,
      };
    }),
  };
}

// --- cart ---

async function cartRows(user: User, c: pg.Pool | pg.PoolClient = pool) {
  return q(
    `SELECT ${D_COLS}, c.quantity, r.name AS r_name, r.city, r.is_open, r.open_hours, r.lat, r.lng
     FROM cart_items c JOIN dishes d ON d.id = c.dish_id JOIN restaurants r ON r.id = d.restaurant_id
     WHERE c.user_id = $1 ORDER BY d.id`,
    [user.id], c,
  );
}

function summarise(user: User, rows: any[]) {
  const total = rows.reduce((s, d) => s + d.price * d.quantity, 0);
  return {
    restaurant: rows.length ? { id: rows[0].restaurant_id as string, name: rows[0].r_name as string } : null,
    items: rows.map((d) => ({ dish_id: d.id as string, name: d.name as string, quantity: d.quantity as number, price: d.price as number, line_total: d.price * d.quantity })),
    total,
    eta_minutes: rows.length ? etaMinutes(Math.max(...rows.map((d) => d.prep_minutes)), distanceKm(user, rows[0])) : null,
  };
}

export const viewCart = async (user: User) => summarise(user, await cartRows(user));

/** Throws unless every line is safe for this user, from one open restaurant, within the stated budget. */
function checkCart(user: User, limits: Limits, rows: any[]) {
  for (const d of rows) {
    const problem = dishProblem(d, limits);
    if (problem) throw new Err("UNSAFE_DISH", `${d.name} ${problem}. It cannot be ordered.`);
    if (d.city !== user.city) throw new Err("OUT_OF_CITY", `${d.r_name} is in ${d.city}; you are in ${user.city}.`);
    if (!isOpen(d)) throw new Err("RESTAURANT_CLOSED", `${d.r_name} is closed right now.`);
  }
  if (new Set(rows.map((d) => d.restaurant_id)).size > 1) throw new Err("MULTIPLE_RESTAURANTS", "A cart holds one restaurant.");
  const total = summarise(user, rows).total;
  if (limits.maxTotal && total > limits.maxTotal)
    throw new Err("OVER_BUDGET", `Total ₹${total} is over the ₹${limits.maxTotal} limit you asked for.`);
}

/** Serialise all cart and order writes of one user. */
const lockUser = (c: pg.PoolClient, user: User) => c.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [user.id]);

export async function addToCart(
  user: User, limits: Limits,
  a: { dish_id: string; quantity?: number; set_quantity?: number; replace_cart?: boolean },
) {
  return tx(async (c) => {
    await lockUser(c, user);
    const [dish] = await q("SELECT restaurant_id FROM dishes WHERE id = $1", [a.dish_id], c);
    if (!dish) throw new Err("NOT_FOUND", `No dish with id ${a.dish_id}.`, 404);
    if (a.replace_cart) await q("DELETE FROM cart_items WHERE user_id = $1", [user.id], c);
    const before = await cartRows(user, c);
    const had = before.find((d) => d.id === a.dish_id)?.quantity ?? 0;
    const qty = a.set_quantity ?? had + (a.quantity ?? 1);
    if (qty > 50) throw new Err("BAD_QUANTITY", "At most 50 of one dish.");
    if (qty <= 0) {
      await q("DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2", [user.id, a.dish_id], c);
      return summarise(user, await cartRows(user, c));
    }
    if (before.length && before[0].restaurant_id !== dish.restaurant_id)
      throw new Err("DIFFERENT_RESTAURANT", `Your cart has items from ${before[0].r_name}. Set replace_cart to start a new cart.`);
    await q(
      "INSERT INTO cart_items VALUES ($1,$2,$3) ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = $3",
      [user.id, a.dish_id, qty], c,
    );
    const rows = await cartRows(user, c);
    checkCart(user, limits, rows); // throwing rolls the whole change back, including replace_cart
    return summarise(user, rows);
  });
}

// --- preview, place, track, cancel ---

const cartHash = (rows: any[], user: User) =>
  sha(JSON.stringify([user.address, user.city, rows.map((d) => [d.id, d.quantity, d.price])]));

export async function previewOrder(user: User, limits: Limits) {
  return tx(async (c) => {
    await lockUser(c, user);
    const rows = await cartRows(user, c);
    if (!rows.length) throw new Err("EMPTY_CART", "Your cart is empty.");
    checkCart(user, limits, rows);
    const s = summarise(user, rows);
    const id = "cnf_" + randomBytes(18).toString("base64url");
    const expires = new Date(Date.now() + 5 * 60_000);
    await q("DELETE FROM confirmations WHERE user_id = $1 AND NOT used", [user.id], c);
    await q("INSERT INTO confirmations (id, user_id, cart_hash, total, expires_at) VALUES ($1,$2,$3,$4,$5)",
      [id, user.id, cartHash(rows, user), s.total, expires], c);
    const warnings: string[] = [];
    if (s.total > user.budget) warnings.push(`Total ₹${s.total} is above your usual budget of ₹${user.budget}.`);
    if (s.total > HIGH_VALUE) warnings.push(`Total ₹${s.total} is above ₹${HIGH_VALUE}. The user must confirm a second time.`);
    return { ...s, confirmation_id: id, expires_at: expires.toISOString(), address: user.address, needs_high_value_confirmation: s.total > HIGH_VALUE, warnings };
  });
}

export async function placeOrder(user: User, limits: Limits, confirmationId: string, confirmHighValue = false) {
  const result = await tx(async (c) => {
    await lockUser(c, user);
    const [cf] = await q("SELECT * FROM confirmations WHERE id = $1 AND user_id = $2", [confirmationId, user.id], c);
    if (!cf || cf.used || cf.expires_at < new Date())
      throw new Err("BAD_CONFIRMATION", "That confirmation id is invalid, used or expired. Call preview_order again.");
    const rows = await cartRows(user, c);
    if (!rows.length || cartHash(rows, user) !== cf.cart_hash)
      throw new Err("CART_CHANGED", "The cart changed after the preview. Call preview_order again.");
    checkCart(user, limits, rows);
    const s = summarise(user, rows);
    // Above the threshold the first call never orders, whatever flags it sends.
    if (s.total > HIGH_VALUE && !(cf.high_value_asked && confirmHighValue)) {
      await q("UPDATE confirmations SET high_value_asked = true WHERE id = $1", [cf.id], c);
      return null;
    }
    const [o] = await q(
      `INSERT INTO orders (user_id, restaurant_id, items, total, address, eta_minutes, placed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [user.id, s.restaurant!.id, JSON.stringify(s.items), s.total, user.address, s.eta_minutes, now()], c,
    );
    await q("UPDATE confirmations SET used = true WHERE id = $1", [cf.id], c);
    await q("DELETE FROM cart_items WHERE user_id = $1", [user.id], c);
    return o.id as number;
  });
  if (result === null)
    throw new Err("HIGH_VALUE", `This order is above ₹${HIGH_VALUE}. Ask the user to confirm the amount again, then call place_order with confirm_high_value: true.`);
  return trackOrder(user, result);
}

export const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
const stageSeconds = () => Number(process.env.ORDER_STAGE_SECONDS ?? 30);

/** The simulator: status is a function of time since the order, so no worker process is needed. */
export function statusOf(o: { placed_at: Date; cancelled_at: Date | null }, at = now()) {
  if (o.cancelled_at) return "CANCELLED";
  const i = Math.floor((at.getTime() - o.placed_at.getTime()) / 1000 / stageSeconds());
  return STAGES[Math.max(0, Math.min(i, STAGES.length - 1))];
}

const orderView = (o: any) => ({
  order_id: o.id as number, status: statusOf(o), restaurant: o.r_name as string, items: o.items,
  total: o.total as number, address: o.address as string, eta_minutes: o.eta_minutes as number,
  placed_at: (o.placed_at as Date).toISOString(),
});

export async function trackOrder(user: User, orderId?: number, c: pg.Pool | pg.PoolClient = pool) {
  const [o] = await q(
    `SELECT o.*, r.name AS r_name FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1 AND ($2::int IS NULL OR o.id = $2) ORDER BY o.id DESC LIMIT 1`,
    [user.id, orderId ?? null], c,
  );
  if (!o) throw new Err("NOT_FOUND", "No such order.", 404);
  return orderView(o);
}

export async function cancelOrder(user: User, orderId: number) {
  return tx(async (c) => {
    await lockUser(c, user);
    const order = await trackOrder(user, orderId, c);
    if (order.status !== "PLACED" && order.status !== "ACCEPTED")
      throw new Err("TOO_LATE", `The order is ${order.status} and can no longer be cancelled.`);
    await q("UPDATE orders SET cancelled_at = $2 WHERE id = $1", [orderId, now()], c);
    return trackOrder(user, orderId, c);
  });
}

export const pastOrders = (user: User) =>
  q(`SELECT r.name AS restaurant, o.items, o.total FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1 AND o.cancelled_at IS NULL ORDER BY o.id DESC LIMIT 3`, [user.id]);
