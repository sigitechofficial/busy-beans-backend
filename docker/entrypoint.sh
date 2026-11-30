#!/bin/sh
# Writes config/config.json from DB_* env vars (config/ is not in git), then starts the API.
set -e
mkdir -p /app/config /app/public/invoicePDFs
node -e '
const c = {
  username: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  dialect: "mysql",
  logging: false,
};
require("fs").writeFileSync("/app/config/config.json",
  JSON.stringify({ development: c, test: c, production: c }, null, 2));
'
exec "$@"
