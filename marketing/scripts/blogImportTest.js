/**
 * Import of old BizAI articles. Local DB only; the page and its images are made up here, so no
 * internet is needed.
 *   npm run marketing:blog-import-test
 */
require("dotenv").config();
const fs = require("fs/promises");
const path = require("path");
const { Op } = require("sequelize");
const { getMarketingDbConfig } = require("../db/dbConfig");
const { getMarketingSequelize } = require("../db/sequelize.marketing");
const { getBlogPostModel } = require("../models/blogPost");
const { getMediaAssetModel } = require("../models/mediaAsset");
const fetcher = require("../services/importFromUrl.service");

const SLUG = `zz-import-test-${Date.now()}`;
const OLD = "https://blog.busybeancoffee.com";
const ADDRESS = `${OLD}/${SLUG}`;
let failures = 0;

function check(condition, label) {
  if (!condition) failures += 1;
  // eslint-disable-next-line no-console
  console.log(`${condition ? "ok  " : "FAIL"} ${label}`);
}

const PAGE = `<html><head><title>Meta title | Busy Bean Coffee</title><meta name="description" content="Meta description">
<script type="application/ld+json">{"@graph":[{"@type":"Organization"},{"@type":"BlogPosting","headline":"H","description":"Summary","datePublished":"2026-03-04T10:00:00.000Z","image":{"url":"https://img.example/f.png","caption":"A machine"},"keywords":"office coffee, a very long search phrase that nobody would use as a tag, beans"}]}</script></head>
<body><h1>Fixing a <span>machine</span></h1><article><div class="article-prose-inner">
<div class="mobile-toc-box"><a href="#a">Contents</a></div>
<div style="x">This article is part of the complete guide to <a href="/guide">Guide</a>.</div>
<h2 id="a">Why &amp; how</h2><p>Text <strong>bold</strong> <a href="/${SLUG}-b">other article</a>, <a href="/${SLUG}-none">missing one</a>.</p>
<div class="arch-callout"><div class="arch-callout-label">Key Takeaway</div><p style="x">Clean it.</p></div>
<div class="arch-table-wrap"><table><thead><tr><th style="x">A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div>
<p><span class="arch-inline-img"><img src="https://img.example/in.jpg" alt="Inside"></span></p>
<p><img src="https://img.example/broken.jpg" alt="Broken"></p>
<h2>Questions</h2><details class="cd-faq"><summary><span>How often?</span><span class="cd-faq-plus">+</span></summary><div style="x"><p>Weekly.</p></div></details>
<p>Visit <a href="https://www.busybeancoffee.com/products?utm_source=from-bizai">busybeancoffee.com ↗</a> or <a href="https://www.nsf.org/a?b=1&amp;utm_source=from-bizai">NSF</a></p><hr>
<div class="arch-conversion-banner is-compact"><h2>Buy now</h2></div><div>Share this guide</div><form><input></form>
</div></article></body></html>`;

