/**
 * Autopilot: writes an article ahead of each weekly slot, from the site's topic queue or its Opportunities,
 * then either schedules it (auto) or leaves it for someone to approve (review).
 */
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { htmlToText, slugify, type Brief } from "@famesurge/shared";
import type { Bindings, Db } from "../env";
import { alert } from "./alerts";
import { audit } from "./audit";
import { newId } from "./crypto";
import { notReadyReason } from "./golive";
import { drawImage, saveImage, writeImageBrief } from "./images";
import { generateText, LlmError } from "./llm";
import { markdownToHtml } from "./markdown";
import { findOpportunities } from "./opportunities";
import { draftPrompt, outlinePrompt, parseDraft } from "./prompts";
import { recordUsage, releaseGeneration, releaseImage, reserveGeneration, reserveImage } from "./usage";
import { linkCandidates, siteContext } from "./writing";

type Autopilot = typeof schema.autopilot.$inferSelect;
type Site = typeof schema.sites.$inferSelect;

const HOUR = 3_600_000;
/** How long before its slot an article is written: two days to review, or six hours when it publishes itself. */
export const leadTime = (mode: Autopilot["mode"]) => (mode === "review" ? 48 * HOUR : 6 * HOUR);

// ---------------------------------------------------------------- time zones, without a library

/** Minutes the zone is ahead of UTC at that moment. */
function offsetMinutes(timeZone: string, at: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return Math.round((asUtc - Math.floor(at / 1000) * 1000) / 60_000);
}

/** The UTC instant of a local date and time in a zone. */
export function zonedTime(ymd: { y: number; m: number; d: number }, hhmm: string, timeZone: string): number {
  const [h, mi] = hhmm.split(":").map(Number);
  const guess = Date.UTC(ymd.y, ymd.m - 1, ymd.d, h!, mi!);
  let t = guess - offsetMinutes(timeZone, guess) * 60_000;
  t = guess - offsetMinutes(timeZone, t) * 60_000; // settle across a daylight-saving change
  return t;
}

function localDay(at: number, timeZone: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", weekday: "short" }).formatToParts(new Date(at)).map((x) => [x.type, x.value]),
  );
  return { y: +p.year!, m: +p.month!, d: +p.day!, weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday!) };
}

export const validTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** The first publishing slot strictly after `after`. */
export function nextSlot(s: Pick<Autopilot, "days" | "time" | "timezone">, after: number): number | null {
  if (!s.days.length) return null;
  for (let i = 0; i <= 8; i++) {
    const day = localDay(after + i * 24 * HOUR, s.timezone);
    if (!s.days.includes(day.weekday)) continue;
    const slot = zonedTime(day, s.time, s.timezone);
    if (slot > after) return slot;
  }
  return null;
}

/** Sets the next slot and write time after settings change, or after a slot is handled. */
export function plan(ap: Pick<Autopilot, "days" | "time" | "timezone" | "mode" | "enabled">, after: number, now = Date.now()) {
  if (!ap.enabled) return { nextSlotAt: null, nextWriteAt: null };
  // A slot needs at least half an hour to write the article.
  const slot = nextSlot(ap, Math.max(after, now + 30 * 60_000));
  if (!slot) return { nextSlotAt: null, nextWriteAt: null };
  return { nextSlotAt: slot, nextWriteAt: Math.max(now, slot - leadTime(ap.mode)) };
}

// ---------------------------------------------------------------- picking a topic

const norm = (k: string) => k.trim().toLowerCase().replace(/\s+/g, " ");

async function pickTopic(db: Db, ap: Autopilot, site: Site) {
  const [queued] = await db
    .select()
    .from(schema.autopilotTopics)
    .where(and(eq(schema.autopilotTopics.siteId, site.id), eq(schema.autopilotTopics.status, "queued")))
    .orderBy(asc(schema.autopilotTopics.position))
    .limit(1);
  if (queued) return queued;
  if (!ap.autoTopics) return null;
  // Opportunities: missing content first, then searches almost on page one. Skip anything already written about.
  const used = new Set<string>();
  for (const p of await db.select({ brief: schema.posts.brief }).from(schema.posts).where(eq(schema.posts.siteId, site.id))) used.add(norm((p.brief as Brief).keyword));
  for (const t of await db.select({ keyword: schema.autopilotTopics.keyword }).from(schema.autopilotTopics).where(eq(schema.autopilotTopics.siteId, site.id))) used.add(norm(t.keyword));
  const ops = await findOpportunities(db, site);
  const pick = [...ops.missing, ...ops.striking].find((o) => o.query && !used.has(norm(o.query)));
  if (!pick?.query) return null;
  const row = {
    id: newId(),
    siteId: site.id,
    keyword: pick.query,
    notes: ops.missing.includes(pick) ? "People search this but no page on the site ranks for it yet." : `The site ranks around ${pick.position} for this; write the best answer on the web.`,
    source: "opportunity" as const,
    status: "queued" as const,
    position: 0,
    postId: null,
    slotAt: null,
    error: null,
    createdAt: Date.now(),
  };
  await db.insert(schema.autopilotTopics).values(row);
  return row;
}

