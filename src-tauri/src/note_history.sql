-- Keep revisions independent of records so physical deletion cannot cascade.
CREATE TABLE IF NOT EXISTS note_revisions (
  note_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT,
  content TEXT,
  saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reason TEXT NOT NULL,
  PRIMARY KEY(note_id,version)
);
CREATE TRIGGER IF NOT EXISTS note_revision_update
BEFORE UPDATE ON records
WHEN OLD.type='note' AND (
  OLD.title IS NOT NEW.title OR OLD.content IS NOT NEW.content
  OR OLD.type IS NOT NEW.type OR OLD.status IS NOT NEW.status
)
BEGIN
  INSERT INTO note_revisions(note_id,version,title,content,reason)
  VALUES(OLD.id,1+COALESCE((SELECT MAX(version) FROM note_revisions WHERE note_id=OLD.id),0),
         OLD.title,OLD.content,CASE WHEN NEW.status='archived' THEN 'archive' ELSE 'edit' END);
END;
CREATE TRIGGER IF NOT EXISTS note_revision_delete
BEFORE DELETE ON records WHEN OLD.type='note'
BEGIN
  INSERT INTO note_revisions(note_id,version,title,content,reason)
  VALUES(OLD.id,1+COALESCE((SELECT MAX(version) FROM note_revisions WHERE note_id=OLD.id),0),
         OLD.title,OLD.content,'delete');
END;
