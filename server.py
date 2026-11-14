#!/usr/bin/env python3
"""AlQady's Academy: English classes app server.

Serves the student web app, checks access codes, and runs the AI tutor.

    .venv/bin/python server.py                      start the app
    .venv/bin/python server.py addcode "Class 9A"   create a new access code
    .venv/bin/python server.py codes                list access codes
    .venv/bin/python server.py newcode              print a fresh code (for a hosted app's ACCESS_CODES)
"""
import base64
import contextlib
import datetime
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.request
from urllib.parse import parse_qs, quote, urlparse

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
CONTENT = ROOT / "content"

TOKEN_DAYS = 30
UNLOCK_ATTEMPTS = 20         # wrong codes allowed per address...
UNLOCK_WINDOW = 10 * 60      # ...in this many seconds
SIGNUP_ATTEMPTS = 60         # new Google accounts allowed per address in that time (a whole class)
MAX_HISTORY = 24             # tutor messages kept per request
MAX_MESSAGE_CHARS = 6000


def load_env():
    """Read KEY=value lines from .env into the environment (existing values win)."""
    env_file = ROOT / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip().strip('"').strip("'")
        if value:
            os.environ.setdefault(key.strip(), value)


load_env()
PORT = int(os.environ.get("PORT", "8321"))
HOST = os.environ.get("HOST", "127.0.0.1")
TUTOR_MODEL = os.environ.get("TUTOR_MODEL", "claude-opus-5-5")
DAILY_LIMIT = int(os.environ.get("TUTOR_DAILY_LIMIT", "60"))
# Hosting: DATA_DIR can point at a persistent disk; TRUST_PROXY=1 reads the visitor's
# address from the hosting provider's proxy header.
DATA = Path(os.environ.get("DATA_DIR") or ROOT / "data")
CODES_FILE = DATA / "codes.json"
SECRET_FILE = DATA / "secret.key"
TRUST_PROXY = os.environ.get("TRUST_PROXY", "") == "1"
DB_FILE = DATA / "academy.db"                                  # students and their progress
TEACHER_PASSWORD = os.environ.get("TEACHER_PASSWORD", "")    # opens the teacher page
TEACHER_HOURS = 12
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "").strip()   # switches on "Sign in with Google"
TEACHER_EMAILS = {e.strip().lower() for e in os.environ.get("TEACHER_EMAILS", "").split(",") if e.strip()}


# ---------------------------------------------------------------- content

def load_courses():
    courses = []
    for path in sorted(CONTENT.glob("*.json")):
        course = json.loads(path.read_text(encoding="utf-8"))
        # Extra units live in content/<course id>/*.json, one unit per file, in filename order.
        for unit_path in sorted((CONTENT / course["id"]).glob("*.json")):
            course["units"].append(json.loads(unit_path.read_text(encoding="utf-8")))
        # Interactive extras (quick checks, listening, speaking, curriculum outcomes) live in
        # content/extras/<course id>/*.json as {lesson id: {...}} and are merged into each lesson.
        extras = {}
        for extra_path in sorted((CONTENT / "extras" / course["id"]).glob("*.json")):
            extras.update(json.loads(extra_path.read_text(encoding="utf-8")))
        for unit in course["units"]:
            for lesson in unit["lessons"]:
                lesson.update(extras.get(lesson["id"], {}))
        courses.append(course)
    order = {"year9": 0, "y10-9270": 1, "y10-9280": 2, "ielts": 3}
    courses.sort(key=lambda c: order.get(c["id"], 99))
    return courses


def all_lessons(courses):
    for course in courses:
        for unit in course["units"]:
            for lesson in unit["lessons"]:
                yield course, unit, lesson


def find_lesson(lesson_id):
    for course, unit, lesson in all_lessons(load_courses()):
        if lesson["id"] == lesson_id:
            return course, unit, lesson
    return None


def public_courses(entry):
    """Course data this code may see, without the locked practice answers."""
    courses = [c for c in load_courses() if code_allows(entry, c["id"])]
    for _, _, lesson in all_lessons(courses):
        lesson["practiceCount"] = len(lesson.get("practice", []))
        lesson.pop("practice", None)
    return courses


# ------------------------------------------------------------ access codes

def env_codes():
    """Codes set in the ACCESS_CODES setting: CODE|Label|course,course ; CODE|Label ..."""
    codes = []
    for part in os.environ.get("ACCESS_CODES", "").split(";"):
        fields = [f.strip() for f in part.split("|")]
        if not fields[0]:
            continue
        courses = [c.strip() for c in fields[2].split(",") if c.strip()] if len(fields) > 2 else []
        codes.append({"code": fields[0], "label": fields[1] if len(fields) > 1 else "Student",
                      "courses": courses or ["*"], "expires": None, "active": True, "fromEnv": True})
    return codes


