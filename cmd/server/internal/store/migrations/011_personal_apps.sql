-- Preserve the Console entitlement in force at cutover. Department changes
-- must not move that entitlement, including from no group to a real group.
ALTER TABLE apps ADD COLUMN management_group_id text;
UPDATE apps SET management_group_id = group_id;

ALTER TABLE apps
    DROP CONSTRAINT apps_group_id_slug_key,
    ALTER COLUMN group_id DROP NOT NULL,
    ADD CONSTRAINT apps_department_check CHECK (
        group_id <> '' AND management_group_id <> '' AND
        (group_id IS NOT NULL OR management_group_id IS NULL)
    ),
    ADD COLUMN personal_path text GENERATED ALWAYS AS (
        CASE WHEN management_group_id IS NULL THEN '-/personal/' || id END
    ) STORED;

-- Only group-born records own a group path. A department on a personal
-- record never claims that department's slug, even after reassignment.
CREATE UNIQUE INDEX apps_group_id_slug_key ON apps (group_id, slug) WHERE personal_path IS NULL;
CREATE UNIQUE INDEX apps_personal_path_key ON apps (personal_path) WHERE personal_path IS NOT NULL;
ALTER TABLE redirects ADD CONSTRAINT redirects_no_personal_path CHECK (old_path NOT LIKE '-/personal/%');
