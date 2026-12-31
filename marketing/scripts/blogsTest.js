/**
 * Blog API contract. Local DB only: starts the marketing router on a free port, exercises the
 * admin and public blog endpoints with throw-away posts, then removes them.
 *   npm run marketing:blogs-test
 */
require("dotenv").config();
const express = require("express");
const { getMarketingDbConfig } = require("../db/dbConfig");
const { getMarketingSequelize } = require("../db/sequelize.marketing");
const { signMarketingToken } = require("../services/auth.service");
const { getMarketingUserModel } = require("../models/marketingUser");
const { getBlogPostModel } = require("../models/blogPost");
const { getMediaAssetModel } = require("../models/mediaAsset");
const { publishDueBlogs } = require("../services/blogs.service");
const { deleteMedia } = require("../services/media.service");
const { router } = require("..");

const PREFIX = `zz-blog-test-${Date.now()}`;
const MEDIA_ID = `media-upload-${Date.now()}`;
let failures = 0;

function check(condition, label) {
  if (!condition) failures += 1;
  // eslint-disable-next-line no-console
  console.log(`${condition ? "ok  " : "FAIL"} ${label}`);
}

async function run() {
  const { host } = getMarketingDbConfig();
  if (!["127.0.0.1", "localhost"].includes(host)) throw new Error("This test only runs on a local database.");

  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use("/api", router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const user = await getMarketingUserModel().findOne();
  const token = signMarketingToken(user);

  async function api(method, path, body, auth = true) {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = res.status === 204 ? null : await res.json().catch(() => null);
    return { status: res.status, data: json?.data, code: json?.code, details: json?.details };
  }

  const post = (suffix, extra = {}) => ({
    title: `Test ${suffix}`,
    slug: `${PREFIX}-${suffix}`,
    excerpt: "Short summary",
    body: "<p>Hello world</p>",
    author: "Test",
    category: "recipes",
    tags: ["a", "a", " b "],
    blogPageId: "bp-minimal-list",
    ...extra,
  });
  const publicPost = (suffix) => api("GET", `/public/blogs/${PREFIX}-${suffix}`, undefined, false);

  try {
    // Login
    check((await api("GET", "/admin/blogs", undefined, false)).status === 401, "admin list needs a login");
    check((await api("POST", "/admin/blogs", post("nologin"), false)).status === 401, "create needs a login");

    // Create + HTML cleaning
    const dirty =
      '<h1 onclick="x()">Big</h1><script>alert(1)</script><p style="color:red" class="z">Text <b>bold</b></p>' +
      '<a href="javascript:alert(1)">bad</a><a href="https://example.com" target="_blank">ok</a>' +
      '<img src="https://example.com/a.jpg" onerror="x()"><img src="data:image/png;base64,AAAA"><iframe src="https://example.com"></iframe>';
    const created = await api("POST", "/admin/blogs", post("one", { body: dirty }));
    const { id } = created.data || {};
    const html = created.data?.body || "";
    check(created.status === 201 && created.data.status === "draft", "create makes a draft");
    check(!/script|onclick|onerror|style=|class=|javascript:|data:|iframe/i.test(html), "unsafe HTML removed");
    check(/<h2>Big<\/h2>/.test(html) && /<strong>bold<\/strong>/.test(html), "h1 becomes h2, bold kept");
    check(/rel="noopener noreferrer"/.test(html) && /<img src="https:\/\/example.com\/a.jpg"/.test(html), "link and image kept");
    check(created.data.tags.join() === "a,b", "tags trimmed and de-duplicated");
    check((await publicPost("one")).status === 404, "a draft is not public");

    // Validation
    check((await api("POST", "/admin/blogs", post("one"))).code === "SLUG_TAKEN", "same slug refused");
    for (const slug of ["Bad Slug", "a", "-x-y", "sitemap", "category", ""]) {
      check((await api("POST", "/admin/blogs", post("s", { slug }))).code === "INVALID_SLUG", `slug "${slug}" refused`);
    }
    for (const [field, value] of [
      ["title", "  "],
      ["category", "nope"],
      ["featuredImageUrl", "javascript:alert(1)"],
      ["featuredImageUrl", "//evil.example/x.jpg"],
      ["title", "x".repeat(301)],
      ["seo", { canonicalUrl: "not a url" }],
    ]) {
      const res = await api("PATCH", `/admin/blogs/${id}`, { [field]: value });
      check(res.status === 400 && res.code === "VALIDATION_ERROR", `bad ${field} refused`);
    }
    check((await api("PATCH", `/admin/blogs/${id}`, { status: "live" })).status === 400, "unknown status refused");
    check((await api("PATCH", `/admin/blogs/${id}`, { body: "x".repeat(600 * 1024) })).status === 400, "oversized body refused");

    // Publishing
    await api("PATCH", `/admin/blogs/${id}`, { excerpt: "", featuredImageUrl: "https://example.com/a.jpg" });
    const incomplete = await api("PATCH", `/admin/blogs/${id}`, { status: "published" });
    check(incomplete.code === "VALIDATION_FAILED" && incomplete.details.missing.join() === "excerpt,featuredImageAlt", "incomplete post cannot be published");
    const seo = { metaTitle: "Meta", metaDescription: "Desc", noindex: false };
    const live = await api("PATCH", `/admin/blogs/${id}`, { excerpt: "Yes", featuredImageAlt: "A cup", seo, status: "published" });
    check(live.data?.status === "published" && Boolean(live.data.publishedAt), "complete post publishes");
    const seen = await publicPost("one");
    check(seen.status === 200 && seen.data.seo.metaTitle === "Meta" && Boolean(seen.data.body), "published post is public");
    check(!("sourceUrl" in seen.data) && !("status" in seen.data), "public post hides admin fields");
    check((await api("PATCH", `/admin/blogs/${id}`, { slug: `${PREFIX}-moved` })).code === "SLUG_LOCKED", "live post keeps its slug");

    // Lists + sitemap
    const list = await api("GET", "/public/blogs?category=recipes&limit=50", undefined, false);
    check(list.data.items.some((p) => p.slug === `${PREFIX}-one`) && !("body" in list.data.items[0]), "public list has the post, without its body");
    check(list.data.categories.includes("recipes"), "list names the categories that have posts");
    const other = await api("GET", "/public/blogs?category=news&limit=50", undefined, false);
    check(!other.data.items.some((p) => p.slug === `${PREFIX}-one`), "category filter works");
    check((await api("GET", "/public/blogs?limit=abc&page=-4", undefined, false)).status === 200, "odd paging values are safe");
    const inSitemap = async () =>
      (await api("GET", "/public/blogs/sitemap", undefined, false)).data.some((p) => p.slug === `${PREFIX}-one`);
    check(await inSitemap(), "sitemap has the post");
    await api("PATCH", `/admin/blogs/${id}`, { seo: { ...seo, noindex: true } });
    check(!(await inSitemap()), "a noindex post leaves the sitemap");

    // Edit keeps the first publish date; archive removes it
    const edited = await api("PATCH", `/admin/blogs/${id}`, { title: "New title" });
    check(edited.data.publishedAt === live.data.publishedAt && edited.data.status === "published", "editing keeps the publish date");
    await api("PATCH", `/admin/blogs/${id}`, { status: "archived" });
    check((await publicPost("one")).status === 404, "an archived post is not public");

    // Schedule
    const later = await api("POST", "/admin/blogs", post("later"));
    check((await api("PATCH", `/admin/blogs/${later.data.id}`, { status: "scheduled" })).status === 400, "scheduling needs a time");
    const at = new Date(Date.now() + 3600_000).toISOString();
    const scheduled = await api("PATCH", `/admin/blogs/${later.data.id}`, { status: "scheduled", scheduledAt: at });
    check(scheduled.data?.status === "scheduled" && (await publicPost("later")).status === 404, "scheduled post stays hidden");
    await getBlogPostModel().update({ scheduledAt: new Date(Date.now() - 5000) }, { where: { id: later.data.id } });
    check((await publicPost("later")).status === 200, "public once its time has come");
    await publishDueBlogs();
    const due = await api("GET", `/admin/blogs/${later.data.id}`);
    check(due.data.status === "published" && Boolean(due.data.publishedAt) && !due.data.scheduledAt, "scheduler marks it published");

    // Media used by a post cannot be deleted by mistake
    await getMediaAssetModel().create({ id: MEDIA_ID, name: PREFIX, type: "image", url: `http://localhost/public/marketing-media/${PREFIX}.jpg`, approved: true, isBuiltin: false });
    await api("PATCH", `/admin/blogs/${later.data.id}`, { body: `<p>x</p><img src="http://localhost/public/marketing-media/${PREFIX}.jpg" alt="x">` });
    check((await deleteMedia(MEDIA_ID)).reason === "IN_USE", "an image used in a post cannot be deleted");

    // Delete
    check((await api("DELETE", `/admin/blogs/${later.data.id}`)).status === 204, "delete works");
    check((await publicPost("later")).status === 404 && (await api("GET", `/admin/blogs/${later.data.id}`)).status === 404, "deleted post is gone");
    check((await deleteMedia(MEDIA_ID)).deleted === true, "an unused image can be deleted");
    check((await api("PATCH", "/admin/blogs/none", { title: "x" })).status === 404, "unknown post is 404");
  } finally {
    const { Op } = require("sequelize");
    await getBlogPostModel().destroy({ where: { slug: { [Op.like]: `${PREFIX}%` } } });
    await getMediaAssetModel().destroy({ where: { id: MEDIA_ID } });
    server.close();
    await getMarketingSequelize().close();
  }
}

run()
  .catch((error) => {
    failures += 1;
    // eslint-disable-next-line no-console
    console.error("FAIL", error);
  })
  .finally(() => {
    // eslint-disable-next-line no-console
    console.log(failures ? `\n${failures} check(s) failed` : "\nAll blog checks passed");
    process.exit(failures ? 1 : 0);
  });