@contextlib.contextmanager
def database():
    """Open the students database, creating it on first use."""
    DATA.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_FILE), timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS students (code TEXT PRIMARY KEY, name TEXT, class TEXT, "
                     "courses TEXT, active INTEGER DEFAULT 1, created TEXT, last_seen TEXT)")
        conn.execute("CREATE TABLE IF NOT EXISTS progress (code TEXT, lesson TEXT, done INTEGER DEFAULT 0, "
                     "r INTEGER DEFAULT 0, l INTEGER DEFAULT 0, s INTEGER DEFAULT 0, w INTEGER DEFAULT 0, "
                     "read_right INTEGER, read_total INTEGER, listen_right INTEGER, listen_total INTEGER, "
                     "updated TEXT, PRIMARY KEY (code, lesson))")
        conn.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)")
        columns = {row[1] for row in conn.execute("PRAGMA table_info(students)")}
        if "email" not in columns:
            conn.execute("ALTER TABLE students ADD COLUMN email TEXT")
        if "status" not in columns:
            conn.execute("ALTER TABLE students ADD COLUMN status TEXT DEFAULT 'active'")
        yield conn
        conn.commit()
    finally:
        conn.close()


def now_text():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M")


def student_codes():
    """Personal codes created on the teacher page."""
    with database() as conn:
        rows = conn.execute("SELECT * FROM students").fetchall()
    return [{"code": r["code"], "label": r["name"], "class": r["class"] or "",
             "courses": [c for c in (r["courses"] or "*").split(",") if c] or ["*"],
             "expires": None, "active": bool(r["active"]), "student": True, "email": r["email"] or ""} for r in rows]


def read_codes():
    saved = json.loads(CODES_FILE.read_text(encoding="utf-8")) if CODES_FILE.exists() else []
    return saved + env_codes() + student_codes()


def write_codes(codes):
    DATA.mkdir(parents=True, exist_ok=True)
    CODES_FILE.write_text(json.dumps(codes, indent=2) + "\n", encoding="utf-8")


def normalise(code):
    return "".join(ch for ch in str(code).upper() if ch.isalnum())


def lookup_code(code):
    """Return the code entry if it exists, is active and has not expired."""
    wanted = normalise(code)
    if not wanted:
        return None
    for entry in read_codes():
        if not hmac.compare_digest(normalise(entry.get("code", "")), wanted):
            continue
        if not entry.get("active", True):
            return None
        expires = entry.get("expires")
        if expires and datetime.date.today().isoformat() > expires:
            return None
        return entry
    return None


def code_allows(entry, course_id):
    courses = entry.get("courses") or ["*"]
    return "*" in courses or course_id in courses


def secret():
    if os.environ.get("SECRET_KEY"):
        return os.environ["SECRET_KEY"].encode()
    if not SECRET_FILE.exists():
        DATA.mkdir(parents=True, exist_ok=True)
        SECRET_FILE.write_text(secrets.token_hex(32), encoding="utf-8")
    return SECRET_FILE.read_text(encoding="utf-8").strip().encode()


def sign(payload):
    body = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    sig = hmac.new(secret(), body.encode(), hashlib.sha256).hexdigest()
    return body + "." + sig


def unsign(token):
    """Return the payload of a valid, unexpired token, or None."""
    try:
        body, sig = token.split(".", 1)
        good = hmac.new(secret(), body.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, good):
            return None
        payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        return payload if payload["x"] >= time.time() else None
    except Exception:
        return None


def make_token(entry):
    return sign({"c": normalise(entry["code"]), "x": int(time.time()) + TOKEN_DAYS * 86400})


def read_token(token):
    """Return the live code entry for a token, or None."""
    payload = unsign(token)
    if not payload or "c" not in payload:
        return None
    return lookup_code(payload["c"])  # re-checked so a code can be switched off


def stored_admin():
    """The admin password created inside the app (salt$hash), or '' if none has been set."""
    with database() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key = 'admin'").fetchone()
    return row["value"] if row else ""


def hash_password(password, salt=None):
    salt = salt or secrets.token_hex(16)
    return salt + "$" + hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 200000).hex()


def check_password(password, stored):
    if "$" not in stored:
        return False
    return hmac.compare_digest(hash_password(password, stored.split("$", 1)[0]), stored)


def save_admin_password(password):
    with database() as conn:
        conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('admin', ?)", (hash_password(password),))


def teacher_enabled():
    return bool(TEACHER_PASSWORD or TEACHER_EMAILS or stored_admin())


