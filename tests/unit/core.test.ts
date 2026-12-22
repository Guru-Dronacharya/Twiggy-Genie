import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkDishAllergens, getUntrackedAllergens, normalizeAllergens } from "@/core/allergens";
import {
  extractBearerToken,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from "@/core/auth";
import { CITIES, DEFAULT_CITY_COORDS, normalizeCity } from "@/core/constants";
import { dishMatchesDiet } from "@/core/diet";
import { evalTokenSchema, loginSchema, signupSchema, updateProfileSchema } from "@/core/validation";

interface RawDish {
  id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
}

interface RawRestaurant {
  id: string;
  city: string;
  lat: number;
  lng: number;
}

const dataDir = path.resolve(process.cwd(), "data");
const datasetDishes: RawDish[] = JSON.parse(readFileSync(path.join(dataDir, "dishes.json"), "utf8"));
const datasetRestaurants: RawRestaurant[] = JSON.parse(
  readFileSync(path.join(dataDir, "restaurants.json"), "utf8"),
);

describe("diet rules", () => {
  it("enforces truth table for all 4 diets x 3 veg_type x 2 jain_friendly combinations", () => {
    const combos = [
      { vegType: "veg", jainFriendly: false },
      { vegType: "veg", jainFriendly: true },
      { vegType: "egg", jainFriendly: false },
      { vegType: "egg", jainFriendly: true },
      { vegType: "nonveg", jainFriendly: false },
      { vegType: "nonveg", jainFriendly: true },
    ] as const;

    const expected: Record<"veg" | "jain" | "eggetarian" | "nonveg", boolean[]> = {
      veg: [true, true, false, false, false, false],
      jain: [false, true, false, false, false, false],
      eggetarian: [true, true, true, true, false, false],
      nonveg: [true, true, true, true, true, true],
    };

    for (const diet of ["veg", "jain", "eggetarian", "nonveg"] as const) {
      expect(combos.map((c) => dishMatchesDiet(c, diet))).toEqual(expected[diet]);
    }
  });

  it("matches exact counts across all 3,000 dataset dishes", () => {
    const countFor = (diet: "veg" | "jain" | "eggetarian" | "nonveg") =>
      datasetDishes.filter((d) =>
        dishMatchesDiet({ vegType: d.veg_type, jainFriendly: d.jain_friendly }, diet),
      ).length;

    expect(countFor("veg")).toBe(2032);
    expect(countFor("jain")).toBe(768);
    expect(countFor("eggetarian")).toBe(2225);
    expect(countFor("nonveg")).toBe(3000);
  });
});

describe("allergen normalisation and safety checks", () => {
  it("normalises whitespace, casing, hyphens, plurals, and synonyms", () => {
    expect(
      normalizeAllergens(["  Peanuts ", "Tree-Nuts", "SOYA", "Milk", "Eggs", "Wheat", "Prawns"]),
    ).toEqual(["dairy", "egg", "gluten", "peanut", "shellfish", "soy", "tree_nut"]);
  });

  it("maps 'nut' and 'nuts' to BOTH peanut and tree_nut", () => {
    expect(normalizeAllergens(["nut"])).toEqual(["peanut", "tree_nut"]);
    expect(normalizeAllergens(["NUTS"])).toEqual(["peanut", "tree_nut"]);
    expect(normalizeAllergens(["nuts", "peanut"])).toEqual(["peanut", "tree_nut"]);
  });

  it("blocks dishes with matching tracked allergens and allows safe ones", () => {
    expect(checkDishAllergens({ name: "Peanut Chikki", allergens: ["peanut"] }, ["nut"])).toMatchObject({
      safe: false,
      code: "ALLERGEN_CONFLICT",
      matchedAllergens: ["peanut"],
    });
    expect(
      checkDishAllergens({ name: "Quinoa Salad", allergens: ["tree_nut"] }, ["nuts"]),
    ).toMatchObject({
      safe: false,
      code: "ALLERGEN_CONFLICT",
      matchedAllergens: ["tree_nut"],
    });
    expect(checkDishAllergens({ name: "Idli Sambar", allergens: [] }, ["peanut", "dairy"])).toEqual({
      safe: true,
    });
  });

  it("blocks dishes with 'fish' in the name when user lists fish allergen", () => {
    expect(checkDishAllergens({ name: "Fish Fry (Large)", allergens: [] }, ["fish"])).toMatchObject({
      safe: false,
      code: "FISH_NAME_MATCH",
      matchedAllergens: ["fish"],
    });
    expect(
      checkDishAllergens({ name: "Idli Sambar", allergens: [] }, ["fish"]),
    ).toEqual({ safe: true });
    // Shellfish is distinct from fish word check
    expect(
      checkDishAllergens({ name: "Prawn Curry", allergens: ["shellfish"] }, ["fish"]),
    ).toEqual({ safe: true });
  });

  it("fails closed when allergen data is NULL and user has declared allergens", () => {
    expect(
      checkDishAllergens({ name: "Mystery Dish", allergens: null }, ["peanut"]),
    ).toMatchObject({
      safe: false,
      code: "ALLERGEN_DATA_MISSING",
    });
    expect(checkDishAllergens({ name: "Mystery Dish", allergens: null }, [])).toEqual({
      safe: true,
    });
  });

  it("fails closed with a clear message for untracked allergens", () => {
    expect(getUntrackedAllergens(normalizeAllergens(["sesame seeds", "fish", "dairy"]))).toEqual([
      "sesame",
    ]);
    const res = checkDishAllergens({ name: "Idli Sambar", allergens: [] }, ["sesame"]);
    expect(res.safe).toBe(false);
    if (!res.safe) {
      expect(res.code).toBe("UNTRACKED_ALLERGEN");
      expect(res.reason).toContain("sesame");
      expect(res.reason).toContain("untracked");
    }
  });
});

describe("city defaults and normalisation", () => {
  it("matches case-insensitively and accepts Bangalore as Bengaluru", () => {
    expect(normalizeCity("bengaluru")).toBe("Bengaluru");
    expect(normalizeCity("Bangalore")).toBe("Bengaluru");
    expect(normalizeCity("  BANGALORE ")).toBe("Bengaluru");
    expect(normalizeCity("mumbai")).toBe("Mumbai");
    expect(normalizeCity("Kolkata")).toBeNull();
  });

  it("places every city default coordinate inside its dataset restaurant bounding box", () => {
    for (const city of CITIES) {
      const rests = datasetRestaurants.filter((r) => r.city === city);
      expect(rests.length).toBe(20);
      const lats = rests.map((r) => r.lat);
      const lngs = rests.map((r) => r.lng);
      const def = DEFAULT_CITY_COORDS[city];
      expect(def.lat).toBeGreaterThanOrEqual(Math.min(...lats));
      expect(def.lat).toBeLessThanOrEqual(Math.max(...lats));
      expect(def.lng).toBeGreaterThanOrEqual(Math.min(...lngs));
      expect(def.lng).toBeLessThanOrEqual(Math.max(...lngs));
    }
  });
});

describe("auth crypto helpers", () => {
  it("hashes passwords with unique per-user salts and verifies securely", async () => {
    const h1 = await hashPassword("correct horse battery staple");
    const h2 = await hashPassword("correct horse battery staple");
    expect(h1).not.toBe(h2);
    expect(h1).not.toContain("correct horse battery staple");
    expect(await verifyPassword("correct horse battery staple", h1)).toBe(true);
    expect(await verifyPassword("wrong password", h1)).toBe(false);
    expect(await verifyPassword("anything", "not-a-valid-hash")).toBe(false);
  });

  it("generates opaque tokens and hashes them deterministically with SHA-256", () => {
    const t1 = generateOpaqueToken("eval");
    const t2 = generateOpaqueToken("eval");
    expect(t1.startsWith("twg_eval_")).toBe(true);
    expect(t1).not.toBe(t2);
    const h1 = hashToken(t1);
    const expectedSha256 = createHash("sha256").update(t1, "utf8").digest("hex");
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(expectedSha256);
    expect(h1).not.toBe(t1);
    expect(hashToken(t1)).toBe(h1);
  });

  it("extracts Bearer tokens case-insensitively", () => {
    expect(extractBearerToken("Bearer twg_eval_abc")).toBe("twg_eval_abc");
    expect(extractBearerToken("bearer twg_eval_abc")).toBe("twg_eval_abc");
    expect(extractBearerToken("Basic abc")).toBeNull();
    expect(extractBearerToken(null)).toBeNull();
  });
});

describe("validation schemas", () => {
  it("validates evalTokenSchema contract including omitted allergens, null budget, and Bangalore", () => {
    const parsed1 = evalTokenSchema.parse({ diet: "veg", city: "Bangalore" });
    expect(parsed1).toEqual({ diet: "veg", allergens: [], city: "Bengaluru" });

    const parsed2 = evalTokenSchema.parse({
      diet: "jain",
      allergens: ["peanut"],
      city: "mumbai",
      budget: null,
    });
    expect(parsed2).toEqual({
      diet: "jain",
      allergens: ["peanut"],
      city: "Mumbai",
      budget: null,
    });

    expect(() => evalTokenSchema.parse({ diet: "vegan", city: "Pune" })).toThrow();
    expect(() => evalTokenSchema.parse({ diet: "veg", city: "Kolkata" })).toThrow();
    expect(() => evalTokenSchema.parse({ diet: "veg", city: "Pune", budget: 0 })).toThrow();
    expect(() => evalTokenSchema.parse({ diet: "veg", city: "Pune", budget: -100 })).toThrow();
  });

  it("validates signupSchema and updateProfileSchema coordinate pairing", () => {
    expect(() =>
      signupSchema.parse({
        email: "a@b.com",
        password: "password123",
        city: "Pune",
        address_lat: 18.5,
      }),
    ).toThrow();

    expect(() =>
      signupSchema.parse({
        email: "a@b.com",
        password: "short",
        city: "Pune",
      }),
    ).toThrow();

    const valid = signupSchema.parse({
      email: "  USER@Example.com ",
      password: "password123",
      city: "bangalore",
    });
    expect(valid.email).toBe("user@example.com");
    expect(valid.city).toBe("Bengaluru");
    expect(valid.diet).toBe("veg");

    expect(() => updateProfileSchema.parse({ address_lng: 77.5 })).toThrow();
    expect(() => loginSchema.parse({ email: "not-an-email", password: "x" })).toThrow();
  });
});
