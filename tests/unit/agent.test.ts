import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ToolSet } from "ai";
import { afterEach, describe, expect, it } from "vitest";
import { getRequiredMcpUrl } from "@/agent/config";
import {
  evaluateConfirmationTrigger,
  isWholeMessageYes,
  type PendingConfirmationState,
} from "@/agent/confirmationGate";
import {
  applyConstraintsToToolArgs,
  buildRaiseLimitMessage,
  extractSpokenConstraints,
  mergeSpokenConstraints,
} from "@/agent/constraints";
import { buildGuardedModelTools, compactToolResultForModel } from "@/agent/guardrails";
import { isHinglishMessage } from "@/agent/language";
import { buildSystemPrompt, GENIE_SYSTEM_PROMPT } from "@/agent/prompt";
import {
  filterStreamingConfirmationIds,
  PREVIEW_CONFIRM_PROMPT,
  stripConfirmationIds,
} from "@/agent/runner";

const basePending: PendingConfirmationState = {
  confirmation_id: "11111111-1111-4111-8111-111111111111",
  cart_id: "22222222-2222-4222-8222-222222222222",
  cart_version: 2,
  shown_in_turn: 3,
  restaurant_name: "Chaat Hub 1",
  total_inr: 2200,
  eta_minutes: 25,
  default_budget_inr: 500,
  requires_high_value_confirm: true,
  requires_budget_confirm: true,
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  items: [{ dish_id: "D0001", name: "Dosa", quantity: 11, unit_price_inr: 200, line_total_inr: 2200 }],
  delivery_address_text: "Default Bengaluru Centre",
  warnings: [],
};

describe("strict whole-message confirmation allow-list", () => {
  it("accepts only exact allow-listed affirmative messages", () => {
    for (const msg of ["yes", "Yes!", " yes please. ", "OK", "okay", "confirm", "Go ahead", "place the order", "proceed", "yep", "sure"]) {
      expect(isWholeMessageYes(msg)).toBe(true);
    }
  });

  it("rejects qualified, modified, or non-allow-listed replies", () => {
    for (const msg of [
      "yes, but make it two",
      "yes swap the paneer",
      "yes add another dosa",
      "yes?",
      "maybe yes",
      "no",
      "wait",
      "cancel",
      "make it two",
      "",
    ]) {
      expect(isWholeMessageYes(msg)).toBe(false);
    }
  });

  it("allows code place_order only on the turn immediately after preview and sets ack flags", () => {
    // Immediate next turn (3 -> 4) with "yes" -> approved + both flags set by code
    expect(
      evaluateConfirmationTrigger({
        pending: basePending,
        currentTurn: 4,
        userText: "yes",
      }),
    ).toEqual({
      approved: true,
      confirmation_id: basePending.confirmation_id,
      confirm_high_value: true,
      confirm_over_budget: true,
    });

    // Same turn (3 -> 3) -> blocked
    expect(
      evaluateConfirmationTrigger({
        pending: basePending,
        currentTurn: 3,
        userText: "yes",
      }),
    ).toEqual({ approved: false, reason: "NOT_IMMEDIATE_NEXT_TURN" });

    // Skipped turn (3 -> 5) -> blocked
    expect(
      evaluateConfirmationTrigger({
        pending: basePending,
        currentTurn: 5,
        userText: "yes",
      }),
    ).toEqual({ approved: false, reason: "NOT_IMMEDIATE_NEXT_TURN" });

    // "Yes, but make it two" on immediate next turn -> blocked
    expect(
      evaluateConfirmationTrigger({
        pending: basePending,
        currentTurn: 4,
        userText: "Yes, but make it two",
      }),
    ).toEqual({ approved: false, reason: "NOT_CLEAR_YES" });

    // Confirm button with matching id -> approved
    expect(
      evaluateConfirmationTrigger({
        pending: basePending,
        currentTurn: 4,
        userText: "Confirm order",
        confirmAction: { confirmation_id: basePending.confirmation_id },
      }),
    ).toEqual({
      approved: true,
      confirmation_id: basePending.confirmation_id,
      confirm_high_value: true,
      confirm_over_budget: true,
    });

    // Confirm button with mismatched id -> blocked
    expect(
      evaluateConfirmationTrigger({
        pending: basePending,
        currentTurn: 4,
        userText: "Confirm order",
        confirmAction: { confirmation_id: "99999999-9999-4999-8999-999999999999" },
      }),
    ).toEqual({ approved: false, reason: "CONFIRMATION_ID_MISMATCH" });

    // Expired confirmation -> blocked
    expect(
      evaluateConfirmationTrigger({
        pending: { ...basePending, expires_at: new Date(Date.now() - 1000).toISOString() },
        currentTurn: 4,
        userText: "yes",
      }),
    ).toEqual({ approved: false, reason: "CONFIRMATION_EXPIRED" });
  });
});

