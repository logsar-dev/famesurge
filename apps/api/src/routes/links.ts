import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq, inArray, isNotNull, ne, or } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { LINK_PLAN_CAPS, linkDecisionSchema, linkRequestSchema, linkSettingsSchema, type LinkExchangeResponse, type LinkMatch, type LinkRel } from "@famesurge/shared";
import type { AppEnv } from "../env";
import { alert } from "../lib/alerts";
import { ask, jsonIn } from "../lib/ask";
import { audit } from "../lib/audit";
import { newId } from "../lib/crypto";
import { body, requirePermission } from "../lib/http";
import { balanceOf, checkLink, editLiveArticle, fit, insertLink, monthCounts, notFinished, paragraphsOf, postWords, present, removeLink, topicWords, whyNot } from "../lib/links";

/** Mounted at /workspaces/:workspaceId/sites/:siteId. */
export const linkRoutes = new Hono<AppEnv>();

type Site = typeof schema.sites.$inferSelect;

async function site(c: Context<AppEnv>) {
  const [s] = await c
    .get("db")
    .select()
    .from(schema.sites)
    .where(and(eq(schema.sites.id, c.req.param("siteId") ?? ""), eq(schema.sites.workspaceId, c.get("workspaceId"))))
    .limit(1);
  if (!s) throw new HTTPException(404, { message: "Site not found" });
  return s;
}

async function settingsOf(c: Context<AppEnv>, s: Site) {
  const [x] = await c.get("db").select().from(schema.linkExchange).where(eq(schema.linkExchange.siteId, s.id)).limit(1);
  return x ?? null;
}

async function planOf(c: Context<AppEnv>, workspaceId: string) {
  const [w] = await c.get("db").select({ plan: schema.workspaces.plan }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).limit(1);
  return w?.plan ?? "free";
}

/** One of this site's placements, as giver or receiver. */
async function placement(c: Context<AppEnv>, s: Site, side: "from" | "to") {
  const [l] = await c
    .get("db")
    .select()
    .from(schema.linkPlacements)
    .where(and(eq(schema.linkPlacements.id, c.req.param("linkId") ?? ""), eq(side === "from" ? schema.linkPlacements.fromSiteId : schema.linkPlacements.toSiteId, s.id)))
    .limit(1);
  if (!l) throw new HTTPException(404, { message: "Link not found" });
  return l;
}

const defaultTopics = (s: Site) => (s.niche ? s.niche.split(/[,/&]| and /).map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2).slice(0, 5) : []);

linkRoutes.get("/links", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const x = await settingsOf(c, s);
  const { given, received, balance } = await balanceOf(db, s.id);
  const month = await monthCounts(db, s.id);
  const recent = (col: typeof schema.linkPlacements.fromSiteId | typeof schema.linkPlacements.toSiteId) =>
    db.select().from(schema.linkPlacements).where(and(eq(col, s.id), or(notFinished, ne(schema.linkPlacements.status, "cancelled")))).orderBy(desc(schema.linkPlacements.createdAt)).limit(100);
  const asGiver = await recent(schema.linkPlacements.fromSiteId);
  const asReceiver = await recent(schema.linkPlacements.toSiteId);
  const res: LinkExchangeResponse = {
    settings: { enabled: x?.enabled ?? false, topics: x?.topics.length ? x.topics : defaultTopics(s), rel: x?.rel ?? "sponsored", followAccepted: !!x?.followAcceptedAt, givePerMonth: x?.givePerMonth ?? 4 },
    balance,
    given,
    received,
    requestedThisMonth: month.requested,
    monthlyCap: LINK_PLAN_CAPS[await planOf(c, s.workspaceId)],
    placedThisMonth: month.placed,
    incoming: await present(db, asGiver.filter((l) => l.status === "requested")),
    giving: await present(db, asGiver.filter((l) => l.status !== "requested")),
    outgoing: await present(db, asReceiver),
  };
  return c.json(res);
});

