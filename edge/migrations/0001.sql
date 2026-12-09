CREATE TABLE IF NOT EXISTS dataset_objects (
  snapshot TEXT NOT NULL,
  dataset_path TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  byte_count INTEGER NOT NULL CHECK(byte_count>=0 AND byte_count<=1048576),
  object_key TEXT NOT NULL,
  rights TEXT NOT NULL CHECK(rights='SYNTHETIC_RESEARCH_ONLY'),
  PRIMARY KEY(snapshot,dataset_path)
);
CREATE INDEX IF NOT EXISTS dataset_sha ON dataset_objects(sha256);
