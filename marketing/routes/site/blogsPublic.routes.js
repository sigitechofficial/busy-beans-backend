const express = require("express");
const blogsController = require("../../controllers/blogs.controller");

const router = express.Router();

router.get("/", blogsController.publicList);
// "sitemap" is a reserved slug, so no post can sit behind it.
router.get("/sitemap", blogsController.publicSitemap);
router.get("/:slug", blogsController.publicBySlug);

module.exports = router;
