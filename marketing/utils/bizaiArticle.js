/**
 * Reads an article page of the old blog (blog.busybeancoffee.com, made by BizAI) and keeps only the
 * article: its table of contents, sales banners, sign-up form and share buttons are left out.
 */
const { parseDocument, DomUtils } = require("htmlparser2");
const { codedError } = require("./blogHtml");

const OLD_BLOG_ORIGIN = "https://blog.busybeancoffee.com";
const WEBSITE_HOSTS = new Set(["www.busybeancoffee.com", "busybeancoffee.com"]);
const BLOCKS = new Set(["p", "h2", "h3", "h4", "ul", "ol", "table", "blockquote", "div", "details", "hr", "figure", "section"]);
const DROPPED_TAGS = new Set(["script", "style", "form", "button", "input", "svg", "aside", "nav", "iframe"]);
const DROPPED_CLASSES = ["mobile-toc-box", "arch-lead-card", "cd-faq-plus"];
const SERIES_NOTE = /^(This article is part of the complete guide to|See also in this series)/;

const escapeHtml = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const textOf = (node) => DomUtils.textContent(node).replace(/\s+/g, " ").trim();
const hasClass = (node, name) => ` ${node.attribs?.class || ""} `.includes(` ${name} `);
const findByClass = (nodes, name) => DomUtils.findOne((node) => hasClass(node, name), nodes, true);

/** The article address an old-blog link points to, without query and trailing slash; null for other links. */
function oldBlogAddress(href) {
  let url;
  try {
    url = new URL(String(href || "").trim());
  } catch {
    return null;
  }
  if (url.hostname !== new URL(OLD_BLOG_ORIGIN).hostname) return null;
  return OLD_BLOG_ORIGIN + url.pathname.replace(/\/+$/, "");
}

/** Removes BizAI's tracking; links to our own website become paths. */
function cleanHref(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  const tracking = [...url.searchParams.keys()].filter((key) => key.startsWith("utm_"));
  tracking.forEach((key) => url.searchParams.delete(key));
  if (WEBSITE_HOSTS.has(url.hostname)) return url.pathname + url.search + url.hash;
  return tracking.length ? url.href : href;
}

function renderAll(nodes, images) {
  return nodes.map((node) => render(node, images)).join("");
}

function render(node, images) {
  if (node.type === "text") return escapeHtml(node.data);
  if (node.type !== "tag" || DROPPED_TAGS.has(node.name) || DROPPED_CLASSES.some((name) => hasClass(node, name))) return "";
  const inner = () => renderAll(node.children, images);

  if (hasClass(node, "arch-callout")) {
    const label = findByClass(node.children, "arch-callout-label");
    const text = node.children.filter((child) => child !== label).map((child) => (child.name === "p" ? renderAll(child.children, images) : render(child, images)));
    return `<blockquote><p>${label ? `<strong>${escapeHtml(textOf(label))}:</strong> ` : ""}${text.join(" ").trim()}</p></blockquote>`;
  }
  switch (node.name) {
    case "details": {
      const summary = node.children.find((child) => child.name === "summary");
      const question = summary ? renderAll(summary.children, images) : "";
      return `<h3>${question}</h3>${renderAll(node.children.filter((child) => child !== summary), images)}`;
    }
    case "a": {
      const href = node.attribs.href || "";
      const text = inner().replace(/\s*↗/g, "");
      return !href || href.startsWith("#") ? text : `<a href="${escapeHtml(cleanHref(href))}">${text}</a>`;
    }
    case "img": {
      const { src, alt } = node.attribs;
      if (!src) return "";
      images.push(src);
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt || "")}">`;
    }
    case "p": {
      const html = inner().trim();
      // An image on its own needs no paragraph around it.
      return /^<img [^>]*>$/.test(html) ? html : `<p>${html}</p>`;
    }
    case "div":
    case "section": {
      if (SERIES_NOTE.test(textOf(node))) return "";
      const html = inner();
      const holdsBlocks = DomUtils.existsOne((child) => BLOCKS.has(child.name), node.children);
      return holdsBlocks || !html.trim() ? html : `<p>${html.trim()}</p>`;
    }
    case "span":
      return inner();
    case "br":
    case "hr":
      return `<${node.name}>`;
    default:
      return `<${node.name}>${inner()}</${node.name}>`;
  }
}

/** The BlogPosting facts the page gives to Google. */
function readFacts(nodes) {
  const scripts = DomUtils.findAll((node) => node.name === "script" && node.attribs.type === "application/ld+json", nodes);
  for (const script of scripts) {
    try {
      const json = JSON.parse(DomUtils.textContent(script));
      const facts = (json["@graph"] || [json]).find((item) => item["@type"] === "BlogPosting");
      if (facts) return facts;
    } catch {
      /* try the next one */
    }
  }
  return {};
}

function guessCategory(slug) {
  if (/recipe|how-to-(brew|make)|latte-art|brew-ratio/.test(slug)) return "recipes";
  if (/sustainab|compost|eco-friendly|fair-trade|recycl/.test(slug)) return "sustainability";
  if (/repair|maintenance|machine|equipment|espresso|grinder|brewer|lease|install|dispenser|descal/.test(slug)) return "equipment";
  if (/hotel|restaurant|cafe|hospitality|foodservice|franchise|revenue/.test(slug)) return "business";
  return "office-coffee";
}

/**
 * @param {string} html page with absolute addresses
 * @param {string} address the article's old address
 * @returns fields for a draft, plus the addresses of the images in `body`
 */
function readBizaiArticle(html, address) {
  const nodes = parseDocument(html).children;
  const column = findByClass(nodes, "article-prose-inner");
  if (!column) throw codedError("NOT_AN_ARTICLE", "No article was found at this address.", "url");

  // Everything from the sales banner on is not part of the article.
  const end = column.children.findIndex((node) => hasClass(node, "arch-conversion-banner"));
  const images = [];
  const body = renderAll(end < 0 ? column.children : column.children.slice(0, end), images).replace(/(\s*<hr>)+\s*$/, "").trim();

  const facts = readFacts(nodes);
  const heading = DomUtils.findOne((node) => node.name === "h1", nodes, true);
  const pageTitle = DomUtils.findOne((node) => node.name === "title", nodes, true);
  const description = DomUtils.findOne((node) => node.name === "meta" && node.attribs.name === "description", nodes, true);
  const title = (heading && textOf(heading)) || String(facts.headline || "").trim();
  if (!title || !body) throw codedError("NOT_AN_ARTICLE", "No article was found at this address.", "url");
  const slug = new URL(address).pathname.split("/").pop().toLowerCase();
  const summary = String(facts.description || description?.attribs.content || "").trim();

  return {
    images,
    imageUrl: facts.image?.url || "",
    fields: {
      title,
      slug,
      body,
      excerpt: summary,
      author: "Busy Bean Coffee",
      category: guessCategory(slug),
      // Longer ones are search phrases, not tags.
      tags: String(facts.keywords || "").split(",").filter((tag) => tag.trim().length <= 40),
      featuredImageAlt: String(facts.image?.caption || title).trim().slice(0, 300),
      seo: {
        metaTitle: pageTitle ? textOf(pageTitle).replace(/\s*\|\s*Busy Bean Coffee$/, "").slice(0, 200) : "",
        metaDescription: String(description?.attribs.content || summary).trim().slice(0, 500),
      },
      sourceUrl: address,
      firstPublishedAt: facts.datePublished || null,
    },
  };
}

module.exports = { OLD_BLOG_ORIGIN, oldBlogAddress, readBizaiArticle };
