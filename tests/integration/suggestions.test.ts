import path from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as suggestionsGET } from "@/app/api/suggestions/route";
import { checkDishAllergens } from "@/core/allergens";
import { hashToken } from "@/core/auth";
import type { Diet } from "@/core/constants";
import { dishMatchesDiet } from "@/core/diet";
import { clearWeatherCache, getSuggestions } from "@/core/suggestions";
import { createEvalUserAndToken } from "@/core/users";
import { dishes, restaurants, tokens } from "@/db/schema";
import { seedCatalog } from "@/scripts/seed";
import { openTestDb, type TestDbHandle } from "../helpers/testDb";

let handle: TestDbHandle | undefined;

async function createUser(profile: {
  diet: Diet;
  allergens: string[];
  city: "Bengaluru" | "Chennai" | "Delhi" | "Hyderabad" | "Mumbai" | "Pune";
  budget?: number | null;
}) {
  const { token } = await createEvalUserAndToken(handle!.db, profile);
  const [tok] = await handle!.db
    .select({ userId: tokens.userId })
    .from(tokens)
    .where(eq(tokens.tokenHash, hashToken(token)))
    .limit(1);
  return { token, userId: tok!.userId };
}

beforeAll(async () => {
  handle = openTestDb();
  process.env.DATABASE_URL = handle.url;
  await migrate(handle.db, {
    migrationsFolder: path.resolve(process.cwd(), "src/db/migrations"),
  });
  await seedCatalog(handle.db);
}, 30_000);

beforeEach(async () => {
  clearWeatherCache();
  if (!handle) return;
  await handle.db.execute(
    sql`TRUNCATE TABLE agent_sessions, order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
  );
  await seedCatalog(handle.db);
});

afterAll(async () => {
  clearWeatherCache();
  if (handle) await handle.close();
});

describe("time-of-day and weather suggestions", () => {
  it("requires auth on GET /api/suggestions", async () => {
    const res = await suggestionsGET(new Request("http://localhost/api/suggestions"));
    expect(res.status).toBe(401);
  });

  it("never suggests unsafe, closed, cross-city, or over-budget dishes and handles Open-Meteo failure", async () => {
    const { userId } = await createUser({
      diet: "jain",
      allergens: ["nut", "fish"],
      city: "Bengaluru",
      budget: 300,
    });

    // 1. Hot weather
    const hotRes = await getSuggestions(handle!.db, userId, {
      now: new Date("2026-12-25T07:30:00Z"), // 13:00 IST lunch
      bypassWeatherCache: true,
      fetchFn: async () =>
        new Response(JSON.stringify({ current: { temperature_2m: 34.5, weather_code: 0 } }), {
          status: 200,
        }),
    });
    expect(hotRes.time_slot).toBe("lunch");
    expect(hotRes.weather?.condition).toBe("hot");
    expect(hotRes.suggestions.length).toBeGreaterThan(0);
    expect(hotRes.suggestions.length).toBeLessThanOrEqual(3);

    // 2. Rainy weather
    const rainyRes = await getSuggestions(handle!.db, userId, {
      now: new Date("2026-12-25T11:00:00Z"), // 16:30 IST snack
      bypassWeatherCache: true,
      fetchFn: async () =>
        new Response(JSON.stringify({ current: { temperature_2m: 22, weather_code: 63 } }), {
          status: 200,
        }),
    });
    expect(rainyRes.time_slot).toBe("snack");
    expect(rainyRes.weather?.condition).toBe("rainy");
    expect(rainyRes.suggestions.length).toBeGreaterThan(0);

    // 3. API failure -> weather is null, no invented weather, still returns safe dishes
    const failRes = await getSuggestions(handle!.db, userId, {
      now: new Date("2026-12-25T15:00:00Z"), // 20:30 IST dinner
      bypassWeatherCache: true,
      fetchFn: async () => {
        throw new Error("Open-Meteo unreachable");
      },
    });
    expect(failRes.time_slot).toBe("dinner");
    expect(failRes.weather).toBeNull();
    expect(failRes.suggestions.length).toBeGreaterThan(0);
    for (const s of failRes.suggestions) {
      expect(s.reason).not.toMatch(/°C|rainy|hot/i);
    }

    // Verify EVERY suggested dish across all three runs satisfies city, open, diet, allergens, budget
    const allSuggestedIds = Array.from(
      new Set([
        ...hotRes.suggestions.map((s) => s.dish_id),
        ...rainyRes.suggestions.map((s) => s.dish_id),
        ...failRes.suggestions.map((s) => s.dish_id),
      ]),
    );
    const dbDishes = await handle!.db
      .select({
        id: dishes.id,
        name: dishes.name,
        vegType: dishes.vegType,
        jainFriendly: dishes.jainFriendly,
        allergens: dishes.allergens,
        price: dishes.price,
        city: restaurants.city,
        isOpen: restaurants.isOpen,
      })
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(inArray(dishes.id, allSuggestedIds));

    for (const d of dbDishes) {
      expect(d.city).toBe("Bengaluru");
      expect(d.isOpen).toBe(true);
      expect(d.price).toBeLessThanOrEqual(300);
      expect(dishMatchesDiet({ vegType: d.vegType, jainFriendly: d.jainFriendly }, "jain")).toBe(
        true,
      );
      expect(
        checkDishAllergens({ name: d.name, allergens: d.allergens }, ["peanut", "tree_nut", "fish"])
          .safe,
      ).toBe(true);
    }

    // 4. Untracked allergen -> fails closed (0 suggestions)
    const sesameUser = await createUser({
      diet: "veg",
      allergens: ["sesame"],
      city: "Bengaluru",
    });
    const sesameRes = await getSuggestions(handle!.db, sesameUser.userId, {
      bypassWeatherCache: true,
      fetchFn: async () => new Response("err", { status: 500 }),
    });
    expect(sesameRes.suggestions).toEqual([]);
  });
});
