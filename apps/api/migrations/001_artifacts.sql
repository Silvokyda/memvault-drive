CREATE TABLE IF NOT EXISTS artifacts (
    id uuid PRIMARY KEY,
    owner_id text NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    mime text NOT NULL,
    mode text NOT NULL CHECK (mode IN ('direct','source')),
    reserved_bytes bigint NOT NULL CHECK (reserved_bytes > 0),
    size_bytes bigint CHECK (size_bytes > 0 AND size_bytes <= reserved_bytes),
    etag text,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','available')),
    created_at timestamptz NOT NULL DEFAULT now(),
    available_at timestamptz,
    CHECK ((state = 'pending' AND size_bytes IS NULL AND etag IS NULL AND available_at IS NULL)
        OR (state = 'available' AND size_bytes IS NOT NULL AND etag IS NOT NULL AND available_at IS NOT NULL)),
    CHECK (mode <> 'direct' OR size_bytes IS NULL OR size_bytes = reserved_bytes)
);
CREATE INDEX IF NOT EXISTS artifacts_owner_available_idx ON artifacts(owner_id, created_at DESC, id) WHERE state = 'available';
CREATE INDEX IF NOT EXISTS artifacts_owner_idx ON artifacts(owner_id);
