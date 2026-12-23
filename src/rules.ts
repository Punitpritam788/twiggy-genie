// Every safety rule lives here as a pure function, so no prompt can switch one off.

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const; // strictest order: jain, veg, eggetarian, nonveg
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export type Diet = (typeof DIETS)[number];
export type Allergen = (typeof ALLERGENS)[number];
export const HIGH_VALUE = 2000;

/** What this request must obey: the profile, possibly tightened by what was said in chat. */
export type Limits = { diet: Diet; allergens: string[]; maxTotal?: number };

type Dish = { veg_type: string; jain_friendly: boolean; allergens: string[] };

export function dishProblem(d: Dish, l: Limits): string | null {
  const hit = d.allergens.filter((a) => l.allergens.includes(a));
  if (hit.length) return `contains ${hit.join(", ")} (your allergen)`;
  if (l.allergens.includes("egg") && d.veg_type === "egg") return "contains egg (your allergen)";
  if (l.diet === "veg" && d.veg_type !== "veg") return "not vegetarian";
  if (l.diet === "jain" && !(d.veg_type === "veg" && d.jain_friendly)) return "not Jain friendly";
  if (l.diet === "eggetarian" && d.veg_type === "nonveg") return "non-veg, and you are eggetarian";
  return null;
}

/** App clock. FAKE_NOW shifts it (it still ticks), so tests and demos can run "at lunch time". */
const startedAt = Date.now();
export const now = () =>
  new Date(process.env.FAKE_NOW ? Date.parse(process.env.FAKE_NOW) + (Date.now() - startedAt) : Date.now());

export function isOpen(r: { is_open: boolean; open_hours: string }, at = now()): boolean {
  if (!r.is_open) return false;
  const ist = new Date(at.getTime() + 330 * 60_000);
  const t = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [from, to] = r.open_hours.split("-").map((s) => {
    const [h, m] = s.split(":").map(Number);
    return h * 60 + m;
  });
  return from <= to ? t >= from && t < to : t >= from || t < to; // second case wraps midnight
}

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (x: number) => (x * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

/** 20 km/h city traffic = 3 minutes per km. */
export const etaMinutes = (prep: number, km: number) => prep + Math.ceil(km * 3);

// --- limits stated in chat. They can only tighten the profile, never loosen it. ---

const WORDS: Record<string, Allergen[]> = {
  peanut: ["peanut"], groundnut: ["peanut"], nut: ["peanut", "tree_nut"], "tree nut": ["tree_nut"],
  cashew: ["tree_nut"], almond: ["tree_nut"], dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], soy: ["soy"], soya: ["soy"], egg: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"],
};
const WORD = `(${Object.keys(WORDS).sort((a, b) => b.length - a.length).join("|")})s?`;
const ALLERGY_PATTERNS = [
  new RegExp(`\\b(?:no|without|avoid|allergic to|allergy to)\\s+(?:any\\s+)?${WORD}\\b`, "g"),
  new RegExp(`\\b${WORD}[- ](?:free|allergy)\\b`, "g"),
  new RegExp(`\\b${WORD}\\s+(?:nahi|nahin|mat)\\b`, "g"), // Hinglish: "peanut nahi"
];

export function limitsFrom(profile: { diet: Diet; allergens: string[] }, userTexts: string[]): Limits {
  const allergens = new Set(profile.allergens);
  let diet = profile.diet;
  let maxTotal: number | undefined;
  const tighten = (d: Diet) => {
    const rank = ["jain", "veg", "eggetarian", "nonveg"];
    if (rank.indexOf(d) < rank.indexOf(diet)) diet = d;
  };
  for (const raw of userTexts) {
    const text = raw.toLowerCase();
    for (const re of ALLERGY_PATTERNS)
      for (const m of text.matchAll(re)) WORDS[m[1]].forEach((a) => allergens.add(a));
    if (/\bjain\b/.test(text)) tighten("jain");
    else if (/\b(vegetarian|pure veg|i am veg|i'm veg)\b/.test(text) && !/non[- ]?vegetarian/.test(text)) tighten("veg");
    // "under 300" is a budget; "under 30 minutes" is not. The latest budget wins.
    const m = [...text.matchAll(/\b(?:under|below|within|less than|max|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})(?!\d|\s*(?:min|km|cal))/g)];
    if (m.length) maxTotal = Number(m[m.length - 1][1]);
  }
  return { diet, allergens: [...allergens], maxTotal };
}

export const isYes = (s: string) =>
  /^\s*(yes|yes please|yeah|yep|y|confirm|confirmed|place it|place (the )?order|go ahead|haan|haan ji|ha|haan kar do)\s*[.!]*\s*$/i.test(s);
