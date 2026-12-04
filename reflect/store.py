"""One local SQLite demo library, bound to a launcher-supplied owner and scope."""

import hashlib
import json
import sqlite3


def require(ok, message):
    if not ok:
        raise ValueError(message)


def text(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 16000


def dump(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


class Store:
    def __init__(self, path, agent, scope):
        require(text(agent) and text(scope), "Missing owner or scope")
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        try:
            self.db.executescript(
                """
            CREATE TABLE IF NOT EXISTS library(single INTEGER PRIMARY KEY CHECK(single=1), owner TEXT, scope TEXT, cursor INTEGER);
            CREATE TABLE IF NOT EXISTS evidence(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, origin TEXT, text TEXT);
            CREATE TABLE IF NOT EXISTS batches(token TEXT PRIMARY KEY, start INTEGER, end INTEGER, decisions TEXT, result TEXT);
            CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY, body TEXT, before_value TEXT, applied INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS versions(seq INTEGER PRIMARY KEY, key TEXT, revision INTEGER, value TEXT, cause TEXT, UNIQUE(key,revision));
            """
            )
            with self.db:
                self.db.execute(
                    "INSERT OR IGNORE INTO library VALUES(1,?,?,0)", (agent, scope)
                )
                row = self.one("SELECT * FROM library")
                require(
                    (row["owner"], row["scope"]) == (agent, scope),
                    "Library binding mismatch",
                )
        except (ValueError, sqlite3.Error):
            self.close()
            raise

    def close(self):
        self.db.close()

    def one(self, sql, args=()):
        return self.db.execute(sql, args).fetchone()

    def ingest(self, messages):
        require(isinstance(messages, list), "Expected a list of messages")
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            for msg in messages:
                require(
                    isinstance(msg, dict)
                    and set(msg) in ({"id", "text"}, {"id", "text", "origin"}),
                    "Expected id, text and optional origin",
                )
                mid, content, origin = (
                    msg["id"],
                    msg["text"],
                    msg.get("origin", msg["id"]),
                )
                require(all(map(text, (mid, content, origin))), "Invalid evidence")
                if origin != mid:
                    root = self.one("SELECT origin FROM evidence WHERE id=?", (origin,))
                    require(root is not None, "Import original before retelling")
                    origin = root[0]
                old = self.one("SELECT origin,text FROM evidence WHERE id=?", (mid,))
                if old is not None:
                    require(
                        tuple(old) == (origin, content),
                        "Message ID already bound to different evidence",
                    )
                    continue
                self.db.execute(
                    "INSERT INTO evidence(id,origin,text) VALUES(?,?,?)",
                    (mid, origin, content),
                )

    def activity(self):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.one("SELECT * FROM library")
            start = row["cursor"]
            pending = self.one(
                "SELECT * FROM batches WHERE start=? AND result IS NULL", (start,)
            )
            end = (
                pending["end"]
                if pending
                else self.one(
                    "SELECT max(seq) FROM (SELECT seq FROM evidence WHERE seq>? ORDER BY seq LIMIT 25)",
                    (start,),
                )[0]
            )
            messages = [
                dict(r)
                for r in self.db.execute(
                    "SELECT id,origin,text FROM evidence WHERE seq>? AND seq<=? ORDER BY seq",
                    (start, end),
                )
            ]
            token = None
            if messages:
                token = hashlib.sha256(
                    dump([row["owner"], row["scope"], start, end, messages]).encode()
                ).hexdigest()
                self.db.execute(
                    "INSERT OR IGNORE INTO batches(token,start,end) VALUES(?,?,?)",
                    (token, start, end),
                )
            return dict(
                agent=row["owner"],
                scope=row["scope"],
                cursor=start,
                batch=token,
                messages=messages,
            )

    def memory(self):
        return {
            r["key"]: dict(revision=r["revision"], value=r["value"])
            for r in self.db.execute(
                "SELECT key,value,revision FROM versions v WHERE NOT EXISTS (SELECT 1 FROM versions w WHERE w.key=v.key AND w.revision>v.revision)"
            )
        }

    def submit(self, batch, decisions):
        require(
            text(batch) and isinstance(decisions, list) and decisions,
            "Expected a batch and decisions",
        )
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            page = self.one("SELECT * FROM batches WHERE token=?", (batch,))
            require(page is not None, "Unknown batch")
            canonical = dump(decisions)
            if page["result"]:
                require(
                    page["decisions"] == canonical,
                    "Batch already finalized with different decisions",
                )
                return json.loads(page["result"])
            require(
                self.one("SELECT cursor FROM library")[0] == page["start"],
                "Stale batch",
            )
            sources = dict(
                self.db.execute(
                    "SELECT id,origin FROM evidence WHERE seq>? AND seq<=?",
                    (page["start"], page["end"]),
                )
            )
            covered, ids = set(), []
            for i, d in enumerate(decisions):
                require(isinstance(d, dict), "Expected a decision object")
                action = d.get("action")
                unchanged = action == "record"
                require(
                    action in ("record", "merge", "supersede", "synthesize"),
                    "Unknown action",
                )
                required = (
                    {"action", "evidence", "reason"}
                    if unchanged
                    else {"action", "evidence", "reason", "key", "value", "base"}
                )
                require(
                    set(d) == required and text(d["reason"]),
                    "Invalid fields or missing reason",
                )
                ev = d["evidence"]
                require(
                    isinstance(ev, list)
                    and ev
                    and all(map(text, ev))
                    and set(ev).intersection(sources),
                    "Decision must cite current evidence",
                )
                roots = []
                for e in ev:
                    ref = self.one(
                        "SELECT origin FROM evidence WHERE id=? AND seq<=?",
                        (e, page["end"]),
                    )
                    require(ref is not None, "Unknown or unprocessed evidence")
                    roots.append(ref[0])
                covered.update(set(ev).intersection(sources))
                if unchanged:
                    continue
                require(
                    text(d["key"]) and text(d["value"]) and type(d["base"]) is int,
                    "Invalid memory edit",
                )
                require(
                    action != "synthesize" or len(set(roots)) >= 2,
                    "Synthesis needs independent origins",
                )
                current = self.memory().get(d["key"], dict(revision=0, value=None))
                require(current["revision"] == d["base"], "Stale proposal base")
                require(
                    action != "supersede" or current["value"] is not None,
                    "No existing fact to supersede",
                )
                pid = f"{batch}:{i}"
                self.db.execute(
                    "INSERT INTO proposals(id,body,before_value) VALUES(?,?,?)",
                    (pid, dump(d), current["value"]),
                )
                ids.append(pid)
            require(
                covered == set(sources),
                "Every message needs a decision, including record-only",
            )
            result = dict(cursor=page["end"], proposals=ids)
            self.db.execute(
                "UPDATE batches SET decisions=?,result=? WHERE token=?",
                (canonical, dump(result), batch),
            )
            self.db.execute("UPDATE library SET cursor=?", (page["end"],))
            return result

    def review(self):
        return [
            dict(
                id=r["id"],
                before=r["before_value"],
                applied=bool(r["applied"]),
                **json.loads(r["body"]),
            )
            for r in self.db.execute("SELECT * FROM proposals ORDER BY rowid")
        ]

    def history(self):
        return [dict(r) for r in self.db.execute("SELECT * FROM versions ORDER BY seq")]

    def apply(self, pid):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.one("SELECT * FROM proposals WHERE id=?", (pid,))
            require(row is not None, "Unknown proposal")
            if not row["applied"]:
                d = json.loads(row["body"])
                require(
                    self.memory().get(d["key"], {}).get("revision", 0) == d["base"],
                    "Stale edit; review against current memory",
                )
                self.db.execute(
                    "INSERT INTO versions(key,revision,value,cause) VALUES(?,?,?,?)",
                    (d["key"], d["base"] + 1, d["value"], pid),
                )
                self.db.execute("UPDATE proposals SET applied=1 WHERE id=?", (pid,))
        return self.memory()

    def revert(self, key, revision):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            current = self.memory().get(key)
            require(
                current and current["revision"] == revision, "Expected current revision"
            )
            previous = self.one(
                "SELECT value FROM versions WHERE key=? AND revision=?",
                (key, revision - 1),
            )
            self.db.execute(
                "INSERT INTO versions(key,revision,value,cause) VALUES(?,?,?,?)",
                (
                    key,
                    revision + 1,
                    previous[0] if previous else None,
                    f"revert:{revision}",
                ),
            )
        return self.memory()

    def evidence(self, id):
        row = self.one("SELECT id,text,origin FROM evidence WHERE id=?", (id,))
        require(row is not None, "Unknown message")
        return dict(row)

    def records(self):
        return [
            dict(batch=r["token"], decision=d)
            for r in self.db.execute(
                "SELECT token,decisions FROM batches WHERE result IS NOT NULL ORDER BY end"
            )
            for d in json.loads(r["decisions"])
            if d["action"] == "record"
        ]