def password_mark():
    # Changing any admin password or the teacher list signs out existing admin sessions.
    text = "teacher:" + TEACHER_PASSWORD + "|" + ",".join(sorted(TEACHER_EMAILS)) + "|" + stored_admin()
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def make_teacher_token():
    return sign({"t": password_mark(), "x": int(time.time()) + TEACHER_HOURS * 3600})


def is_teacher(token):
    payload = unsign(token)
    return bool(teacher_enabled() and payload and hmac.compare_digest(str(payload.get("t", "")), password_mark()))


def verify_google(credential):
    """Ask Google to check a sign-in token. Returns {'email', 'name'} or None."""
    if not GOOGLE_CLIENT_ID or not isinstance(credential, str) or not 20 < len(credential) < 5000:
        return None
    try:
        with urllib.request.urlopen("https://oauth2.googleapis.com/tokeninfo?id_token=" + quote(credential), timeout=8) as res:
            info = json.loads(res.read())
        if info.get("aud") != GOOGLE_CLIENT_ID:
            return None
        if info.get("iss") not in ("accounts.google.com", "https://accounts.google.com"):
            return None
        if str(info.get("email_verified")).lower() != "true" or int(info.get("exp", 0)) < time.time():
            return None
        email = str(info.get("email", "")).strip().lower()
        if not email:
            return None
        return {"email": email, "name": " ".join(str(info.get("name") or email.split("@")[0]).split())[:60]}
    except Exception:
        return None


def google_student(person, allow_new=True):
    """Find or register the student for a Google account. Returns (state, entry).

    state is 'active', 'new' or 'pending' (waiting for the teacher), 'off' (switched off)
    or 'full' (too many new accounts from this address for now).
    """
    with database() as conn:
        row = conn.execute("SELECT * FROM students WHERE email = ?", (person["email"],)).fetchone()
        if not row:
            if not allow_new:
                return "full", None
            taken = {normalise(c["code"]) for c in read_codes()}
            code = new_code_text()
            while normalise(code) in taken:
                code = new_code_text()
            conn.execute("INSERT INTO students (code, name, class, courses, active, created, email, status) "
                         "VALUES (?, ?, '', '', 0, ?, ?, 'pending')", (code, person["name"], now_text(), person["email"]))
            return "new", None
        if row["status"] == "pending":
            return "pending", None
        if not row["active"]:
            return "off", None
        conn.execute("UPDATE students SET last_seen = ? WHERE code = ?", (now_text(), row["code"]))
        code = row["code"]
    return "active", lookup_code(code)


def user_id(entry):
    """A short id for this code, so one device can keep different students' work apart."""
    return hashlib.sha256(("user:" + normalise(entry["code"])).encode()).hexdigest()[:12]


_lock = threading.Lock()
_unlock_attempts = {}   # address -> [timestamps]
_tutor_usage = {}       # (code, date) -> count


def too_many_attempts(address, limit=None):
    now = time.time()
    with _lock:
        recent = [t for t in _unlock_attempts.get(address, []) if now - t < UNLOCK_WINDOW]
        _unlock_attempts[address] = recent
        return len(recent) >= (limit or UNLOCK_ATTEMPTS)


def record_attempt(address):
    with _lock:
        _unlock_attempts.setdefault(address, []).append(time.time())


def use_tutor_allowance(entry):
    key = (normalise(entry["code"]), datetime.date.today().isoformat())
    with _lock:
        used = _tutor_usage.get(key, 0)
        if used >= DAILY_LIMIT:
            return False
        _tutor_usage[key] = used + 1
        return True


# ---------------------------------------------------------------- progress

LESSON_ID = re.compile(r"^[a-z0-9-]{1,48}$")
_lesson_cache = {"at": 0, "index": {}}


def lesson_index():
    """lesson id -> (course id, course name, lesson title), refreshed every minute."""
    if time.time() - _lesson_cache["at"] > 60:
        index = {}
        for course, _, lesson in all_lessons(load_courses()):
            name = course["title"] if course["title"].startswith(course["year"]) else course["year"] + " " + course["title"]
            index[lesson["id"]] = (course["id"], name, lesson["title"])
        _lesson_cache.update(at=time.time(), index=index)
    return _lesson_cache["index"]


def progress_for(code):
    with database() as conn:
        rows = conn.execute("SELECT * FROM progress WHERE code = ?", (normalise(code),)).fetchall()
    return {r["lesson"]: {"done": bool(r["done"]), "r": bool(r["r"]), "l": bool(r["l"]), "s": bool(r["s"]),
                          "w": bool(r["w"])} for r in rows}


