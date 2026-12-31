const crypto = require("crypto");
const { Op, UniqueConstraintError } = require("sequelize");
const { getBlogPostModel } = require("../models/blogPost");
const { cleanBlogHtml, blogText, codedError } = require("../utils/blogHtml");
const { OLD_BLOG_ORIGIN, oldBlogAddress } = require("../utils/bizaiArticle");
const { getWebsitePublicUrl } = require("../utils/publicUrls");
const { revalidateWebsiteBlog } = require("./websiteRevalidate.service");

// Keep in sync with compaign-busy-beans/src/features/blogs/types/blog.types.ts
const CATEGORIES = new Set(["office-coffee", "equipment", "recipes", "business", "sustainability", "news"]);
const STATUSES = new Set(["draft", "published", "scheduled", "archived"]);
/** Words the website uses for its own /blog/... addresses. */
const RESERVED_SLUGS = new Set(["category", "page", "preview", "sitemap"]);
const WORDS_PER_MINUTE = 200;
const LIMITS = { title: 300, excerpt: 1000, author: 120 };
const SEO_LIMITS = { metaTitle: 200, metaDescription: 500, ogImageUrl: 500, canonicalUrl: 500 };

const invalid = (field, message) => codedError("VALIDATION_ERROR", message, field);

function cleanText(value, field, max) {
  const text = String(value ?? "").trim();
  if (text.length > max) throw invalid(field, `Use at most ${max} characters.`);
  return text;
}

function cleanSlug(value) {
  const slug = String(value ?? "").trim().toLowerCase();
  if (slug.length < 3 || slug.length > 200 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || RESERVED_SLUGS.has(slug)) {
    throw codedError("INVALID_SLUG", "Invalid slug format.", "slug");
  }
  return slug;
}

/** http(s) address; `allowPath` also accepts a path on the website such as /images/x.jpg. */
function cleanUrl(value, field, { allowPath = false } = {}) {
  const url = String(value ?? "").trim();
  if (!url) return null;
  if (url.length > 500) throw invalid(field, "Use at most 500 characters.");
  if (allowPath && /^\/(?![/\\])/.test(url)) return url;
  try {
    if (["http:", "https:"].includes(new URL(url).protocol)) return url;
  } catch {
    /* handled below */
  }
  throw invalid(field, "Enter a full web address (https://...).");
}

function cleanDate(value, field) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw invalid(field, "Enter a valid date and time.");
  return date;
}

function cleanTags(value) {
  if (!Array.isArray(value)) return [];
  const tags = value.map((tag) => String(tag ?? "").trim().slice(0, 40)).filter(Boolean);
  return [...new Set(tags)].slice(0, 20);
}

function cleanSeo(value) {
  const input = value && typeof value === "object" ? value : {};
  return {
    metaTitle: cleanText(input.metaTitle, "seo.metaTitle", SEO_LIMITS.metaTitle),
    metaDescription: cleanText(input.metaDescription, "seo.metaDescription", SEO_LIMITS.metaDescription),
    ogImageUrl: cleanUrl(input.ogImageUrl, "seo.ogImageUrl", { allowPath: true }) || "",
    canonicalUrl: cleanUrl(input.canonicalUrl, "seo.canonicalUrl") || "",
    noindex: input.noindex === true,
  };
}

/** Copies the known fields present in `payload` onto `post`, validated and cleaned. */
function applyFields(post, payload) {
  if (payload.title !== undefined) {
    post.title = cleanText(payload.title, "title", LIMITS.title);
    if (!post.title) throw invalid("title", "Title is required.");
  }
  if (payload.slug !== undefined) {
    const slug = cleanSlug(payload.slug);
    // Google and shared links already point at the live address.
    if (post.slug !== slug && isLive(post)) {
      throw codedError("SLUG_LOCKED", "A published post keeps its web address. Move it to draft first to change it.", "slug");
    }
    post.slug = slug;
  }
  if (payload.excerpt !== undefined) post.excerpt = cleanText(payload.excerpt, "excerpt", LIMITS.excerpt);
  if (payload.body !== undefined) {
    post.body = cleanBlogHtml(payload.body);
    post.readTimeMinutes = Math.max(1, Math.ceil(blogText(post.body).split(" ").length / WORDS_PER_MINUTE));
  }
  if (payload.author !== undefined) post.author = cleanText(payload.author, "author", LIMITS.author);
  if (payload.category !== undefined) {
    if (!CATEGORIES.has(payload.category)) throw invalid("category", "Unknown category.");
    post.category = payload.category;
  }
  if (payload.tags !== undefined) post.tags = cleanTags(payload.tags);
  if (payload.featuredImageUrl !== undefined) {
    post.featuredImageUrl = cleanUrl(payload.featuredImageUrl, "featuredImageUrl", { allowPath: true });
  }
  if (payload.featuredImageAlt !== undefined) {
    post.featuredImageAlt = cleanText(payload.featuredImageAlt, "featuredImageAlt", 300) || null;
  }
  if (payload.blogPageId !== undefined) post.blogPageId = cleanText(payload.blogPageId, "blogPageId", 64) || null;
  if (payload.seo !== undefined) post.seo = cleanSeo(payload.seo);
  if (payload.sourceUrl !== undefined) post.sourceUrl = cleanUrl(payload.sourceUrl, "sourceUrl");
}