linkRoutes.put("/links/settings", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, linkSettingsSchema);
  const s = await site(c);
  const prev = await settingsOf(c, s);
  if (input.rel === "follow" && !prev?.followAcceptedAt && !input.acceptFollowRisk) {
    throw new HTTPException(400, { message: "Followed links pass ranking credit, which Google can treat as a link scheme. Confirm you accept that risk to turn them on." });
  }
  const now = Date.now();
  const set = {
    enabled: input.enabled,
    topics: [...new Set(input.topics)],
    rel: input.rel,
    givePerMonth: input.givePerMonth,
    followAcceptedAt: input.rel === "follow" ? (prev?.followAcceptedAt ?? now) : null,
    updatedBy: c.get("user").id,
    updatedAt: now,
  };
  await c.get("db").insert(schema.linkExchange).values({ siteId: s.id, workspaceId: s.workspaceId, ...set }).onConflictDoUpdate({ target: schema.linkExchange.siteId, set });
  if (input.rel === "follow" && !prev?.followAcceptedAt) await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "links.follow_accepted", `Turned on followed Link Exchange links for ${s.name}, accepting the risk notice`);
  if (input.enabled !== (prev?.enabled ?? false)) await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, input.enabled ? "links.joined" : "links.left", `${input.enabled ? "Joined" : "Left"} Link Exchange with ${s.name}`);
  return c.json({ ok: true });
});

/** Member sites with an article that fits one of this site's published articles, best fit first. */
linkRoutes.get("/links/matches", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const mine = await settingsOf(c, s);
  if (!mine?.enabled) throw new HTTPException(400, { message: "Join Link Exchange with this site first." });
  const [target] = await db
    .select()
    .from(schema.posts)
    .where(and(eq(schema.posts.id, c.req.query("postId") ?? ""), eq(schema.posts.siteId, s.id), eq(schema.posts.status, "published")))
    .limit(1);
  if (!target?.liveUrl) throw new HTTPException(400, { message: "Pick a published article with a live address." });
  const want = postWords(target);
  const myTopics = topicWords(mine.topics);
  const members = await db
    .select({ x: schema.linkExchange, site: schema.sites })
    .from(schema.linkExchange)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.linkExchange.siteId))
    .where(and(eq(schema.linkExchange.enabled, true), ne(schema.linkExchange.siteId, s.id)));
  const out: LinkMatch[] = [];
  for (const m of members) {
    if (fit(topicWords(m.x.topics), myTopics) === 0) continue;
    if (await whyNot(db, m.site, s)) continue;
    if ((await monthCounts(db, m.site.id)).placed >= m.x.givePerMonth) continue;
    const posts = await db
      .select()
      .from(schema.posts)
      .where(and(eq(schema.posts.siteId, m.site.id), eq(schema.posts.status, "published"), isNotNull(schema.posts.liveUrl)))
      .limit(300);
    const best = posts.map((p) => ({ p, f: fit(postWords(p), want) })).sort((a, b) => b.f - a.f)[0];
    if (!best || best.f === 0) continue;
    out.push({ siteId: m.site.id, siteName: m.site.name, siteUrl: m.site.url, topics: m.x.topics, postId: best.p.id, postTitle: best.p.title, postUrl: best.p.liveUrl!, rel: m.x.rel, fit: Math.round(best.f * 100) / 100 });
  }
  return c.json(out.sort((a, b) => b.fit - a.fit).slice(0, 10));
});

