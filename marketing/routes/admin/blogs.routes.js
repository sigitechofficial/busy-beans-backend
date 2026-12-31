const express = require("express");
const { marketingProtect } = require("../../middlewares/marketingAuth");
const blogsController = require("../../controllers/blogs.controller");

const router = express.Router();

router.use(marketingProtect);

router.get("/", blogsController.list);
router.post("/", blogsController.create);
router.post("/import", blogsController.importArticle);
router.get("/:id", blogsController.getById);
router.patch("/:id", blogsController.update);
router.delete("/:id", blogsController.remove);

module.exports = router;
