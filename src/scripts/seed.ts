import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import "dotenv/config";
import { sql } from "drizzle-orm";
import { normalizeAllergens } from "../core/allergens";
import { createDb, type Database } from "../db";
import { dishes, restaurants } from "../db/schema";

interface RawRestaurant {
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
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  price: number;
  prep_minutes: number;
  rating: number;
}

export async function seedCatalog(
  db: Database,
  dataDir: string = path.resolve(process.cwd(), "data"),
): Promise<{ restaurants: number; dishes: number }> {
  const [restaurantsRaw, dishesRaw] = await Promise.all([
    readFile(path.join(dataDir, "restaurants.json"), "utf8"),
    readFile(path.join(dataDir, "dishes.json"), "utf8"),
  ]);

  const restaurantRows: RawRestaurant[] = JSON.parse(restaurantsRaw);
  const dishRows: RawDish[] = JSON.parse(dishesRaw);

  await db.transaction(async (tx) => {
    await tx
      .insert(restaurants)
      .values(
        restaurantRows.map((r) => ({
          id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          description: r.description, // Untrusted text: stored verbatim.
          lat: r.lat,
          lng: r.lng,
          rating: r.rating,
          openHours: r.open_hours,
          isOpen: r.is_open,
          priceBand: r.price_band,
        })),
      )
      .onConflictDoUpdate({
        target: restaurants.id,
        set: {
          name: sql`excluded.name`,
          city: sql`excluded.city`,
          cuisine: sql`excluded.cuisine`,
          description: sql`excluded.description`,
          lat: sql`excluded.lat`,
          lng: sql`excluded.lng`,
          rating: sql`excluded.rating`,
          openHours: sql`excluded.open_hours`,
          isOpen: sql`excluded.is_open`,
          priceBand: sql`excluded.price_band`,
        },
      });

    const batchSize = 500;
    for (let i = 0; i < dishRows.length; i += batchSize) {
      const batch = dishRows.slice(i, i + batchSize);
      await tx
        .insert(dishes)
        .values(
          batch.map((d) => ({
            id: d.id,
            restaurantId: d.restaurant_id,
            name: d.name,
            vegType: d.veg_type,
            jainFriendly: d.jain_friendly,
            spiceLevel: d.spice_level,
            // Preserve null vs [] distinction; normalise known non-null lists.
            allergens: d.allergens === null ? null : normalizeAllergens(d.allergens),
            price: d.price,
            prepMinutes: d.prep_minutes,
            rating: d.rating,
          })),
        )
        .onConflictDoUpdate({
          target: dishes.id,
          set: {
            restaurantId: sql`excluded.restaurant_id`,
            name: sql`excluded.name`,
            vegType: sql`excluded.veg_type`,
            jainFriendly: sql`excluded.jain_friendly`,
            spiceLevel: sql`excluded.spice_level`,
            allergens: sql`excluded.allergens`,
            price: sql`excluded.price`,
            prepMinutes: sql`excluded.prep_minutes`,
            rating: sql`excluded.rating`,
          },
        });
    }
  });

  return { restaurants: restaurantRows.length, dishes: dishRows.length };
}

async function main(): Promise<void> {
  // Prefer direct/unpooled connection for seeding on Neon; fall back to DATABASE_URL locally.
  const databaseUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL must be set to run the seed script.");
  }

  const { pool, db } = createDb(databaseUrl);
  try {
    const counts = await seedCatalog(db);
    console.log(`Seeded ${counts.restaurants} restaurants and ${counts.dishes} dishes.`);
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
}
