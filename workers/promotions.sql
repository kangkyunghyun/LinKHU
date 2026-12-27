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
