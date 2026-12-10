import { defineConfig } from "drizzle-kit";

// Migrations are written into the API app, where Wrangler applies them to D1.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema.ts",
  out: "../../apps/api/migrations",
});
