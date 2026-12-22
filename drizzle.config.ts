import "dotenv/config";
import { defineConfig } from "drizzle-kit";

// Prefer direct/unpooled connection for DDL migrations on Neon; fall back to DATABASE_URL locally.
const databaseUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL must be set to run Drizzle Kit commands.");
}

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dialect: "postgresql",
  dbCredentials: {
    url: databaseUrl,
  },
  strict: true,
  verbose: true,
});