/** Ask another member to add a sentence linking to one of this site's articles. One AI generation writes the sentence. */
linkRoutes.post("/links/requests", async (c) => {
  requirePermission(c, "posts.write");
  const input = await body(c, linkRequestSchema);
  const s = await site(c);
  const db = c.get("db");
  const mine = await settingsOf(c, s);
  if (!mine?.enabled) throw new HTTPException(400, { message: "Join Link Exchange with this site first." });
  const [target] = await db.select().from(schema.posts).where(and(eq(schema.posts.id, input.targetPostId), eq(schema.posts.siteId, s.id), eq(schema.posts.status, "published"))).limit(1);
  if (!target?.liveUrl) throw new HTTPException(400, { message: "Pick a published article with a live address." });
  const [giver] = await db
    .select({ post: schema.posts, site: schema.sites, x: schema.linkExchange })
    .from(schema.posts)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.posts.siteId))
    .innerJoin(schema.linkExchange, eq(schema.linkExchange.siteId, schema.posts.siteId))
    .where(and(eq(schema.posts.id, input.fromPostId), eq(schema.posts.status, "published"), eq(schema.linkExchange.enabled, true)))
    .limit(1);
  if (!giver?.post.liveUrl) throw new HTTPException(404, { message: "That article isn't available for Link Exchange." });
  if (fit(topicWords(giver.x.topics), topicWords(mine.topics)) === 0) throw new HTTPException(400, { message: "The two sites don't share a topic." });
  const why = await whyNot(db, giver.site, s);
  if (why) throw new HTTPException(409, { message: why });
  const { balance } = await balanceOf(db, s.id);
  if (balance < 1) throw new HTTPException(402, { message: "Place a link for another member first: each link you give lets you ask for one." });
  const month = await monthCounts(db, s.id);
  const cap = LINK_PLAN_CAPS[await planOf(c, s.workspaceId)];
  if (month.requested >= cap) throw new HTTPException(429, { message: `Your plan allows ${cap} link requests per site each month.` });
  if ((await monthCounts(db, giver.site.id)).placed >= giver.x.givePerMonth) throw new HTTPException(409, { message: `${giver.site.name} has placed all the links it gives this month.` });

  const paras = paragraphsOf(giver.post.published?.content ?? giver.post.content);
  const text = await ask(c, {
    system: "You add one helpful sentence to an existing article so it can point readers to a related page. The sentence must read naturally in the article's voice, add something useful, and never sound like an advert.",
    prompt: `Article: "${giver.post.title}" on ${giver.site.name}.
Its paragraphs, numbered:
${paras.slice(0, 30).map((p, i) => `${i}. ${p.slice(0, 400)}`).join("\n")}

The page to point to: "${target.title}" (${target.liveUrl}).
Anchor text, which must appear word for word in the sentence: "${input.anchor}"

Write one sentence (12 to 35 words) to add after the paragraph where it fits best. Reply with JSON only: {"sentence": "...", "afterParagraph": <number>}`,
  });
  const reply = jsonIn<{ sentence?: unknown; afterParagraph?: unknown }>(text, "{");
  let sentence = typeof reply?.sentence === "string" ? reply.sentence.trim().slice(0, 400) : "";
  if (!sentence.toLowerCase().includes(input.anchor.toLowerCase())) sentence = `For more on this, see ${input.anchor}.`;
  const after = Math.max(0, Math.min(paras.length - 1, Number.isInteger(reply?.afterParagraph) ? Number(reply!.afterParagraph) : Math.floor(paras.length / 2)));
  const id = newId();
  await db.insert(schema.linkPlacements).values({
    id,
    fromSiteId: giver.site.id,
    fromPostId: giver.post.id,
    toSiteId: s.id,
    toUrl: target.liveUrl,
    anchor: input.anchor,
    sentence,
    afterParagraph: after,
    rel: giver.x.rel,
    requestedBy: c.get("user").id,
    createdAt: Date.now(),
  });
  await audit(db, c.get("workspaceId"), c.get("user").id, "links.requested", `Asked ${giver.site.name} for a link to “${target.title}”`);
  await alert(c.env, db, giver.site.workspaceId, {
    subject: `Link request for ${giver.site.name}`,
    lines: [`${s.name} asks for a link from “${giver.post.title}” to “${target.title}”.`, `Suggested sentence: ${sentence}`, "Review it, edit the sentence if you like, then accept or decline. Accepting gives your site one link credit."],
    path: `/sites/${giver.site.id}/links`,
  });
  const [row] = await db.select().from(schema.linkPlacements).where(eq(schema.linkPlacements.id, id));
  return c.json((await present(db, [row!]))[0], 201);
});

linkRoutes.post("/links/:linkId/cancel", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  const l = await placement(c, s, "to");
  if (l.status !== "requested") throw new HTTPException(409, { message: "Only a waiting request can be cancelled." });
  await c.get("db").update(schema.linkPlacements).set({ status: "cancelled", decidedAt: Date.now() }).where(eq(schema.linkPlacements.id, l.id));
  return c.json({ ok: true });
});

