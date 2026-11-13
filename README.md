# AlQady's Academy: English Classes

Lessons, a source library and exam-style practice for Year 9 and Year 10
(OxfordAQA International GCSE English Language 9270 and English as a Second Language 9280).

## Start the app

Double-click `start.command`, or run:

    .venv/bin/python server.py

Then open http://localhost:8321

## Access codes

Students enter a code to open **Extra practice** and the **AI tutor**.
Codes live in `data/codes.json`.

    .venv/bin/python server.py codes                       list codes
    .venv/bin/python server.py addcode "Class 9A"          code for every course
    .venv/bin/python server.py addcode "Class 9A" year9    code for one course

Course ids: `year9`, `y10-9270`, `y10-9280`.
To switch a code off, set `"active": false` in `data/codes.json`.
To make it expire, set `"expires": "2027-06-30"`.

## Switch on the AI tutor

1. Copy `.env.example` to `.env`
2. Paste your Anthropic API key after `ANTHROPIC_API_KEY=`
3. Restart the app

Each code can send 60 tutor messages a day (change `TUTOR_DAILY_LIMIT` in `.env`).

## Add or edit lessons

Each course is one file in `content/`. Year 9 also has one file per unit in
`content/year9/` (shown in filename order). Copy an existing lesson block, give it a new
`id`, and edit the text. Restart is not needed; refresh the page.

- `questions` are the exam-style questions every student sees.
- `practice` holds the locked extra questions and model answers.

### Interactive activities and the four skills

Every lesson has Reading, Listening, Speaking and Writing tabs. The Year 9 activities are in
`content/extras/year9/*.json`, keyed by lesson id:

- `check`: quick questions shown under the reading text. Give `options` (put the correct one
  first; the app shuffles them), or `tf` (true/false), or `gap` (a list of accepted typed answers).
- `listening`: a `title`, a `text` the browser reads aloud, and three `questions`.
- `speaking`: a `prompt`, `points` to include, sentence `starters`, and optional `seconds`.
- `outcomes`: Oxford International Curriculum codes (described in `content/year9.json`).

Lessons without an entry still get the four tabs: the lesson source is read aloud for a
dictation, and a general speaking task is used.

### Year 10 Student Book lessons

The Year 10 lessons that follow the two Student Books are written in a shorter form in
`tools/y10_fiction.py`, `tools/y10_nonfiction.py`, `tools/y10_journalism.py` and `tools/y10_esl.py`.
Edit a lesson there, then rebuild the content files and restart the app:

```bash
python3 tools/y10_fiction.py
```

The exam-skills lessons at the end of each Year 10 course are ordinary JSON files in
`content/y10-9270/` and `content/y10-9280/` (names starting with 9).

## Let students connect

By default only this computer can open the app. To let devices on the same Wi-Fi
connect, set `HOST=0.0.0.0` in `.env` and share `http://<this computer's IP>:8321`.
For access over the internet, host the folder on any service that runs Python.
