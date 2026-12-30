-- Run once on the dedicated D1 database before enabling intake.
CREATE TABLE applications (
  id TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL UNIQUE,
  received INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  url TEXT NOT NULL,
  description TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  consent TEXT NOT NULL CHECK (consent = 'yes'),
  transfer TEXT NOT NULL CHECK (transfer = 'yes'),
  policy TEXT NOT NULL,
  mime TEXT NOT NULL,
  original_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'received'
    CHECK (state IN ('received', 'reviewing', 'approved', 'rejected', 'withdrawn')),
  approved_start TEXT,
  approved_end TEXT,
  reason TEXT,
  public_id TEXT UNIQUE,
  publication TEXT
);
CREATE INDEX applications_expiry ON applications(expires);
CREATE INDEX applications_recipient ON applications(email, received);

CREATE TABLE notifications (
  application TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sending', 'accepted', 'failed', 'unknown')),
  created INTEGER NOT NULL,
  first_attempt INTEGER,
  last_attempt INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT,
  payload_hash TEXT,
  PRIMARY KEY (application, event)
);

-- An interrupted request must never lose the notification for a committed decision.
CREATE TRIGGER receipt AFTER INSERT ON applications
BEGIN
  INSERT INTO notifications(application, event, created) VALUES (NEW.id, 'received', NEW.received);
END;
CREATE TRIGGER decision AFTER UPDATE OF state ON applications
WHEN NEW.state IN ('approved', 'rejected', 'withdrawn')
BEGIN
  INSERT INTO notifications(application, event, created) VALUES (NEW.id, NEW.state, unixepoch() * 1000);
END;

-- Intake safeguards. Apply only this suffix once to the verified empty prior schema.
ALTER TABLE applications ADD COLUMN restriction TEXT NOT NULL DEFAULT 'none'
  CHECK (restriction IN ('none', 'publication', 'stopped'));

CREATE INDEX applications_quota ON applications(email, received)
  WHERE restriction IN ('none', 'publication');
DROP INDEX applications_recipient;

CREATE TABLE intake (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  generation TEXT NOT NULL CHECK (typeof(generation) = 'text' AND length(CAST(generation AS BLOB)) = 32
    AND length(generation) = 32 AND generation NOT GLOB '*[^0-9a-f]*')
);
INSERT INTO intake VALUES (1, lower(hex(randomblob(16))));

-- A late INSERT must never see a deleted fingerprint with the previous generation.
CREATE TRIGGER rotate_intake AFTER DELETE ON applications
WHEN OLD.restriction = 'stopped'
BEGIN
  UPDATE intake SET generation = lower(hex(randomblob(16))) WHERE singleton = 1;
  SELECT CASE WHEN changes() != 1 THEN raise(ABORT, 'missing intake generation') END;
END;

-- Only on an empty intake. The type check also rejects NULL, without a shared default.
ALTER TABLE applications ADD COLUMN confirmation_hash TEXT
  CHECK (typeof(confirmation_hash) = 'text' AND length(CAST(confirmation_hash AS BLOB)) = 64
    AND length(confirmation_hash) = 64 AND confirmation_hash NOT GLOB '*[^0-9a-f]*');
