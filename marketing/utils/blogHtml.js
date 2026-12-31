/**
 * Cleans blog HTML before it is stored: article tags only, no scripts, styles, classes, event
 * handlers or embeds. The website prints the stored body as is, so nothing may skip this.
 */
const MAX_BODY_BYTES = 500 * 1024;

const OPTIONS = {
  allowedTags: [
    "p", "h2", "h3", "h4", "ul", "ol", "li", "a", "strong", "em", "u", "s", "code", "pre",
    "blockquote", "br", "hr", "img", "figure", "figcaption",
    "table", "thead", "tbody", "tr", "th", "td",
  ],
  allowedAttributes: {
    a: ["href", "target", "rel"],
    img: ["src", "alt", "width", "height", "loading"],
    ol: ["start"],
    th: ["colspan", "rowspan", "scope"],
    td: ["colspan", "rowspan"],
  },
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowedSchemesByTag: { img: ["http", "https"] },
  allowProtocolRelative: false,
  transformTags: {
    // The page title is the only h1.
    h1: "h2",
    b: "strong",
    i: "em",
    a: (tagName, { href, target }) => ({
      tagName,
      attribs: {
        ...(href ? { href } : {}),
        ...(target === "_blank" ? { target, rel: "noopener noreferrer" } : {}),
      },
    }),
    img: (tagName, attribs) => ({ tagName, attribs: { ...attribs, alt: attribs.alt || "", loading: "lazy" } }),
  },
  // An image without an address is dropped.
  exclusiveFilter: (frame) => frame.tag === "img" && !frame.attribs.src,
};

function codedError(code, message, field) {
  const error = new Error(message);
  error.code = code;
  if (field) error.field = field;
  return error;
}

/** sanitize-html is loaded on use: if this Node cannot load it, saving fails instead of storing raw HTML. */
function cleanBlogHtml(input) {
  const html = String(input || "");
  if (Buffer.byteLength(html) > MAX_BODY_BYTES) {
    throw codedError("VALIDATION_ERROR", "The post is too long. Upload images instead of pasting them.", "body");
  }
  // eslint-disable-next-line global-require
  return require("sanitize-html")(html, OPTIONS).trim();
}

/** Readable text of cleaned HTML (word count, "is it empty" check). */
function blogText(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

module.exports = { cleanBlogHtml, blogText, codedError };
