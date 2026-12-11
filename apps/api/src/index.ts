import { drizzle } from "drizzle-orm/d1";
import { schema } from "@famesurge/db";
import { createApp } from "./app";
import type { Bindings, Db, SyncMessage } from "./env";
import { scheduleDailySync, syncDay } from "./lib/sync";
import { processDelivery, type DeliveryMessage } from "./lib/publish";

const app = createApp();
const dbFor = (env: Bindings) => drizzle(env.DB, { schema }) as unknown as Db;

export default {
  fetch: app.fetch,

  /** Daily: queue the recent Search Console days for every linked site. */
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(scheduleDailySync(env, dbFor(env)).then((n) => console.log(`queued daily sync for ${n} sites`)));
  },

  async queue(batch, env) {
    const db = dbFor(env);
    // Webhook and WordPress deliveries keep their own retry schedule, so every message is acked here.
    if (batch.queue.startsWith("famesurge-deliveries")) {
      for (const msg of batch.messages as unknown as Message<DeliveryMessage>[]) {
        await processDelivery(env, db, msg.body);
        msg.ack();
      }
      return;
    }
    // Search Console: one message = one site-day. Retries back off; broken grants are dropped and shown on the site.
    const tokenCache = new Map<string, string>();
    for (const msg of batch.messages) {
      const outcome = await syncDay(env, db, msg.body as SyncMessage, { tokenCache });
      if (outcome === "retry") msg.retry({ delaySeconds: Math.min(60 * 2 ** msg.attempts, 3600) });
      else msg.ack();
    }
  },
} satisfies ExportedHandler<Bindings, SyncMessage | DeliveryMessage>;
