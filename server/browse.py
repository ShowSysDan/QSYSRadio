"""Folder browser: the library pages let an admin walk the Core's media folders (under the station's players'
root, normally Audio/) and pick one as the page's folder setting (saved as any setting: control.save_settings).

The Core lists one folder of one station at a time, inside the sync. An admin's ask (ask()) is kept on the
station's folder_listings row with a new ask_id; while the newest ask of a station has no listing newer than it
and is at most WAIT_S old, that station's sync reply carries `browse` {path, id}. radio.lua 2.7.0 lists the folder
once and sends `browse` {path, id, root, folders, files: [{name, size}], audio, skipped, more_folders, more_files} (or
{path, id, root?, error}) in the station's next parts, until the reply no longer carries that ask; a listing with
the ask's id is kept (cleaned: the Core is untrusted), any other ignored (sync()). The panel polls view(). A
listing younger than FRESH_S is answered again without asking; rows an hour old, and all but the station's
ROWS_MAX newest, go at its next ask. Paths are at most PATH_BYTES of UTF-8 on both sides.
"""
import json
import logging
import re
import time

from . import core_settings, db, logs
from .db import number, text
from .events import BadRequest

WAIT_S = 20                 # an ask is carried in the station's replies this long (BROWSE_WAIT_S)
FRESH_S = 30                # a listing this young is answered again without asking the Core
REUSE_S = WAIT_S - 10       # a pending ask younger than this is reused; an older one is asked again (a new id)
KEEP_S = 3600               # rows asked and listed longer ago go at the station's next ask
ROWS_MAX = 50               # a station's newest rows kept at its next ask
WARN_S = 60                 # a listing that cannot be kept is logged at most this often per station
OFFLINE_S = 15              # a station not synced for this long, with no listing, is offline
FOLDERS_MAX, FILES_MAX, NAME_MAX = 300, 200, 200
PATH_BYTES = 1024           # the longest path (UTF-8, with its '/') the Core lists (radio.lua K.browse_path)
NEEDS = (2, 7, 0)           # the first radio.lua that lists folders
_PATH = {'path': ('path', 'Folder', None, 'dir', None, None, None, '', '')}   # validated as a folder setting


def clean_path(raw):
    """A folder as asked: the folder settings' rules (core_settings.coerce), 'x/y/' or '' for the root."""
    try:
        raw = '' if raw is None else raw[:-1] if isinstance(raw, str) and raw.endswith('/') else raw
        path = core_settings.coerce('path', raw, _PATH)         # 200 characters, then its '/'
    except ValueError as exc:
        raise BadRequest(str(exc))
    parts = [p for p in path.split('/') if p]
    path = '/'.join(parts) + '/' if parts else ''
    if not _fits(path):
        raise BadRequest(f'Folder: longer than {PATH_BYTES} bytes, or not text')
    return path


def _utf8(value):
    """The length in bytes of a str as UTF-8, or None when it cannot be UTF-8 (a lone surrogate)."""
    try:
        return len(value.encode('utf-8'))
    except UnicodeEncodeError:
        return None


def _fits(path):
    """A path the Core can list: UTF-8 of at most PATH_BYTES."""
    n = _utf8(path)
    return n is not None and n <= PATH_BYTES


def _name(value):
    """A file or folder name from the Core, or None when it cannot be one (a path, '.', '..', not UTF-8)."""
    if (not isinstance(value, str) or any(c in value for c in ('/', '\\', '\x00')) or value in ('.', '..')
            or _utf8(value) is None):
        return None
    return text(value, NAME_MAX)


def _root(value):
    root = text(value, NAME_MAX)
    return root if root and '..' not in root and '\\' not in root and _utf8(root) is not None else None


def clean_listing(report):
    """The Core's listing as stored and served: {root?, folders, files, audio, skipped, more_folders, more_files}
    or {root?, error}; unsafe names dropped, lists capped (skipped: names the Core could not send, not UTF-8)."""
    out = {'root': _root(report.get('root'))}
    if report.get('error') is not None:
        error = text(report.get('error'), 300)
        return dict(out, error=error if error and _utf8(error) is not None else 'error')
    folders = [] if report.get('folders') in ({}, None) else report.get('folders')
    files = [] if report.get('files') in ({}, None) else report.get('files')
    out['folders'] = [n for n in map(_name, folders[:FOLDERS_MAX] if isinstance(folders, list) else []) if n]
    out['files'] = [{'name': n, 'size': int(s) if (s := number(f.get('size'))) is not None and 0 <= s < 2 ** 53 else None}
                    for f in (files[:FILES_MAX] if isinstance(files, list) else [])
                    if isinstance(f, dict) and (n := _name(f.get('name')))]
    audio = number(report.get('audio'))
    out['audio'] = int(audio) if audio is not None and 0 <= audio < 2 ** 31 else len(out['files'])
    skipped = number(report.get('skipped'))
    out['skipped'] = min(int(skipped), 2 ** 31 - 1) if skipped is not None and skipped >= 0 else 0
    for key in ('more_folders', 'more_files'):
        out[key] = report.get(key) is True
    return out