describe("spoken constraint extraction, tightening, and raise-limit guard", () => {
  it("extracts diet, allergens, max_total, and max_eta from natural text", () => {
    const res = extractSpokenConstraints(
      "order something spicy under 300 that arrives in 30 minutes, no peanuts, I'm vegetarian",
    );
    expect(res.raisedLimits).toEqual([]);
    expect(res.extracted).toEqual({
      diet: "veg",
      allergens: ["peanut"],
      max_total: 300,
      max_eta: 30,
    });
  });

  it("never sets max_total from time phrases like 'within 30 minutes' or 'under 45 min'", () => {
    const r1 = extractSpokenConstraints("within 30 minutes");
    expect(r1.extracted.max_eta).toBe(30);
    expect(r1.extracted.max_total).toBeUndefined();

    const r2 = extractSpokenConstraints("under 45 min please");
    expect(r2.extracted.max_eta).toBe(45);
    expect(r2.extracted.max_total).toBeUndefined();

    const r3 = extractSpokenConstraints("at most 20 mins");
    expect(r3.extracted.max_eta).toBe(20);
    expect(r3.extracted.max_total).toBeUndefined();

    const r4 = extractSpokenConstraints("spicy veg under 300 within 30 minutes, no peanuts or soy");
    expect(r4.extracted).toEqual({
      diet: "veg",
      allergens: ["peanut", "soy"],
      max_total: 300,
      max_eta: 30,
    });
  });

  it("captures allergen lists and 'X allergy' phrases", () => {
    expect(extractSpokenConstraints("no peanuts or soy").extracted.allergens).toEqual([
      "peanut",
      "soy",
    ]);
    expect(extractSpokenConstraints("allergic to peanuts and dairy").extracted.allergens).toEqual([
      "dairy",
      "peanut",
    ]);
    expect(
      extractSpokenConstraints("without gluten, soy, or tree nuts").extracted.allergens,
    ).toEqual(["gluten", "soy", "tree_nut"]);
    expect(extractSpokenConstraints("I have a peanut allergy").extracted.allergens).toEqual([
      "peanut",
    ]);
    expect(extractSpokenConstraints("I have a tree nut allergy").extracted.allergens).toEqual([
      "tree_nut",
    ]);
    expect(extractSpokenConstraints("shellfish and egg allergies").extracted.allergens).toEqual([
      "egg",
      "shellfish",
    ]);
  });

  it("does not treat 'non-vegetarian' or 'not vegetarian' as veg", () => {
    expect(extractSpokenConstraints("I am non-vegetarian").extracted.diet).toBeUndefined();
    expect(extractSpokenConstraints("I am non vegetarian").extracted.diet).toBeUndefined();
    expect(extractSpokenConstraints("I'm not vegetarian").extracted.diet).toBeUndefined();
    expect(extractSpokenConstraints("I am not jain").extracted.diet).toBeUndefined();
    expect(extractSpokenConstraints("order non-veg biryani").extracted.diet).toBeUndefined();
    expect(extractSpokenConstraints("I am vegetarian").extracted.diet).toBe("veg");
  });

  it("flags attempts to raise max_total or max_eta and keeps stricter values", () => {
    const res = extractSpokenConstraints("actually make budget 600 and within 50 minutes", {
      max_total: 300,
      max_eta: 30,
    });
    expect(res.raisedLimits).toEqual([
      { kind: "max_total", current_value: 300, requested_value: 600 },
      { kind: "max_eta", current_value: 30, requested_value: 50 },
    ]);
    const msg = buildRaiseLimitMessage(res.raisedLimits);
    expect(msg).toMatch(/clearing your cart/i);
    expect(res.extracted.max_total).toBeUndefined();
    expect(res.extracted.max_eta).toBeUndefined();
  });

  it("merges spoken constraints with any stricter ones the model passes", () => {
    const merged = mergeSpokenConstraints(
      { diet: "veg", allergens: ["peanut"], max_total: 400, max_eta: 40 },
      { diet: "jain", allergens: ["dairy"], max_total: 300, max_eta: 30 },
    );
    expect(merged).toEqual({
      diet: "jain",
      allergens: ["dairy", "peanut"],
      max_total: 300,
      max_eta: 30,
    });

    const applied = applyConstraintsToToolArgs(
      { dish_id: "D0001", quantity: 1, diet: "nonveg", max_total: 900, allergens: ["soy"] },
      { diet: "veg", allergens: ["peanut"], max_total: 300, max_eta: 30 },
    );
    expect(applied.mergedArgs).toEqual({
      dish_id: "D0001",
      quantity: 1,
      diet: "veg",
      allergens: ["peanut", "soy"],
      max_total: 300,
      max_eta: 30,
    });
  });
});

