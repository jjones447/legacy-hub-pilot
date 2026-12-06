-- Apply only to a separately approved environment before enabling the public guide.
CREATE TABLE IF NOT EXISTS public_guide_usage (
  day TEXT NOT NULL,
  bucket TEXT NOT NULL,
  hits INTEGER NOT NULL CHECK (hits > 0),
  PRIMARY KEY (day, bucket)
);