async function run() {
  const { host } = getMarketingDbConfig();
  if (!["127.0.0.1", "localhost"].includes(host)) throw new Error("This test only runs on a local database.");

  let pageFetches = 0;
  let imageFetches = 0;
  fetcher.importFromUrl = async (url) => {
    pageFetches += 1;
    const html = url.endsWith("-empty") ? "<html><h1>Glossary</h1></html>" : fetcher.absolutizeHtml(PAGE, url);
    return { html, finalUrl: url.endsWith("-moved") ? ADDRESS : url };
  };
  fetcher.fetchImage = async (url) => {
    imageFetches += 1;
    if (url.includes("broken")) throw new Error("HTTP 404");
    const pixel = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    return { buffer: Buffer.from(pixel, "base64"), mimeType: "image/gif" };
  };
  // Loaded after the network calls are replaced.
  const { importBlogArticle } = require("../services/blogImport.service");
  const blogs = require("../services/blogs.service");
  const code = async (url) => importBlogArticle(url).then(() => "OK", (error) => error.code);

  try {
    for (const url of ["", "https://example.com/x", `${OLD}/`, "http://localhost:8013/x", `${OLD}.evil.example/x`]) {
      check((await code(url)) === "VALIDATION_ERROR", `address "${url}" refused`);
    }
    check(pageFetches === 0, "a refused address is never opened");

    const result = await importBlogArticle(`${ADDRESS}/?utm_source=x`, { sub: "tester" });
    const post = await blogs.getBlogById(result.id);
    const { body } = post;
    check(post.status === "draft" && post.slug === SLUG && post.sourceUrl === ADDRESS, "import makes a draft with the old address");
    check(post.title === "Fixing a machine" && post.excerpt === "Summary" && post.author === "Busy Bean Coffee", "title, summary and author");
    check(post.seo.metaTitle === "Meta title" && post.seo.metaDescription === "Meta description", "search title and description");
    check(post.tags.join() === "office coffee,beans", "short keywords become tags");
    check(new Date(post.publishedAt).toISOString() === "2026-03-04T10:00:00.000Z", "first publish date kept");
    check(!/Contents|complete guide|Buy now|Share this|<hr|\+|↗|utm_|class=|style=/.test(body), "page furniture and tracking removed");
    check(body.includes("<h2>Why &amp; how</h2>") && body.includes("<table><thead><tr><th>A</th>"), "headings and table kept");
    check(body.includes("<blockquote><p><strong>Key Takeaway:</strong> Clean it.</p></blockquote>"), "callout becomes a quote");
    check(body.includes("<h3>How often?</h3><p>Weekly.</p>"), "question and answer kept");
    check(body.includes('<a href="/products">busybeancoffee.com</a>'), "website link becomes a path");
    check(body.includes('<a href="https://www.nsf.org/a?b=1">NSF</a>'), "other links lose the tracking");
    check(!body.includes("img.example") && (body.match(/<img /g) || []).length === 1 && result.missingImages === 1, "images are ours; a broken one is reported");
    check(/marketing-media/.test(post.featuredImageUrl) && post.featuredImageAlt === "A machine", "featured image copied");

    check((await code(ADDRESS)) === "ALREADY_IMPORTED" && (await code(`${ADDRESS}-moved`)) === "ALREADY_IMPORTED", "the same article is not imported twice");
    check((await code(`${ADDRESS}-empty`)) === "NOT_AN_ARTICLE", "a page without an article is refused");
    const taken = await blogs.createBlog({ title: "x", slug: `${SLUG}-taken` });
    const before = imageFetches;
    check((await code(`${ADDRESS}-taken`)) === "SLUG_TAKEN" && imageFetches === before, "a used slug is refused before copying images");
    await blogs.deleteBlog(taken.id);

    // Links between articles
    await blogs.updateBlog(post.id, { status: "published" });
    const live = async () => (await blogs.getPublicBlogBySlug(SLUG)).body;
    check(!(await live()).includes(OLD) && (await live()).includes("other article, missing one."), "links to articles we do not have become text");
    const other = await importBlogArticle(`${ADDRESS}-b`);
    check(!(await live()).includes(`/blog/${SLUG}-b`), "a draft is not linked");
    await blogs.updateBlog(other.id, { status: "published" });
    check((await live()).includes(`<a href="/blog/${SLUG}-b">other article</a>`), "a live article is linked at its new address");
    check(new Date((await blogs.getBlogById(other.id)).publishedAt).getFullYear() === 2026, "publishing keeps the first date");
  } finally {
    await getBlogPostModel().destroy({ where: { slug: { [Op.like]: `${SLUG}%` } } });
    const media = await getMediaAssetModel().findAll({ where: { name: { [Op.like]: `${SLUG}%` } } });
    for (const row of media) {
      await fs.rm(path.join(__dirname, "../../public/marketing-media", path.basename(row.url)), { force: true });
      await row.destroy();
    }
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
    console.log(failures ? `\n${failures} check(s) failed` : "\nAll blog import checks passed");
    process.exit(failures ? 1 : 0);
  });