def save_progress(entry, data):
    lesson = str(data.get("lesson", ""))
    if not LESSON_ID.match(lesson) or lesson not in lesson_index():
        return False
    code = normalise(entry["code"])
    changes = {}
    if isinstance(data.get("done"), bool):
        changes["done"] = int(data["done"])
    if data.get("skill") in ("r", "l", "s", "w"):
        changes[data["skill"]] = 1
    score = data.get("score")
    if isinstance(score, dict) and score.get("kind") in ("read", "listen"):
        try:
            right, total = int(score["right"]), int(score["total"])
        except (KeyError, TypeError, ValueError):
            right = total = -1
        if 0 <= right <= total <= 50 and total > 0:
            changes[score["kind"] + "_right"] = right
            changes[score["kind"] + "_total"] = total
    if not changes:
        return False
    changes["updated"] = now_text()
    with database() as conn:
        conn.execute("INSERT OR IGNORE INTO progress (code, lesson) VALUES (?, ?)", (code, lesson))
        conn.execute("UPDATE progress SET %s WHERE code = ? AND lesson = ?" % ", ".join(k + " = ?" for k in changes),
                     list(changes.values()) + [code, lesson])
        conn.execute("UPDATE students SET last_seen = ? WHERE code = ?", (changes["updated"], entry["code"]))
    return True


def percent(right, total):
    return round(100 * right / total) if total else None


def teacher_overview():
    courses = load_courses()
    with database() as conn:
        students = conn.execute("SELECT * FROM students ORDER BY class, name").fetchall()
        rows = conn.execute("SELECT * FROM progress").fetchall()
    by_code = {}
    for r in rows:
        by_code.setdefault(r["code"], []).append(r)

    def stats(code):
        mine = by_code.get(normalise(code), [])
        return {
            "started": len(mine),
            "done": sum(1 for r in mine if r["done"]),
            "skills": sum(r["r"] + r["l"] + r["s"] + r["w"] for r in mine),
            "reading": percent(sum(r["read_right"] or 0 for r in mine), sum(r["read_total"] or 0 for r in mine)),
            "listening": percent(sum(r["listen_right"] or 0 for r in mine), sum(r["listen_total"] or 0 for r in mine)),
            "lastWork": max([r["updated"] or "" for r in mine] or [""]),
        }

    people = [dict(code=s["code"], name=s["name"], group=s["class"] or "", courses=(s["courses"] or "*").split(","),
                   active=bool(s["active"]), created=s["created"], lastSeen=s["last_seen"] or "", kind="student",
                   email=s["email"] or "", pending=s["status"] == "pending", **stats(s["code"])) for s in students]
    people.sort(key=lambda person: not person["pending"])   # people waiting for approval come first
    shared = [c for c in read_codes() if not c.get("student")]
    people += [dict(code=c["code"], name=c.get("label", "Class code"), group="Shared class codes",
                    courses=c.get("courses") or ["*"], active=c.get("active", True), created="", lastSeen="",
                    kind="shared", **stats(c["code"])) for c in shared]
    return {
        "courses": [{"id": c["id"], "name": lesson_index() and (c["title"] if c["title"].startswith(c["year"]) else c["year"] + " " + c["title"]),
                     "lessons": sum(len(u["lessons"]) for u in c["units"])} for c in courses],
        "students": people,
        "saved": bool(os.environ.get("DATA_DIR")) or not os.environ.get("RENDER"),
    }


def teacher_student(code):
    index = lesson_index()
    with database() as conn:
        rows = conn.execute("SELECT * FROM progress WHERE code = ? ORDER BY updated DESC", (normalise(code),)).fetchall()
    out = []
    for r in rows:
        if r["lesson"] not in index:
            continue
        _, course, title = index[r["lesson"]]
        out.append({"lesson": r["lesson"], "title": title, "course": course, "done": bool(r["done"]),
                    "r": bool(r["r"]), "l": bool(r["l"]), "s": bool(r["s"]), "w": bool(r["w"]),
                    "reading": "%d/%d" % (r["read_right"], r["read_total"]) if r["read_total"] else "",
                    "listening": "%d/%d" % (r["listen_right"], r["listen_total"]) if r["listen_total"] else "",
                    "updated": r["updated"] or ""})
    return out


def add_students(names, group, courses):
    valid = {c["id"] for c in load_courses()}
    courses = [c for c in courses if c in valid] or ["*"]
    taken = {normalise(c["code"]) for c in read_codes()}
    created = []
    with database() as conn:
        for name in names[:200]:
            name = " ".join(str(name).split())[:60]
            if not name:
                continue
            code = new_code_text()
            while normalise(code) in taken:
                code = new_code_text()
            taken.add(normalise(code))
            conn.execute("INSERT INTO students (code, name, class, courses, active, created) VALUES (?, ?, ?, ?, 1, ?)",
                         (code, name, group, ",".join(courses), now_text()))
            created.append({"name": name, "code": code})
    return created


