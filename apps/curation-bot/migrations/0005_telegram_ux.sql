-- Les références Telegram évoluent indépendamment des checkpoints éditoriaux.
CREATE TABLE telegram_links (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  origin_message_id INTEGER,
  progress TEXT
);
ALTER TABLE messages ADD COLUMN role TEXT NOT NULL DEFAULT 'proposal'
  CHECK(role IN ('proposal','progress','correction','diagnostic','auxiliary'));
