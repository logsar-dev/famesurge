import { drizzle } from "drizzle-orm/d1";
import { schema } from "@famesurge/db";
import { createApp } from "./app";
import type { Bindings, Db, SyncMessage } from "./env";
import { scheduleDailySync, syncDay } from "./lib/sync";
import { processDelivery, type DeliveryMessage } from "./lib/publish";
import { SCHEDULER_CRON, runScheduled } from "./lib/golive";
import { runHealthCheck } from "./lib/health";
import { queueDueAutopilot, writeForSlot } from "./lib/autopilot";
import { checkCompetitor, collectRankResults, postRankTasks } from "./lib/rankings";
import { checkPrompt, queueDueAiChecks } from "./lib/aivisibility";
import { checkLink, queueLinkChecks } from "./lib/links";

const app = createApp();
const dbFor = (env: Bindings) => drizzle(env.DB, { schema }) as unknown as Db;

export default {
  fetch: app.fetch,

  /** Every 5 minutes: scheduled articles. Daily: Search Console sync and a health check for every site. */
  async scheduled(event, env, ctx) {
    const db = dbFor(env);
    if (event.cron === SCHEDULER_CRON) {
      ctx.waitUntil(runScheduled(env, db).then((r) => r.published + r.failed > 0 && console.log(`scheduled: ${r.published} published, ${r.failed} failed`)));
      ctx.waitUntil(queueDueAutopilot(env, db).then((n) => n > 0 && console.log(`autopilot: queued ${n}`)));
      ctx.waitUntil(collectRankResults(env, db).then((n) => n > 0 && console.log(`rankings: collected ${n}`)).catch((err) => console.error("rank collect failed", err)));
      return;
    }
    ctx.waitUntil(
      (async () => {
        const n = await scheduleDailySync(env, db);
        const sites = await db.select({ id: schema.sites.id }).from(schema.sites);
        for (let i = 0; i < sites.length; i += 100) {
          await env.GSC_QUEUE.sendBatch(sites.slice(i, i + 100).map((s) => ({ body: { siteId: s.id, date: "", health: true as const } })));
        }
        const comps = await db.select({ id: schema.competitors.id, siteId: schema.competitors.siteId }).from(schema.competitors);
        for (let i = 0; i < comps.length; i += 100) {
          await env.GSC_QUEUE.sendBatch(comps.slice(i, i + 100).map((c) => ({ body: { siteId: c.siteId, date: "", competitorId: c.id } })));
        }
        const posted = await postRankTasks(env, db).catch((err) => (console.error("rank tasks failed", err), 0));
        const ai = await queueDueAiChecks(env, db).catch((err) => (console.error("ai checks failed", err), 0));
        const links = await queueLinkChecks(env, db).catch((err) => (console.error("link checks failed", err), 0));
        console.log(`queued daily sync for ${n} sites, health checks for ${sites.length}, ${comps.length} competitors, ${ai} AI questions, ${links} links; posted ${posted} rank checks`);
      })(),
    );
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
    const started = Date.now();
    for (const msg of batch.messages) {
      const body = msg.body as SyncMessage;
      if (body.competitorId) {
        await checkCompetitor(db, body.competitorId).catch((err) => console.error("competitor check failed", body.competitorId, err));
        msg.ack();
        continue;
      }
      if (body.aiPromptId) {
        // Each AI answer can take up to two minutes; hand the rest of a slow batch back to the queue.
        if (Date.now() - started > 9 * 60_000) {
          msg.retry({ delaySeconds: 60 });
          continue;
        }
        await checkPrompt(env, db, body.aiPromptId, undefined, undefined, body.aiEngine).catch((err) => console.error("ai check failed", body.aiPromptId, err));
        msg.ack();
        continue;
      }
      if (body.linkId) {
        await checkLink(env, db, body.linkId).catch((err) => console.error("link check failed", body.linkId, err));
        msg.ack();
        continue;
      }
      if (body.autopilot && body.slotAt) {
        await writeForSlot(env, db, body.siteId, body.slotAt).catch((err) => console.error("autopilot failed", body.siteId, err));
        msg.ack();
        continue;
      }
      if (body.health) {
        await runHealthCheck(env, db, body.siteId).catch((err) => console.error("health check failed", body.siteId, err));
        msg.ack();
        continue;
      }
      const outcome = await syncDay(env, db, body, { tokenCache });
      if (outcome === "retry") msg.retry({ delaySeconds: Math.min(60 * 2 ** msg.attempts, 3600) });
      else msg.ack();
    }
  },
} satisfies ExportedHandler<Bindings, SyncMessage | DeliveryMessage>;