// ---------------------------------------------------------------- the cron side

/** Every 5 minutes: queue the sites whose next article is due to be written. */
export async function queueDueAutopilot(env: Bindings, db: Db, now = Date.now()): Promise<number> {
  const due = await db
    .select({ siteId: schema.autopilot.siteId, slot: schema.autopilot.nextSlotAt })
    .from(schema.autopilot)
    .where(and(eq(schema.autopilot.enabled, true), lte(schema.autopilot.nextWriteAt, now)))
    .limit(50);
  let n = 0;
  for (const d of due) {
    // Claim it for an hour so the next run doesn't queue it again while it's being written.
    const claimed = await db
      .update(schema.autopilot)
      .set({ nextWriteAt: now + HOUR })
      .where(and(eq(schema.autopilot.siteId, d.siteId), lte(schema.autopilot.nextWriteAt, now)))
      .returning({ siteId: schema.autopilot.siteId });
    if (!claimed[0] || !d.slot) continue;
    await env.GSC_QUEUE.send({ siteId: d.siteId, date: "", autopilot: true, slotAt: d.slot });
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- writing one article

export type WriteOutcome = "written" | "no-topic" | "retry" | "failed" | "skipped";

/** Writes the article for one slot. Runs in the queue consumer, so it may take a few minutes. */
export async function writeForSlot(env: Bindings, db: Db, siteId: string, slotAt: number, fetcher: typeof fetch = (...a) => fetch(...a), now = Date.now()): Promise<WriteOutcome> {
  const [row] = await db
    .select({ ap: schema.autopilot, site: schema.sites })
    .from(schema.autopilot)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.autopilot.siteId))
    .where(eq(schema.autopilot.siteId, siteId))
    .limit(1);
  if (!row || !row.ap.enabled || row.ap.nextSlotAt !== slotAt) return "skipped";
  const { ap, site } = row;
  const advance = async (lastError: string | null) => {
    const next = plan(ap, slotAt, now);
    await db.update(schema.autopilot).set({ ...next, lastError }).where(eq(schema.autopilot.siteId, siteId));
  };
  if (!env.LLM_API_KEY) {
    await advance("AI writing isn't set up: an admin needs to add LLM_API_KEY.");
    return "failed";
  }

  const topic = await pickTopic(db, ap, site);
  if (!topic) {
    await advance("No topic to write about. Add some to the queue, or turn on topics from Opportunities.");
    await alert(env, db, ap.workspaceId, {
      subject: `Autopilot has nothing to write for ${site.name}`,
      lines: [`Autopilot skipped the slot on ${new Date(slotAt).toUTCString()} because the topic queue is empty${ap.autoTopics ? " and Opportunities had nothing new" : ""}.`, "Add a few topics on the site's Autopilot tab."],
      path: `/sites/${site.id}/autopilot`,
    });
    return "no-topic";
  }

  // Two generations: the outline and the draft. If today's AI allowance is used up, try again in an hour.
  try {
    await reserveGeneration(db, ap.workspaceId, now);
    await reserveGeneration(db, ap.workspaceId, now).catch(async (e) => {
      await releaseGeneration(db, ap.workspaceId, now);
      throw e;
    });
  } catch {
    const retry = now + HOUR < slotAt;
    await db.update(schema.autopilot).set({ nextWriteAt: retry ? now + HOUR : null, lastError: "Today's AI allowance is used up; Autopilot will try again." }).where(eq(schema.autopilot.siteId, siteId));
    if (!retry) await advance("Today's AI allowance ran out before this slot, so it was skipped.");
    return retry ? "retry" : "failed";
  }

  await db.update(schema.autopilotTopics).set({ status: "writing", slotAt }).where(eq(schema.autopilotTopics.id, topic.id));
  const brief: Brief = { keyword: topic.keyword, wordCount: ap.wordCount, ...(topic.notes && { notes: topic.notes }) };
  // Articles are credited to whoever last saved the Autopilot settings, or else a workspace owner.
  const owner = await db
    .select({ id: schema.memberships.userId })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, ap.workspaceId), eq(schema.memberships.role, "owner")))
    .limit(1);
  const author = ap.updatedBy ?? owner[0]?.id ?? "";
  const postId = newId();
  try {
    const llm = { apiKey: env.LLM_API_KEY, model: env.LLM_MODEL, baseUrl: env.LLM_BASE_URL };
    const o = await generateText({ ...llm, ...outlinePrompt(siteContext(site), brief) }, fetcher);
    await recordUsage(db, ap.workspaceId, o.usage, now);
    const links = await linkCandidates(db, site.id, "");
    const d = await generateText({ ...llm, ...draftPrompt(siteContext(site), brief, o.text, links) }, fetcher);
    await recordUsage(db, ap.workspaceId, d.usage, now);
    const draft = parseDraft(d.text);
    const content = markdownToHtml(draft.body);
    const slug = slugify(draft.slug || draft.title || topic.keyword);
    const post = { title: draft.title || topic.keyword, slug, metaDescription: draft.meta, content };
    const words = htmlToText(content).split(/\s+/).filter(Boolean).length;
    const reason = notReadyReason(post) ?? (words < ap.wordCount * 0.4 ? `only ${words} words came back.` : null);
    if (reason) throw new LlmError(`The draft came back incomplete: ${reason}`);
    await db.insert(schema.posts).values({
      id: postId,
      workspaceId: ap.workspaceId,
      siteId: site.id,
      ...post,
      outline: o.text.trim(),
      brief,
      status: ap.mode === "auto" ? "scheduled" : "ready",
      scheduledAt: ap.mode === "auto" ? slotAt : null,
      scheduledBy: ap.mode === "auto" ? author : null,
      createdBy: author,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.postVersions).values({ id: newId(), postId, ...post, source: "ai_draft", createdBy: author, createdAt: now });

    if (ap.images) {
      try {
        await reserveImage(db, ap.workspaceId, now);
        try {
          const b = await writeImageBrief(env, { siteName: site.name, niche: site.niche, imageStyle: site.voiceProfile?.imageStyle, title: post.title, keyword: topic.keyword, excerpt: htmlToText(content).slice(0, 700) }, fetcher);
          await recordUsage(db, ap.workspaceId, b.usage, now);
          const bytes = await drawImage(env, b.brief.prompt, "featured", fetcher);
          const img = await saveImage(env, db, { workspaceId: ap.workspaceId, siteId: site.id, postId, bytes, filename: b.brief.filename, alt: b.brief.alt, prompt: b.brief.prompt, source: "ai", createdBy: author });
          await db.update(schema.posts).set({ featuredImageId: img.id }).where(eq(schema.posts.id, postId));
        } catch (err) {
          await releaseImage(db, ap.workspaceId, now);
          throw err;
        }
      } catch (err) {
        // An article without a picture is still worth publishing.
        console.error("autopilot image failed", siteId, err);
      }
    }

    await db.update(schema.autopilotTopics).set({ status: "written", postId, error: null }).where(eq(schema.autopilotTopics.id, topic.id));
    await advance(null);
    const when = new Date(slotAt).toLocaleString("en-GB", { timeZone: ap.timezone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    await audit(db, ap.workspaceId, author, ap.mode === "auto" ? "post.scheduled" : "autopilot.drafted", `Autopilot wrote “${post.title}” for ${when}${ap.mode === "auto" ? " and scheduled it" : ", waiting for review"}`);
    if (ap.mode === "review") {
      await alert(env, db, ap.workspaceId, {
        subject: `Ready for review: ${post.title}`,
        lines: [`Autopilot wrote “${post.title}” for ${site.name}, to publish ${when} (${ap.timezone}).`, "Read it, edit anything you like, then approve it on the Autopilot tab. Nothing is published until someone approves."],
        path: `/sites/${site.id}/posts/${postId}`,
      });
    }
    return "written";
  } catch (err) {
    const message = err instanceof LlmError ? err.message : "Writing failed unexpectedly.";
    if (!(err instanceof LlmError)) console.error("autopilot failed", siteId, err);
    await db.delete(schema.posts).where(eq(schema.posts.id, postId));
    const retry = err instanceof LlmError && err.status === 503 && now + HOUR < slotAt;
    if (retry) {
      await db.update(schema.autopilotTopics).set({ status: "queued", slotAt: null }).where(eq(schema.autopilotTopics.id, topic.id));
      await db.update(schema.autopilot).set({ nextWriteAt: now + HOUR, lastError: `${message} Autopilot will try again.` }).where(eq(schema.autopilot.siteId, siteId));
      return "retry";
    }
    await db.update(schema.autopilotTopics).set({ status: "failed", error: message }).where(eq(schema.autopilotTopics.id, topic.id));
    await advance(message);
    await alert(env, db, ap.workspaceId, {
      subject: `Autopilot couldn't write for ${site.name}`,
      lines: [`Autopilot couldn't write “${topic.keyword}”: ${message}`, "The topic is marked as failed on the Autopilot tab; put it back in the queue to try again."],
      path: `/sites/${site.id}/autopilot`,
    });
    return "failed";
  }
}

/** Approving a reviewed draft schedules it for its slot, or 10 minutes from now if the slot has passed. */
export function approvalTime(slotAt: number | null, now = Date.now()) {
  return Math.max(slotAt ?? 0, now + 10 * 60_000);
}

export const topicCount = (db: Db, siteId: string) =>
  db
    .select({ n: sql<number>`count(*)` })
    .from(schema.autopilotTopics)
    .where(and(eq(schema.autopilotTopics.siteId, siteId), eq(schema.autopilotTopics.status, "queued")));
