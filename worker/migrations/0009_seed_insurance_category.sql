-- A further system default category (user_id NULL), for every user and the extraction agent. Keep in sync with src/agent/categories.ts.
INSERT OR IGNORE INTO `categories` (`id`, `user_id`, `slug`, `name`) VALUES
  ('sys_insurance', NULL, 'insurance', 'Insurance');
