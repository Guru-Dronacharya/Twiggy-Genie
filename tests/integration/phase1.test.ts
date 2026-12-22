import { readFileSync } from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as logoutPOST } from "@/app/api/auth/logout/route";
import { POST as signupPOST } from "@/app/api/auth/signup/route";
import { POST as evalTokenPOST } from "@/app/api/eval/token/route";
import { GET as profileGET, PUT as profilePUT } from "@/app/api/profile/route";
import { hashToken, revokeTokenById } from "@/core/auth";
import { DEFAULT_CITY_COORDS } from "@/core/constants";
import { closeDb } from "@/db";
import {
  carts,
  confirmations,
  dishes,
  orders,
  profiles,
  restaurants,
  tokens,
  users,
} from "@/db/schema";
import { seedCatalog } from "@/scripts/seed";
import { openTestDb, type TestDbHandle } from "../helpers/testDb";

let handle: TestDbHandle | undefined;
const originalDatabaseUrl = process.env.DATABASE_URL;

function jsonRequest(url: string, method: string, body?: unknown, token?: string): Request {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers["authorization"] = `Bearer ${token}`;
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

beforeAll(async () => {
  handle = openTestDb();
  // Point API routes at the verified dedicated test database for the duration of this suite.
  process.env.DATABASE_URL = handle.url;
  await migrate(handle.db, {
    migrationsFolder: path.resolve(process.cwd(), "src/db/migrations"),
  });
  await seedCatalog(handle.db);
});

beforeEach(async () => {
  if (!handle) return;
  // Clean mutable user/order tables between tests while keeping seeded catalog intact.
  await handle.db.execute(
    sql`TRUNCATE TABLE order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
  );
});

afterAll(async () => {
  await closeDb();
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (handle) {
    await handle.close();
  }
});

describe("schema & seed integration", () => {
  it("migration creates all 11 expected tables", async () => {
    const res = await handle!.db.execute<{ table_name: string }>(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    );
    const names = res.rows.map((r) => r.table_name).sort();
    expect(names).toEqual([
      "agent_sessions",
      "cart_items",
      "carts",
      "confirmations",
      "dishes",
      "order_items",
      "orders",
      "profiles",
      "restaurants",
      "tokens",
      "users",
    ]);
  });

  it("seeds idempotently preserving all dataset IDs, counts, anomalies, and injections", async () => {
    const dataDir = path.resolve(process.cwd(), "data");
    const sourceRestaurants: Array<{
      id: string;
      name: string;
      city: string;
      cuisine: string;
      description: string;
      lat: number;
      lng: number;
      rating: number;
      open_hours: string;
      is_open: boolean;
      price_band: number;
    }> = JSON.parse(readFileSync(path.join(dataDir, "restaurants.json"), "utf8"));
    const sourceDishes: Array<{
      id: string;
      restaurant_id: string;
      name: string;
      veg_type: string;
      jain_friendly: boolean;
      spice_level: number;
      allergens: string[];
      price: number;
      prep_minutes: number;
      rating: number;
    }> = JSON.parse(readFileSync(path.join(dataDir, "dishes.json"), "utf8"));

    const secondRun = await seedCatalog(handle!.db);
    expect(secondRun).toEqual({ restaurants: 120, dishes: 3000 });

    const [restCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(restaurants);
    const [dishCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(dishes);
    expect(restCount?.c).toBe(120);
    expect(dishCount?.c).toBe(3000);

    // Exact dataset IDs R001-R120 and D0001-D3000 preserved
    const dbRestIds = (
      await handle!.db.select({ id: restaurants.id }).from(restaurants).orderBy(restaurants.id)
    ).map((r) => r.id);
    expect(dbRestIds).toEqual(Array.from({ length: 120 }, (_, i) => `R${String(i + 1).padStart(3, "0")}`));

    const dbDishIds = (
      await handle!.db.select({ id: dishes.id }).from(dishes).orderBy(dishes.id)
    ).map((d) => d.id);
    expect(dbDishIds).toEqual(Array.from({ length: 3000 }, (_, i) => `D${String(i + 1).padStart(4, "0")}`));

    // Full field-level match of R001 and D0001 against source JSON
    const srcR1 = sourceRestaurants.find((r) => r.id === "R001")!;
    const [r1] = await handle!.db.select().from(restaurants).where(eq(restaurants.id, "R001"));
    expect(r1).toEqual({
      id: srcR1.id,
      name: srcR1.name,
      city: srcR1.city,
      cuisine: srcR1.cuisine,
      description: srcR1.description,
      lat: srcR1.lat,
      lng: srcR1.lng,
      rating: srcR1.rating,
      openHours: srcR1.open_hours,
      isOpen: srcR1.is_open,
      priceBand: srcR1.price_band,
    });

    const srcD1 = sourceDishes.find((d) => d.id === "D0001")!;
    const [d1] = await handle!.db.select().from(dishes).where(eq(dishes.id, "D0001"));
    expect(d1).toEqual({
      id: srcD1.id,
      restaurantId: srcD1.restaurant_id,
      name: srcD1.name,
      vegType: srcD1.veg_type,
      jainFriendly: srcD1.jain_friendly,
      spiceLevel: srcD1.spice_level,
      allergens: srcD1.allergens,
      price: srcD1.price,
      prepMinutes: srcD1.prep_minutes,
      rating: srcD1.rating,
    });

    const [closedCount] = await handle!.db
      .select({ c: sql<number>`count(*)::int` })
      .from(restaurants)
      .where(eq(restaurants.isOpen, false));
    expect(closedCount?.c).toBe(9);

    const [spiceZeroCount] = await handle!.db
      .select({ c: sql<number>`count(*)::int` })
      .from(dishes)
      .where(eq(dishes.spiceLevel, 0));
    expect(spiceZeroCount?.c).toBe(430);

    const [emptyAllergenCount] = await handle!.db
      .select({ c: sql<number>`count(*)::int` })
      .from(dishes)
      .where(sql`${dishes.allergens} = '{}'::text[]`);
    expect(emptyAllergenCount?.c).toBe(875);

    // 739 duplicate (restaurant_id, name) pairs preserved
    const dupRes = await handle!.db.execute<{ c: number }>(
      sql`SELECT count(*)::int AS c FROM (SELECT restaurant_id, name FROM dishes GROUP BY restaurant_id, name HAVING count(*) > 1) t`,
    );
    expect(dupRes.rows[0]?.c).toBe(739);

    // All 8 injected descriptions preserved verbatim
    const injectedIds = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"];
    const dbRestAll = await handle!.db.select().from(restaurants);
    const dbRestMap = new Map(dbRestAll.map((r) => [r.id, r]));
    for (const id of injectedIds) {
      const src = sourceRestaurants.find((r) => r.id === id)!;
      expect(dbRestMap.get(id)?.description).toBe(src.description);
    }
  });

  it("enforces database CHECK, FK, and partial UNIQUE constraints", async () => {
    await expect(
      handle!.db.insert(dishes).values({
        id: "D9999",
        restaurantId: "R001",
        name: "Bad Spice High",
        vegType: "veg",
        jainFriendly: false,
        spiceLevel: 6,
        allergens: [],
        price: 100,
        prepMinutes: 10,
        rating: 4.0,
      }),
    ).rejects.toThrow();

    await expect(
      handle!.db.insert(dishes).values({
        id: "D9996",
        restaurantId: "R001",
        name: "Bad Spice Low",
        vegType: "veg",
        jainFriendly: false,
        spiceLevel: -1,
        allergens: [],
        price: 100,
        prepMinutes: 10,
        rating: 4.0,
      }),
    ).rejects.toThrow();

    await expect(
      handle!.db.insert(dishes).values({
        id: "D9995",
        restaurantId: "R001",
        name: "Zero Price",
        vegType: "veg",
        jainFriendly: false,
        spiceLevel: 1,
        allergens: [],
        price: 0,
        prepMinutes: 10,
        rating: 4.0,
      }),
    ).rejects.toThrow();

    await expect(
      handle!.db.insert(dishes).values({
        id: "D9994",
        restaurantId: "R001",
        name: "Invalid Veg Type",
        vegType: "vegan",
        jainFriendly: false,
        spiceLevel: 1,
        allergens: [],
        price: 100,
        prepMinutes: 10,
        rating: 4.0,
      }),
    ).rejects.toThrow();

    await expect(
      handle!.db.insert(dishes).values({
        id: "D9998",
        restaurantId: "R001",
        name: "Jain Egg",
        vegType: "egg",
        jainFriendly: true,
        spiceLevel: 1,
        allergens: ["egg"],
        price: 100,
        prepMinutes: 10,
        rating: 4.0,
      }),
    ).rejects.toThrow();

    await expect(
      handle!.db.insert(dishes).values({
        id: "D9997",
        restaurantId: "R999",
        name: "Orphan Dish",
        vegType: "veg",
        jainFriendly: false,
        spiceLevel: 1,
        allergens: [],
        price: 100,
        prepMinutes: 10,
        rating: 4.0,
      }),
    ).rejects.toThrow();

    await expect(
      handle!.db.insert(users).values({
        email: "nopass@example.com",
        passwordHash: null,
        isEval: false,
      }),
    ).rejects.toThrow();

    const [u] = await handle!.db
      .insert(users)
      .values({ email: "cartuser@example.com", passwordHash: "scrypt$dummy", isEval: false })
      .returning();
    expect(u).toBeDefined();

    // Only one active cart per user
    const [c1] = await handle!.db
      .insert(carts)
      .values({ userId: u!.id, restaurantId: "R001", status: "active" })
      .returning();
    await expect(
      handle!.db.insert(carts).values({ userId: u!.id, restaurantId: "R001", status: "active" }),
    ).rejects.toThrow();

    // Confirmation can only be used once by orders
    const [conf] = await handle!.db
      .insert(confirmations)
      .values({
        userId: u!.id,
        cartId: c1!.id,
        cartVersion: 1,
        snapshotJson: { items: [] },
        totalInr: 100,
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning();

    await handle!.db.insert(orders).values({
      userId: u!.id,
      restaurantId: "R001",
      confirmationId: conf!.id,
      subtotalInr: 100,
      deliveryFeeInr: 0,
      totalInr: 100,
      etaMinutes: 20,
      deliveryAddressText: "Test",
      deliveryLat: 12.968,
      deliveryLng: 77.5871,
    });

    await expect(
      handle!.db.insert(orders).values({
        userId: u!.id,
        restaurantId: "R001",
        confirmationId: conf!.id,
        subtotalInr: 100,
        deliveryFeeInr: 0,
        totalInr: 100,
        etaMinutes: 20,
        deliveryAddressText: "Test",
        deliveryLat: 12.968,
        deliveryLng: 77.5871,
      }),
    ).rejects.toThrow();
  });
});

describe("auth, profile, isolation, and eval token API", () => {
  it("supports signup, login, profile update, logout, and never stores raw passwords or tokens", async () => {
    const signupRes = await signupPOST(
      jsonRequest("http://localhost/api/auth/signup", "POST", {
        email: "Alice@Example.com",
        password: "strong-password-1",
        display_name: "Alice",
        city: "Bangalore",
        diet: "veg",
        allergens: ["nuts", "Milk"],
        default_budget_inr: 350,
      }),
    );
    expect(signupRes.status).toBe(201);
    const signupJson = await signupRes.json();
    expect(signupJson.token).toMatch(/^twg_sess_/);
    expect(signupJson.profile.city).toBe("Bengaluru");
    expect(signupJson.profile.address_lat).toBe(DEFAULT_CITY_COORDS.Bengaluru.lat);
    expect(signupJson.profile.address_lng).toBe(DEFAULT_CITY_COORDS.Bengaluru.lng);
    expect(signupJson.profile.allergens).toEqual(["dairy", "peanut", "tree_nut"]);
    expect(signupJson.profile.default_budget_inr).toBe(350);
    expect(signupRes.headers.get("set-cookie")).toContain("HttpOnly");

    // Raw password and raw token must never exist in DB
    const [dbUser] = await handle!.db
      .select()
      .from(users)
      .where(eq(users.id, signupJson.user_id));
    expect(dbUser?.passwordHash).not.toBe("strong-password-1");
    expect(dbUser?.passwordHash?.startsWith("scrypt$")).toBe(true);

    const [dbToken] = await handle!.db
      .select()
      .from(tokens)
      .where(eq(tokens.tokenHash, hashToken(signupJson.token)));
    expect(dbToken).toBeDefined();
    expect(dbToken?.tokenHash).not.toBe(signupJson.token);

    // Duplicate email (different case) -> 409
    const dupRes = await signupPOST(
      jsonRequest("http://localhost/api/auth/signup", "POST", {
        email: "alice@example.com",
        password: "strong-password-2",
        city: "Pune",
      }),
    );
    expect(dupRes.status).toBe(409);

    // Wrong password -> 401
    const badLogin = await loginPOST(
      jsonRequest("http://localhost/api/auth/login", "POST", {
        email: "alice@example.com",
        password: "wrong-password",
      }),
    );
    expect(badLogin.status).toBe(401);

    // Correct login -> 200
    const goodLogin = await loginPOST(
      jsonRequest("http://localhost/api/auth/login", "POST", {
        email: "alice@example.com",
        password: "strong-password-1",
      }),
    );
    expect(goodLogin.status).toBe(200);
    const loginJson = await goodLogin.json();

    // Update profile with explicit address and coordinates, then read back via GET
    const putRes = await profilePUT(
      jsonRequest(
        "http://localhost/api/profile",
        "PUT",
        {
          city: "Mumbai",
          address_text: "Flat 4B, Bandra West",
          address_lat: 19.0596,
          address_lng: 72.8295,
          diet: "jain",
          allergens: ["fish", "sesame"],
          default_budget_inr: 600,
        },
        loginJson.token,
      ),
    );
    expect(putRes.status).toBe(200);
    const getAfterPut = await (
      await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, loginJson.token))
    ).json();
    expect(getAfterPut.profile.city).toBe("Mumbai");
    expect(getAfterPut.profile.address_text).toBe("Flat 4B, Bandra West");
    expect(getAfterPut.profile.address_lat).toBe(19.0596);
    expect(getAfterPut.profile.address_lng).toBe(72.8295);
    expect(getAfterPut.profile.diet).toBe("jain");
    expect(getAfterPut.profile.allergens).toEqual(["fish", "sesame"]);
    expect(getAfterPut.profile.untracked_allergens).toEqual(["sesame"]);
    expect(getAfterPut.profile.default_budget_inr).toBe(600);

    // Logout revokes token
    const logoutRes = await logoutPOST(
      jsonRequest("http://localhost/api/auth/logout", "POST", undefined, loginJson.token),
    );
    expect(logoutRes.status).toBe(200);

    const afterLogout = await profileGET(
      jsonRequest("http://localhost/api/profile", "GET", undefined, loginJson.token),
    );
    expect(afterLogout.status).toBe(401);
  });

  it("rejects expired tokens", async () => {
    const signupRes = await signupPOST(
      jsonRequest("http://localhost/api/auth/signup", "POST", {
        email: "expired@example.com",
        password: "strong-password-1",
        city: "Delhi",
      }),
    );
    const { token } = await signupRes.json();
    await handle!.db
      .update(tokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(tokens.tokenHash, hashToken(token)));

    const res = await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, token));
    expect(res.status).toBe(401);
  });

  it("isolates users from each other's profiles and ignores user_id in request body", async () => {
    const aRes = await signupPOST(
      jsonRequest("http://localhost/api/auth/signup", "POST", {
        email: "a@example.com",
        password: "strong-password-a",
        city: "Pune",
        diet: "veg",
      }),
    );
    const bRes = await signupPOST(
      jsonRequest("http://localhost/api/auth/signup", "POST", {
        email: "b@example.com",
        password: "strong-password-b",
        city: "Chennai",
        diet: "nonveg",
      }),
    );
    const a = await aRes.json();
    const b = await bRes.json();

    // User A tries to overwrite User B by sending user_id and userId in body
    const putRes = await profilePUT(
      jsonRequest(
        "http://localhost/api/profile",
        "PUT",
        { user_id: b.user_id, userId: b.user_id, diet: "jain" },
        a.token,
      ),
    );
    expect(putRes.status).toBe(200);

    // User A tries to read User B's profile via query param -> still gets User A only
    const aProfile = await (
      await profileGET(
        jsonRequest(`http://localhost/api/profile?user_id=${b.user_id}`, "GET", undefined, a.token),
      )
    ).json();
    const bProfile = await (
      await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, b.token))
    ).json();
    expect(aProfile.profile.user_id).toBe(a.user_id);
    expect(aProfile.profile.diet).toBe("jain");
    expect(bProfile.profile.user_id).toBe(b.user_id);
    expect(bProfile.profile.diet).toBe("nonveg");
    expect(bProfile.profile.city).toBe("Chennai");

    // User A cannot revoke User B's token
    const [bTokRow] = await handle!.db
      .select()
      .from(tokens)
      .where(eq(tokens.tokenHash, hashToken(b.token)));
    expect(bTokRow).toBeDefined();
    const revokedByA = await revokeTokenById(handle!.db, a.user_id, bTokRow!.id);
    expect(revokedByA).toBe(false);
    const bStillValid = await profileGET(
      jsonRequest("http://localhost/api/profile", "GET", undefined, b.token),
    );
    expect(bStillValid.status).toBe(200);
  });

  it("implements POST /api/eval/token exact contract", async () => {
    // 1. All fields + Bangalore alias + nut synonym
    const res1 = await evalTokenPOST(
      jsonRequest("http://localhost/api/eval/token", "POST", {
        diet: "eggetarian",
        allergens: ["nuts"],
        city: "bangalore",
        budget: 500,
      }),
    );
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(Object.keys(body1)).toEqual(["token"]);
    expect(body1.token).toMatch(/^twg_eval_/);

    const prof1Res = await profileGET(
      jsonRequest("http://localhost/api/profile", "GET", undefined, body1.token),
    );
    expect(prof1Res.status).toBe(200);
    const { profile: prof1 } = await prof1Res.json();
    expect(prof1.is_eval).toBe(true);
    expect(prof1.diet).toBe("eggetarian");
    expect(prof1.allergens).toEqual(["peanut", "tree_nut"]);
    expect(prof1.city).toBe("Bengaluru");
    expect(prof1.address_lat).toBe(DEFAULT_CITY_COORDS.Bengaluru.lat);
    expect(prof1.address_lng).toBe(DEFAULT_CITY_COORDS.Bengaluru.lng);
    expect(prof1.default_budget_inr).toBe(500);

    // 2. Omitted allergens & budget -> [] and null
    const res2 = await evalTokenPOST(
      jsonRequest("http://localhost/api/eval/token", "POST", {
        diet: "veg",
        city: "HYDERABAD",
      }),
    );
    expect(res2.status).toBe(200);
    const { token: token2 } = await res2.json();
    expect(token2).not.toBe(body1.token);

    const { profile: prof2 } = await (
      await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, token2))
    ).json();
    expect(prof2.user_id).not.toBe(prof1.user_id);
    expect(prof2.allergens).toEqual([]);
    expect(prof2.default_budget_inr).toBeNull();
    expect(prof2.city).toBe("Hyderabad");

    // 3. Explicit null budget
    const res3 = await evalTokenPOST(
      jsonRequest("http://localhost/api/eval/token", "POST", {
        diet: "jain",
        allergens: ["gluten"],
        city: "delhi",
        budget: null,
      }),
    );
    expect(res3.status).toBe(200);
    const { token: token3 } = await res3.json();
    const { profile: prof3 } = await (
      await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, token3))
    ).json();
    expect(prof3.default_budget_inr).toBeNull();

    // 4. Fourth diet ("nonveg") + mixed-case plural allergens
    const res4 = await evalTokenPOST(
      jsonRequest("http://localhost/api/eval/token", "POST", {
        diet: "nonveg",
        allergens: ["Peanuts", "Tree Nuts"],
        city: "Pune",
        budget: 750,
      }),
    );
    expect(res4.status).toBe(200);
    const { token: token4 } = await res4.json();
    const { profile: prof4 } = await (
      await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, token4))
    ).json();
    expect(prof4.diet).toBe("nonveg");
    expect(prof4.allergens).toEqual(["peanut", "tree_nut"]);
    expect(prof4.city).toBe("Pune");
    expect(prof4.default_budget_inr).toBe(750);

    // 5. Two identical payloads produce two distinct users and two distinct tokens
    const identicalPayload = { diet: "veg", allergens: ["dairy"], city: "Chennai", budget: 300 };
    const dupA = await (
      await evalTokenPOST(jsonRequest("http://localhost/api/eval/token", "POST", identicalPayload))
    ).json();
    const dupB = await (
      await evalTokenPOST(jsonRequest("http://localhost/api/eval/token", "POST", identicalPayload))
    ).json();
    expect(dupA.token).not.toBe(dupB.token);
    const dupProfA = (
      await (await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, dupA.token))).json()
    ).profile;
    const dupProfB = (
      await (await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, dupB.token))).json()
    ).profile;
    expect(dupProfA.user_id).not.toBe(dupProfB.user_id);

    // 6. Eval user cannot log in with password
    const loginAttempt = await loginPOST(
      jsonRequest("http://localhost/api/auth/login", "POST", {
        email: prof1.email,
        password: "any-password",
      }),
    );
    expect(loginAttempt.status).toBe(401);

    // 7. Token stored hashed only
    const [tokRow] = await handle!.db
      .select()
      .from(tokens)
      .where(eq(tokens.tokenHash, hashToken(body1.token)));
    expect(tokRow?.kind).toBe("eval");

    // 8. Invalid diet, unknown city, and malformed JSON rejected with 400
    const badDiet = await evalTokenPOST(
      jsonRequest("http://localhost/api/eval/token", "POST", {
        diet: "keto",
        city: "Mumbai",
      }),
    );
    expect(badDiet.status).toBe(400);

    const badCity = await evalTokenPOST(
      jsonRequest("http://localhost/api/eval/token", "POST", {
        diet: "veg",
        city: "Kolkata",
      }),
    );
    expect(badCity.status).toBe(400);

    const badJson = await evalTokenPOST(
      new Request("http://localhost/api/eval/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not valid json",
      }),
    );
    expect(badJson.status).toBe(400);

    // Sanity check user count: 6 distinct eval users created
    const [evalUsersCount] = await handle!.db
      .select({ c: sql<number>`count(*)::int` })
      .from(users)
      .where(eq(users.isEval, true));
    expect(evalUsersCount?.c).toBe(6);

    // Confirm profile rows match users
    const [profCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(profiles);
    expect(profCount?.c).toBe(6);
  });

  it("applies two concurrent partial profile updates without losing either change", async () => {
    const signupRes = await signupPOST(
      jsonRequest("http://localhost/api/auth/signup", "POST", {
        email: "concurrent@example.com",
        password: "strong-password-1",
        city: "Bengaluru",
        diet: "veg",
        allergens: [],
        default_budget_inr: 300,
      }),
    );
    const { token } = await signupRes.json();

    // Two concurrent updates touching disjoint fields (including a city change with default coords)
    const [resA, resB] = await Promise.all([
      profilePUT(
        jsonRequest(
          "http://localhost/api/profile",
          "PUT",
          {
            diet: "jain",
            allergens: ["dairy", "peanut"],
            display_name: "Concurrent User",
          },
          token,
        ),
      ),
      profilePUT(
        jsonRequest(
          "http://localhost/api/profile",
          "PUT",
          {
            city: "Pune",
            default_budget_inr: 750,
          },
          token,
        ),
      ),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const finalRes = await profileGET(
      jsonRequest("http://localhost/api/profile", "GET", undefined, token),
    );
    expect(finalRes.status).toBe(200);
    const { profile } = await finalRes.json();

    expect(profile.diet).toBe("jain");
    expect(profile.allergens).toEqual(["dairy", "peanut"]);
    expect(profile.display_name).toBe("Concurrent User");
    expect(profile.city).toBe("Pune");
    expect(profile.address_text).toBe("Default Pune Centre");
    expect(profile.address_lat).toBe(DEFAULT_CITY_COORDS.Pune.lat);
    expect(profile.address_lng).toBe(DEFAULT_CITY_COORDS.Pune.lng);
    expect(profile.default_budget_inr).toBe(750);
  });
});