linkRoutes.post("/links/:linkId/accept", async (c) => {
  requirePermission(c, "posts.publish");
  const { sentence } = await body(c, linkDecisionSchema);
  const s = await site(c);
  const db = c.get("db");
  const l = await placement(c, s, "from");
  if (l.status !== "requested") throw new HTTPException(409, { message: "This request was already answered." });
  if (sentence && !sentence.toLowerCase().includes(l.anchor.toLowerCase())) throw new HTTPException(400, { message: `Keep the link text “${l.anchor}” in the sentence.` });
  const [post] = l.fromPostId ? await db.select().from(schema.posts).where(eq(schema.posts.id, l.fromPostId)).limit(1) : [];
  if (!post || post.status !== "published") throw new HTTPException(409, { message: "The article isn't published any more, so the link can't be placed. Decline the request instead." });
  const [to] = await db.select().from(schema.sites).where(eq(schema.sites.id, l.toSiteId)).limit(1);
  const why = to ? await whyNot(db, s, to).then((w) => (w?.includes("already links (or has been asked") ? null : w)) : "The other site was deleted.";
  if (why) throw new HTTPException(409, { message: why });
  const x = await settingsOf(c, s);
  if ((await monthCounts(db, s.id)).placed >= (x?.givePerMonth ?? 4)) throw new HTTPException(429, { message: `You've placed the ${x?.givePerMonth ?? 4} links this site gives per month. Raise the limit in Link Exchange settings or wait for next month.` });
  const rel: LinkRel = x?.rel ?? l.rel;
  const placed = { ...l, sentence: sentence ?? l.sentence, rel };
  await editLiveArticle(c.env, db, s, post, (html) => insertLink(html, placed), c.get("fetcher"));
  await db.update(schema.linkPlacements).set({ status: "placed", sentence: placed.sentence, rel, decidedBy: c.get("user").id, decidedAt: Date.now() }).where(eq(schema.linkPlacements.id, l.id));
  await audit(db, c.get("workspaceId"), c.get("user").id, "links.placed", `Added a Link Exchange link to “${post.title}” pointing to ${to!.name}`);
  await alert(c.env, db, to!.workspaceId, {
    subject: `${s.name} placed your link`,
    lines: [`“${post.title}” now links to ${l.toUrl} with “${l.anchor}” (rel="${rel === "follow" ? "follow" : rel}").`, "FameSurge checks the live page shortly and then every week."],
    path: `/sites/${to!.id}/links`,
  });
  return c.json({ ok: true });
});

linkRoutes.post("/links/:linkId/decline", async (c) => {
  requirePermission(c, "posts.publish");
  const s = await site(c);
  const db = c.get("db");
  const l = await placement(c, s, "from");
  if (l.status !== "requested") throw new HTTPException(409, { message: "This request was already answered." });
  await db.update(schema.linkPlacements).set({ status: "declined", decidedBy: c.get("user").id, decidedAt: Date.now() }).where(eq(schema.linkPlacements.id, l.id));
  const [to] = await db.select().from(schema.sites).where(eq(schema.sites.id, l.toSiteId)).limit(1);
  if (to) await alert(c.env, db, to.workspaceId, { subject: `${s.name} declined a link request`, lines: [`The request for a link to ${l.toUrl} was declined. Your link credit is back.`], path: `/sites/${to.id}/links` });
  return c.json({ ok: true });
});

/** Takes a placed link out of the giver's article. */
linkRoutes.post("/links/:linkId/remove", async (c) => {
  requirePermission(c, "posts.publish");
  const s = await site(c);
  const db = c.get("db");
  const l = await placement(c, s, "from");
  if (!["placed", "live", "missing"].includes(l.status)) throw new HTTPException(409, { message: "This link isn't in an article." });
  const [post] = l.fromPostId ? await db.select().from(schema.posts).where(eq(schema.posts.id, l.fromPostId)).limit(1) : [];
  if (post) await editLiveArticle(c.env, db, s, post, (html) => removeLink(html, l.id), c.get("fetcher"));
  await db.update(schema.linkPlacements).set({ status: "removed" }).where(eq(schema.linkPlacements.id, l.id));
  await audit(db, c.get("workspaceId"), c.get("user").id, "links.removed", `Removed a Link Exchange link from “${post?.title ?? "a deleted article"}”`);
  return c.json({ ok: true });
});

/** Check one link on the live page now. */
linkRoutes.post("/links/:linkId/check", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  const db = c.get("db");
  const [l] = await db
    .select()
    .from(schema.linkPlacements)
    .where(and(eq(schema.linkPlacements.id, c.req.param("linkId")), or(eq(schema.linkPlacements.fromSiteId, s.id), eq(schema.linkPlacements.toSiteId, s.id)), inArray(schema.linkPlacements.status, ["placed", "live", "missing"])))
    .limit(1);
  if (!l) throw new HTTPException(404, { message: "Link not found" });
  const status = await checkLink(c.env, db, l.id, c.get("fetcher"));
  return c.json({ status });
});
