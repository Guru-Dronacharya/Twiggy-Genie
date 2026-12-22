import { and, eq, inArray, type SQL } from "drizzle-orm";
import { dishes } from "@/db/schema";
import type { Diet, VegType } from "./constants";

export interface DishDietFields {
  vegType: VegType | string;
  jainFriendly: boolean;
}

/**
 * Single source of truth for diet rules across REST, MCP, and Genie:
 * - veg: veg_type === 'veg'
 * - jain: veg_type === 'veg' AND jain_friendly === true
 * - eggetarian: veg_type === 'veg' OR veg_type === 'egg'
 * - nonveg: all dishes allowed
 */
export function dishMatchesDiet(dish: DishDietFields, diet: Diet): boolean {
  switch (diet) {
    case "veg":
      return dish.vegType === "veg";
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly === true;
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
  }
}

export function dietWhereClause(diet: Diet): SQL | undefined {
  switch (diet) {
    case "veg":
      return eq(dishes.vegType, "veg");
    case "jain":
      return and(eq(dishes.vegType, "veg"), eq(dishes.jainFriendly, true));
    case "eggetarian":
      return inArray(dishes.vegType, ["veg", "egg"]);
    case "nonveg":
      return undefined;
  }
}
