#!/usr/bin/env python3
"""AlQady's Academy: English classes app server.

Serves the student web app, checks access codes, and runs the AI tutor.

    .venv/bin/python server.py                      start the app
    .venv/bin/python server.py addcode "Class 9A"   create a new access code
    .venv/bin/python server.py codes                list access codes
    .venv/bin/python server.py newcode              print a fresh code (for a hosted app's ACCESS_CODES)
"""
import base64
import datetime
import hashlib
import hmac
import json
import mimetypes
import os
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
CONTENT = ROOT / "content"

TOKEN_DAYS = 30
UNLOCK_ATTEMPTS = 8          # wrong codes allowed per address...
UNLOCK_WINDOW = 10 * 60      # ...in this many seconds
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
    order = {"year9": 0, "y10-9270": 1, "y10-9280": 2}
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


def public_courses():
    """Course data without the locked practice answers."""
    courses = load_courses()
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


def read_codes():
    saved = json.loads(CODES_FILE.read_text(encoding="utf-8")) if CODES_FILE.exists() else []
    return saved + env_codes()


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


def make_token(entry):
    payload = {"c": normalise(entry["code"]), "x": int(time.time()) + TOKEN_DAYS * 86400}
    body = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    sig = hmac.new(secret(), body.encode(), hashlib.sha256).hexdigest()
    return body + "." + sig


def read_token(token):
    """Return the live code entry for a token, or None."""
    try:
        body, sig = token.split(".", 1)
        good = hmac.new(secret(), body.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, good):
            return None
        payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        if payload["x"] < time.time():
            return None
        return lookup_code(payload["c"])  # re-checked so a code can be switched off
    except Exception:
        return None


_lock = threading.Lock()
_unlock_attempts = {}   # address -> [timestamps]
_tutor_usage = {}       # (code, date) -> count


def too_many_attempts(address):
    now = time.time()
    with _lock:
        recent = [t for t in _unlock_attempts.get(address, []) if now - t < UNLOCK_WINDOW]
        _unlock_attempts[address] = recent
        return len(recent) >= UNLOCK_ATTEMPTS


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
            "label": entry.get("label", ""),
            "courses": entry.get("courses") or ["*"],
            "tutorReady": tutor_ready(),
        }

    # -- routes
    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/content":
            return self.send_json(200, {"courses": public_courses()})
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
        return self.send_json(404, {"error": "Not found"})

    def post_unlock(self):
        address = self.client_address[0]
        forwarded = self.headers.get("X-Forwarded-For", "")
        if TRUST_PROXY and forwarded:
            address = forwarded.split(",")[0].strip()[:64]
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
    return "ENG-" + "".join(secrets.choice(alphabet) for _ in range(4)) + "-" + "".join(
        secrets.choice(alphabet) for _ in range(4))


def cli_addcode(args):
    label = args[0] if args else "Student"
    courses = args[1].split(",") if len(args) > 1 else ["*"]
    valid = {c["id"] for c in load_courses()} | {"*"}
    unknown = [c for c in courses if c not in valid]
    if unknown:
        sys.exit("Unknown course: %s. Use one of: %s" % (", ".join(unknown), ", ".join(sorted(valid))))
    codes = [c for c in read_codes() if not c.get("fromEnv")]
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
    print("AI tutor: %s" % ("ready (%s)" % TUTOR_MODEL if tutor_ready() else "OFF - add ANTHROPIC_API_KEY to .env"))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
