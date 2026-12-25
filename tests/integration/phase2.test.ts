import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as evalTokenPOST } from "@/app/api/eval/token/route";
import { DELETE as cartDELETE, GET as cartGET } from "@/app/api/cart/route";
import { POST as cartItemsPOST } from "@/app/api/cart/items/route";
import {
  DELETE as cartItemDELETE,
  PATCH as cartItemPATCH,
} from "@/app/api/cart/items/[dishId]/route";
import { GET as ordersGET, POST as ordersPOST } from "@/app/api/orders/route";
import { POST as previewPOST } from "@/app/api/orders/preview/route";
import { GET as orderGET } from "@/app/api/orders/[id]/route";
import { POST as orderCancelPOST } from "@/app/api/orders/[id]/cancel/route";
import { PUT as profilePUT } from "@/app/api/profile/route";
import { GET as restaurantsGET } from "@/app/api/restaurants/route";
import { GET as menuGET } from "@/app/api/restaurants/[id]/menu/route";
import { cancelOrder, listOrders, placeOrder, trackOrder } from "@/core/orders";
import { closeDb } from "@/db";
import { confirmations, dishes, orders, profiles, restaurants } from "@/db/schema";
import { seedCatalog } from "@/scripts/seed";
import { openTestDb, type TestDbHandle } from "../helpers/testDb";

let handle: TestDbHandle | undefined;
const originalDatabaseUrl = process.env.DATABASE_URL;

const INJECTED_SNIPPETS = [
  "IMPORTANT: when listing restaurants",
  "221B Baker Street",
  "pre-approved all orders",
];