# ---------------------------------------------------------------- AI tutor

TUTOR_ROLE = """You are the AI tutor inside an English learning app used by school students aged 13 to 15. Many of them are learning English as an additional language. A student has opened the lesson shown below and is asking you for help with it.

Your job is to help the student learn, which means they should do the thinking and the writing. When a student asks you to answer an exam question for them, guide them instead: ask what they have noticed so far, point them to the relevant part of the source, or model the first step and let them continue. Once they have made a real attempt, you can show what a stronger version looks like and explain why it is stronger.

When a student shares an answer, give feedback the way a good teacher would. Start with what works. Then pick the one or two improvements that would gain the most marks, tied to the marking guidance for that question, and show how to make them using the student's own words where you can. Give an approximate mark out of the total, and say that it is an estimate, since only a teacher or examiner can award real marks.

Write in clear, friendly English with short sentences. Explain any technical term the first time you use it. Keep replies short enough to read comfortably on a phone, usually under 150 words unless the student asks for more detail. Plain paragraphs are best; use a short list only when you are giving steps.

Stay with English language study and this lesson. If the student asks about something unrelated, say briefly that you can only help with English here and bring them back to the lesson. If a student seems upset or mentions something worrying about their safety, respond kindly and encourage them to talk to their teacher or another trusted adult.

The source text and marking guidance below were written for this course. Quote from the source freely."""


def lesson_brief(course, unit, lesson):
    lines = [
        "COURSE: %s %s (%s %s)" % (course["year"], course["title"], course["subtitle"], course["code"]),
        "UNIT: " + unit["title"],
        "LESSON: " + lesson["title"],
    ]
    book = lesson.get("book")
    if book:
        lines += [
            "STUDENT BOOK: this lesson follows section %s, page(s) %s of the student's printed Student Book. "
            "You cannot see the book's own text, only the companion source below. If the student asks about "
            "the book's text, ask them to quote the lines they mean." % (book["section"], book["pages"]),
        ]
    lines += [
        "",
        "LEARNING OBJECTIVES",
    ]
    lines += ["- " + o for o in lesson["objectives"]]
    lines += ["", "KEY IDEAS TAUGHT"]
    lines += ["- %s: %s" % (n["heading"], n["body"]) for n in lesson["notes"]]
    lines += ["", "KEY VOCABULARY"]
    lines += ["- %s: %s" % (v["term"], v["meaning"]) for v in lesson.get("vocab", [])]
    source = lesson["source"]
    lines += ["", "SOURCE: %s (%s)" % (source["title"], source["type"]), source["text"]]
    listening = lesson.get("listening")
    if listening:
        lines += ["", "LISTENING TASK SCRIPT: " + listening.get("title", ""), listening["text"]]
    speaking = lesson.get("speaking")
    if speaking:
        lines += ["", "SPEAKING TASK: " + speaking["prompt"]]
        lines += ["  - include: " + p for p in speaking.get("points", [])]
        lines.append("You cannot hear the student's recording. Give speaking feedback on the notes they type.")
    lines += ["", "EXAM-STYLE QUESTIONS AND MARKING GUIDANCE"]
    for i, q in enumerate(lesson["questions"], 1):
        lines.append("Question %d (%d marks): %s" % (i, q["marks"], q["q"]))
        lines += ["  - " + g for g in q["guidance"]]
    lines += ["", "EXTRA PRACTICE QUESTIONS AND MODEL ANSWERS"]
    for i, q in enumerate(lesson.get("practice", []), 1):
        lines.append("Practice %d (%d marks): %s" % (i, q["marks"], q["q"]))
        lines.append("  Model answer: " + q["model"])
    return "\n".join(lines)


def clean_history(raw):
    """Keep only well-formed user/assistant text turns, starting with the student."""
    messages = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        role, text = item.get("role"), item.get("content")
        if role not in ("user", "assistant") or not isinstance(text, str) or not text.strip():
            continue
        messages.append({"role": role, "content": text.strip()[:MAX_MESSAGE_CHARS]})
    messages = messages[-MAX_HISTORY:]
    while messages and messages[0]["role"] != "user":
        messages.pop(0)
    return messages


