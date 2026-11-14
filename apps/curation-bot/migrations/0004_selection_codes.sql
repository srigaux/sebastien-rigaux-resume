ALTER TABLE items ADD COLUMN code INTEGER CHECK(code IS NULL OR (typeof(code)='integer' AND code BETWEEN 1 AND 99));
CREATE TABLE selection_numbers (
  number INTEGER PRIMARY KEY CHECK(number BETWEEN 1 AND 99),
  item_id TEXT UNIQUE REFERENCES items(id) ON DELETE SET NULL,
  assigned_order INTEGER NOT NULL DEFAULT 0
);

WITH RECURSIVE numbers(n) AS (
  SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<99
)
INSERT INTO selection_numbers(number) SELECT n FROM numbers;

-- La transition terminale et la libération du numéro partagent la transaction,
-- quel que soit le chemin : workflow, confirmation asynchrone ou annulation.
CREATE TRIGGER release_selection_number
AFTER UPDATE OF status, active ON items
WHEN NEW.status IN ('done', 'cancelled') AND NEW.active=0
BEGIN
  UPDATE selection_numbers SET item_id=NULL WHERE item_id=NEW.id;
END;
