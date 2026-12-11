/** OpenAPI 3.1 description of the Content API and the webhook payloads. */

const error = { $ref: "#/components/responses/Error" };
const listOf = (ref: string) => ({
  type: "object",
  required: ["data", "next_cursor"],
  properties: { data: { type: "array", items: { $ref: ref } }, next_cursor: { type: ["string", "null"], description: "Pass as cursor for the next page; null on the last page." } },
});

export const openapi = {
  openapi: "3.1.0",
  info: {
    title: "FameSurge Publishing API",
    version: "1.0.0",
    description: "Fetch articles published in FameSurge, and report where they went live. Webhook payloads are described under webhooks.",
    contact: { email: "support@famesurge.com", url: "https://docs.famesurge.com" },
  },
  servers: [{ url: "https://api.famesurge.com/v1" }],
  security: [{ apiKey: [] }],
  paths: {
    "/posts": {
      get: {
        operationId: "listPosts",
        summary: "List live posts, most recently updated first",
        parameters: [
          { name: "status", in: "query", schema: { type: "string", enum: ["published"], default: "published" } },
          { name: "updated_since", in: "query", schema: { type: "string", format: "date-time" }, description: "Only posts whose live version changed after this time." },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
          { name: "cursor", in: "query", schema: { type: "string" } },
          { name: "If-None-Match", in: "header", schema: { type: "string" } },
        ],
        responses: { "200": { description: "A page of posts", headers: { ETag: { schema: { type: "string" } } }, content: { "application/json": { schema: listOf("#/components/schemas/Post") } } }, "304": { description: "Not modified" }, "400": error, "401": error, "403": error, "429": error },
      },
    },
    "/posts/{id}": {
      get: {
        operationId: "getPost",
        summary: "One live post",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "The post", content: { "application/json": { schema: { $ref: "#/components/schemas/Post" } } } }, "304": { description: "Not modified" }, "401": error, "404": error },
      },
    },
    "/posts/by-slug/{slug}": {
      get: {
        operationId: "getPostBySlug",
        summary: "One live post, by slug",
        parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "The post", content: { "application/json": { schema: { $ref: "#/components/schemas/Post" } } } }, "401": error, "404": error },
      },
    },
    "/posts/{id}/live-url": {
      post: {
        operationId: "reportLiveUrl",
        summary: "Report where a post went live (scope content:write)",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string", format: "uri" } } } } } },
        responses: { "200": { description: "Saved", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } }, "400": error, "401": error, "403": error, "404": error },
      },
    },
    "/categories": {
      get: {
        operationId: "listCategories",
        summary: "Categories used by live posts",
        responses: {
          "200": {
            description: "Categories",
            content: { "application/json": { schema: listOf("#/components/schemas/Category") } },
          },
          "401": error,
        },
      },
    },
    "/authors": {
      get: {
        operationId: "listAuthors",
        summary: "Authors of live posts",
        responses: { "200": { description: "Authors", content: { "application/json": { schema: listOf("#/components/schemas/Author") } } }, "401": error },
      },
    },
  },
  webhooks: {
    postEvent: {
      post: {
        summary: "Article events sent to your endpoint",
        description:
          "Headers: X-Event-Id, X-Event-Type, X-Signature (t=<unix seconds>,v1=<hex HMAC-SHA256 of '<t>.<raw body>' keyed with your whsec_ secret>). Respond 2xx within 10 seconds, optionally with {\"url\": \"...\"}. Retries after 1m, 5m, 30m, 2h, 6h, 24h keep the same event ID.",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Event" } } } },
        responses: { "200": { description: "Received", content: { "application/json": { schema: { type: "object", properties: { url: { type: "string", format: "uri" } } } } } } },
      },
    },
  },
  components: {
    securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "A site API key (sk_live_...), created in the dashboard under the site → Publishing." } },
    responses: {
      Error: {
        description: "Error",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["error"],
              properties: {
                error: {
                  type: "object",
                  required: ["code", "message"],
                  properties: { code: { type: "string", enum: ["invalid_request", "unauthorized", "forbidden", "not_found", "rate_limited", "server_error"] }, message: { type: "string" } },
                },
              },
            },
          },
        },
      },
    },
    schemas: {
      Post: {
        type: "object",
        required: ["id", "slug", "title", "body_html", "status", "updated_at"],
        properties: {
          id: { type: "string" },
          slug: { type: "string" },
          title: { type: "string" },
          meta_title: { type: "string" },
          meta_description: { type: "string" },
          body_html: { type: "string" },
          body_markdown: { type: "string" },
          excerpt: { type: "string" },
          featured_image: {
            type: ["object", "null"],
            properties: { url: { type: "string", format: "uri" }, alt: { type: "string" }, width: { type: ["integer", "null"] }, height: { type: ["integer", "null"] } },
          },
          categories: { type: "array", items: { type: "string" } },
          tags: { type: "array", items: { type: "string" } },
          author: { $ref: "#/components/schemas/Author" },
          schema_jsonld: { type: "object" },
          canonical_url: { type: ["string", "null"] },
          language: { type: "string" },
          status: { type: "string", enum: ["published"] },
          url: { type: ["string", "null"], format: "uri" },
          published_at: { type: ["string", "null"], format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
        },
      },
      Category: { type: "object", properties: { name: { type: "string" }, slug: { type: "string" }, post_count: { type: "integer" } } },
      Author: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, bio: { type: ["string", "null"] }, avatar_url: { type: ["string", "null"] } } },
      Event: {
        type: "object",
        required: ["id", "type", "created_at", "site_id", "data"],
        properties: {
          id: { type: "string", description: "Same as X-Event-Id; reused by retries." },
          type: { type: "string", enum: ["post.published", "post.updated", "post.unpublished", "post.deleted", "ping"] },
          created_at: { type: "string", format: "date-time" },
          site_id: { type: "string" },
          data: {
            type: "object",
            properties: {
              post: {
                oneOf: [
                  { $ref: "#/components/schemas/Post" },
                  { type: "object", description: "For post.unpublished and post.deleted", properties: { id: { type: "string" }, slug: { type: "string" }, url: { type: ["string", "null"] } } },
                ],
              },
            },
          },
        },
      },
    },
  },
} as const;