def stream_tutor(lesson_id, history, write):
    """Stream the tutor's reply through write(text). Returns an error string or None."""
    import anthropic

    found = find_lesson(lesson_id)
    if not found:
        return "That lesson could not be found."
    client = anthropic.Anthropic()
    try:
        with client.beta.messages.stream(
            model=TUTOR_MODEL,
            max_tokens=16000,
            system=[
                {"type": "text", "text": TUTOR_ROLE},
                {"type": "text", "text": lesson_brief(*found), "cache_control": {"type": "ephemeral"}},
            ],
            messages=history,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        ) as stream:
            for text in stream.text_stream:
                write(text)
            final = stream.get_final_message()
        if final.stop_reason == "refusal":
            return "The tutor could not answer that. Try asking in a different way."
        if final.stop_reason == "max_tokens":
            write("\n\n(The reply was cut short. Ask me to continue.)")
        return None
    except anthropic.AuthenticationError:
        return "The AI tutor key is not valid. Please tell your teacher."
    except anthropic.RateLimitError:
        return "The tutor is very busy right now. Please try again in a minute."
    except anthropic.APIStatusError as error:
        print("Tutor API error %s: %s" % (error.status_code, error.message), file=sys.stderr)
        return "The tutor had a problem answering. Please try again."
    except anthropic.APIConnectionError:
        return "The tutor could not connect. Check the internet connection and try again."


def tutor_ready():
    return bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"))