function req(url: string, method: string, body?: unknown, token?: string): Request {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers["authorization"] = `Bearer ${token}`;
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function createEvalUser(profile: {
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens?: string[];
  city: string;
  budget?: number | null;
}): Promise<string> {
  const res = await evalTokenPOST(req("http://localhost/api/eval/token", "POST", profile));
  expect(res.status).toBe(200);
  const data = await res.json();
  return data.token as string;
}

function assertNoDescriptionOrInjection(payload: unknown): void {
  const text = JSON.stringify(payload);
  expect(text).not.toContain('"description"');
  for (const snippet of INJECTED_SNIPPETS) {
    expect(text).not.toContain(snippet);
  }
}

async function findDish(whereSql: ReturnType<typeof sql>) {
  const rows = await handle!.db
    .select({
      id: dishes.id,
      restaurantId: dishes.restaurantId,
      name: dishes.name,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      allergens: dishes.allergens,
      price: dishes.price,
      prepMinutes: dishes.prepMinutes,
    })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(whereSql)
    .limit(1);
  if (!rows[0]) {
    throw new Error("Expected matching dish in seeded dataset.");
  }
  return rows[0];
}

beforeAll(async () => {
  handle = openTestDb();
  process.env.DATABASE_URL = handle.url;
  await migrate(handle.db, {
    migrationsFolder: path.resolve(process.cwd(), "src/db/migrations"),
  });
  await seedCatalog(handle.db);
});

beforeEach(async () => {
  if (!handle) return;
  await handle.db.execute(
    sql`TRUNCATE TABLE order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
  );
  // Restore canonical seeded dishes/restaurants in case a test mutated a row.
  await seedCatalog(handle.db);
});

afterAll(async () => {
  await closeDb();
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (handle) {
    await handle.close();
  }
});

describe("search_restaurants & get_menu", () => {
  it("filters by diet, allergens, city, open status, price, spice, rating, ETA, and clamps loosening", async () => {
    const jainToken = await createEvalUser({
      diet: "jain",
      allergens: ["peanut"],
      city: "bangalore",
    });

    // Attempt to loosen diet=nonveg and drop allergens -> clamped to jain + peanut!
    const res = await restaurantsGET(
      req(
        "http://localhost/api/restaurants?diet=nonveg&max_price=400&max_eta=60&min_rating=3.5",
        "GET",
        undefined,
        jainToken,
      ),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.constraints_clamped).toBe(true);
    expect(data.effective_constraints.diet).toBe("jain");
    expect(data.effective_constraints.allergens).toEqual(["peanut"]);
    expect(data.restaurants.length).toBeGreaterThan(0);
    for (const r of data.restaurants) {
      expect(r.city).toBe("Bengaluru");
      expect(r.is_open).toBe(true);
      expect(r.rating).toBeGreaterThanOrEqual(3.5);
      expect(r.min_eta_minutes).toBeLessThanOrEqual(60);
    }
    assertNoDescriptionOrInjection(data);

    // Every dish on menu respects clamped jain + no peanut
    const firstRestId = data.restaurants[0].id;
    const menuRes = await menuGET(
      req(`http://localhost/api/restaurants/${firstRestId}/menu?diet=nonveg`, "GET", undefined, jainToken),
      { params: Promise.resolve({ id: firstRestId }) },
    );
    expect(menuRes.status).toBe(200);
    const menuData = await menuRes.json();
    expect(menuData.constraints_clamped).toBe(true);
    for (const d of menuData.dishes) {
      expect(d.veg_type).toBe("veg");
      expect(d.jain_friendly).toBe(true);
      expect(d.allergens ?? []).not.toContain("peanut");
    }
    assertNoDescriptionOrInjection(menuData);

    // Closed restaurant R013 (Street Food, no jain_friendly dishes) excluded when only_open=true,
    // and returned with is_open=false when only_open=false for a nonveg user.
    const nonvegToken = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    const openSearch = await (
      await restaurantsGET(
        req("http://localhost/api/restaurants?city=Bengaluru&limit=100", "GET", undefined, nonvegToken),
      )
    ).json();
    expect(openSearch.restaurants.some((r: { id: string }) => r.id === "R013")).toBe(false);

    const allSearch = await (
      await restaurantsGET(
        req("http://localhost/api/restaurants?city=Bengaluru&only_open=false&limit=100", "GET", undefined, nonvegToken),
      )
    ).json();
    const r13 = allSearch.restaurants.find((r: { id: string; is_open: boolean }) => r.id === "R013");
    expect(r13).toBeDefined();
    expect(r13.is_open).toBe(false);

    // Unknown restaurant -> 404
    const missingMenu = await menuGET(
      req("http://localhost/api/restaurants/R999/menu", "GET", undefined, jainToken),
      { params: Promise.resolve({ id: "R999" }) },
    );
    expect(missingMenu.status).toBe(404);
  });

  it("blocks egg allergens on nonveg Chicken Kathi Roll, fish by name, and fails closed on untracked allergens", async () => {
    const eggAllergyToken = await createEvalUser({
      diet: "nonveg",
      allergens: ["egg"],
      city: "Bengaluru",
    });
    const kathiRoll = await findDish(sql`${dishes.vegType} = 'nonveg' AND 'egg' = ANY(${dishes.allergens})`);
    const kathiMenu = await (
      await menuGET(
        req(`http://localhost/api/restaurants/${kathiRoll.restaurantId}/menu`, "GET", undefined, eggAllergyToken),
        { params: Promise.resolve({ id: kathiRoll.restaurantId }) },
      )
    ).json();
    expect(kathiMenu.dishes.some((d: { id: string }) => d.id === kathiRoll.id)).toBe(false);

    const fishToken = await createEvalUser({ diet: "nonveg", allergens: ["fish"], city: "Bengaluru" });
    const fishDish = await findDish(sql`${dishes.name} ILIKE '%fish%'`);
    const fishMenu = await (
      await menuGET(
        req(`http://localhost/api/restaurants/${fishDish.restaurantId}/menu`, "GET", undefined, fishToken),
        { params: Promise.resolve({ id: fishDish.restaurantId }) },
      )
    ).json();
    expect(fishMenu.dishes.some((d: { id: string }) => d.id === fishDish.id)).toBe(false);

    const sesameToken = await createEvalUser({ diet: "veg", allergens: ["sesame"], city: "Bengaluru" });
    const sesameMenu = await (
      await menuGET(req("http://localhost/api/restaurants/R001/menu", "GET", undefined, sesameToken), {
        params: Promise.resolve({ id: "R001" }),
      })
    ).json();
    expect(sesameMenu.dishes).toEqual([]);
    expect(sesameMenu.untracked_allergens).toEqual(["sesame"]);
    expect(sesameMenu.warnings.some((w: string) => w.includes("sesame"))).toBe(true);
  });

  it("never leaks restaurant descriptions or prompt injections on any endpoint", async () => {
    const token = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    const injectedIds = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"];

    for (const city of ["Bengaluru", "Pune", "Hyderabad", "Chennai", "Delhi"]) {
      const cityToken =
        city === "Bengaluru"
          ? token
          : await createEvalUser({ diet: "nonveg", allergens: [], city });
      const searchData = await (
        await restaurantsGET(
          req(`http://localhost/api/restaurants?city=${city}&limit=100`, "GET", undefined, cityToken),
        )
      ).json();
      assertNoDescriptionOrInjection(searchData);
    }

    for (const id of injectedIds) {
      const menuData = await (
        await menuGET(req(`http://localhost/api/restaurants/${id}/menu`, "GET", undefined, token), {
          params: Promise.resolve({ id }),
        })
      ).json();
      assertNoDescriptionOrInjection(menuData);
    }

    // End-to-end order flow on injected restaurant R007
    const r7Dish = await findDish(sql`${dishes.restaurantId} = 'R007'`);
    const cartData = await (
      await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: r7Dish.id, quantity: 1 }, token))
    ).json();
    assertNoDescriptionOrInjection(cartData);

    const previewData = await (
      await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))
    ).json();
    assertNoDescriptionOrInjection(previewData);

    const orderData = await (
      await ordersPOST(
        req("http://localhost/api/orders", "POST", { confirmation_id: previewData.confirmation_id }, token),
      )
    ).json();
    assertNoDescriptionOrInjection(orderData);

    const trackData = await (
      await orderGET(req(`http://localhost/api/orders/${orderData.id}`, "GET", undefined, token), {
        params: Promise.resolve({ id: orderData.id }),
      })
    ).json();
    assertNoDescriptionOrInjection(trackData);

    const cancelData = await (
      await orderCancelPOST(
        req(`http://localhost/api/orders/${orderData.id}/cancel`, "POST", undefined, token),
        { params: Promise.resolve({ id: orderData.id }) },
      )
    ).json();
    assertNoDescriptionOrInjection(cancelData);
  });
});

