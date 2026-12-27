-- Project grants are explicit and independent of room participation.
ALTER TABLE projects
    ADD COLUMN goal TEXT,
    ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('planning', 'active', 'paused', 'in_review', 'completed', 'archived')),
    ADD COLUMN start_date DATE,
    ADD COLUMN due_date DATE,
    ADD COLUMN members JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(members) = 'array'),
    ADD CONSTRAINT project_date_order CHECK (due_date >= start_date);

UPDATE projects p
SET members = jsonb_build_array(jsonb_build_object(
    'user_id', p.created_by, 'display_name', u.display_name, 'role', 'owner'
))
FROM users u WHERE u.id = p.created_by;

CREATE INDEX projects_members_idx ON projects USING GIN (members jsonb_path_ops);

ALTER TABLE work_items
    ADD COLUMN due_date DATE,
    ADD COLUMN blocked_reason TEXT;