function isLive(post) {
  if (post.status === "published") return true;
  return post.status === "scheduled" && Boolean(post.scheduledAt) && new Date(post.scheduledAt) <= new Date();
}

/** What a reader and Google need before a post can go live. */
function assertPublishable(post) {
  const missing = [];
  if (!post.excerpt) missing.push("excerpt");
  if (!blogText(post.body)) missing.push("body");
  if (!post.author) missing.push("author");
  if (post.featuredImageUrl && !post.featuredImageAlt) missing.push("featuredImageAlt");
  if (missing.length) {
    const error = codedError("VALIDATION_FAILED", `Fill these in before publishing: ${missing.join(", ")}.`);
    error.details = { missing };
    throw error;
  }
}

function applyStatus(post, payload) {
  const status = payload.status ?? post.status;
  if (!STATUSES.has(status)) throw invalid("status", "Unknown status.");
  const now = new Date();

  if (status === "published" || status === "scheduled") assertPublishable(post);
  if (status === "scheduled") {
    const at = payload.scheduledAt !== undefined ? cleanDate(payload.scheduledAt, "scheduledAt") : post.scheduledAt;
    if (!at) throw invalid("scheduledAt", "Choose when to publish.");
    // A time that has passed publishes now.
    if (new Date(at) > now) {
      post.status = "scheduled";
      post.scheduledAt = at;
      return;
    }
  }
  post.status = status === "scheduled" ? "published" : status;
  post.scheduledAt = null;
  // The first publish date stays when a post is edited or republished.
  if (post.status === "published" && !post.publishedAt) post.publishedAt = now;
}

async function savePost(post) {
  try {
    await post.save();
  } catch (error) {
    if (error instanceof UniqueConstraintError) {
      throw codedError("SLUG_TAKEN", "Another post already uses this slug.", "slug");
    }
    throw error;
  }
}

function blogUrl(slug) {
  const base = getWebsitePublicUrl();
  return base ? `${base}/blog/${slug}` : null;
}

function toListItem(row) {
  return {
    id: row.id,
    title: row.title,
    slug: row.slug,
    excerpt: row.excerpt,
    author: row.author,
    category: row.category,
    status: row.status,
    featuredImageUrl: row.featuredImageUrl || undefined,
    featuredImageAlt: row.featuredImageAlt || undefined,
    blogPageId: row.blogPageId || "",
    readTimeMinutes: row.readTimeMinutes,
    sourceUrl: row.sourceUrl || undefined,
    publishedAt: row.publishedAt || undefined,
    scheduledAt: row.scheduledAt || undefined,
    updatedAt: row.get("updated_at"),
  };
}

function toPost(row) {
  return {
    ...toListItem(row),
    body: row.body,
    tags: row.tags,
    seo: cleanSeo(row.seo),
    publicUrl: blogUrl(row.slug) || undefined,
    createdAt: row.get("created_at"),
  };
}

async function listBlogs() {
  const rows = await getBlogPostModel().findAll({
    attributes: { exclude: ["body"] },
    order: [["updated_at", "DESC"]],
  });
  return rows.map(toListItem);
}

async function getBlogById(id) {
  const row = await getBlogPostModel().findByPk(id);
  return row ? toPost(row) : null;
}

