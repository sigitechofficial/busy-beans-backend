/**
 * Copies one article of the old BizAI blog into a draft, with its pictures in our media library
 * (they are stored in BizAI's account, so they would disappear with it). Nothing is published here:
 * a person reads the draft first.
 */
const path = require("path");
const { getBlogPostModel } = require("../models/blogPost");
const { codedError } = require("../utils/blogHtml");
const { OLD_BLOG_ORIGIN, oldBlogAddress, readBizaiArticle } = require("../utils/bizaiArticle");
const { cleanSlug, createBlog } = require("./blogs.service");
const { importFromUrl, fetchImage } = require("./importFromUrl.service");
const { createMediaAsset } = require("./media.service");

const MAX_IMAGE_WIDTH = 1600;

async function assertNew(address) {
  const existing = await getBlogPostModel().findOne({ where: { sourceUrl: address }, attributes: ["id"] });
  if (!existing) return;
  const error = codedError("ALREADY_IMPORTED", "This article was imported before.");
  error.details = { id: existing.id };
  throw error;
}

/** Smaller WebP for faster pages; the original when it cannot be converted. */
async function shrink({ buffer, mimeType }) {
  if (mimeType === "image/gif") return { buffer, mimeType };
  try {
    // eslint-disable-next-line global-require
    const small = await require("sharp")(buffer)
      .rotate()
      .resize({ width: MAX_IMAGE_WIDTH, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    return small.length < buffer.length ? { buffer: small, mimeType: "image/webp" } : { buffer, mimeType };
  } catch {
    return { buffer, mimeType };
  }
}

async function copyImage(url, altText, slug) {
  const { buffer, mimeType } = await shrink(await fetchImage(url));
  // The media library returns the existing file for a name it knows, so a second import adds no copy.
  const name = `${slug} ${path.basename(new URL(url).pathname)}`;
  const asset = await createMediaAsset({ buffer, mimetype: mimeType, size: buffer.length }, { name, altText });
  return asset.url;
}

async function importBlogArticle(rawUrl, actor) {
  const asked = oldBlogAddress(rawUrl);
  if (!asked || asked === OLD_BLOG_ORIGIN) {
    throw codedError("VALIDATION_ERROR", `Enter an article address that starts with ${OLD_BLOG_ORIGIN}/`, "url");
  }
  await assertNew(asked);
  const page = await importFromUrl(asked);
  // An old address may forward to the article that replaced it.
  const address = oldBlogAddress(page.finalUrl);
  if (!address || address === OLD_BLOG_ORIGIN) throw codedError("NOT_AN_ARTICLE", "This address no longer opens an article.", "url");
  if (address !== asked) await assertNew(address);

  const { fields, images, imageUrl } = readBizaiArticle(page.html, address);
  // Checked before the pictures are copied.
  cleanSlug(fields.slug);
  if (await getBlogPostModel().findOne({ where: { slug: fields.slug }, attributes: ["id"] })) {
    throw codedError("SLUG_TAKEN", "Another post already uses this article's web address.", "slug");
  }

  let missingImages = 0;
  const copies = new Map();
  for (const url of new Set([imageUrl, ...images].filter(Boolean))) {
    try {
      // One at a time: media ids are made from the clock.
      // eslint-disable-next-line no-await-in-loop
      copies.set(url, await copyImage(url, url === imageUrl ? fields.featuredImageAlt : "", fields.slug));
    } catch (error) {
      missingImages += 1;
      // eslint-disable-next-line no-console
      console.warn(`[marketing:blog-import] image skipped: ${url} (${error.message})`);
    }
  }
  const body = fields.body.replace(/<img src="([^"]*)"/g, (_tag, src) => {
    const copy = copies.get(src.replace(/&amp;/g, "&"));
    return `<img src="${copy || ""}"`;
  });

  const post = await createBlog(
    { ...fields, body, featuredImageUrl: copies.get(imageUrl) || "", status: "draft" },
    actor,
  );
  return { id: post.id, title: post.title, slug: post.slug, sourceUrl: address, missingImages };
}

module.exports = { importBlogArticle };