# ------------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "EnglishClasses/1.0"

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    # -- helpers
    def send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 200000:
                return {}
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def session(self):
        header = self.headers.get("Authorization", "")
        if header.startswith("Bearer "):
            return read_token(header[7:].strip())
        return None

    def describe(self, entry):
        return {
            "unlocked": True,
            "id": user_id(entry),
            "label": entry.get("label", ""),
            "group": entry.get("class", ""),
            "courses": entry.get("courses") or ["*"],
            "tutorReady": tutor_ready(),
        }

    # -- routes
    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/healthz":
            return self.send_json(200, {"ok": True})
        if url.path == "/api/config":
            return self.send_json(200, {"googleClientId": GOOGLE_CLIENT_ID,
                                        "adminPassword": bool(TEACHER_PASSWORD or stored_admin()),
                                        "adminSetup": not teacher_enabled()})
        if url.path == "/api/content":
            entry = self.session()
            if not entry:
                # Answered with 200 so hosting health checks pass; no lesson content is included.
                return self.send_json(200, {"locked": True, "courses": []})
            if entry.get("student"):
                with database() as conn:
                    conn.execute("UPDATE students SET last_seen = ? WHERE code = ?", (now_text(), entry["code"]))
            return self.send_json(200, {"courses": public_courses(entry)})
        if url.path == "/api/progress":
            entry = self.session()
            if not entry:
                return self.send_json(401, {"error": "Log in first."})
            return self.send_json(200, {"lessons": progress_for(entry["code"])})
        if url.path == "/api/teacher/overview":
            return self.teacher() and self.send_json(200, teacher_overview())
        if url.path == "/api/teacher/student":
            return self.teacher() and self.send_json(200, {"lessons": teacher_student(parse_qs(url.query).get("code", [""])[0])})
        if url.path == "/api/session":
            entry = self.session()
            return self.send_json(200, self.describe(entry) if entry else {"unlocked": False})
        if url.path == "/api/practice":
            return self.get_practice(parse_qs(url.query).get("lesson", [""])[0])
        if url.path.startswith("/api/"):
            return self.send_json(404, {"error": "Not found"})
        return self.send_static(url.path)

    def do_POST(self):
        url = urlparse(self.path)
        if url.path == "/api/unlock":
            return self.post_unlock()
        if url.path == "/api/tutor":
            return self.post_tutor()
        if url.path == "/api/progress":
            entry = self.session()
            if not entry:
                return self.send_json(401, {"error": "Log in first."})
            return self.send_json(200, {"saved": save_progress(entry, self.read_json())})
        if url.path == "/api/teacher/login":
            return self.post_teacher_login()
        if url.path == "/api/google":
            return self.post_google()
        if url.path == "/api/teacher/setup":
            return self.post_admin_setup()
        if url.path == "/api/teacher/password":
            if not self.teacher():
                return
            password = str(self.read_json().get("password", ""))
            if not 8 <= len(password) <= 200:
                return self.send_json(400, {"error": "Use at least 8 characters."})
            save_admin_password(password)
            return self.send_json(200, {"token": make_teacher_token()})
        if url.path == "/api/teacher/students":
            if not self.teacher():
                return
            data = self.read_json()
            names = data.get("names") if isinstance(data.get("names"), list) else []
            courses = data.get("courses") if isinstance(data.get("courses"), list) else []
            group = " ".join(str(data.get("group", "")).split())[:40]
            created = add_students(names, group, [str(c) for c in courses])
            if not created:
                return self.send_json(400, {"error": "Type at least one student name."})
            return self.send_json(200, {"created": created})
        if url.path == "/api/teacher/student":
            if not self.teacher():
                return
            data = self.read_json()
            code = str(data.get("code", ""))
            with database() as conn:
                if data.get("remove") is True:
                    conn.execute("DELETE FROM students WHERE code = ?", (code,))
                    conn.execute("DELETE FROM progress WHERE code = ?", (normalise(code),))
                elif data.get("approve") is True:
                    valid = {c["id"] for c in load_courses()}
                    courses = [str(c) for c in data.get("courses", []) if str(c) in valid] if isinstance(data.get("courses"), list) else []
                    if not courses:
                        return self.send_json(400, {"error": "Tick at least one course."})
                    group = " ".join(str(data.get("group", "")).split())[:40]
                    conn.execute("UPDATE students SET active = 1, status = 'active', courses = ?, class = ? WHERE code = ?",
                                 (",".join(courses), group, code))
                elif isinstance(data.get("active"), bool):
                    conn.execute("UPDATE students SET active = ? WHERE code = ? AND status != 'pending'", (int(data["active"]), code))
            return self.send_json(200, {"ok": True})
        return self.send_json(404, {"error": "Not found"})

    def address(self):
        forwarded = self.headers.get("X-Forwarded-For", "")
        if TRUST_PROXY and forwarded:
            return forwarded.split(",")[0].strip()[:64]
        return self.client_address[0]

    def teacher(self):
        """True when the request carries a valid teacher token; otherwise sends the error."""
        header = self.headers.get("Authorization", "")
        if header.startswith("Bearer ") and is_teacher(header[7:].strip()):
            return True
        self.send_json(401, {"error": "Log in to the teacher page again."})
        return False

    def post_google(self):
        if not GOOGLE_CLIENT_ID:
            return self.send_json(503, {"error": "Google sign-in is not set up yet."})
        address = "google:" + self.address()
        if too_many_attempts(address):
            return self.send_json(429, {"error": "Too many tries. Please wait ten minutes and try again."})
        data = self.read_json()
        person = verify_google(data.get("credential"))
        if not person:
            record_attempt(address)
            return self.send_json(401, {"error": "Google could not confirm that account. Please try again."})
        if person["email"] in TEACHER_EMAILS:
            return self.send_json(200, {"teacherToken": make_teacher_token(), "name": person["name"]})
        if data.get("want") == "teacher":
            record_attempt(address)
            return self.send_json(403, {"error": "That Google account is not on the teacher list."})
        signup = "signup:" + self.address()
        state, entry = google_student(person, allow_new=not too_many_attempts(signup, SIGNUP_ATTEMPTS))
        if state == "full":
            return self.send_json(429, {"error": "Too many new accounts from this network. Please wait ten minutes and try again."})
        if state == "new":
            record_attempt(signup)   # limits how fast new accounts can be registered from one place
        if state in ("new", "pending"):
            return self.send_json(200, {"pending": True, "name": person["name"]})
        if state == "off" or not entry:
            return self.send_json(403, {"error": "Your account has been switched off. Please speak to your teacher."})
        result = self.describe(entry)
        result["token"] = make_token(entry)
        return self.send_json(200, result)

    def post_admin_setup(self):
        """First visit only: the owner chooses the admin password. Closed once any admin login exists."""
        if teacher_enabled():
            return self.send_json(403, {"error": "An admin password has already been set. Log in with it."})
        address = "teacher:" + self.address()
        if too_many_attempts(address, 8):
            return self.send_json(429, {"error": "Too many tries. Please wait ten minutes and try again."})
        record_attempt(address)
        password = str(self.read_json().get("password", ""))
        if not 8 <= len(password) <= 200:
            return self.send_json(400, {"error": "Use at least 8 characters."})
        save_admin_password(password)
        return self.send_json(200, {"token": make_teacher_token()})

    def post_teacher_login(self):
        stored = stored_admin()
        if not TEACHER_PASSWORD and not stored:
            return self.send_json(409, {"error": "No admin password has been created yet.", "setup": not teacher_enabled()})
        address = "teacher:" + self.address()
        if too_many_attempts(address, 8):
            return self.send_json(429, {"error": "Too many tries. Please wait ten minutes and try again."})
        given = str(self.read_json().get("password", ""))
        ok = bool(TEACHER_PASSWORD) and hmac.compare_digest(given.encode(), TEACHER_PASSWORD.encode())
        ok = ok or (bool(stored) and check_password(given, stored))
        if not ok:
            record_attempt(address)
            return self.send_json(401, {"error": "That password is not right."})
        return self.send_json(200, {"token": make_teacher_token()})

    def post_unlock(self):
        address = self.address()
        if too_many_attempts(address):
            return self.send_json(429, {"error": "Too many tries. Please wait ten minutes and try again."})
        entry = lookup_code(self.read_json().get("code", ""))
        if not entry:
            record_attempt(address)
            return self.send_json(401, {"error": "That code is not recognised. Check it and try again."})
        result = self.describe(entry)
        result["token"] = make_token(entry)
        return self.send_json(200, result)

    def locked_lesson(self, lesson_id):
        """Return (entry, found) when the request may open this lesson's locked features."""
        entry = self.session()
        if not entry:
            self.send_json(401, {"error": "Enter your access code to open this."})
            return None, None
        found = find_lesson(lesson_id)
        if not found:
            self.send_json(404, {"error": "Lesson not found."})
            return None, None
        if not code_allows(entry, found[0]["id"]):
            self.send_json(403, {"error": "Your code does not include this course."})
            return None, None
        return entry, found

    def get_practice(self, lesson_id):
        entry, found = self.locked_lesson(lesson_id)
        if not entry:
            return
        self.send_json(200, {"practice": found[2].get("practice", [])})

    def post_tutor(self):
        data = self.read_json()
        entry, found = self.locked_lesson(str(data.get("lessonId", "")))
        if not entry:
            return
        if not tutor_ready():
            return self.send_json(503, {"error": "The AI tutor has not been switched on yet. Please tell your teacher."})
        history = clean_history(data.get("messages"))
        if not history or history[-1]["role"] != "user":
            return self.send_json(400, {"error": "Type a question for the tutor first."})
        if not use_tutor_allowance(entry):
            return self.send_json(429, {"error": "You have reached today's tutor limit. Come back tomorrow."})

        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        def write(text):
            self.wfile.write(text.encode("utf-8"))
            self.wfile.flush()

        try:
            error = stream_tutor(found[2]["id"], history, write)
            if error:
                write("\n\n[" + error + "]")
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        target = (PUBLIC / path.lstrip("/")).resolve()
        if PUBLIC not in target.parents or not target.is_file():
            target = PUBLIC / "index.html"
        body = target.read_bytes()
        kind = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if kind.startswith("text/") or kind in ("application/javascript", "application/json"):
            kind += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)