async function createBlog(payload, actor) {
  const post = getBlogPostModel().build({
    id: `blog-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    status: "draft",
    // An imported article keeps the date it first appeared.
    publishedAt: cleanDate(payload.firstPublishedAt, "firstPublishedAt"),
    createdBy: actor?.sub || null,
    updatedBy: actor?.sub || null,
  });
  applyFields(post, {
    ...payload,
    title: payload.title ?? "",
    slug: payload.slug ?? "",
    body: payload.body ?? "",
    category: payload.category ?? "office-coffee",
    seo: payload.seo ?? {},
  });
  applyStatus(post, payload);
  await savePost(post);
  if (isLive(post)) revalidateWebsiteBlog(post.slug);
  return getBlogById(post.id);
}

async function updateBlog(id, payload, actor) {
  const post = await getBlogPostModel().findByPk(id);
  if (!post) return null;
  const wasLive = isLive(post);
  applyFields(post, payload);
  applyStatus(post, payload);
  post.updatedBy = actor?.sub || post.updatedBy;
  await savePost(post);
  if (wasLive || isLive(post)) revalidateWebsiteBlog(post.slug);
  return getBlogById(id);
}

async function deleteBlog(id) {
  const post = await getBlogPostModel().findByPk(id);
  if (!post) return false;
  const live = isLive(post);
  await post.destroy();
  if (live) revalidateWebsiteBlog(post.slug);
  return true;
}

/** Published posts, plus scheduled ones whose time has come (the scheduler may be a minute late). */
function liveWhere() {
  return {
    [Op.or]: [{ status: "published" }, { status: "scheduled", scheduledAt: { [Op.lte]: new Date() } }],
  };
}

function toPublicItem(row) {
  const { id, status, blogPageId, scheduledAt, sourceUrl, ...item } = toListItem(row);
  return { ...item, publishedAt: row.publishedAt || row.scheduledAt };
}

async function listPublicBlogs({ page, limit, category } = {}) {
  const size = Math.min(50, Math.max(1, Math.trunc(Number(limit)) || 12));
  const current = Math.min(10000, Math.max(1, Math.trunc(Number(page)) || 1));
  const where = liveWhere();
  if (category) where.category = String(category);
  const live = await getBlogPostModel().findAll({
    where: liveWhere(),
    attributes: ["category"],
    group: ["category"],
    raw: true,
  });
  const { rows, count } = await getBlogPostModel().findAndCountAll({
    where,
    attributes: { exclude: ["body"] },
    order: [["published_at", "DESC"], ["id", "DESC"]],
    limit: size,
    offset: (current - 1) * size,
  });
  return {
    items: rows.map(toPublicItem),
    page: current,
    totalPages: Math.max(1, Math.ceil(count / size)),
    totalItems: count,
    /** Categories with at least one live post, in the usual order. */
    categories: [...CATEGORIES].filter((key) => live.some((row) => row.category === key)),
  };
}

/**
 * Imported articles link to each other by their old address. A reader gets our own page when that
 * article is live here, and plain text when it is not.
 */
async function linkImportedPosts(html) {
  if (!html.includes(OLD_BLOG_ORIGIN)) return html;
  const LINK = /<a href="([^"]*)"[^>]*>(.*?)<\/a>/gs;
  const addresses = [...html.matchAll(LINK)].map(([, href]) => oldBlogAddress(href)).filter(Boolean);
  const rows = await getBlogPostModel().findAll({
    where: { ...liveWhere(), sourceUrl: [...new Set(addresses)] },
    attributes: ["slug", "sourceUrl"],
  });
  const slugs = new Map(rows.map((row) => [row.sourceUrl, row.slug]));
  return html.replace(LINK, (link, href, text) => {
    const address = oldBlogAddress(href);
    if (!address) return link;
    return slugs.has(address) ? `<a href="/blog/${slugs.get(address)}">${text}</a>` : text;
  });
}

async function getPublicBlogBySlug(slug) {
  const row = await getBlogPostModel().findOne({
    where: { ...liveWhere(), slug: String(slug || "").trim().toLowerCase() },
  });
  if (!row) return null;
  const body = await linkImportedPosts(row.body);
  return { ...toPublicItem(row), body, tags: row.tags, seo: cleanSeo(row.seo), blogPageId: row.blogPageId || "" };
}

/** Live, indexable posts for the website sitemap. */
async function listSitemapBlogs() {
  const rows = await getBlogPostModel().findAll({
    where: liveWhere(),
    attributes: ["slug", "seo", "updated_at"],
    order: [["updated_at", "DESC"]],
  });
  return rows
    .filter((row) => row.seo?.noindex !== true)
    .map((row) => ({ slug: row.slug, lastModified: row.get("updated_at") }));
}

/** Scheduler: turns due scheduled posts into published ones. */
async function publishDueBlogs() {
  const rows = await getBlogPostModel().findAll({
    where: { status: "scheduled", scheduledAt: { [Op.lte]: new Date() } },
  });
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    await row.update({
      status: "published",
      publishedAt: row.publishedAt || row.scheduledAt,
      scheduledAt: null,
      updatedBy: "scheduler",
    });
    revalidateWebsiteBlog(row.slug);
  }
  return rows.length;
}

module.exports = {
  cleanSlug,
  listBlogs,
  getBlogById,
  createBlog,
  updateBlog,
  deleteBlog,
  listPublicBlogs,
  getPublicBlogBySlug,
  listSitemapBlogs,
  publishDueBlogs,
};
