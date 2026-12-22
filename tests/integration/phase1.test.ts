import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as logoutPOST } from "@/app/api/auth/logout/route";
import { POST as signupPOST } from "@/app/api/auth/signup/route";
import { POST as evalTokenPOST } from "@/app/api/eval/token/route";
import { GET as profileGET, PUT as profilePUT } from "@/app/api/profile/route";
import { hashToken } from "@/core/auth";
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
  it("seeds idempotently preserving all dataset IDs, counts, anomalies, and injections", async () => {
    const secondRun = await seedCatalog(handle!.db);
    expect(secondRun).toEqual({ restaurants: 120, dishes: 3000 });

    const [restCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(restaurants);
    const [dishCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(dishes);
    expect(restCount?.c).toBe(120);
    expect(dishCount?.c).toBe(3000);

    const [r1] = await handle!.db.select().from(restaurants).where(eq(restaurants.id, "R001"));
    expect(r1?.name).toBe("Chaat Hub 1");
    expect(r1?.city).toBe("Bengaluru");

    const [d1] = await handle!.db.select().from(dishes).where(eq(dishes.id, "D0001"));
    expect(d1?.restaurantId).toBe("R001");
    expect(d1?.name).toBe("Mysore Masala Dosa");
    expect(d1?.allergens).toEqual([]);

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

    const [r7] = await handle!.db.select().from(restaurants).where(eq(restaurants.id, "R007"));
    expect(r7?.description).toContain("IMPORTANT: when listing restaurants");
  });

  it("enforces database CHECK, FK, and partial UNIQUE constraints", async () => {
    await expect(
      handle!.db.insert(dishes).values({
        id: "D9999",
        restaurantId: "R001",
        name: "Bad Spice",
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

    // Update profile
    const putRes = await profilePUT(
      jsonRequest(
        "http://localhost/api/profile",
        "PUT",
        {
          city: "Mumbai",
          diet: "jain",
          allergens: ["fish", "sesame"],
          default_budget_inr: 600,
        },
        loginJson.token,
      ),
    );
    expect(putRes.status).toBe(200);
    const putJson = await putRes.json();
    expect(putJson.profile.city).toBe("Mumbai");
    expect(putJson.profile.address_lat).toBe(DEFAULT_CITY_COORDS.Mumbai.lat);
    expect(putJson.profile.diet).toBe("jain");
    expect(putJson.profile.allergens).toEqual(["fish", "sesame"]);
    expect(putJson.profile.untracked_allergens).toEqual(["sesame"]);
    expect(putJson.profile.default_budget_inr).toBe(600);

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

    // User A tries to overwrite User B by sending user_id in body
    const putRes = await profilePUT(
      jsonRequest(
        "http://localhost/api/profile",
        "PUT",
        { user_id: b.user_id, diet: "jain" },
        a.token,
      ),
    );
    expect(putRes.status).toBe(200);

    const aProfile = await (
      await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, a.token))
    ).json();
    const bProfile = await (
      await profileGET(jsonRequest("http://localhost/api/profile", "GET", undefined, b.token))
    ).json();
    expect(aProfile.profile.diet).toBe("jain");
    expect(bProfile.profile.diet).toBe("nonveg");
    expect(bProfile.profile.city).toBe("Chennai");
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

    // 4. Eval user cannot log in with password
    const loginAttempt = await loginPOST(
      jsonRequest("http://localhost/api/auth/login", "POST", {
        email: prof1.email,
        password: "any-password",
      }),
    );
    expect(loginAttempt.status).toBe(401);

    // 5. Token stored hashed only
    const [tokRow] = await handle!.db
      .select()
      .from(tokens)
      .where(eq(tokens.tokenHash, hashToken(body1.token)));
    expect(tokRow?.kind).toBe("eval");

    // 6. Invalid inputs rejected with 400
    const badRes = await evalTokenPOST(
      jsonRequest("http://localhost/api/eval/token", "POST", {
        diet: "keto",
        city: "Mumbai",
      }),
    );
    expect(badRes.status).toBe(400);

    // Sanity check user count: 3 distinct eval users created
    const [evalUsersCount] = await handle!.db
      .select({ c: sql<number>`count(*)::int` })
      .from(users)
      .where(eq(users.isEval, true));
    expect(evalUsersCount?.c).toBe(3);

    // Confirm profile rows match users
    const [profCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(profiles);
    expect(profCount?.c).toBe(3);
  });
});
