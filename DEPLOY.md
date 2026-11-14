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

## 5. Student logins and the teacher page

Students must log in with a code before they can open any lesson. You create a personal
code for each student on the teacher page, and their progress is saved under their name.

**Open the admin panel.** Go to your app's address with `/#/admin` on the end, for example
`https://al-qadys-academy.onrender.com/#/admin`. The first time, it asks you to create an
admin password. Do this straight after the app goes live, because the first person to open
that page sets the password. After that, the same page asks for the password.

From the admin panel you add students by name. Each one gets a short code such as `ABC-234`
and a personal login link; opening the link logs the student in with one tap. Use "Copy
message" to paste a ready-made message into WhatsApp or email.

If you forget the password, add a `TEACHER_PASSWORD` setting in the provider's Environment
page: that password also opens the panel, and from there you can set a new one.

**Make the data permanent.** Student codes and progress are stored in a small database
file. On a free plan that file is erased every time the app restarts, so students would
lose their codes and progress. Before you hand out codes:

1. In Render, open the service and choose a paid instance type (disks are not available
   on the free plan). Check Render's current prices first.
2. Go to **Disks**, add a disk of 1 GB and set its mount path to `/data`.
3. In **Environment**, add `DATA_DIR` with the value `/data`.

The teacher page shows a red warning at the top until this is done.

**What is stored:** each student's name, class, code, the lessons and skills they have
completed, and their reading and listening quiz scores. Their written answers and voice
recordings stay on their own device. Tell students and parents what you keep, and follow
your school's rules on student data.

Codes in `ACCESS_CODES` still work as shared class logins; they appear on the teacher page
under "Shared class codes", with everyone who uses one counted together.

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
- **Student progress is stored on the server** (see step 5), so a student sees the same
  progress on any device after logging in.
- **Keep the repository private** if you do not want others to copy your lessons.

## 6. Sign in with Google (Gmail)

Students can press "Sign in with Google" in place of typing a code, and you can open the
teacher page with your own Gmail. Anyone may sign in, but a new student sees no lessons
until you approve them on the teacher page and choose their class and courses.

**A. Create a Google client ID (free, about ten minutes).**

1. Go to console.cloud.google.com and sign in with your Gmail.
2. Create a project (any name, for example "AlQady Academy").
3. Open **APIs & Services**, then **OAuth consent screen**. Choose **External**, fill in the
   app name and your email, save, and then **publish** the app so that any Google account
   can sign in. Only the basic "email" and "profile" information is requested.
4. Open **Credentials**, choose **Create credentials**, then **OAuth client ID**, with the
   application type **Web application**.
5. Under **Authorised JavaScript origins**, add your site's address exactly, with no path
   and no slash at the end: `https://al-qadys-academy.onrender.com`
6. Create it and copy the **Client ID**. It ends in `.apps.googleusercontent.com`. You do
   not need the client secret.

**B. Tell the app (Render, Environment).** Add two settings and save:

- `GOOGLE_CLIENT_ID`: the client ID you copied.
- `TEACHER_EMAILS`: your own Gmail address. For several teachers, separate with commas.

**C. Use it.**

- You: open `/#/teacher` and press "Sign in with Google".
- Students: press "Sign in with Google" on the login page. The first time, they are told
  that their account is waiting for approval.
- You: on the teacher page, waiting students appear at the top with a "Waiting" label.
  Press **Approve**, choose the class and courses, and they can sign in.

Personal codes still work alongside Google. Approved Google students also have a code in
the table, which they can use on a device where they are not signed in to Google.

The app stores each Google student's name and email address. As with codes, this data is
erased at each restart unless you have added the permanent disk from step 5.
