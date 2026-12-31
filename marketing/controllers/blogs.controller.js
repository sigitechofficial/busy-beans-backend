const catchAsync = require("../../utils/catchAsync");
const blogsService = require("../services/blogs.service");
const { importBlogArticle } = require("../services/blogImport.service");
const { sendData, sendError } = require("../utils/httpResponses");

const STATUS_BY_CODE = {
  VALIDATION_ERROR: 400,
  VALIDATION_FAILED: 400,
  INVALID_SLUG: 400,
  SLUG_TAKEN: 409,
  SLUG_LOCKED: 409,
  ALREADY_IMPORTED: 409,
  NOT_AN_ARTICLE: 400,
  IMPORT_URL_FAILED: 400,
  IMPORT_URL_BLOCKED: 400,
  IMPORT_URL_TIMEOUT: 400,
  IMPORT_URL_TOO_LARGE: 400,
};

const notFound = (res) => sendError(res, 404, "Blog post not found.", "NOT_FOUND");

/** Known problems get their own message; anything else goes to the global error handler. */
function handle(action) {
  return catchAsync(async (req, res) => {
    try {
      return await action(req, res);
    } catch (error) {
      const status = STATUS_BY_CODE[error.code];
      if (!status) throw error;
      return sendError(res, status, error.message, error.code, error.details || (error.field ? { field: error.field } : undefined));
    }
  });
}

exports.list = handle(async (_req, res) => sendData(res, 200, await blogsService.listBlogs()));

exports.getById = handle(async (req, res) => {
  const post = await blogsService.getBlogById(req.params.id);
  return post ? sendData(res, 200, post) : notFound(res);
});

exports.create = handle(async (req, res) =>
  sendData(res, 201, await blogsService.createBlog(req.body || {}, req.marketingUser)),
);

/** POST /admin/blogs/import { url }: copies one article of the old blog into a draft. */
exports.importArticle = handle(async (req, res) =>
  sendData(res, 201, await importBlogArticle(req.body?.url, req.marketingUser)),
);

exports.update = handle(async (req, res) => {
  const post = await blogsService.updateBlog(req.params.id, req.body || {}, req.marketingUser);
  return post ? sendData(res, 200, post) : notFound(res);
});

exports.remove = handle(async (req, res) =>
  (await blogsService.deleteBlog(req.params.id)) ? res.status(204).send() : notFound(res),
);

// ── Public (customer website) ──

exports.publicList = handle(async (req, res) => {
  const data = await blogsService.listPublicBlogs(req.query);
  res.set("Cache-Control", "public, max-age=60");
  return sendData(res, 200, data);
});

exports.publicSitemap = handle(async (_req, res) => {
  const data = await blogsService.listSitemapBlogs();
  res.set("Cache-Control", "public, max-age=300");
  return sendData(res, 200, data);
});

exports.publicBySlug = handle(async (req, res) => {
  const post = await blogsService.getPublicBlogBySlug(req.params.slug);
  if (!post) return notFound(res);
  res.set("Cache-Control", "public, max-age=60");
  return sendData(res, 200, post);
});
