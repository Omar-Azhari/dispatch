-- Retention deletes old outbox rows. Sequence numbers come from one global sequence, so the
-- lowest remaining seq of a workspace does not tell whether that workspace lost events to
-- pruning. Keep an explicit per-workspace watermark: the highest seq that retention removed.
CREATE TABLE workspace_event_watermarks (
    workspace_id    uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    pruned_through  bigint NOT NULL DEFAULT 0
);