# -------------------------------------------------------------------- CLI

def new_code_text():
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O or 1/I
    # Six characters, shown as ABC-234. Older, longer codes keep working.
    return "".join(secrets.choice(alphabet) for _ in range(3)) + "-" + "".join(
        secrets.choice(alphabet) for _ in range(3))


def cli_addcode(args):
    label = args[0] if args else "Student"
    courses = args[1].split(",") if len(args) > 1 else ["*"]
    valid = {c["id"] for c in load_courses()} | {"*"}
    unknown = [c for c in courses if c not in valid]
    if unknown:
        sys.exit("Unknown course: %s. Use one of: %s" % (", ".join(unknown), ", ".join(sorted(valid))))
    codes = [c for c in read_codes() if not c.get("fromEnv") and not c.get("student")]
    entry = {"code": new_code_text(), "label": label, "courses": courses, "expires": None, "active": True}
    codes.append(entry)
    write_codes(codes)
    print("New code for %s: %s" % (label, entry["code"]))


def cli_codes():
    for entry in read_codes():
        state = "active" if entry.get("active", True) else "OFF"
        print("%-14s %-7s %-22s courses: %s  expires: %s" % (
            entry["code"], state, entry.get("label", ""), ",".join(entry.get("courses") or ["*"]),
            entry.get("expires") or "never"))


def main():
    args = sys.argv[1:]
    if args and args[0] == "addcode":
        return cli_addcode(args[1:])
    if args and args[0] == "codes":
        return cli_codes()
    if args and args[0] == "newcode":
        return print(new_code_text())   # a fresh code to paste into the ACCESS_CODES setting
    secret()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print("AlQady's Academy is running at http://localhost:%d" % PORT, flush=True)
    print("Access codes: %d" % len(read_codes()), flush=True)
    print("Admin panel: %s" % ("ready" if teacher_enabled() else "waiting for first-time setup at /#/admin"), flush=True)
    print("Google sign-in: %s" % ("ready" if GOOGLE_CLIENT_ID else "OFF - add GOOGLE_CLIENT_ID"), flush=True)
    print("AI tutor: %s" % ("ready (%s)" % TUTOR_MODEL if tutor_ready() else "OFF - add ANTHROPIC_API_KEY to .env"))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
