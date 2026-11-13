"""Turns compact lesson definitions into the app's content files.

Each tools/y10_*.py file lists lessons for one book section and calls write_unit().
Run them from the project folder, for example:  python3 tools/y10_fiction.py
"""
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent / "content"
ATTRIBUTION = "Original companion text written for this course"


def _check(item):
    q, answer = item[0], item[1]
    out = {"q": q}
    if isinstance(answer, bool):
        out["tf"] = answer
    elif isinstance(answer, str):
        out["gap"] = answer.lstrip("=").split("|")
    else:
        out["options"] = list(answer)
    if len(item) > 2:
        out["why"] = item[2]
    return out


def write_unit(course, filename, unit_id, title, description, lessons):
    unit = {"id": unit_id, "title": title, "description": description, "lessons": []}
    extras = {}
    for d in lessons:
        book = {"book": {"section": d["sec"], "pages": d["pp"], "task": d["task"]}} if "sec" in d else {}
        unit["lessons"].append({
            "id": d["id"], "title": d["t"], "summary": d["s"], "minutes": d.get("m", 50),
            **book,
            "objectives": d["obj"],
            "notes": [{"heading": h, "body": b} for h, b in d["notes"]],
            "vocab": [{"term": t, "meaning": m} for t, m in d["vocab"]],
            "source": {"title": d["src"][0], "type": d["src"][1], "attribution": ATTRIBUTION, "text": d["src"][2]},
            "questions": [{"q": q, "marks": marks, "guidance": g} for q, marks, g in d["qs"]],
            "practice": [{"q": q, "marks": marks, "model": model} for q, marks, model in d["prac"]],
        })
        extra = {
            "check": [_check(c) for c in d["check"]],
            "listening": {"title": d["listen"][0], "text": d["listen"][1],
                          "questions": [_check(item) for item in d["listen"][2]]},
            "speaking": {"prompt": d["speak"][0], "points": d["speak"][1], "starters": d["speak"][2]},
        }
        if d.get("out"):
            extra["outcomes"] = d["out"]
        extras[d["id"]] = extra
    (ROOT / course).mkdir(parents=True, exist_ok=True)
    (ROOT / "extras" / course).mkdir(parents=True, exist_ok=True)
    dump = lambda data: json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    (ROOT / course / (filename + ".json")).write_text(dump(unit), encoding="utf-8")
    (ROOT / "extras" / course / (filename + ".json")).write_text(dump(extras), encoding="utf-8")
    print(course, filename, len(lessons), "lessons")
