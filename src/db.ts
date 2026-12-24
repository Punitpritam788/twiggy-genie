import { readFileSync } from "node:fs";
import pg from "pg";

pg.types.setTypeParser(1700, Number); // numeric -> number

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://postgres@localhost:5432/twiggy",
});

// An idle connection the database closes (restart, scale to zero) must not take the app down; the pool opens a new one.
pool.on("error", (e) => console.error("database connection lost:", e.message));

/** Postgres class 22 errors mean the input could not be stored (NUL byte, number too large). */
export const isBadInput = (e: unknown) => String((e as { code?: unknown })?.code).startsWith("22");

export const q = async <T = any>(sql: string, args: unknown[] = [], c: pg.Pool | pg.PoolClient = pool): Promise<T[]> =>
  (await c.query(sql, args)).rows as T[];

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {}); // keep the first error if the connection is gone
    throw e;
  } finally {
    c.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL,
  description text NOT NULL, lat numeric NOT NULL, lng numeric NOT NULL, rating numeric NOT NULL,
  open_hours text NOT NULL, is_open boolean NOT NULL, price_band int NOT NULL);
CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants, name text NOT NULL,
  veg_type text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')), jain_friendly boolean NOT NULL,
  spice_level int NOT NULL, allergens text[] NOT NULL, price int NOT NULL, prep_minutes int NOT NULL,
  rating numeric NOT NULL);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes (restaurant_id);
CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY, email text UNIQUE NOT NULL, password_hash text,
  address text NOT NULL, city text NOT NULL, lat numeric NOT NULL, lng numeric NOT NULL,
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL, budget int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tokens (
  hash text PRIMARY KEY, user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE, dish_id text NOT NULL REFERENCES dishes,
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 50), PRIMARY KEY (user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations (
  id text PRIMARY KEY, user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  cart_hash text NOT NULL, total int NOT NULL, expires_at timestamptz NOT NULL,
  used boolean NOT NULL DEFAULT false, high_value_asked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS orders (
  id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants, items jsonb NOT NULL, total int NOT NULL,
  address text NOT NULL, eta_minutes int NOT NULL, placed_at timestamptz NOT NULL,
  cancelled_at timestamptz);
CREATE TABLE IF NOT EXISTS chats (
  user_id int PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  messages jsonb NOT NULL DEFAULT '[]', said jsonb NOT NULL DEFAULT '[]', pending_confirmation text);
`;

export async function init() {
  await pool.query(SCHEMA);
  const [{ n }] = await q("SELECT count(*)::int AS n FROM restaurants");
  if (n > 0) return;
  const load = (f: string) => readFileSync(new URL(`../data/${f}.json`, import.meta.url), "utf8");
  await tx(async (c) => {
    await c.query("INSERT INTO restaurants SELECT * FROM jsonb_populate_recordset(null::restaurants, $1)", [load("restaurants")]);
    await c.query("INSERT INTO dishes SELECT * FROM jsonb_populate_recordset(null::dishes, $1)", [load("dishes")]);
  });
}