def sync(cur, station, report):
    """In the station's sync part (its lock held): keep the Core's listing when it answers the ask of its
    folder (report: the part's `browse`), then the reply's `browse` {path, id} while an ask is owed.
    Returns (reply, log lines); a listing that cannot be kept is rolled back alone, never failing the part."""
    path = report.get('path') if isinstance(report, dict) else None
    ask_id = text(report.get('id'), 50) if isinstance(report, dict) else None
    lines = []
    if isinstance(path, str) and '\x00' not in path and ask_id and _fits(path):
        cur.execute('SAVEPOINT browse')
        try:
            cur.execute("""UPDATE folder_listings SET listing = %s, listed_at = NOW()
                           WHERE station = %s AND path = %s AND ask_id = %s AND (listed_at IS NULL OR listed_at < asked_at)""",
                        (json.dumps(clean_listing(report)), station, path, ask_id))
            cur.execute('RELEASE SAVEPOINT browse')
        except Exception as exc:     # noqa: BLE001 (a lost connection still fails at the ROLLBACK: 503)
            cur.execute('ROLLBACK TO SAVEPOINT browse')
            if logs.throttled('browse:' + station, WARN_S):        # the Core sends it again each second: once
                lines.append((logging.WARNING, f'station={station} folder listing of {path[:200]!r} not kept: '
                                               f'{(str(exc).strip().splitlines() or [type(exc).__name__])[0][:300]!r}'))
    cur.execute(f"""SELECT path, ask_id FROM folder_listings
                    WHERE station = %s AND asked_at > NOW() - INTERVAL '{WAIT_S} seconds'
                      AND (listed_at IS NULL OR listed_at < asked_at)
                    ORDER BY asked_at DESC LIMIT 1""", (station,))
    row = cur.fetchone()
    return ({'browse': {'path': row['path'], 'id': row['ask_id']}} if row else {}), lines


def ask(conn, station, raw_path, refresh=False):
    """An admin opens a folder: ask the station's Core to list it (a new ask_id), unless a listing younger than
    FRESH_S or an ask younger than REUSE_S is there and not refresh; the station keeps its ROWS_MAX newest rows.
    Returns view()."""
    path = clean_path(raw_path)
    with conn.cursor() as cur:
        db.lock_station(cur, station)
        cur.execute(f"""DELETE FROM folder_listings WHERE station = %s
                          AND COALESCE(asked_at, '-infinity') < NOW() - INTERVAL '{KEEP_S} seconds'
                          AND COALESCE(listed_at, '-infinity') < NOW() - INTERVAL '{KEEP_S} seconds'""", (station,))
        cur.execute(f"""SELECT ask_id, (listed_at >= asked_at AND listed_at > NOW() - INTERVAL '{FRESH_S} seconds')
                               OR (listed_at IS NULL OR listed_at < asked_at) AND asked_at > NOW() - INTERVAL '{REUSE_S} seconds'
                               AS current
                        FROM folder_listings WHERE station = %s AND path = %s""", (station, path))
        row = cur.fetchone()
        if refresh or not (row and row['current']):
            ask_id = int(time.time() * 1000)
            if row and (row['ask_id'] or '').isdecimal():
                ask_id = max(ask_id, int(row['ask_id']) + 1)      # a new id even within the same millisecond
            cur.execute("""INSERT INTO folder_listings (station, path, ask_id, asked_at) VALUES (%s, %s, %s, NOW())
                           ON CONFLICT (station, path) DO UPDATE SET ask_id = EXCLUDED.ask_id, asked_at = NOW()""",
                        (station, path, str(ask_id)))
        cur.execute(f"""DELETE FROM folder_listings WHERE station = %s AND path IN (
                          SELECT path FROM folder_listings WHERE station = %s
                          ORDER BY GREATEST(asked_at, listed_at) DESC NULLS LAST, path OFFSET {ROWS_MAX})""", (station, station))
    conn.commit()
    return view(conn, station, path)


def _old(version):
    m = re.match(r'(\d+)\.(\d+)\.(\d+)', version or '')
    return bool(m) and tuple(map(int, m.groups())) < NEEDS


def view(conn, station, raw_path):
    """The panel's poll for one folder: {station, path, root, state ('ready' | 'waiting' | 'offline' | 'old_core' |
    'error'), listing, listed_at, asked_at, current (the folders in force), players, version (its Core's
    radio.lua)}."""
    path = clean_path(raw_path)
    with conn.cursor() as cur:
        cur.execute(f"""SELECT s.players, COALESCE(c.version, s.radio_version) AS version,
                               s.last_seen > NOW() - INTERVAL '{OFFLINE_S} seconds' AS online,
                               f.listing, f.listed_at, f.asked_at,
                               (SELECT r.listing->>'root' FROM folder_listings r WHERE r.station = s.station
                                  AND r.listing->>'root' IS NOT NULL ORDER BY r.listed_at DESC LIMIT 1) AS root
                        FROM stations s LEFT JOIN cores c ON c.core = s.core
                        LEFT JOIN folder_listings f ON f.station = s.station AND f.path = %s
                        WHERE s.station = %s""", (path, station))
        r = cur.fetchone()
        current = core_settings.effective(cur, station)
    listed = r['listed_at'] is not None and (r['asked_at'] is None or r['listed_at'] >= r['asked_at'])
    if listed:
        state = 'error' if 'error' in (r['listing'] or {}) else 'ready'
    elif _old(r['version']):
        state = 'old_core'
    elif not r['online']:
        state = 'offline'
    else:
        state = 'waiting'
    return {'station': station, 'path': path, 'root': r['root'] or 'Audio/', 'state': state,
            'listing': r['listing'] if listed else None, 'listed_at': db.iso(r['listed_at']),
            'asked_at': db.iso(r['asked_at']), 'players': r['players'], 'version': r['version'],
            'current': {k: current.get(k) for k in ('music_dir', 'imaging_dir', 'ads_dir')}}
