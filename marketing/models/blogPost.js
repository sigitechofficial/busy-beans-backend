const { DataTypes } = require("sequelize");
const { getMarketingSequelize } = require("../db/sequelize.marketing");
const { jsonGetter, jsonSetter } = require("../utils/jsonField");

let BlogPostModel = null;

function getBlogPostModel() {
  if (BlogPostModel) return BlogPostModel;

  BlogPostModel = getMarketingSequelize().define(
    "blog_posts",
    {
      id: { type: DataTypes.STRING(64), allowNull: false, primaryKey: true },
      title: { type: DataTypes.STRING(300), allowNull: false },
      slug: { type: DataTypes.STRING(200), allowNull: false, unique: true },
      excerpt: { type: DataTypes.STRING(1000), allowNull: false, defaultValue: "" },
      /** Always cleaned by utils/blogHtml.js before it is stored. */
      body: { type: DataTypes.TEXT("medium"), allowNull: false },
      author: { type: DataTypes.STRING(120), allowNull: false, defaultValue: "" },
      category: { type: DataTypes.STRING(40), allowNull: false },
      tags: {
        type: DataTypes.JSON,
        allowNull: false,
        defaultValue: [],
        get: jsonGetter("tags", []),
        set: jsonSetter("tags"),
      },
      status: {
        type: DataTypes.ENUM("draft", "published", "scheduled", "archived"),
        allowNull: false,
        defaultValue: "draft",
      },
      featuredImageUrl: { type: DataTypes.STRING(500), field: "featured_image_url", allowNull: true },
      featuredImageAlt: { type: DataTypes.STRING(300), field: "featured_image_alt", allowNull: true },
      blogPageId: { type: DataTypes.STRING(64), field: "blog_page_id", allowNull: true },
      readTimeMinutes: {
        type: DataTypes.INTEGER,
        field: "read_time_minutes",
        allowNull: false,
        defaultValue: 1,
      },
      seo: {
        type: DataTypes.JSON,
        allowNull: false,
        defaultValue: {},
        get: jsonGetter("seo", {}),
        set: jsonSetter("seo"),
      },
      sourceUrl: { type: DataTypes.STRING(500), field: "source_url", allowNull: true },
      publishedAt: { type: DataTypes.DATE, field: "published_at", allowNull: true },
      scheduledAt: { type: DataTypes.DATE, field: "scheduled_at", allowNull: true },
      createdBy: { type: DataTypes.STRING(64), field: "created_by", allowNull: true },
      updatedBy: { type: DataTypes.STRING(64), field: "updated_by", allowNull: true },
    },
    {
      tableName: "blog_posts",
      freezeTableName: true,
      timestamps: true,
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  );

  return BlogPostModel;
}

module.exports = { getBlogPostModel };