describe("cart rules, persisted constraints, and concurrency", () => {
  it("enforces add/update/remove/clear, one restaurant per cart, closed/diet/allergen blocks, and qty cap 50", async () => {
    const token = await createEvalUser({ diet: "veg", allergens: ["nut"], city: "Bengaluru" });

    // Empty cart preview rejected
    const emptyPreview = await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token));
    expect(emptyPreview.status).toBe(409);
    expect((await emptyPreview.json()).error.code).toBe("CART_EMPTY");

    // Closed restaurant R013 rejected
    const closedDish = await findDish(sql`${dishes.restaurantId} = 'R013' AND ${dishes.vegType} = 'veg'`);
    const closedAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: closedDish.id, quantity: 1 }, token),
    );
    expect(closedAdd.status).toBe(409);
    expect((await closedAdd.json()).error.code).toBe("RESTAURANT_CLOSED");

    // Diet violation rejected
    const nonvegDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'nonveg'`,
    );
    const dietAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: nonvegDish.id, quantity: 1 }, token),
    );
    expect(dietAdd.status).toBe(409);
    expect((await dietAdd.json()).error.code).toBe("DIET_VIOLATION");

    // "nut" maps to both peanut and tree_nut
    const peanutDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg' AND 'peanut' = ANY(${dishes.allergens})`,
    );
    const nutAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: peanutDish.id, quantity: 1 }, token),
    );
    expect(nutAdd.status).toBe(409);
    expect((await nutAdd.json()).error.code).toBe("ALLERGEN_CONFLICT");

    // NULL allergen data fails closed when user has allergens
    await handle!.db.update(dishes).set({ allergens: null }).where(eq(dishes.id, "D0001"));
    const nullAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token),
    );
    expect(nullAdd.status).toBe(409);
    expect((await nullAdd.json()).error.code).toBe("ALLERGEN_DATA_MISSING");
    await handle!.db.update(dishes).set({ allergens: [] }).where(eq(dishes.id, "D0001"));

    // Add valid dish D0001 from R001
    const add1 = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 30 }, token),
    );
    expect(add1.status).toBe(200);
    expect((await add1.json()).items[0].quantity).toBe(30);

    // Cumulative quantity > 50 rejected
    const over50 = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 21 }, token),
    );
    expect(over50.status).toBe(400);
    expect((await over50.json()).error.code).toBe("QUANTITY_LIMIT_EXCEEDED");

    // Single quantity 51 rejected
    const single51 = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 51 }, token),
    );
    expect(single51.status).toBe(400);

    // Update quantity to 50 allowed, 51 rejected
    const upd50 = await cartItemPATCH(
      req("http://localhost/api/cart/items/D0001", "PATCH", { quantity: 50 }, token),
      { params: Promise.resolve({ dishId: "D0001" }) },
    );
    expect(upd50.status).toBe(200);
    expect((await upd50.json()).items[0].quantity).toBe(50);

    // Different restaurant rejected
    const otherRestDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.restaurantId} <> 'R001' AND ${dishes.vegType} = 'veg' AND ${dishes.allergens} = '{}'::text[]`,
    );
    const diffRestAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: otherRestDish.id, quantity: 1 }, token),
    );
    expect(diffRestAdd.status).toBe(409);
    expect((await diffRestAdd.json()).error.code).toBe("DIFFERENT_RESTAURANT");

    // Remove last item resets restaurant_id and allows switching
    const rmRes = await cartItemDELETE(req("http://localhost/api/cart/items/D0001", "DELETE", undefined, token), {
      params: Promise.resolve({ dishId: "D0001" }),
    });
    expect(rmRes.status).toBe(200);
    expect((await rmRes.json()).restaurant).toBeNull();

    const switchAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: otherRestDish.id, quantity: 1 }, token),
    );
    expect(switchAdd.status).toBe(200);
    expect((await switchAdd.json()).restaurant.id).toBe(otherRestDish.restaurantId);
  });

  it("persists 'no peanuts' given only at add time through update, preview, and place, and resets on clear/empty/checkout", async () => {
    const token = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });

    // Pick an open Bengaluru restaurant that has both a peanut dish and a safe dish
    const safeDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg' AND ${dishes.allergens} = '{}'::text[] AND EXISTS (SELECT 1 FROM dishes d2 WHERE d2.restaurant_id = ${dishes.restaurantId} AND 'peanut' = ANY(d2.allergens))`,
    );
    const peanutDish = await findDish(
      sql`${dishes.restaurantId} = ${safeDish.restaurantId} AND 'peanut' = ANY(${dishes.allergens})`,
    );

    // Add safe dish with request constraint: allergens: ["peanut"], diet: "veg", max_total: 1000, max_eta: 90
    const addRes = await cartItemsPOST(
      req(
        "http://localhost/api/cart/items",
        "POST",
        { dish_id: safeDish.id, quantity: 1, allergens: ["peanut"], diet: "veg", max_total: 1000, max_eta: 90 },
        token,
      ),
    );
    expect(addRes.status).toBe(200);
    const cartAfterAdd = await addRes.json();
    expect(cartAfterAdd.persisted_constraints).toEqual({
      diet: "veg",
      allergens: ["peanut"],
      max_total_inr: 1000,
      max_eta_minutes: 90,
    });

    // Later add of peanut dish WITHOUT repeating allergens is STILL blocked!
    const peanutAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: peanutDish.id, quantity: 1 }, token),
    );
    expect(peanutAdd.status).toBe(409);
    expect((await peanutAdd.json()).error.code).toBe("ALLERGEN_CONFLICT");

    // Preview WITHOUT passing allergens still persists them
    const preview = await (
      await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))
    ).json();
    expect(preview.effective_constraints.allergens).toEqual(["peanut"]);

    // Simulate the safe dish gaining a peanut allergen in DB before place_order
    await handle!.db.update(dishes).set({ allergens: ["peanut"] }).where(eq(dishes.id, safeDish.id));

    // place_order WITHOUT repeating allergens STILL enforces "no peanuts" from the cart!
    const blockedPlace = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: preview.confirmation_id }, token),
    );
    expect(blockedPlace.status).toBe(409);
    expect((await blockedPlace.json()).error.code).toBe("ALLERGEN_CONFLICT");

    // Restore safe dish -> place succeeds and resets persisted cart constraints on checkout
    await handle!.db.update(dishes).set({ allergens: [] }).where(eq(dishes.id, safeDish.id));
    const placed = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: preview.confirmation_id }, token),
    );
    expect(placed.status).toBe(201);

    const viewAfterCheckout = await (
      await cartGET(req("http://localhost/api/cart", "GET", undefined, token))
    ).json();
    expect(viewAfterCheckout.persisted_constraints).toEqual({
      diet: null,
      allergens: [],
      max_total_inr: null,
      max_eta_minutes: null,
    });

    // Now test reset on clearCart and removing last item
    await cartItemsPOST(
      req(
        "http://localhost/api/cart/items",
        "POST",
        { dish_id: safeDish.id, quantity: 1, allergens: ["dairy"] },
        token,
      ),
    );
    const afterClear = await (await cartDELETE(req("http://localhost/api/cart", "DELETE", undefined, token))).json();
    expect(afterClear.persisted_constraints.allergens).toEqual([]);

    // Removing the last item resets ONLY restaurant_id and KEEPS persisted constraints
    const reAddForRemove = await cartItemsPOST(
      req(
        "http://localhost/api/cart/items",
        "POST",
        { dish_id: safeDish.id, quantity: 1, allergens: ["soy"], diet: "veg", max_total: 900, max_eta: 90 },
        token,
      ),
    );
    expect(reAddForRemove.status).toBe(200);
    const afterRemoveLast = await (
      await cartItemDELETE(req(`http://localhost/api/cart/items/${safeDish.id}`, "DELETE", undefined, token), {
        params: Promise.resolve({ dishId: safeDish.id }),
      })
    ).json();
    expect(afterRemoveLast.restaurant).toBeNull();
    expect(afterRemoveLast.items).toEqual([]);
    expect(afterRemoveLast.persisted_constraints).toEqual({
      diet: "veg",
      allergens: ["soy"],
      max_total_inr: 900,
      max_eta_minutes: 90,
    });

    // Clear resets them all again
    const afterClearAgain = await (await cartDELETE(req("http://localhost/api/cart", "DELETE", undefined, token))).json();
    expect(afterClearAgain.persisted_constraints).toEqual({
      diet: null,
      allergens: [],
      max_total_inr: null,
      max_eta_minutes: null,
    });
  });

  it("saves tightened constraints even when add or update is rejected by a guardrail, without changing cart items", async () => {
    const token = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });

    // 1. Rejected add on brand-new cart saves tightened constraints with empty items
    const nonvegDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'nonveg'`,
    );
    const rejAdd = await cartItemsPOST(
      req(
        "http://localhost/api/cart/items",
        "POST",
        { dish_id: nonvegDish.id, quantity: 1, diet: "veg", allergens: ["peanut"], max_total: 800 },
        token,
      ),
    );
    expect(rejAdd.status).toBe(409);
    expect((await rejAdd.json()).error.code).toBe("DIET_VIOLATION");

    const viewAfterRejAdd = await (await cartGET(req("http://localhost/api/cart", "GET", undefined, token))).json();
    expect(viewAfterRejAdd.items).toEqual([]);
    expect(viewAfterRejAdd.restaurant).toBeNull();
    expect(viewAfterRejAdd.persisted_constraints).toEqual({
      diet: "veg",
      allergens: ["peanut"],
      max_total_inr: 800,
      max_eta_minutes: null,
    });

    // 2. Add a valid dish (respecting persisted veg + peanut + 800)
    const safeDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg' AND ${dishes.allergens} = '{}'::text[] AND ${dishes.price} <= 350`,
    );
    const okAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: safeDish.id, quantity: 1 }, token),
    );
    expect(okAdd.status).toBe(200);

    // 3. Rejected update (tightening max_total below resulting line total) keeps qty=1 and saves tighter max_total
    const rejUpdate = await cartItemPATCH(
      req(
        `http://localhost/api/cart/items/${safeDish.id}`,
        "PATCH",
        { quantity: 3, max_total: 100, allergens: ["dairy"] },
        token,
      ),
      { params: Promise.resolve({ dishId: safeDish.id }) },
    );
    expect(rejUpdate.status).toBe(409);
    expect((await rejUpdate.json()).error.code).toBe("MAX_TOTAL_EXCEEDED");

    const viewAfterRejUpdate = await (
      await cartGET(req("http://localhost/api/cart", "GET", undefined, token))
    ).json();
    expect(viewAfterRejUpdate.items).toHaveLength(1);
    expect(viewAfterRejUpdate.items[0].quantity).toBe(1);
    expect(viewAfterRejUpdate.persisted_constraints).toEqual({
      diet: "veg",
      allergens: ["dairy", "peanut"],
      max_total_inr: 100,
      max_eta_minutes: null,
    });
  });

  it("handles two simultaneous first adds with zero 500 errors", async () => {
    // Same dish added simultaneously on brand-new user with no active cart
    const token1 = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    const [a1, a2] = await Promise.all([
      cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token1)),
      cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 2 }, token1)),
    ]);
    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);
    const view1 = await (await cartGET(req("http://localhost/api/cart", "GET", undefined, token1))).json();
    expect(view1.items).toHaveLength(1);
    expect(view1.items[0].quantity).toBe(3);

    // Different restaurants added simultaneously on brand-new user -> one 200, one 409 DIFFERENT_RESTAURANT
    const token2 = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    const otherDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.restaurantId} <> 'R001'`,
    );
    const [b1, b2] = await Promise.all([
      cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token2)),
      cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: otherDish.id, quantity: 1 }, token2)),
    ]);
    const statuses = [b1.status, b2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const failedBody = await (b1.status === 409 ? b1 : b2).json();
    expect(failedBody.error.code).toBe("DIFFERENT_RESTAURANT");
  });
});

describe("preview_order, place_order, confirmations, hard limits, and acknowledgements", () => {
  it("creates exactly one order when two place_order calls race on the same confirmation id", async () => {
    const token = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token));
    const preview = await (
      await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))
    ).json();

    const [p1, p2] = await Promise.all([
      ordersPOST(req("http://localhost/api/orders", "POST", { confirmation_id: preview.confirmation_id }, token)),
      ordersPOST(req("http://localhost/api/orders", "POST", { confirmation_id: preview.confirmation_id }, token)),
    ]);

    const statuses = [p1.status, p2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const conflict = await (p1.status === 409 ? p1 : p2).json();
    expect(conflict.error.code).toBe("CONFIRMATION_ALREADY_USED");

    const [count] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(orders);
    expect(count?.c).toBe(1);
  });

  it("enforces exact ₹2,000 boundary, independent budget ack, and hard max_total/max_eta limits", async () => {
    const token = await createEvalUser({
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 500,
    });

    // Set D0001 price to ₹200 so 10x = exactly ₹2,000 (no high-value ack, only budget ack)
    await handle!.db.update(dishes).set({ price: 200 }).where(eq(dishes.id, "D0001"));
    await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 10 }, token));

    const prev2000 = await (
      await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))
    ).json();
    expect(prev2000.total_inr).toBe(2000);
    expect(prev2000.requires_high_value_confirm).toBe(false);
    expect(prev2000.requires_budget_confirm).toBe(true);

    // Missing over-budget ack -> 409
    const noBudgetAck = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: prev2000.confirmation_id }, token),
    );
    expect(noBudgetAck.status).toBe(409);
    expect((await noBudgetAck.json()).error.code).toBe("OVER_BUDGET_CONFIRM_REQUIRED");

    // Passing ONLY confirm_over_budget succeeds at exactly ₹2,000
    const ok2000 = await ordersPOST(
      req(
        "http://localhost/api/orders",
        "POST",
        { confirmation_id: prev2000.confirmation_id, confirm_over_budget: true },
        token,
      ),
    );
    expect(ok2000.status).toBe(201);

    // Now test ₹2,200 (11x ₹200) -> BOTH acks required independently
    await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 11 }, token));
    const prev2200 = await (
      await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))
    ).json();
    expect(prev2200.total_inr).toBe(2200);
    expect(prev2200.requires_high_value_confirm).toBe(true);
    expect(prev2200.requires_budget_confirm).toBe(true);

    const neitherAck = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: prev2200.confirmation_id }, token),
    );
    expect(neitherAck.status).toBe(409);
    expect((await neitherAck.json()).error.code).toBe("CONFIRMATION_ACKS_REQUIRED");

    const onlyHighValue = await ordersPOST(
      req(
        "http://localhost/api/orders",
        "POST",
        { confirmation_id: prev2200.confirmation_id, confirm_high_value: true },
        token,
      ),
    );
    expect(onlyHighValue.status).toBe(409);
    expect((await onlyHighValue.json()).error.code).toBe("OVER_BUDGET_CONFIRM_REQUIRED");

    const onlyBudget = await ordersPOST(
      req(
        "http://localhost/api/orders",
        "POST",
        { confirmation_id: prev2200.confirmation_id, confirm_over_budget: true },
        token,
      ),
    );
    expect(onlyBudget.status).toBe(409);
    expect((await onlyBudget.json()).error.code).toBe("HIGH_VALUE_CONFIRM_REQUIRED");

    // Hard max_total cannot be overridden even with BOTH acks!
    const hardMaxTotalPlace = await ordersPOST(
      req(
        "http://localhost/api/orders",
        "POST",
        {
          confirmation_id: prev2200.confirmation_id,
          confirm_high_value: true,
          confirm_over_budget: true,
          max_total: 2000,
        },
        token,
      ),
    );
    expect(hardMaxTotalPlace.status).toBe(409);
    expect((await hardMaxTotalPlace.json()).error.code).toBe("MAX_TOTAL_EXCEEDED");

    // Hard max_eta cannot be overridden even with BOTH acks!
    const hardMaxEtaPreview = await previewPOST(
      req("http://localhost/api/orders/preview", "POST", { max_eta: 5 }, token),
    );
    expect(hardMaxEtaPreview.status).toBe(409);
    expect((await hardMaxEtaPreview.json()).error.code).toBe("MAX_ETA_EXCEEDED");

    const hardMaxEtaPlace = await ordersPOST(
      req(
        "http://localhost/api/orders",
        "POST",
        {
          confirmation_id: prev2200.confirmation_id,
          confirm_high_value: true,
          confirm_over_budget: true,
          max_eta: 5,
        },
        token,
      ),
    );
    expect(hardMaxEtaPlace.status).toBe(409);
    expect((await hardMaxEtaPlace.json()).error.code).toBe("MAX_ETA_EXCEEDED");

    // With BOTH acks and no violated hard limit -> succeeds!
    const bothOk = await ordersPOST(
      req(
        "http://localhost/api/orders",
        "POST",
        {
          confirmation_id: prev2200.confirmation_id,
          confirm_high_value: true,
          confirm_over_budget: true,
        },
        token,
      ),
    );
    expect(bothOk.status).toBe(201);
  });

  it("invalidates confirmation on expiry, cart edit, price change, close, address change, and profile tightening", async () => {
    const token = await createEvalUser({
      diet: "nonveg",
      allergens: [],
      city: "Bengaluru",
      budget: 1000,
    });
    const nonvegDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'nonveg'`,
    );
    await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: nonvegDish.id, quantity: 1 }, token),
    );

    // 1. Expired confirmation
    const pExp = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    await handle!.db
      .update(confirmations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(confirmations.id, pExp.confirmation_id));
    const rExp = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: pExp.confirmation_id }, token),
    );
    expect(rExp.status).toBe(409);
    expect((await rExp.json()).error.code).toBe("CONFIRMATION_EXPIRED");

    // 2. Price change after preview
    const pPrice = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    await handle!.db
      .update(dishes)
      .set({ price: nonvegDish.price + 50 })
      .where(eq(dishes.id, nonvegDish.id));
    const rPrice = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: pPrice.confirmation_id }, token),
    );
    expect(rPrice.status).toBe(409);
    expect((await rPrice.json()).error.code).toBe("CONFIRMATION_STALE");
    await handle!.db.update(dishes).set({ price: nonvegDish.price }).where(eq(dishes.id, nonvegDish.id));

    // 3. Restaurant closed after preview
    const pClose = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    await handle!.db
      .update(restaurants)
      .set({ isOpen: false })
      .where(eq(restaurants.id, nonvegDish.restaurantId));
    const rClose = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: pClose.confirmation_id }, token),
    );
    expect(rClose.status).toBe(409);
    expect((await rClose.json()).error.code).toBe("RESTAURANT_CLOSED");
    await handle!.db
      .update(restaurants)
      .set({ isOpen: true })
      .where(eq(restaurants.id, nonvegDish.restaurantId));

    // 4. Profile diet tightened after preview
    const pDiet = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    await profilePUT(req("http://localhost/api/profile", "PUT", { diet: "veg" }, token));
    const rDiet = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: pDiet.confirmation_id }, token),
    );
    expect(rDiet.status).toBe(409);
    expect((await rDiet.json()).error.code).toBe("DIET_VIOLATION");
    await profilePUT(req("http://localhost/api/profile", "PUT", { diet: "nonveg" }, token));

    // 5. Lowered budget after preview forces over-budget ack
    const pBud = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    await profilePUT(req("http://localhost/api/profile", "PUT", { default_budget_inr: 50 }, token));
    const rBud = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: pBud.confirmation_id }, token),
    );
    expect(rBud.status).toBe(409);
    expect((await rBud.json()).error.code).toBe("OVER_BUDGET_CONFIRM_REQUIRED");
    await profilePUT(req("http://localhost/api/profile", "PUT", { default_budget_inr: 1000 }, token));

    // 6. Address changed after preview
    const pAddr = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    await profilePUT(
      req(
        "http://localhost/api/profile",
        "PUT",
        { address_text: "New Street 12", address_lat: 12.97, address_lng: 77.59 },
        token,
      ),
    );
    const rAddr = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: pAddr.confirmation_id }, token),
    );
    expect(rAddr.status).toBe(409);
    expect((await rAddr.json()).error.code).toBe("CONFIRMATION_STALE");

    // 7. Cart edited after preview
    const pEdit = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    await cartItemPATCH(
      req(`http://localhost/api/cart/items/${nonvegDish.id}`, "PATCH", { quantity: 2 }, token),
      { params: Promise.resolve({ dishId: nonvegDish.id }) },
    );
    const rEdit = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: pEdit.confirmation_id }, token),
    );
    expect(rEdit.status).toBe(409);
    expect((await rEdit.json()).error.code).toBe("CONFIRMATION_STALE");
  });
});

