import { describe, expect, it } from "vitest";
import { DELIVERY_FEE_INR } from "@/core/constants";
import {
  resolveEffectiveConstraints,
  strictestDiet,
  tightenCartConstraints,
  tightenMinPositive,
  unionAllergens,
} from "@/core/constraints";
import { computeEta, computePrepMinutesForDishes, computeTravelMinutes, haversineDistanceKm } from "@/core/eta";
import { computeSimulatedStatus } from "@/core/orders";
import {
  addCartItemSchema,
  placeOrderSchema,
  previewOrderSchema,
  searchRestaurantsQuerySchema,
  updateCartItemSchema,
} from "@/core/validation";

describe("constraint tightening rules", () => {
  it("enforces diet strictness lattice jain > veg > eggetarian > nonveg", () => {
    expect(strictestDiet("nonveg", "eggetarian")).toBe("eggetarian");
    expect(strictestDiet("veg", "nonveg")).toBe("veg");
    expect(strictestDiet("jain", "veg")).toBe("jain");
    expect(strictestDiet("eggetarian", "jain", "nonveg")).toBe("jain");
  });

  it("unions and normalises allergens strictly additively", () => {
    expect(unionAllergens(["peanut"], ["NUTS", "Milk"])).toEqual(["dairy", "peanut", "tree_nut"]);
  });

  it("tightens numeric limits using minimum", () => {
    expect(tightenMinPositive(500, 300, 400)).toBe(300);
    expect(tightenMinPositive(undefined, null, 250)).toBe(250);
    expect(tightenMinPositive(undefined, null)).toBeNull();
  });

  it("clamps loosening attempts on persisted cart constraints and flags them", () => {
    const start = {
      constraintDiet: "veg" as const,
      constraintAllergens: ["peanut"],
      constraintMaxTotalInr: 400,
      constraintMaxEtaMinutes: 30,
    };

    const tightened = tightenCartConstraints(start, {
      diet: "nonveg",
      allergens: ["dairy"],
      max_total: 800,
      max_eta: 60,
    });
    expect(tightened.clamped).toBe(true);
    expect(tightened.next).toEqual({
      constraintDiet: "veg",
      constraintAllergens: ["dairy", "peanut"],
      constraintMaxTotalInr: 400,
      constraintMaxEtaMinutes: 30,
    });

    const stricter = tightenCartConstraints(tightened.next, {
      diet: "jain",
      max_total: 250,
      max_eta: 20,
    });
    expect(stricter.clamped).toBe(false);
    expect(stricter.next.constraintDiet).toBe("jain");
    expect(stricter.next.constraintMaxTotalInr).toBe(250);
    expect(stricter.next.constraintMaxEtaMinutes).toBe(20);
  });

  it("clamps request loosening against profile constraints too", () => {
    const res = resolveEffectiveConstraints(
      { diet: "veg", allergens: ["peanut"] },
      { request: { diet: "nonveg", allergens: ["soy"] } },
    );
    expect(res.constraintsClamped).toBe(true);
    expect(res.effective.diet).toBe("veg");
    expect(res.effective.allergens).toEqual(["peanut", "soy"]);
  });
});

describe("ETA formula and delivery fee", () => {
  it("keeps delivery fee at 0 INR", () => {
    expect(DELIVERY_FEE_INR).toBe(0);
  });

  it("computes Haversine distance, 5-minute travel floor, and 20 km/h speed", () => {
    expect(haversineDistanceKm({ lat: 12.968, lng: 77.5871 }, { lat: 12.968, lng: 77.5871 })).toBe(0);
    expect(computeTravelMinutes(0)).toBe(5);
    expect(computeTravelMinutes(1)).toBe(5); // 3 min -> floored to 5
    expect(computeTravelMinutes(5)).toBe(15); // 5 km at 20 km/h = 15 min
    expect(computeTravelMinutes(6.1)).toBe(19); // ceil(18.3) = 19 min
  });

  it("uses MAX(prep_minutes) across cart items", () => {
    expect(computePrepMinutesForDishes([10, 25, 15])).toBe(25);
    expect(computePrepMinutesForDishes([])).toBe(0);

    const eta = computeEta(
      { lat: 12.968, lng: 77.5871 },
      { lat: 12.968, lng: 77.5871 },
      [10, 18, 12],
    );
    expect(eta.travel_minutes).toBe(5);
    expect(eta.prep_minutes).toBe(18);
    expect(eta.eta_minutes).toBe(23);
  });
});

describe("order-status simulator", () => {
  const placedAt = new Date("2026-12-22T12:00:00.000Z");
  const atSec = (s: number) => new Date(placedAt.getTime() + s * 1000);

  it("progresses at exact thresholds 30s, 120s, 240s, 420s at 1x speed", () => {
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(0), 1)).toBe("PLACED");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(29.9), 1)).toBe("PLACED");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(30), 1)).toBe("ACCEPTED");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(119.9), 1)).toBe("ACCEPTED");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(120), 1)).toBe("PREPARING");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(239.9), 1)).toBe("PREPARING");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(240), 1)).toBe("OUT_FOR_DELIVERY");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(419.9), 1)).toBe("OUT_FOR_DELIVERY");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(420), 1)).toBe("DELIVERED");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(999), 1)).toBe("DELIVERED");
  });

  it("respects speed multiplier for demos", () => {
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(2.9), 10)).toBe("PLACED");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(3), 10)).toBe("ACCEPTED");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(12), 10)).toBe("PREPARING");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(24), 10)).toBe("OUT_FOR_DELIVERY");
    expect(computeSimulatedStatus("PLACED", placedAt, atSec(42), 10)).toBe("DELIVERED");
  });

  it("never moves backward and leaves CANCELLED terminal", () => {
    expect(computeSimulatedStatus("PREPARING", placedAt, atSec(5), 1)).toBe("PREPARING");
    expect(computeSimulatedStatus("DELIVERED", placedAt, atSec(0), 1)).toBe("DELIVERED");
    expect(computeSimulatedStatus("CANCELLED", placedAt, atSec(600), 1)).toBe("CANCELLED");
  });
});

describe("Phase 2 validation schemas", () => {
  it("enforces quantity cap of 50 and positive integers", () => {
    expect(addCartItemSchema.parse({ dish_id: "D0001", quantity: 50 }).quantity).toBe(50);
    expect(() => addCartItemSchema.parse({ dish_id: "D0001", quantity: 0 })).toThrow();
    expect(() => addCartItemSchema.parse({ dish_id: "D0001", quantity: -1 })).toThrow();
    expect(() => addCartItemSchema.parse({ dish_id: "D0001", quantity: 1.5 })).toThrow();
    expect(() => addCartItemSchema.parse({ dish_id: "D0001", quantity: 51 })).toThrow();
    expect(() => updateCartItemSchema.parse({ quantity: 51 })).toThrow();
  });

  it("rejects invalid max_total, max_eta, and confirmation_id", () => {
    expect(() => previewOrderSchema.parse({ max_total: 0 })).toThrow();
    expect(() => previewOrderSchema.parse({ max_total: -10 })).toThrow();
    expect(() => previewOrderSchema.parse({ max_eta: 0 })).toThrow();
    expect(() => placeOrderSchema.parse({ confirmation_id: "not-a-uuid" })).toThrow();
    expect(
      searchRestaurantsQuerySchema.parse({ city: "bangalore", only_open: "false", allergens: "peanut,dairy" }),
    ).toMatchObject({
      city: "Bengaluru",
      only_open: false,
      allergens: ["peanut", "dairy"],
    });
  });
});
