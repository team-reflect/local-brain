-- Durable person-to-person relationships and explicit-closeness-aware
-- `relationship_strengths` projection.

CREATE TABLE person_relationships (
  id              TEXT PRIMARY KEY,
  from_person_id  TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  to_person_id    TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  direction       TEXT NOT NULL DEFAULT 'undirected' CHECK (direction IN ('undirected', 'directed')),
  strength        INTEGER CHECK (strength IS NULL OR strength BETWEEN 1 AND 5),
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

DROP VIEW IF EXISTS relationship_strengths;

CREATE VIEW relationship_strengths AS
WITH signals AS (
  SELECT
    people.id AS person_id,
    MAX(CASE
      WHEN interactions.archived_at IS NULL
       AND interactions.occurred_at IS NOT NULL
       AND julianday(interactions.occurred_at) <= julianday('now')
      THEN interactions.occurred_at
    END) AS last_interaction_at,
    COUNT(DISTINCT CASE
      WHEN interactions.archived_at IS NULL
       AND interactions.occurred_at IS NOT NULL
       AND julianday(interactions.occurred_at) >= julianday('now', '-365 days')
       AND julianday(interactions.occurred_at) <= julianday('now')
      THEN interactions.id
    END) AS recent_interactions,
    COUNT(DISTINCT CASE
      WHEN tasks.archived_at IS NULL
       AND tasks.status NOT IN ('done', 'cancelled')
      THEN tasks.id
    END) AS open_tasks
  FROM people
  LEFT JOIN interaction_participants ON interaction_participants.person_id = people.id
  LEFT JOIN interactions ON interactions.id = interaction_participants.interaction_id
  LEFT JOIN task_people ON task_people.person_id = people.id
  LEFT JOIN tasks ON tasks.id = task_people.task_id
  WHERE people.is_self = 0
  GROUP BY people.id
),
explicit_signals AS (
  SELECT
    other_person_id AS person_id,
    MAX(effective_strength) AS explicit_strength
  FROM (
    SELECT
      CASE
        WHEN EXISTS (SELECT 1 FROM people s WHERE s.id = pr.from_person_id AND s.is_self = 1)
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
        EXISTS (SELECT 1 FROM people s WHERE s.id = pr.from_person_id AND s.is_self = 1)
        OR EXISTS (SELECT 1 FROM people s WHERE s.id = pr.to_person_id AND s.is_self = 1)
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