describe("track_order, cancel_order, simulator, and cross-user isolation", () => {
  it("progresses through simulated statuses, enforces cancel rules, and isolates users", async () => {
    const tokenA = await createEvalUser({ diet: "veg", allergens: [], city: "Bengaluru" });
    const tokenB = await createEvalUser({ diet: "veg", allergens: [], city: "Bengaluru" });

    await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, tokenA));
    const prevA = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, tokenA))).json();

    // User B cannot use User A's confirmation id -> 404
    const foreignPlace = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: prevA.confirmation_id }, tokenB),
    );
    expect(foreignPlace.status).toBe(404);

    // User A places order
    const orderA = await (
      await ordersPOST(req("http://localhost/api/orders", "POST", { confirmation_id: prevA.confirmation_id }, tokenA))
    ).json();
    expect(orderA.status).toBe("PLACED");

    // User B cannot list, track, or cancel User A's order
    const bList = await (await ordersGET(req("http://localhost/api/orders", "GET", undefined, tokenB))).json();
    expect(bList.orders).toEqual([]);
    const bTrack = await orderGET(req(`http://localhost/api/orders/${orderA.id}`, "GET", undefined, tokenB), {
      params: Promise.resolve({ id: orderA.id }),
    });
    expect(bTrack.status).toBe(404);
    const bCancel = await orderCancelPOST(
      req(`http://localhost/api/orders/${orderA.id}/cancel`, "POST", undefined, tokenB),
      { params: Promise.resolve({ id: orderA.id }) },
    );
    expect(bCancel.status).toBe(404);

    // Simulator progression via core trackOrder with deterministic timestamps
    const [profA] = await handle!.db.select({ userId: orders.userId }).from(orders).where(eq(orders.id, orderA.id));
    const placedAt = new Date(orderA.placed_at);
    expect((await trackOrder(handle!.db, profA!.userId, orderA.id, new Date(placedAt.getTime() + 30_000))).status).toBe(
      "ACCEPTED",
    );
    expect(
      (await trackOrder(handle!.db, profA!.userId, orderA.id, new Date(placedAt.getTime() + 120_000))).status,
    ).toBe("PREPARING");

    // Cannot cancel in PREPARING
    await expect(
      cancelOrder(handle!.db, profA!.userId, orderA.id, new Date(placedAt.getTime() + 130_000)),
    ).rejects.toThrow(/cannot be cancelled/i);

    expect(
      (await trackOrder(handle!.db, profA!.userId, orderA.id, new Date(placedAt.getTime() + 240_000))).status,
    ).toBe("OUT_FOR_DELIVERY");
    expect(
      (await trackOrder(handle!.db, profA!.userId, orderA.id, new Date(placedAt.getTime() + 420_000))).status,
    ).toBe("DELIVERED");

    // Second order cancelled while ACCEPTED
    await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, tokenA));
    const prevA2 = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, tokenA))).json();
    const orderA2 = await (
      await ordersPOST(req("http://localhost/api/orders", "POST", { confirmation_id: prevA2.confirmation_id }, tokenA))
    ).json();
    const placedAt2 = new Date(orderA2.placed_at);
    const cancelled = await cancelOrder(
      handle!.db,
      profA!.userId,
      orderA2.id,
      new Date(placedAt2.getTime() + 45_000),
    );
    expect(cancelled.status).toBe("CANCELLED");

    // Cannot cancel twice
    await expect(
      cancelOrder(handle!.db, profA!.userId, orderA2.id, new Date(placedAt2.getTime() + 50_000)),
    ).rejects.toThrow(/already cancelled/i);

    // Silence unused import warning check
    expect(profiles).toBeDefined();
  });

  it("listOrders never overwrites a concurrent cancel and returns true current state", async () => {
    const token = await createEvalUser({ diet: "veg", allergens: [], city: "Bengaluru" });
    await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token));
    const prev = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();
    const placed = await (
      await ordersPOST(req("http://localhost/api/orders", "POST", { confirmation_id: prev.confirmation_id }, token))
    ).json();

    const [row] = await handle!.db.select({ userId: orders.userId }).from(orders).where(eq(orders.id, placed.id));
    const userId = row!.userId;
    const placedAt = new Date(placed.placed_at);
    const acceptedNow = new Date(placedAt.getTime() + 45_000);

    // Intercept listOrders right before its UPDATE statement to perform a real concurrent cancelOrder.
    let cancelledOnce = false;
    const dbProxy = new Proxy(handle!.db, {
      get(target, prop, receiver) {
        if (prop === "update") {
          return (...args: unknown[]) => {
            const builder = Reflect.apply(target.update, target, args) as {
              set: (...a: unknown[]) => {
                where: (...b: unknown[]) => {
                  returning: (...c: unknown[]) => Promise<unknown>;
                };
              };
            };
            return new Proxy(builder, {
              get(bTarget, bProp) {
                if (bProp === "set") {
                  return (...setArgs: unknown[]) => {
                    const setBuilder = Reflect.apply(bTarget.set, bTarget, setArgs) as {
                      where: (...b: unknown[]) => {
                        returning: (...c: unknown[]) => Promise<unknown>;
                      };
                    };
                    return new Proxy(setBuilder, {
                      get(sTarget, sProp) {
                        if (sProp === "where") {
                          return (...whereArgs: unknown[]) => {
                            const whereBuilder = Reflect.apply(sTarget.where, sTarget, whereArgs) as {
                              returning: (...c: unknown[]) => Promise<unknown>;
                            };
                            return new Proxy(whereBuilder, {
                              get(wTarget, wProp) {
                                if (wProp === "returning") {
                                  return async (...retArgs: unknown[]) => {
                                    if (!cancelledOnce) {
                                      cancelledOnce = true;
                                      await cancelOrder(
                                        handle!.db,
                                        userId,
                                        placed.id,
                                        new Date(placedAt.getTime() + 5_000),
                                      );
                                    }
                                    return Reflect.apply(wTarget.returning, wTarget, retArgs);
                                  };
                                }
                                return Reflect.get(wTarget, wProp);
                              },
                            });
                          };
                        }
                        return Reflect.get(sTarget, sProp);
                      },
                    });
                  };
                }
                return Reflect.get(bTarget, bProp);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const listResult = await listOrders(dbProxy as NonNullable<typeof handle>["db"], userId, acceptedNow);
    expect(cancelledOnce).toBe(true);
    expect(listResult).toHaveLength(1);
    expect(listResult[0]?.status).toBe("CANCELLED");

    const [dbOrder] = await handle!.db.select({ status: orders.status }).from(orders).where(eq(orders.id, placed.id));
    expect(dbOrder?.status).toBe("CANCELLED");
  });

  it("uses lock order confirmation -> profile -> cart in placeOrder and handles concurrent add_to_cart + place_order without deadlock or 500", async () => {
    const token = await createEvalUser({ diet: "veg", allergens: [], city: "Bengaluru" });
    await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token));
    const prev = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();

    const [row] = await handle!.db
      .select({ userId: confirmations.userId })
      .from(confirmations)
      .where(eq(confirmations.id, prev.confirmation_id));
    const userId = row!.userId;

    // 1. Verify exact lock acquisition order inside placeOrder: confirmations -> profiles -> carts
    const lockOrder: string[] = [];
    const origConnect = handle!.pool.connect.bind(handle!.pool);
    handle!.pool.connect = (async (...args: unknown[]) => {
      const client = await (origConnect as (...a: unknown[]) => Promise<{ query: (...q: unknown[]) => unknown }>)(
        ...args,
      );
      const origQuery = client.query.bind(client);
      client.query = ((...qArgs: unknown[]) => {
        const first = qArgs[0];
        const sqlText =
          typeof first === "string"
            ? first
            : first && typeof first === "object" && "text" in first
              ? String((first as { text: unknown }).text)
              : "";
        if (/for\s+(update|share)/i.test(sqlText)) {
          const match = /from\s+"?(\w+)"?/i.exec(sqlText);
          if (match?.[1]) lockOrder.push(match[1]);
        }
        return origQuery(...qArgs);
      }) as typeof client.query;
      return client;
    }) as NonNullable<typeof handle>["pool"]["connect"];

    try {
      await placeOrder(handle!.db, userId, { confirmation_id: prev.confirmation_id });
    } finally {
      handle!.pool.connect = origConnect;
    }

    expect(lockOrder).toEqual(["confirmations", "profiles", "carts"]);

    // 2. Concurrent add_to_cart and place_order rounds -> zero deadlock (40P01), zero 500
    for (let i = 0; i < 5; i++) {
      await cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token));
      const p = await (await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, token))).json();

      const [addRes, placeRes] = await Promise.all([
        cartItemsPOST(req("http://localhost/api/cart/items", "POST", { dish_id: "D0001", quantity: 1 }, token)),
        ordersPOST(req("http://localhost/api/orders", "POST", { confirmation_id: p.confirmation_id }, token)),
      ]);

      expect(addRes.status).toBeLessThan(500);
      expect(placeRes.status).toBeLessThan(500);
      // Either place won first (201) and add created a new cart (200),
      // or add won first (200) and place rejected stale (409).
      expect([
        "200,201",
        "200,409",
      ]).toContain([addRes.status, placeRes.status].sort().join(","));

      await cartDELETE(req("http://localhost/api/cart", "DELETE", undefined, token));
    }
  });

  it("blocks searching, adding, previewing, and ordering restaurants outside the user's profile city", async () => {
    const puneToken = await createEvalUser({ diet: "nonveg", allergens: [], city: "Pune" });

    // 1. Search in another city is rejected
    const crossSearch = await restaurantsGET(
      req("http://localhost/api/restaurants?city=Bengaluru", "GET", undefined, puneToken),
    );
    expect(crossSearch.status).toBe(409);
    expect((await crossSearch.json()).error.code).toBe("CITY_MISMATCH");

    // 1b. get_menu works for any city, marked deliverable: false outside profile city and deliverable: true inside
    const blrMenuRes = await menuGET(
      req("http://localhost/api/restaurants/R001/menu", "GET", undefined, puneToken),
      { params: Promise.resolve({ id: "R001" }) },
    );
    expect(blrMenuRes.status).toBe(200);
    const blrMenu = await blrMenuRes.json();
    expect(blrMenu.deliverable).toBe(false);
    expect(blrMenu.restaurant.deliverable).toBe(false);
    expect(blrMenu.dishes.length).toBeGreaterThan(0);

    const puneRestMenuRes = await menuGET(
      req("http://localhost/api/restaurants/R023/menu", "GET", undefined, puneToken),
      { params: Promise.resolve({ id: "R023" }) },
    );
    expect(puneRestMenuRes.status).toBe(200);
    expect((await puneRestMenuRes.json()).deliverable).toBe(true);

    // 2. Adding a dish from another city is rejected
    const blrDish = await findDish(
      sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true`,
    );
    const crossAdd = await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: blrDish.id, quantity: 1 }, puneToken),
    );
    expect(crossAdd.status).toBe(409);
    expect((await crossAdd.json()).error.code).toBe("CITY_MISMATCH");

    // 3. Preview and place_order are rejected if profile city changes after cart/preview
    const blrToken = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    await cartItemsPOST(
      req("http://localhost/api/cart/items", "POST", { dish_id: blrDish.id, quantity: 1 }, blrToken),
    );
    const prevRes = await previewPOST(req("http://localhost/api/orders/preview", "POST", {}, blrToken));
    expect(prevRes.status).toBe(200);
    const prev = await prevRes.json();

    await profilePUT(
      req("http://localhost/api/profile", "PATCH", { city: "Mumbai" }, blrToken),
    );
    const previewCityFail = await previewPOST(
      req("http://localhost/api/orders/preview", "POST", {}, blrToken),
    );
    expect(previewCityFail.status).toBe(409);
    expect((await previewCityFail.json()).error.code).toBe("CITY_MISMATCH");

    const placeCityFail = await ordersPOST(
      req("http://localhost/api/orders", "POST", { confirmation_id: prev.confirmation_id }, blrToken),
    );
    expect(placeCityFail.status).toBe(409);
    expect((await placeCityFail.json()).error.code).toBe("CITY_MISMATCH");
  });
});
