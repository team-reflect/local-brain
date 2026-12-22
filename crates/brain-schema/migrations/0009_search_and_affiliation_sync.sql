-- Keep linked-asset search text and `people` current-affiliation caches honest.

-- 1. `asset_search.link_text` copies the names of linked records, but only
--    writes to the asset itself refreshed it. Refresh it when a linked record
--    is renamed, archived, or restored. The WHEN guards keep bulk upserts that
--    rewrite an unchanged name free of any asset work.

CREATE TRIGGER people_asset_search_au AFTER UPDATE OF full_name, archived_at ON people
WHEN new.full_name IS NOT old.full_name OR (new.archived_at IS NULL) != (old.archived_at IS NULL)
BEGIN
  UPDATE asset_search
  SET link_text = (
        SELECT source.link_text FROM asset_search_source AS source
        WHERE source.asset_id = asset_search.asset_id
      ),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE asset_id IN (
    SELECT asset_id FROM asset_links WHERE record_type = 'person' AND record_id = new.id
  );
END;

CREATE TRIGGER organizations_asset_search_au AFTER UPDATE OF name, archived_at ON organizations
WHEN new.name IS NOT old.name OR (new.archived_at IS NULL) != (old.archived_at IS NULL)
BEGIN
  UPDATE asset_search
  SET link_text = (
        SELECT source.link_text FROM asset_search_source AS source
        WHERE source.asset_id = asset_search.asset_id
      ),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE asset_id IN (
    SELECT asset_id FROM asset_links WHERE record_type = 'organization' AND record_id = new.id
  );
END;

CREATE TRIGGER projects_asset_search_au AFTER UPDATE OF name, archived_at ON projects
WHEN new.name IS NOT old.name OR (new.archived_at IS NULL) != (old.archived_at IS NULL)
BEGIN
  UPDATE asset_search
  SET link_text = (
        SELECT source.link_text FROM asset_search_source AS source
        WHERE source.asset_id = asset_search.asset_id
      ),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE asset_id IN (
    SELECT asset_id FROM asset_links WHERE record_type = 'project' AND record_id = new.id
  );
END;

CREATE TRIGGER tasks_asset_search_au AFTER UPDATE OF title, archived_at ON tasks
WHEN new.title IS NOT old.title OR (new.archived_at IS NULL) != (old.archived_at IS NULL)
BEGIN
  UPDATE asset_search
  SET link_text = (
        SELECT source.link_text FROM asset_search_source AS source
        WHERE source.asset_id = asset_search.asset_id
      ),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE asset_id IN (
    SELECT asset_id FROM asset_links WHERE record_type = 'task' AND record_id = new.id
  );
END;

CREATE TRIGGER documents_asset_search_au AFTER UPDATE OF title, archived_at ON documents
WHEN new.title IS NOT old.title OR (new.archived_at IS NULL) != (old.archived_at IS NULL)
BEGIN
  UPDATE asset_search
  SET link_text = (
        SELECT source.link_text FROM asset_search_source AS source
        WHERE source.asset_id = asset_search.asset_id
      ),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE asset_id IN (
    SELECT asset_id FROM asset_links WHERE record_type = 'document' AND record_id = new.id
  );
END;

CREATE TRIGGER interactions_asset_search_au AFTER UPDATE OF title, archived_at ON interactions
WHEN new.title IS NOT old.title OR (new.archived_at IS NULL) != (old.archived_at IS NULL)
BEGIN
  UPDATE asset_search
  SET link_text = (
        SELECT source.link_text FROM asset_search_source AS source
        WHERE source.asset_id = asset_search.asset_id
      ),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE asset_id IN (
    SELECT asset_id FROM asset_links WHERE record_type = 'interaction' AND record_id = new.id
  );
END;

-- One-time repair of rows that already went stale. The index is rebuilt first so
-- the per-row FTS deletes fired by the update always match what is indexed.
INSERT INTO assets_fts (assets_fts) VALUES ('rebuild');

UPDATE asset_search
SET link_text = (
      SELECT source.link_text FROM asset_search_source AS source
      WHERE source.asset_id = asset_search.asset_id
    ),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE link_text IS NOT (
  SELECT source.link_text FROM asset_search_source AS source
  WHERE source.asset_id = asset_search.asset_id
);

-- 2. The affiliation sync triggers recomputed the `people` current_* caches on
--    every affiliation write, so touching a purely historical affiliation erased
--    details nobody had stored on a current one. Only sync when a current
--    affiliation starts, ends, moves, or changes one of the cached columns.
--    `idx_affiliations_one_current` allows at most one per person, so the written
--    row alone decides the new values.
DROP TRIGGER affiliations_ai_sync_person_current;
DROP TRIGGER affiliations_au_sync_person_current;
DROP TRIGGER affiliations_ad_sync_person_current;

CREATE TRIGGER affiliations_ai_sync_person_current AFTER INSERT ON affiliations BEGIN
  UPDATE people SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.person_id;

  UPDATE people
  SET current_organization_id = new.organization_id,
      current_title = new.title,
      current_department = new.department,
      role_family = new.role_family,
      seniority = new.seniority
  WHERE id = new.person_id AND new.is_current = 1;
END;

CREATE TRIGGER affiliations_au_sync_person_current AFTER UPDATE ON affiliations BEGIN
  UPDATE people SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (old.person_id, new.person_id);

  -- The current affiliation ended or moved to another person.
  UPDATE people
  SET current_organization_id = NULL,
      current_title = NULL,
      current_department = NULL,
      role_family = NULL,
      seniority = NULL
  WHERE id = old.person_id
    AND old.is_current = 1
    AND (new.is_current = 0 OR new.person_id != old.person_id);

  UPDATE people
  SET current_organization_id = new.organization_id,
      current_title = new.title,
      current_department = new.department,
      role_family = new.role_family,
      seniority = new.seniority
  WHERE id = new.person_id
    AND new.is_current = 1
    AND (
      old.is_current = 0
      OR new.person_id != old.person_id
      OR (new.organization_id, new.title, new.department, new.role_family, new.seniority)
        IS NOT (old.organization_id, old.title, old.department, old.role_family, old.seniority)
    );
END;

CREATE TRIGGER affiliations_ad_sync_person_current AFTER DELETE ON affiliations BEGIN
  UPDATE people SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = old.person_id;

  UPDATE people
  SET current_organization_id = NULL,
      current_title = NULL,
      current_department = NULL,
      role_family = NULL,
      seniority = NULL
  WHERE id = old.person_id AND old.is_current = 1;
END;
