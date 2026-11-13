# Putting AlQady's Academy online

This gives the app a permanent `https` address that students can open from any device.
You need two free accounts: **GitHub** (stores the app's files) and a **hosting provider**
(runs the app). These steps use Render because it reads the `render.yaml` file in this
folder and sets most things up for you. Any provider that can run a `Dockerfile`
(Railway, Fly.io, Koyeb and others) works the same way with the settings in step 3.

## 1. Choose your access codes

Print as many fresh codes as you need, one per class:

```bash
.venv/bin/python server.py newcode
```

Write them as one line, in this pattern: `CODE|Label|courses`, separated by `;`.
Leave the courses out to open every course. Course names are `year9`, `y10-9270`
and `y10-9280`.

```
ENG-AAAA-BBBB|Year 9 Class A|year9;ENG-CCCC-DDDD|Year 10 ESL|y10-9280;ENG-EEEE-FFFF|Teachers
```

Keep this line somewhere safe. You will paste it in step 3. Codes saved on your own
computer in `data/codes.json` are not uploaded.

## 2. Put the files on GitHub

1. Create an account at github.com and make a new **private** repository called
   `al-qadys-academy`. Do not add a README.
2. In the project folder, run these one at a time (replace YOUR-NAME):

```bash
git init -b main
```

```bash
git add .
```

```bash
git commit -m "AlQady's Academy app"
```

```bash
git remote add origin https://github.com/YOUR-NAME/al-qadys-academy.git
```

```bash
git push -u origin main
```

Your `.env` file, your access codes and the `.venv` folder are left out automatically.

## 3. Start the app on Render

1. Create an account at render.com and connect it to GitHub.
2. Choose **New**, then **Blueprint**, and pick the `al-qadys-academy` repository.
3. Render asks for two values:
   - `ACCESS_CODES`: paste the line from step 1.
   - `ANTHROPIC_API_KEY`: your key for the AI tutor. Leave it empty to run without the tutor.
4. Press **Apply**. After a few minutes Render shows the app's address, for example
   `https://al-qadys-academy.onrender.com`. That is the link to give students.

`SECRET_KEY` is created for you. On another provider, set these yourself:
`ACCESS_CODES`, `SECRET_KEY` (any long random text), and optionally `ANTHROPIC_API_KEY`.

## 4. Check it

Open the address on your phone, enter one of your codes, and try a lesson's Speaking tab.
The microphone works here because the address is `https`.

## Later changes

- **Add or remove a code:** edit `ACCESS_CODES` in the provider's Environment settings and
  save. The app restarts with the new list. Removing a code locks out students using it.
- **Change lessons:** edit the files on your computer, then:

```bash
git add .
```

```bash
git commit -m "Update lessons"
```

```bash
git push
```

  The provider rebuilds the app automatically.

## Things to know

- **Free plans usually sleep.** On a free plan the app may pause when nobody has used it
  for a while, and the next visitor waits up to a minute while it wakes. A paid plan keeps
  it running. Check the provider's current plans and prices.
- **Tutor costs are yours.** Each access code is limited to 60 tutor messages a day
  (`TUTOR_DAILY_LIMIT` changes this). The counter restarts when the app restarts.
- **Student progress stays in each student's browser.** Nothing about students is stored
  on the server.
- **Keep the repository private** if you do not want others to copy your lessons.