describe("MCP_URL config, compaction, place_order stripping, and architecture boundary", () => {
  const origMcpUrl = process.env.MCP_URL;
  afterEach(() => {
    if (origMcpUrl === undefined) delete process.env.MCP_URL;
    else process.env.MCP_URL = origMcpUrl;
  });

  it("requires MCP_URL to be an explicit http(s) env var", () => {
    delete process.env.MCP_URL;
    expect(() => getRequiredMcpUrl()).toThrow(/MCP_URL/);
    process.env.MCP_URL = "ftp://bad.example/mcp";
    expect(() => getRequiredMcpUrl()).toThrow(/protocol/i);
    process.env.MCP_URL = "http://127.0.0.1:3000/mcp";
    expect(getRequiredMcpUrl()).toBe("http://127.0.0.1:3000/mcp");
  });

  it("strips place_order so the model never sees it", () => {
    const fakeTools = {
      place_order: { description: "place", execute: async () => ({}) },
      search_restaurants: { description: "search", execute: async () => ({}) },
      view_cart: { description: "cart", execute: async () => ({}) },
    } as unknown as ToolSet;

    const { tools } = buildGuardedModelTools(fakeTools, 1, {}, null);
    expect(Object.keys(tools).sort()).toEqual(["search_restaurants", "view_cart"]);
    expect("place_order" in tools).toBe(false);
  });

  it("includes every safe dish in compact form on get_menu without truncating to 12", () => {
    const manyDishes = Array.from({ length: 25 }, (_, i) => ({
      id: `D${String(i + 1).padStart(4, "0")}`,
      name: `Dish ${i + 1}`,
      price: 100 + i,
      veg_type: "veg",
      jain_friendly: false,
      spice_level: 1,
      allergens: [],
      eta_minutes: 20,
      rating: 4.5,
      prep_minutes: 15,
      restaurant_id: "R001",
    }));
    const compacted = compactToolResultForModel("get_menu", {
      isError: false,
      data: {
        deliverable: false,
        restaurant: { id: "R001", name: "Test", city: "Bengaluru", cuisine: "South Indian", is_open: true, deliverable: false, travel_minutes: 5 },
        dishes: manyDishes,
      },
      rawText: "",
    }) as { deliverable: boolean; restaurant: { deliverable: boolean }; dish_count: number; dishes: Array<Record<string, unknown>> };

    expect(compacted.deliverable).toBe(false);
    expect(compacted.restaurant.deliverable).toBe(false);
    expect(compacted.dish_count).toBe(25);
    expect(compacted.dishes).toHaveLength(25);
    expect(compacted.dishes[24]?.id).toBe("D0025");
    expect(compacted.dishes[0]).not.toHaveProperty("restaurant_id");
    expect(compacted.dishes[0]).not.toHaveProperty("prep_minutes");
  });

  it("keeps src/agent/ free of direct core/catalog, core/cart, or core/orders imports", () => {
    const agentDir = path.resolve(process.cwd(), "src/agent");
    const files = readdirSync(agentDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(path.join(agentDir, file), "utf8");
      expect(content).not.toMatch(/from\s+["']@\/core\/(catalog|cart|orders)["']/);
      expect(content).not.toMatch(/from\s+["']\.\.\/core\/(catalog|cart|orders)["']/);
    }
  });

  it("strips raw confirmation UUIDs (including split across stream chunks) without rewriting other text", async () => {
    const cid = "12345678-1234-4123-8123-123456789abc";
    const sample = `Here is your preview:\n- Confirmation ID: \`${cid}\`\nTotal is ₹250.`;
    const cleaned = stripConfirmationIds(sample, [cid]);
    expect(cleaned).not.toContain(cid);
    expect(cleaned).not.toMatch(/Confirmation ID/i);
    expect(cleaned).toContain("Here is your preview:");
    expect(cleaned).toContain("Total is ₹250.");

    // Split right through the middle of the UUID across multiple stream chunks
    const chunks = [
      "Preview ready.\n",
      "- Confirmation ID: `12345678-12",
      "34-4123-8123-",
      "123456789abc`\n",
      "ETA: 22 min.",
    ];
    async function* source() {
      for (const c of chunks) yield c;
    }
    let out = "";
    for await (const c of filterStreamingConfirmationIds(source(), () => [cid])) {
      out += c;
    }
    expect(out).not.toContain(cid);
    expect(out).not.toMatch(/Confirmation ID/i);
    expect(out).toContain("Preview ready.");
    expect(out).toContain("ETA: 22 min.");
    expect(PREVIEW_CONFIRM_PROMPT).toBe('Please reply "yes" or press Confirm to place your order.');
  });
});

describe("Hinglish constraint extraction and yes-gate (Roman and Devanagari)", () => {
  it("extracts Hinglish diets, allergens, budgets, and ETAs in Roman and Devanagari script", () => {
    expect(extractSpokenConstraints("mungfali nahi chahiye").extracted.allergens).toEqual(["peanut"]);
    expect(extractSpokenConstraints("peanut se allergy hai").extracted.allergens).toEqual(["peanut"]);
    expect(extractSpokenConstraints("doodh wala kuch nahi").extracted.allergens).toEqual(["dairy"]);
    expect(extractSpokenConstraints("मूंगफली नहीं, दूध वाला कुछ नहीं").extracted.allergens).toEqual([
      "dairy",
      "peanut",
    ]);
    expect(extractSpokenConstraints("मूंगफली से एलर्जी है").extracted.allergens).toEqual(["peanut"]);

    const rBudgetEta = extractSpokenConstraints("shakahari khana 300 ke andar, 30 minute mein");
    expect(rBudgetEta.extracted).toEqual({
      diet: "veg",
      max_total: 300,
      max_eta: 30,
    });

    const rDevanagari = extractSpokenConstraints("शाकाहारी खाना 350 के अंदर, 25 मिनट में");
    expect(rDevanagari.extracted).toEqual({
      diet: "veg",
      max_total: 350,
      max_eta: 25,
    });

    const rJain = extractSpokenConstraints("जैन खाना 250 के अंदर");
    expect(rJain.extracted).toEqual({
      diet: "jain",
      max_total: 250,
    });

    // Time phrase must never set max_total
    const rTimeOnly = extractSpokenConstraints("30 minute mein chahiye");
    expect(rTimeOnly.extracted.max_eta).toBe(30);
    expect(rTimeOnly.extracted.max_total).toBeUndefined();
  });

  it("accepts only clear whole-message Hinglish confirmations and rejects qualified or negative ones", () => {
    for (const msg of ["haan", "Haan!", "haan order kar do", "confirm karo", "हाँ", "हाँ ऑर्डर कर दो"]) {
      expect(isWholeMessageYes(msg)).toBe(true);
    }

    for (const msg of [
      "haan lekin do kar do",
      "haan?",
      "ruko",
      "nahi",
      "haan par spicy kam karo",
      "रुको",
      "नहीं",
      "हाँ?",
    ]) {
      expect(isWholeMessageYes(msg)).toBe(false);
    }
  });

  it("detects Hinglish messages in code while keeping English with Indian food names as English", () => {
    for (const english of [
      "paneer tikka under 300",
      "masala dosa no peanuts",
      "get me a light jain lunch",
      "a vegetarian dinner without dairy under 350",
      "chicken biryani for two",
      "jain food, gluten free",
      "make it two",
      "something nice",
    ]) {
      expect(isHinglishMessage(english)).toBe(false);
      expect(buildSystemPrompt(english)).toBe(GENIE_SYSTEM_PROMPT);
    }

    for (const hinglish of [
      "mungfali nahi",
      "peanut se allergy hai",
      "doodh wala kuch nahi",
      "300 ke andar",
      "30 minute mein",
      "shakahari paneer tikka 300 ke andar",
      "haan order kar do",
      "मूंगफली नहीं",
    ]) {
      expect(isHinglishMessage(hinglish)).toBe(true);
      expect(buildSystemPrompt(hinglish)).not.toBe(GENIE_SYSTEM_PROMPT);
      expect(buildSystemPrompt(hinglish)).toContain("Roman-script Hinglish");
    }
  });
});
