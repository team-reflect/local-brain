-- Make `relationship_strengths` cheap to read. Scores are unchanged.

-- Both join tables were only indexed by their other side, so finding one
-- person's interactions or tasks scanned the whole table.
CREATE INDEX idx_interaction_participants_person_interaction
  ON interaction_participants (person_id, interaction_id)
  WHERE person_id IS NOT NULL;
CREATE INDEX idx_task_people_person ON task_people (person_id, task_id);

-- The previous view grouped every signal over all people before joining, so
-- reading one person scored everyone. Here each signal is a lookup for the
-- current row, which lets SQLite read only the people a query asks for.
DROP VIEW relationship_strengths;

CREATE VIEW relationship_strengths AS
WITH signals AS (
  SELECT
    people.id AS person_id,
    (
      SELECT i.occurred_at
      FROM interaction_participants ip
      INNER JOIN interactions i ON i.id = ip.interaction_id
      WHERE ip.person_id = people.id
        AND i.archived_at IS NULL
        AND i.occurred_at IS NOT NULL
        AND julianday(i.occurred_at) <= julianday('now')
      ORDER BY julianday(i.occurred_at) DESC, i.id DESC
      LIMIT 1
    ) AS last_interaction_at,
    (
      SELECT COUNT(DISTINCT i.id)
      FROM interaction_participants ip
      INNER JOIN interactions i ON i.id = ip.interaction_id
      WHERE ip.person_id = people.id
        AND i.archived_at IS NULL
        AND i.occurred_at IS NOT NULL
        AND julianday(i.occurred_at) >= julianday('now', '-365 days')
        AND julianday(i.occurred_at) <= julianday('now')
    ) AS recent_interactions,
    (
      SELECT COUNT(DISTINCT tp.task_id)
      FROM task_people tp
      INNER JOIN tasks t ON t.id = tp.task_id
      WHERE tp.person_id = people.id
        AND t.archived_at IS NULL
        AND t.status NOT IN ('done', 'cancelled')
    ) AS open_tasks,
    -- Strongest active relationship with the (unarchived) self person.
    (
      SELECT MAX(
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
        )
      )
      FROM person_relationships pr
      INNER JOIN people self
        ON self.id = CASE pr.from_person_id
          WHEN people.id THEN pr.to_person_id
          ELSE pr.from_person_id
        END
      WHERE (pr.from_person_id = people.id OR pr.to_person_id = people.id)
        AND pr.ended_on IS NULL
        AND self.is_self = 1
        AND self.archived_at IS NULL
    ) AS explicit_strength
  FROM people
  WHERE people.is_self = 0
)
SELECT
  signals.person_id,
  signals.last_interaction_at,
  (
    -- `once` has no FROM, so SQLite keeps it as a subquery and evaluates each
    -- signal a single time however often the scoring below refers to it.
    WITH once AS (
      SELECT
        signals.recent_interactions AS recent_interactions,
        signals.open_tasks AS open_tasks,
        signals.explicit_strength AS explicit_strength,
        CAST(julianday('now') - julianday(signals.last_interaction_at) AS INTEGER) AS days_since_last
    ),
    scores AS (
      SELECT
        recent_interactions,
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
      FROM once
    )
    SELECT
      CASE
        WHEN recent_interactions = 0 AND open_tasks = 0 THEN explicit_strength
        ELSE max(
          CASE
            WHEN score >= 8 THEN 5
            WHEN score >= 6 THEN 4
            WHEN score >= 4 THEN 3
            WHEN score >= 2 THEN 2
            ELSE 1
          END,
          COALESCE(explicit_strength, 0)
        )
      END
    FROM scores
  ) AS relationship_strength,
  signals.recent_interactions,
  CAST(julianday('now') - julianday(signals.last_interaction_at) AS INTEGER) AS days_since_last,
  signals.open_tasks
FROM signals;
