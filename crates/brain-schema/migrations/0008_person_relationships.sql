-- Durable person-to-person relationships and explicit-closeness-aware
-- `relationship_strengths` projection.

CREATE TABLE person_relationships (
  id              TEXT NOT NULL PRIMARY KEY,
  from_person_id  TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  to_person_id    TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  direction       TEXT NOT NULL DEFAULT 'undirected' CHECK (direction IN ('undirected', 'directed')),
  strength        INTEGER CHECK (
    strength IS NULL OR (typeof(strength) = 'integer' AND strength BETWEEN 1 AND 5)
  ),
  confidence      REAL CHECK (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)),
  started_on      TEXT,
  ended_on        TEXT,
  notes           TEXT,
  evidence_ref_id TEXT REFERENCES evidence_refs (id) ON DELETE SET NULL,
  source_id       TEXT REFERENCES sources (id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (from_person_id <> to_person_id),
  UNIQUE (from_person_id, to_person_id, kind)
);

CREATE INDEX idx_person_relationships_from ON person_relationships (from_person_id);
CREATE INDEX idx_person_relationships_to ON person_relationships (to_person_id);
CREATE INDEX idx_person_relationships_kind ON person_relationships (kind);
CREATE UNIQUE INDEX idx_person_relationships_undirected_unique
  ON person_relationships (
    min(from_person_id, to_person_id),
    max(from_person_id, to_person_id),
    kind
  )
  WHERE direction = 'undirected';

DROP VIEW IF EXISTS relationship_strengths;

CREATE VIEW relationship_strengths AS
WITH interaction_signals AS (
  SELECT
    ip.person_id AS person_id,
    (
      SELECT i2.occurred_at
      FROM interaction_participants ip2
      INNER JOIN interactions i2 ON i2.id = ip2.interaction_id
      WHERE ip2.person_id = ip.person_id
        AND i2.archived_at IS NULL
        AND i2.occurred_at IS NOT NULL
        AND julianday(i2.occurred_at) <= julianday('now')
      ORDER BY julianday(i2.occurred_at) DESC, i2.id DESC
      LIMIT 1
    ) AS last_interaction_at,
    COUNT(DISTINCT CASE
      WHEN i.archived_at IS NULL
       AND i.occurred_at IS NOT NULL
       AND julianday(i.occurred_at) >= julianday('now', '-365 days')
       AND julianday(i.occurred_at) <= julianday('now')
      THEN i.id
    END) AS recent_interactions
  FROM interaction_participants ip
  INNER JOIN interactions i ON i.id = ip.interaction_id
  WHERE ip.person_id IS NOT NULL
  GROUP BY ip.person_id
),
task_signals AS (
  SELECT
    tp.person_id AS person_id,
    COUNT(DISTINCT tp.task_id) AS open_tasks
  FROM task_people tp
  INNER JOIN tasks t ON t.id = tp.task_id
  WHERE t.archived_at IS NULL
    AND t.status NOT IN ('done', 'cancelled')
  GROUP BY tp.person_id
),
signals AS (
  SELECT
    people.id AS person_id,
    interaction_signals.last_interaction_at AS last_interaction_at,
    COALESCE(interaction_signals.recent_interactions, 0) AS recent_interactions,
    COALESCE(task_signals.open_tasks, 0) AS open_tasks
  FROM people
  LEFT JOIN interaction_signals ON interaction_signals.person_id = people.id
  LEFT JOIN task_signals ON task_signals.person_id = people.id
  WHERE people.is_self = 0
),
explicit_signals AS (
  SELECT
    other_person_id AS person_id,
    MAX(effective_strength) AS explicit_strength
  FROM (
    SELECT
      CASE
        WHEN EXISTS (SELECT 1 FROM people s WHERE s.id = pr.from_person_id AND s.is_self = 1 AND s.archived_at IS NULL)
        THEN pr.to_person_id
        ELSE pr.from_person_id
      END AS other_person_id,
      COALESCE(
        pr.strength,
        CASE pr.kind
          WHEN 'spouse' THEN 5
          WHEN 'partner' THEN 5
          WHEN 'family' THEN 5
          WHEN 'close_friend' THEN 5
          WHEN 'cofounder' THEN 4
          WHEN 'friend' THEN 4
          WHEN 'colleague' THEN 3
          WHEN 'advisor' THEN 3
          WHEN 'investor' THEN 3
          WHEN 'mentor' THEN 3
          WHEN 'reports_to' THEN 3
          WHEN 'introduced_by' THEN 3
          WHEN 'knows' THEN 2
          ELSE 3
        END
      ) AS effective_strength
    FROM person_relationships pr
    WHERE pr.ended_on IS NULL
      AND (
        EXISTS (SELECT 1 FROM people s WHERE s.id = pr.from_person_id AND s.is_self = 1 AND s.archived_at IS NULL)
        OR EXISTS (SELECT 1 FROM people s WHERE s.id = pr.to_person_id AND s.is_self = 1 AND s.archived_at IS NULL)
      )
  )
  GROUP BY other_person_id
),
with_recency AS (
  SELECT
    signals.person_id,
    signals.last_interaction_at,
    signals.recent_interactions,
    CAST(julianday('now') - julianday(signals.last_interaction_at) AS INTEGER) AS days_since_last,
    signals.open_tasks,
    explicit_signals.explicit_strength
  FROM signals
  LEFT JOIN explicit_signals ON explicit_signals.person_id = signals.person_id
),
scores AS (
  SELECT
    person_id,
    last_interaction_at,
    recent_interactions,
    days_since_last,
    open_tasks,
    explicit_strength,
    min(recent_interactions, 5)
      + CASE
          WHEN days_since_last IS NULL THEN 0
          WHEN days_since_last <= 30 THEN 3
          WHEN days_since_last <= 90 THEN 2
          WHEN days_since_last <= 180 THEN 1
          ELSE 0
        END
      + min(open_tasks, 2) AS score
  FROM with_recency
),
computed AS (
  SELECT
    person_id,
    last_interaction_at,
    recent_interactions,
    days_since_last,
    open_tasks,
    explicit_strength,
    CASE
      WHEN recent_interactions = 0 AND open_tasks = 0 THEN 0
      WHEN score >= 8 THEN 5
      WHEN score >= 6 THEN 4
      WHEN score >= 4 THEN 3
      WHEN score >= 2 THEN 2
      ELSE 1
    END AS computed_strength
  FROM scores
)
SELECT
  person_id,
  last_interaction_at,
  CASE
    WHEN recent_interactions = 0 AND open_tasks = 0 AND explicit_strength IS NULL THEN NULL
    ELSE max(computed_strength, COALESCE(explicit_strength, 0))
  END AS relationship_strength,
  recent_interactions,
  days_since_last,
  open_tasks
FROM computed;
