-- The Project-local operation and Application IDs link creation progress to
-- this Console record. Neither is an authorization grant.
ALTER TABLE apps
    ADD COLUMN lifecycle_operation_id text UNIQUE,
    ADD COLUMN application_id text,
    ADD CONSTRAINT apps_lifecycle_link_check CHECK (
        (application_id IS NULL OR (application_id <> '' AND stack_id IS NOT NULL)) AND
        (lifecycle_operation_id IS NULL OR (lifecycle_operation_id <> '' AND
            (stack_id IS NULL OR application_id IS NOT NULL)))
    );
