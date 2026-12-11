-- radio.lua 2.7.0 lists a folder of a station's media for the library pages' folder browser (browse.py).
-- One row per station and folder (path relative to the station's players' root, '' = the root, else ending in '/').
-- ask_id / asked_at: the panel's latest ask (a new id = list again; the sync reply carries the newest ask with no
-- listing newer than it for BROWSE_WAIT_S); listed_at / listing: the Core's answer to that ask, cleaned
-- ({root, folders, files: [{name, size}], audio, more_folders, more_files} or {root?, error}).
-- Rows an hour old (both times) go when the station's next ask is made.
CREATE TABLE folder_listings (
    station TEXT NOT NULL,
    path TEXT NOT NULL,
    ask_id TEXT,
    asked_at TIMESTAMPTZ,
    listed_at TIMESTAMPTZ,
    listing JSONB,
    PRIMARY KEY (station, path)
);
