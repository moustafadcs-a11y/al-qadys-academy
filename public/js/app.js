(() => {
  'use strict';

  // ------------------------------------------------------------ helpers
  const app = document.getElementById('app');
  const modalRoot = document.getElementById('modal');
  const accessRoot = document.getElementById('access');

  const store = {
    get(key, fallback) {
      try {
        const value = localStorage.getItem(key);
        return value == null ? fallback : JSON.parse(value);
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* storage unavailable */ }
    },
  };

  const state = {
    courses: [],
    index: {},                       // lessonId -> { course, unit, lesson, prev, next, number }
    session: { unlocked: false },
    token: store.get('ec.token', null),
    done: store.get('ec.done', {}),
    answers: store.get('ec.answers', {}),
    skills: store.get('ec.skills', {}),  // lessonId -> { r, l, s, w }
    chats: {},                       // lessonId -> [{ role, content, error }]
    practice: {},                    // lessonId -> [questions]
    pendingTutor: null,
  };

  function h(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (key === 'value') node.value = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    const add = (kid) => {
      if (kid == null || kid === false) return;
      if (Array.isArray(kid)) kid.forEach(add);
      else node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    };
    kids.forEach(add);
    return node;
  }

  function icon(name) {
    const paths = {
      lock: 'M6 10V7a6 6 0 1 1 12 0v3h1a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h1zm2 0h8V7a4 4 0 0 0-8 0v3z',
      open: 'M8 10V7a4 4 0 0 1 7.5-2l1.8-1A6 6 0 0 0 6 7v3H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2H8z',
      play: 'M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z',
      stop: 'M6 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
      check: 'M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6 11-11-1.4-1.4z',
    };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', paths[name]);
    path.setAttribute('fill', 'currentColor');
    svg.append(path);
    return svg;
  }

  async function api(path, options) {
    const opts = Object.assign({ headers: {} }, options);
    if (state.token) opts.headers.Authorization = 'Bearer ' + state.token;
    if (opts.body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
      opts.method = opts.method || 'POST';
    }
    try {
      const res = await fetch(path, opts);
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } catch (e) {
      return { ok: false, status: 0, data: { error: 'Could not reach the server. Check your connection.' } };
    }
  }

  const canOpen = (courseId) => {
    const s = state.session;
    return !!s.unlocked && (s.courses || ['*']).some((c) => c === '*' || c === courseId);
  };
  const fullName = (course) => (course.title.indexOf(course.year) === 0 ? course.title : course.year + ' ' + course.title);
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const courseTone = (course) => ({ 'year9': 'gold', 'y10-9270': 'blue', 'y10-9280': 'green', 'ielts': 'navy' }[course.id] || 'navy');
  const sourceKind = (source) => source.type.split(':')[0];

  const shuffle = (list) => {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  };
  const norm = (text) => text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();

  // ---- four skills progress
  const SKILLS = [
    { id: 'r', label: 'Reading', tab: 'source' },
    { id: 'l', label: 'Listening', tab: 'listening' },
    { id: 's', label: 'Speaking', tab: 'speaking' },
    { id: 'w', label: 'Writing', tab: 'questions' },
  ];
  function markSkill(lessonId, skill) {
    const entry = state.skills[lessonId] || (state.skills[lessonId] = {});
    if (entry[skill]) return;
    entry[skill] = true;
    store.set('ec.skills', state.skills);
    pushProgress({ lesson: lessonId, skill });
    document.querySelectorAll('[data-skill="' + lessonId + ':' + skill + '"]').forEach((n) => n.classList.add('on'));
  }
  function skillDots(lessonId) {
    const entry = state.skills[lessonId] || {};
    return h('span', { class: 'skills', title: 'Reading, Listening, Speaking, Writing' }, SKILLS.map((k) =>
      h('span', { class: 'skill' + (entry[k.id] ? ' on' : ''), 'data-skill': lessonId + ':' + k.id, 'aria-label': k.label + (entry[k.id] ? ' done' : ' not done yet') }, k.label[0])));
  }

  // things to stop when the page changes (timers, microphone)
  let cleanups = [];

  function buildIndex() {
    state.index = {};
    for (const course of state.courses) {
      const flat = [];
      course.units.forEach((unit) => unit.lessons.forEach((lesson) => flat.push({ course, unit, lesson })));
      flat.forEach((item, i) => {
        item.number = i + 1;
        item.prev = flat[i - 1] || null;
        item.next = flat[i + 1] || null;
        state.index[item.lesson.id] = item;
      });
      course.lessonCount = flat.length;
    }
  }

  function courseProgress(course) {
    let done = 0;
    course.units.forEach((u) => u.lessons.forEach((l) => { if (state.done[l.id]) done += 1; }));
    return { done, total: course.lessonCount, pct: course.lessonCount ? Math.round((done / course.lessonCount) * 100) : 0 };
  }

  // ------------------------------------------------------------- access
  function renderAccess() {
    accessRoot.replaceChildren();
    document.body.classList.toggle('guest', !state.session.unlocked);
    if (state.session.unlocked) {
      accessRoot.append(
        h('span', { class: 'chip', title: 'Logged in' + (state.session.group ? ' · ' + state.session.group : '') }, icon('open'),
          h('span', { class: 'who' }, state.session.label || 'Logged in')),
        h('button', { class: 'linkbtn', onclick: lockAgain }, 'Log out'),
      );
    }
  }

  function lockAgain() {
    state.token = null;
    state.session = { unlocked: false };
    state.practice = {};
    state.chats = {};
    state.ready = false;
    store.set('ec.token', null);
    renderAccess();
    route();
  }

  // ---- accounts: each student logs in with a personal code; progress is saved to the server
  function adoptUser() {
    // A different student on this device starts with a clean slate.
    if (store.get('ec.uid', null) === state.session.id) return;
    state.done = {}; state.skills = {}; state.answers = {};
    store.set('ec.done', {}); store.set('ec.skills', {}); store.set('ec.answers', {});
    store.set('ec.uid', state.session.id);
  }

  function pushProgress(body) {
    if (state.token) api('/api/progress', { body });
  }

  async function loadContent() {
    state.loadError = false;
    const content = await api('/api/content');
    if (content.status === 401 || (content.ok && content.data.locked)) {
      state.token = null; store.set('ec.token', null);
      state.session = { unlocked: false }; state.ready = false;
      return;
    }
    if (!content.ok) { state.loadError = true; state.ready = false; return; }
    state.courses = content.data.courses;
    buildIndex();
    state.ready = true;
    const saved = await api('/api/progress');
    if (saved.ok) {
      Object.entries(saved.data.lessons || {}).forEach(([id, item]) => {
        if (item.done) state.done[id] = true;
        const entry = state.skills[id] || (state.skills[id] = {});
        ['r', 'l', 's', 'w'].forEach((k) => { if (item[k]) entry[k] = true; });
      });
      store.set('ec.done', state.done);
      store.set('ec.skills', state.skills);
    }
  }

  async function finishLogin(data) {
    state.token = data.token;
    store.set('ec.token', state.token);
    state.session = data;
    adoptUser();
    await loadContent();
    renderAccess();
    route();
  }

  // ---- Sign in with Google (shown only when the app has a Google client id)
  let googleScript = null;
  function loadGoogle() {
    if (window.google && window.google.accounts) return Promise.resolve(true);
    if (!googleScript) {
      googleScript = new Promise((resolve) => {
        const tag = document.createElement('script');
        tag.src = 'https://accounts.google.com/gsi/client';
        tag.async = true;
        tag.onload = () => resolve(true);
        tag.onerror = () => resolve(false);
        document.head.append(tag);
      });
    }
    return googleScript;
  }

  function googleButton(want, onResult) {
    if (!state.google) return null;
    const holder = h('div', { class: 'gbtn' });
    loadGoogle().then((ok) => {
      if (!ok || !window.google || !window.google.accounts) {
        holder.textContent = 'Google sign-in could not be loaded. Use a code, or try again later.';
        return;
      }
      window.google.accounts.id.initialize({ client_id: state.google, callback: async (response) => {
        onResult(await api('/api/google', { body: { credential: response.credential, want } }));
      } });
      window.google.accounts.id.renderButton(holder, { theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', width: 280 });
    });
    return holder;
  }

  function loginView() {
    if (state.loadError) {
      return h('div', { class: 'login' }, h('div', { class: 'card login-card' },
        h('h1', null, 'Something went wrong'),
        h('p', null, 'The lessons could not be loaded. Check your internet connection, then try again.'),
        h('button', { class: 'btn', onclick: () => location.reload() }, 'Try again')));
    }
    const input = h('input', { type: 'text', id: 'login-code', placeholder: 'ABC-234', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: '24' });
    const err = h('p', { class: 'err', role: 'alert' }, state.joinError || '');
    state.joinError = '';
    const submit = h('button', { class: 'btn', type: 'submit' }, 'Log in');
    const form = h('form', { class: 'card login-card', onsubmit: async (e) => {
      e.preventDefault();
      const code = input.value.trim();
      if (!code) { err.textContent = 'Type the code your teacher gave you.'; return; }
      submit.disabled = true;
      submit.textContent = 'Checking…';
      const res = await api('/api/unlock', { body: { code } });
      if (!res.ok) {
        submit.disabled = false;
        submit.textContent = 'Log in';
        err.textContent = res.data.error || 'That code did not work.';
        input.select();
        return;
      }
      await finishLogin(res.data);
    } },
      h('div', { class: 'login-mark' }, 'AQ'),
      h('h1', null, "AlQady's Academy"),
      h('p', { class: 'login-tag' }, 'Learn. Excel. Inspire.'),
      googleButton('student', async (res) => {
        if (res.ok && res.data.teacherToken) {
          teacher.token = res.data.teacherToken;
          store.set('ec.teacher', teacher.token);
          location.hash = '#/teacher';
        } else if (res.ok && res.data.pending) {
          err.className = 'login-wait';
          err.textContent = 'Thank you, ' + res.data.name + '. Your account is waiting for your teacher to approve it. Sign in again after they have approved you.';
        } else if (res.ok && res.data.token) {
          await finishLogin(res.data);
        } else {
          err.className = 'err';
          err.textContent = res.data.error || 'Google sign-in did not work. Please try again.';
        }
      }),
      state.google ? h('p', { class: 'login-or' }, 'or use a code') : null,
      h('label', { for: 'login-code' }, 'Your code'),
      input, err, submit,
      h('p', { class: 'login-help' }, 'Your teacher gives you a code or a personal link. Keep it private: it saves your work under your name.'));
    setTimeout(() => input.focus(), 0);
    return h('div', { class: 'login' }, form,
      h('p', { class: 'login-foot' }, h('a', { href: '#/admin' }, 'Admin panel')));
  }

  function openUnlock(message) {
    const input = h('input', { type: 'text', placeholder: 'ABC-234', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'aria-label': 'Access code', maxlength: '24' });
    const err = h('p', { class: 'err', role: 'alert' });
    const submit = h('button', { class: 'btn', type: 'submit' }, 'Unlock');
    const close = () => { modalRoot.replaceChildren(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };

    const form = h('form', {
      class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'unlock-title',
      onsubmit: async (e) => {
        e.preventDefault();
        const code = input.value.trim();
        if (!code) { err.textContent = 'Type the code your teacher gave you.'; return; }
        submit.disabled = true;
        submit.textContent = 'Checking…';
        const res = await api('/api/unlock', { body: { code } });
        submit.disabled = false;
        submit.textContent = 'Unlock';
        if (!res.ok) { err.textContent = res.data.error || 'That code did not work.'; input.select(); return; }
        state.token = res.data.token;
        store.set('ec.token', state.token);
        state.session = res.data;
        close();
        renderAccess();
        route();
      },
    },
      h('h2', { id: 'unlock-title' }, 'Enter your access code'),
      h('p', null, message || 'Your teacher gives you this code. It opens extra practice and the AI tutor for each lesson.'),
      input, err,
      h('div', { class: 'actions' },
        h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Cancel'), submit));

    modalRoot.replaceChildren(h('div', { class: 'overlay', onmousedown: (e) => { if (e.target === e.currentTarget) close(); } }, form));
    document.addEventListener('keydown', onKey);
    input.focus();
  }

  function lockBox(course, title, text) {
    const wrongCourse = state.session.unlocked && !canOpen(course.id);
    return h('div', { class: 'card lockbox' },
      h('div', { class: 'big' }, icon('lock')),
      h('h2', null, title),
      h('p', null, wrongCourse
        ? 'Your access code does not include ' + fullName(course) + '. Ask your teacher for a code for this course.'
        : text),
      h('button', { class: 'btn', onclick: () => openUnlock() }, icon('lock'), wrongCourse ? 'Use a different code' : 'Enter access code'));
  }

  // --------------------------------------------------------------- views
  function crumbs(...parts) {
    const out = [];
    parts.forEach((part, i) => {
      if (i) out.push(h('span', { 'aria-hidden': 'true' }, '›'));
      out.push(part.href ? h('a', { href: part.href }, part.text) : h('span', null, part.text));
    });
    return h('nav', { class: 'crumbs', 'aria-label': 'Breadcrumb' }, out);
  }

  function progressBar(course) {
    const p = courseProgress(course);
    return h('div', null,
      h('div', { class: 'progress-label' }, h('span', null, plural(p.total, 'lesson')), h('span', null, p.done + ' of ' + p.total + ' complete')),
      h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': p.pct, 'aria-valuemin': '0', 'aria-valuemax': '100' },
        h('span', { style: 'width:' + p.pct + '%' })));
  }

  function homeView() {
    const cards = state.courses.map((course, i) =>
      h('a', { class: 'card course-card c' + (i + 1), href: '#/course/' + course.id },
        h('div', { class: 'tags' },
          h('span', { class: 'tag navy' }, course.year),
          h('span', { class: 'tag ' + courseTone(course) }, course.code)),
        h('h3', null, course.title),
        h('span', { class: 'sub' }, course.subtitle),
        h('p', { class: 'desc' }, course.description),
        progressBar(course)));

    const feature = (glyph, title, text, locked) =>
      h('div', { class: 'card feature' + (locked ? ' locked' : '') },
        h('div', { class: 'ficon' }, locked ? icon(state.session.unlocked ? 'open' : 'lock') : glyph),
        h('h3', null, title), h('p', null, text));

    return h('div', null,
      h('section', { class: 'hero photo' },
        h('p', { class: 'eyebrow' }, "AlQady's Academy · Year 9 · Year 10 · OxfordAQA 9270 and 9280 · IELTS"),
        h('h1', null, 'English lessons, organised lesson by lesson'),
        h('p', null, 'Every lesson practises reading, listening, speaking and writing with activities you can check straight away. Your progress is saved to your account, with extra practice and an AI tutor in each lesson.'),
        h('div', { class: 'hero-actions' },
          h('a', { class: 'btn gold', href: '#/course/' + state.courses[0].id }, 'Start learning'),
          h('a', { class: 'btn ghost', href: '#/library' }, 'Browse the library'))),
      h('section', { class: 'section' },
        h('div', { class: 'section-head' }, h('h2', null, 'Courses')),
        h('div', { class: 'grid three' }, cards)),
      h('section', { class: 'section' },
        h('div', { class: 'section-head' }, h('h2', null, 'What is inside each lesson')),
        h('div', { class: 'grid four' },
          feature('Aa', 'Teaching notes', 'Objectives, key ideas and vocabulary explained in plain English.'),
          feature('♪', 'Four skills', 'Read and check, listen and answer, record yourself speaking, then write.'),
          feature('✎', 'Exam-style questions', 'Write your answer, then check it against the marking guidance.'),
          feature('', 'Extra practice and AI tutor', 'Included with your login. Get hints and feedback on your own answers.', true))));
  }

  function courseView(course) {
    const units = course.units.map((unit, ui) =>
      h('section', { class: 'unit' },
        h('div', { class: 'unit-head' },
          h('span', { class: 'unit-num' }, 'Topic ' + (ui + 1)),
          h('h2', null, unit.title),
          h('p', null, unit.description)),
        h('div', { class: 'card rows' }, unit.lessons.map((lesson) => {
          const item = state.index[lesson.id];
          const done = !!state.done[lesson.id];
          return h('a', { class: 'row' + (done ? ' done' : ''), href: '#/lesson/' + lesson.id },
            h('span', { class: 'row-num' }, done ? icon('check') : item.number),
            h('span', { class: 'row-main' }, h('strong', null, lesson.title), h('span', null, lesson.summary)),
            h('span', { class: 'row-meta' },
              skillDots(lesson.id),
              lesson.book ? h('span', { class: 'tag gold' }, 'Book p. ' + lesson.book.pages.replace('-', '–')) : null,
              h('span', { class: 'tag' }, lesson.minutes + ' min'),
              h('span', { class: 'tag' }, plural(lesson.questions.length, 'question'))),
            h('span', { class: 'row-arrow', 'aria-hidden': 'true' }, '›'));
        }))));

    return h('div', null,
      crumbs({ text: 'Courses', href: '#/' }, { text: fullName(course) }),
      h('header', { class: 'page-head' },
        h('div', { class: 'tags' },
          h('span', { class: 'tag navy' }, course.year),
          h('span', { class: 'tag ' + courseTone(course) }, course.subtitle + ' · ' + course.code)),
        h('h1', null, course.title),
        h('p', { class: 'lead' }, course.description)),
      h('div', { class: 'exam' }, course.exam.map((e) => h('div', { class: 'card' }, h('strong', null, e.paper), h('span', null, e.detail)))),
      h('div', { style: 'max-width:340px;margin-top:18px' }, progressBar(course)),
      units);
  }

  // ---- lesson tabs
  const TABS = [
    { id: 'learn', label: 'Learn' },
    { id: 'source', label: 'Reading' },
    { id: 'listening', label: 'Listening' },
    { id: 'speaking', label: 'Speaking' },
    { id: 'questions', label: 'Writing' },
    { id: 'practice', label: 'Extra practice', locked: true },
    { id: 'tutor', label: 'AI tutor', locked: true },
  ];

  function bookNote(lesson) {
    if (!lesson.book) return null;
    return h('div', { class: 'booknote' },
      h('div', { class: 'booknote-page' }, h('small', null, 'Student Book'), h('strong', null, 'p. ' + lesson.book.pages.replace('-', '–'))),
      h('div', null, h('strong', null, lesson.book.section), h('p', null, lesson.book.task)));
  }

  function learnTab(ctx) {
    const lesson = ctx.lesson;
    return h('div', null,
      bookNote(lesson),
      h('section', { class: 'card panel' },
        h('h2', null, 'By the end of this lesson you can'),
        h('ul', { class: 'objectives' }, lesson.objectives.map((o) => h('li', null, o)))),
      h('section', { class: 'card panel' },
        h('h2', null, 'Key ideas'),
        lesson.notes.map((n) => h('div', { class: 'idea' }, h('h3', null, n.heading), h('p', null, n.body)))),
      h('section', { class: 'card panel' },
        h('h2', null, 'Key vocabulary'),
        h('table', { class: 'vocab' }, h('tbody', null,
          (lesson.vocab || []).map((v) => h('tr', null, h('td', null, v.term), h('td', null, v.meaning)))))),
      (lesson.vocab || []).length > 1 ? h('section', { class: 'card panel' },
        h('h2', null, 'Match the words'),
        h('p', { class: 'act-intro' }, 'Choose a word, then choose its meaning.'),
        vocabMatch(lesson.vocab)) : null,
      outcomesCard(ctx),
      h('div', { class: 'pager' },
        h('span'),
        h('a', { class: 'btn', href: '#/lesson/' + lesson.id + '/source' }, 'Next: reading ›')));
  }

  // -- read-aloud for listening and speaking sources
  let speaking = false;
  function stopSpeech() {
    speaking = false;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }

  function playSource(text, onEnd, rate) {
    stopSpeech();
    const synth = window.speechSynthesis;
    const voices = synth.getVoices().filter((v) => /^en/i.test(v.lang));
    const british = voices.filter((v) => /en[-_]GB/i.test(v.lang));
    const pool = british.length ? british : voices;
    const speakers = {};
    const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
    speaking = true;
    lines.forEach((line, i) => {
      const match = line.match(/^([A-Z][A-Za-z ]{1,18}):\s+(.*)$/);
      const utter = new SpeechSynthesisUtterance(match ? match[2] : line);
      utter.lang = 'en-GB';
      utter.rate = rate || 0.92;
      if (match) {
        if (!(match[1] in speakers)) speakers[match[1]] = Object.keys(speakers).length;
        const n = speakers[match[1]];
        if (pool.length > 1) utter.voice = pool[n % pool.length];
        utter.pitch = n % 2 ? 1.25 : 0.95;
      } else if (pool.length) {
        utter.voice = pool[0];
      }
      if (i === lines.length - 1) utter.onend = () => { if (speaking) { speaking = false; onEnd(); } };
      synth.speak(utter);
    });
  }

  function sourceBody(text) {
    return h('div', { class: 'source-text' }, text.split(/\n\n+/).map((para) => {
      const trimmed = para.trim();
      if (/^[A-Z][A-Z :'-]{3,}$/.test(trimmed.split('\n')[0]) && trimmed.length < 60) return h('p', { class: 'label' }, trimmed);
      if (trimmed.indexOf('\n') < 0 && trimmed.length < 70 && /\?$/.test(trimmed) && !/^[A-Z][A-Za-z ]{1,18}:\s/.test(trimmed)) {
        return h('p', { class: 'subq' }, trimmed);
      }
      const lines = trimmed.split('\n');
      const out = [];
      lines.forEach((line, i) => {
        if (i) out.push(h('br'));
        const match = line.match(/^([A-Z][A-Za-z ]{1,18}):\s+(.*)$/);
        if (match) out.push(h('span', { class: 'speaker' }, match[1] + ': '), match[2]);
        else out.push(line);
      });
      return h('p', null, out);
    }));
  }

  function sourceTab(ctx) {
    const source = ctx.lesson.source;
    const isListening = /^Listening/.test(source.type);
    const body = sourceBody(source.text);
    const blocks = [];

    if (source.listening) {
      const canSpeak = 'speechSynthesis' in window;
      const button = h('button', { class: 'btn', disabled: !canSpeak });
      const setLabel = (playing) => button.replaceChildren(icon(playing ? 'stop' : 'play'), playing ? 'Stop' : 'Listen');
      setLabel(false);
      button.addEventListener('click', () => {
        if (speaking) { stopSpeech(); setLabel(false); return; }
        setLabel(true);
        playSource(source.text, () => setLabel(false));
      });
      blocks.push(h('div', { class: 'listen' }, button,
        h('p', null, !canSpeak ? 'Your browser cannot read text aloud. Read the transcript instead.'
          : isListening ? 'Listen twice and answer the questions before you open the transcript.'
          : 'Listen to the model conversation, then practise saying the answers aloud.')));
    }

    if (isListening) {
      body.hidden = true;
      const toggle = h('button', { class: 'btn ghost small', onclick: () => {
        body.hidden = !body.hidden;
        toggle.textContent = body.hidden ? 'Show transcript' : 'Hide transcript';
      } }, 'Show transcript');
      blocks.push(h('p', { style: 'margin-bottom:16px' }, toggle));
    }

    return h('div', null,
      bookNote(ctx.lesson),
      h('article', { class: 'card panel' },
        h('div', { class: 'source-meta' },
          h('span', { class: 'tag ' + courseTone(ctx.course) }, source.type),
          source.theme ? h('span', { class: 'tag' }, source.theme) : null),
        h('h2', null, source.title),
        blocks, body,
        h('p', { class: 'attribution' }, source.attribution)),
      (ctx.lesson.check || []).length ? h('section', { class: 'card panel' },
        h('h2', null, 'Check your understanding'),
        h('p', { class: 'act-intro' }, 'Answer each question. You get feedback straight away.'),
        quiz(ctx.lesson.check, (right, total) => {
          pushProgress({ lesson: ctx.lesson.id, score: { kind: 'read', right, total } });
          if (right * 2 >= total) markSkill(ctx.lesson.id, 'r');
        })) : null,
      h('div', { class: 'pager' },
        h('a', { class: 'btn ghost', href: '#/lesson/' + ctx.lesson.id + '/learn' }, '‹ Back to notes'),
        h('a', { class: 'btn', href: '#/lesson/' + ctx.lesson.id + '/listening' }, 'Next: listening ›')));
  }

  // ---- interactive activities
  function quiz(items, onDone) {
    const holder = h('div', { class: 'quiz' });
    const build = () => {
      let answered = 0;
      let right = 0;
      const score = h('div', { class: 'quiz-score', role: 'status', hidden: true });
      const settle = (ok) => {
        answered += 1;
        if (ok) right += 1;
        if (answered < items.length) return;
        score.hidden = false;
        score.replaceChildren(
          h('span', null, 'You got ' + right + ' of ' + items.length + '. ' + (right === items.length ? 'Excellent work.' : 'Read the explanations, then try again.')),
          right === items.length ? null : h('button', { class: 'btn small', type: 'button', onclick: build }, 'Try again'));
        if (onDone) onDone(right, items.length);
      };
      holder.replaceChildren(...items.map((item, i) => {
        const why = h('p', { class: 'why', hidden: true });
        const finish = (ok, correct) => {
          why.hidden = false;
          why.className = 'why ' + (ok ? 'good' : 'bad');
          why.textContent = (ok ? 'Correct. ' : 'Not quite. The answer is: ' + correct + '. ') + (item.why || '');
          settle(ok);
        };
        let control;
        if (item.gap) {
          const input = h('input', { type: 'text', class: 'gap-input', 'aria-label': 'Your answer', autocomplete: 'off', spellcheck: 'false', placeholder: 'Type your answer' });
          const check = h('button', { class: 'btn small', type: 'submit' }, 'Check');
          control = h('form', { class: 'gap-form', onsubmit: (e) => {
            e.preventDefault();
            if (!input.value.trim() || input.disabled) return;
            const ok = item.gap.some((g) => norm(g) === norm(input.value));
            input.disabled = true;
            check.disabled = true;
            input.classList.add(ok ? 'good' : 'bad');
            finish(ok, item.gap[0]);
          } }, input, check);
        } else {
          const isTf = 'tf' in item;
          const correct = isTf ? (item.tf ? 'True' : 'False') : item.options[item.answer || 0];
          const shown = isTf ? ['True', 'False'] : shuffle(item.options);
          const buttons = shown.map((text) => h('button', { class: 'opt', type: 'button', onclick: (e) => {
            buttons.forEach((b) => { b.disabled = true; if (b.textContent === correct) b.classList.add('good'); });
            const ok = text === correct;
            if (!ok) e.currentTarget.classList.add('bad');
            finish(ok, correct);
          } }, text));
          control = h('div', { class: 'opts' + (isTf ? ' tf' : '') }, buttons);
        }
        return h('div', { class: 'quiz-item' },
          h('p', { class: 'quiz-q' }, h('small', null, String(i + 1)), item.q),
          control, why);
      }), score);
    };
    build();
    return holder;
  }

  function vocabMatch(vocab) {
    const status = h('p', { class: 'quiz-score', role: 'status', hidden: true });
    let chosen = null;
    let left = vocab.length;
    const terms = shuffle(vocab).map((v) => h('button', { class: 'pair term', type: 'button', onclick: (e) => {
      terms.forEach((t) => t.classList.remove('sel'));
      chosen = { v, node: e.currentTarget };
      e.currentTarget.classList.add('sel');
    } }, v.term));
    const meanings = shuffle(vocab).map((v) => h('button', { class: 'pair', type: 'button', onclick: (e) => {
      const node = e.currentTarget;
      if (!chosen) { status.hidden = false; status.textContent = 'Choose a word on the left first.'; return; }
      if (chosen.v === v) {
        [node, chosen.node].forEach((n) => { n.classList.remove('sel'); n.classList.add('good'); n.disabled = true; });
        chosen = null;
        left -= 1;
        status.hidden = left > 0;
        if (!left) status.textContent = 'All matched. Well done.';
      } else {
        node.classList.add('bad');
        setTimeout(() => node.classList.remove('bad'), 700);
        status.hidden = false;
        status.textContent = 'Not that one. Try another meaning.';
      }
    } }, v.meaning));
    return h('div', null, h('div', { class: 'match' }, h('div', null, terms), h('div', null, meanings)), status);
  }

  function pickSentence(text) {
    const plain = text.split(/\n+/).map((line) => line.replace(/^[A-Z][A-Za-z ]{1,18}:\s+/, '').trim())
      .filter((line) => line && !/^[A-Z][A-Z :'-]{3,}$/.test(line)).join(' ');
    const sentences = (plain.match(/[^.!?]+[.!?]+/g) || []).map((x) => x.trim());
    const size = (x) => x.split(/\s+/).length;
    return sentences.find((x) => size(x) >= 7 && size(x) <= 14 && !/["'‘’()\-:;]/.test(x))
      || sentences.find((x) => size(x) >= 6 && size(x) <= 16) || sentences[0] || '';
  }

  function dictation(sentence) {
    const input = h('input', { type: 'text', class: 'dict-input', 'aria-label': 'Type the sentence you hear', autocomplete: 'off', spellcheck: 'false', placeholder: 'Type the sentence you hear' });
    const result = h('div', { class: 'dict-result', role: 'status' });
    const play = h('button', { class: 'btn ghost small', type: 'button', disabled: !('speechSynthesis' in window),
      onclick: () => playSource(sentence, () => {}, 0.8) }, icon('play'), 'Play the sentence');
    const form = h('form', { class: 'gap-form', onsubmit: (e) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      const want = sentence.split(/\s+/);
      const got = norm(input.value).split(' ');
      const key = want.map((w) => norm(w));
      // longest common subsequence, to line the typed words up with the sentence
      const table = key.map(() => got.map(() => 0));
      const cell = (i, j) => (i < 0 || j < 0 ? 0 : table[i][j]);
      key.forEach((w, i) => got.forEach((g, j) => {
        table[i][j] = w === g ? cell(i - 1, j - 1) + 1 : Math.max(cell(i - 1, j), cell(i, j - 1));
      }));
      const hit = key.map(() => false);
      let i = key.length - 1;
      let j = got.length - 1;
      while (i >= 0 && j >= 0) {
        if (key[i] === got[j]) { hit[i] = true; i -= 1; j -= 1; }
        else if (cell(i - 1, j) >= cell(i, j - 1)) i -= 1;
        else j -= 1;
      }
      const count = hit.filter(Boolean).length;
      result.replaceChildren(
        h('p', null, h('strong', null, 'You heard ' + count + ' of ' + want.length + ' words. '), count === want.length ? 'Perfect.' : 'Words in red were missed. Play it again and listen for them.'),
        h('p', null, want.map((w, n) => h('span', { class: hit[n] ? 'hit' : 'miss' }, w))));
    } }, input, h('button', { class: 'btn small', type: 'submit' }, 'Check'));
    return h('div', null, h('p', { style: 'margin-bottom:12px' }, play), form, result);
  }

  function outcomesCard(ctx) {
    const codes = ctx.lesson.outcomes || [];
    const names = ctx.course.outcomes || {};
    if (!codes.length) return null;
    return h('section', { class: 'card panel' },
      h('h2', null, 'Curriculum outcomes'),
      h('p', { class: 'act-intro' }, ctx.course.outcomesNote || 'This lesson works towards these learning outcomes.'),
      h('ul', { class: 'outcomes' }, codes.map((code) => h('li', null, h('b', null, code), h('span', null, names[code] || '')))));
  }

  function listeningTab(ctx) {
    const lesson = ctx.lesson;
    const source = lesson.source;
    const own = lesson.listening;
    const data = own || { title: source.title, text: source.text, questions: [] };
    const canSpeak = 'speechSynthesis' in window;
    const body = sourceBody(data.text);
    body.hidden = true;

    const speed = h('select', { 'aria-label': 'Speed' }, h('option', { value: '0.92' }, 'Normal speed'), h('option', { value: '0.75' }, 'Slow'));
    const button = h('button', { class: 'btn', disabled: !canSpeak });
    const setLabel = (playing) => button.replaceChildren(icon(playing ? 'stop' : 'play'), playing ? 'Stop' : 'Listen');
    setLabel(false);
    button.addEventListener('click', () => {
      if (speaking) { stopSpeech(); setLabel(false); return; }
      setLabel(true);
      playSource(data.text, () => setLabel(false), parseFloat(speed.value));
    });
    const toggle = h('button', { class: 'btn ghost small', onclick: () => {
      body.hidden = !body.hidden;
      toggle.textContent = body.hidden ? 'Show transcript' : 'Hide transcript';
    } }, 'Show transcript');
    const sentence = pickSentence(data.text);
    const hasQuiz = (data.questions || []).length > 0;

    return h('div', null,
      h('section', { class: 'card panel' },
        h('div', { class: 'source-meta' }, h('span', { class: 'tag blue' }, 'Listening'),
          own ? null : h('span', { class: 'tag' }, 'Read aloud from the lesson source')),
        h('h2', null, data.title),
        h('div', { class: 'player' }, button, speed,
          h('p', null, canSpeak ? 'Listen twice. Answer the questions before you open the transcript.'
            : 'Your browser cannot read text aloud. Open the transcript and read it instead.')),
        hasQuiz ? quiz(data.questions, (right, total) => {
          pushProgress({ lesson: lesson.id, score: { kind: 'listen', right, total } });
          if (right * 2 >= total) markSkill(lesson.id, 'l');
        }) : null,
        h('p', { style: 'margin-top:16px' }, toggle),
        body),
      sentence ? h('section', { class: 'card panel' },
        h('h2', null, 'Dictation'),
        h('p', { class: 'act-intro' }, 'Listen to one sentence and type exactly what you hear.'),
        (() => {
          const node = dictation(sentence);
          if (!hasQuiz) node.addEventListener('submit', () => markSkill(lesson.id, 'l'));
          return node;
        })()) : null,
      h('div', { class: 'pager' },
        h('a', { class: 'btn ghost', href: '#/lesson/' + lesson.id + '/source' }, '‹ Back to reading'),
        h('a', { class: 'btn', href: '#/lesson/' + lesson.id + '/speaking' }, 'Next: speaking ›')));
  }

  function speakingTab(ctx) {
    const lesson = ctx.lesson;
    const open = canOpen(ctx.course.id);
    const data = lesson.speaking || {
      prompt: 'Talk for one minute about what you have learned in this lesson: ' + lesson.title + '.',
      points: lesson.objectives.slice(0, 3),
      starters: ['In this lesson I learned that…', 'One example from the text is…', 'The most useful idea for me is…'],
    };
    const target = data.seconds || 60;
    const clockText = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    const clock = h('span', { class: 'clock' }, clockText(0));
    const status = h('p', null, 'Plan for 30 seconds, then press Record and speak for ' + (target >= 60 ? plural(Math.round(target / 60), 'minute') : target + ' seconds') + '. Your recording stays on this device.');
    const audio = h('audio', { controls: true, hidden: true });
    const button = h('button', { class: 'btn rec', type: 'button' }, 'Record');
    let recorder = null;
    let stream = null;
    let timer = null;
    let seconds = 0;

    const stop = () => {
      if (timer) { clearInterval(timer); timer = null; }
      clock.classList.remove('live');
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      else if (stream) stream.getTracks().forEach((t) => t.stop());
      button.textContent = 'Record again';
      button.classList.add('rec');
    };
    cleanups.push(() => {
      if (timer) clearInterval(timer);
      if (stream) stream.getTracks().forEach((t) => t.stop());
    });

    button.addEventListener('click', async () => {
      if (timer) { stop(); return; }
      stopSpeech();
      stream = null;
      recorder = null;
      try {
        if (navigator.mediaDevices && window.MediaRecorder) stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e) { stream = null; }
      if (stream) {
        const chunks = [];
        const live = stream;
        recorder = new MediaRecorder(live);
        recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        recorder.onstop = () => {
          live.getTracks().forEach((t) => t.stop());
          audio.src = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
          audio.hidden = false;
          status.textContent = 'Listen to yourself, then tick the checklist below.';
        };
        recorder.start();
        status.textContent = 'Recording… speak now. Press Stop when you finish.';
      } else {
        status.textContent = 'The microphone is not available, so nothing is being recorded. Speak aloud and use the timer.';
      }
      seconds = 0;
      clock.textContent = clockText(0);
      clock.classList.remove('hit');
      clock.classList.add('live');
      button.textContent = 'Stop';
      button.classList.remove('rec');
      timer = setInterval(() => {
        seconds += 1;
        clock.textContent = clockText(seconds);
        if (seconds === target) { clock.classList.remove('live'); clock.classList.add('hit'); }
        if (seconds >= target + 60) stop();
      }, 1000);
    });

    const checklist = ['I spoke for the full time without long pauses', 'I covered every point in the task',
      'I used at least two of the key words', 'I spoke clearly and in full sentences'];
    const saved = (state.skills[lesson.id] || {}).checks || [];
    const boxes = checklist.map((text, i) => {
      const box = h('input', { type: 'checkbox' });
      box.checked = !!saved[i];
      box.addEventListener('change', () => {
        const entry = state.skills[lesson.id] || (state.skills[lesson.id] = {});
        entry.checks = boxes.map((b) => b.input.checked);
        store.set('ec.skills', state.skills);
        if (entry.checks.every(Boolean)) markSkill(lesson.id, 's');
      });
      return { input: box, node: h('label', null, box, h('span', null, text)) };
    });

    const notes = answerBox(lesson.id + ':s', 'Write your plan, or type what you said. It is saved on this device.');
    const feedback = h('button', { class: 'btn small', onclick: () => {
      if (!open) { openUnlock('Enter your access code to get AI tutor feedback on your speaking.'); return; }
      if (!notes.box.value.trim()) { notes.box.focus(); return; }
      state.pendingTutor = { lessonId: lesson.id,
        text: 'Please give me feedback on my speaking task: "' + data.prompt + '"\n\nThis is what I said (typed up):\n' + notes.box.value.trim() };
      location.hash = '#/lesson/' + lesson.id + '/tutor';
    } }, open ? null : icon('lock'), 'Get tutor feedback');

    return h('div', null,
      h('section', { class: 'card panel' },
        h('div', { class: 'source-meta' }, h('span', { class: 'tag gold' }, 'Speaking'),
          h('span', { class: 'tag' }, target >= 60 ? plural(Math.round(target / 60), 'minute') : target + ' seconds')),
        h('p', { class: 'speak-task' }, data.prompt),
        h('div', { class: 'speak-cols' },
          h('div', null, h('h3', null, 'Include'), h('ul', null, (data.points || []).map((p) => h('li', null, p)))),
          h('div', null, h('h3', null, 'Useful starters'), h('ul', null, (data.starters || []).map((p) => h('li', null, p)))),
          (lesson.vocab || []).length ? h('div', null, h('h3', null, 'Try to use'),
            h('div', { class: 'tags' }, lesson.vocab.map((v) => h('span', { class: 'tag', title: v.meaning }, v.term)))) : null)),
      h('section', { class: 'card panel' },
        h('h2', null, 'Record yourself'),
        h('div', { class: 'recorder' }, button, clock, status, audio)),
      h('section', { class: 'card panel' },
        h('h2', null, 'Plan and notes'),
        notes.box,
        h('div', { class: 'q-foot' }, feedback, notes.count)),
      h('section', { class: 'card panel' },
        h('h2', null, 'Check your speaking'),
        h('div', { class: 'checks' }, boxes.map((b) => b.node))),
      h('div', { class: 'pager' },
        h('a', { class: 'btn ghost', href: '#/lesson/' + lesson.id + '/listening' }, '‹ Back to listening'),
        h('a', { class: 'btn', href: '#/lesson/' + lesson.id + '/questions' }, 'Next: writing ›')));
  }

  function answerBox(key, placeholder) {
    const count = h('span', { class: 'count' });
    const update = (text) => {
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      count.textContent = plural(words, 'word') + (words ? ' · saved' : '');
    };
    const box = h('textarea', { placeholder, 'aria-label': 'Your answer', value: state.answers[key] || '',
      oninput: () => {
        state.answers[key] = box.value;
        store.set('ec.answers', state.answers);
        update(box.value);
      } });
    update(box.value);
    return { box, count };
  }

  function questionsTab(ctx) {
    const lesson = ctx.lesson;
    const open = canOpen(ctx.course.id);
    const cards = lesson.questions.map((q, i) => {
      const { box, count } = answerBox(lesson.id + ':q' + i, 'Write your answer here. It is saved on this device.');
      box.addEventListener('input', () => { if (box.value.trim().split(/\s+/).length >= 20) markSkill(lesson.id, 'w'); });
      const guidance = h('div', { class: 'guidance', hidden: true },
        h('h4', null, 'Marking guidance'),
        h('ul', null, q.guidance.map((g) => h('li', null, g))));
      const reveal = h('button', { class: 'btn ghost small', onclick: () => {
        guidance.hidden = !guidance.hidden;
        reveal.textContent = guidance.hidden ? 'Show marking guidance' : 'Hide marking guidance';
      } }, 'Show marking guidance');
      const feedback = h('button', { class: 'btn small', onclick: () => {
        if (!open) { openUnlock('Enter your access code to get AI tutor feedback on your answer.'); return; }
        if (!box.value.trim()) { box.focus(); box.placeholder = 'Write an answer first, then ask for feedback.'; return; }
        state.pendingTutor = { lessonId: lesson.id,
          text: 'Please give me feedback on my answer to Question ' + (i + 1) + ' (' + q.marks + ' marks).\n\nMy answer:\n' + box.value.trim() };
        location.hash = '#/lesson/' + lesson.id + '/tutor';
      } }, open ? null : icon('lock'), 'Get tutor feedback');
      return h('section', { class: 'card q' },
        h('div', { class: 'q-head' },
          h('span', { class: 'q-num' }, 'Question ' + (i + 1)),
          h('span', { class: 'tag gold' }, plural(q.marks, 'mark'))),
        h('p', { class: 'q-text' }, q.q),
        box,
        h('div', { class: 'q-foot' }, reveal, feedback, count),
        guidance);
    });

    const done = !!state.done[lesson.id];
    const complete = h('button', { class: 'btn' + (done ? ' ghost' : ''), onclick: () => {
      if (state.done[lesson.id]) delete state.done[lesson.id]; else state.done[lesson.id] = true;
      store.set('ec.done', state.done);
      pushProgress({ lesson: lesson.id, done: !!state.done[lesson.id] });
      route();
    } }, done ? icon('check') : null, done ? 'Completed' : 'Mark lesson complete');

    return h('div', null,
      h('p', { class: 'notice' }, 'Read the source on the Reading tab first, then answer in full sentences. Check the marking guidance only after you have written your own answer.'),
      cards,
      h('div', { class: 'pager' },
        h('a', { class: 'btn ghost', href: '#/lesson/' + lesson.id + '/speaking' }, '‹ Back to speaking'),
        complete));
  }

  function practiceTab(ctx) {
    const lesson = ctx.lesson;
    if (!canOpen(ctx.course.id)) {
      return lockBox(ctx.course, 'Extra practice is locked',
        plural(lesson.practiceCount, 'more question') + ' with model answers for this lesson. Enter the access code from your teacher to open them.');
    }
    const holder = h('div', null, h('p', { class: 'loading' }, 'Loading practice…'));
    const draw = (items) => {
      holder.replaceChildren(
        h('p', { class: 'notice' }, 'Try each question before you look at the model answer.'),
        ...items.map((q, i) => {
          const { box, count } = answerBox(lesson.id + ':p' + i, 'Write your answer here.');
          const model = h('div', { class: 'guidance', hidden: true }, h('h4', null, 'Model answer'), h('p', null, q.model));
          const reveal = h('button', { class: 'btn ghost small', onclick: () => {
            model.hidden = !model.hidden;
            reveal.textContent = model.hidden ? 'Show model answer' : 'Hide model answer';
          } }, 'Show model answer');
          return h('section', { class: 'card q' },
            h('div', { class: 'q-head' },
              h('span', { class: 'q-num' }, 'Practice ' + (i + 1)),
              h('span', { class: 'tag gold' }, plural(q.marks, 'mark'))),
            h('p', { class: 'q-text' }, q.q), box,
            h('div', { class: 'q-foot' }, reveal, count), model);
        }));
    };
    if (state.practice[lesson.id]) draw(state.practice[lesson.id]);
    else {
      api('/api/practice?lesson=' + encodeURIComponent(lesson.id)).then((res) => {
        if (res.status === 401) { lockAgain(); return; }
        if (!res.ok) { holder.replaceChildren(h('p', { class: 'notice error' }, res.data.error || 'Could not load the practice questions.')); return; }
        state.practice[lesson.id] = res.data.practice;
        draw(res.data.practice);
      });
    }
    return holder;
  }

  // -- tutor
  function richText(text) {
    const inline = (line) => {
      const out = [];
      line.split(/(\*\*[^*]+\*\*)/).forEach((part) => {
        if (/^\*\*[^*]+\*\*$/.test(part)) out.push(h('strong', null, part.slice(2, -2)));
        else if (part) out.push(part);
      });
      return out;
    };
    const blocks = [];
    text.trim().split(/\n{2,}/).forEach((block) => {
      const lines = block.split('\n').filter((l) => l.trim());
      let list = null;
      lines.forEach((line) => {
        const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
        const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
        const kind = bullet ? 'ul' : numbered ? 'ol' : null;
        if (kind) {
          if (!list || list.tagName.toLowerCase() !== kind) { list = h(kind); blocks.push(list); }
          list.append(h('li', null, inline((bullet || numbered)[1])));
        } else {
          list = null;
          blocks.push(h('p', null, inline(line.replace(/^#+\s*/, ''))));
        }
      });
    });
    return blocks;
  }

  function tutorTab(ctx) {
    const lesson = ctx.lesson;
    if (!canOpen(ctx.course.id)) {
      return lockBox(ctx.course, 'The AI tutor is locked',
        'Ask for hints, explanations and feedback on your own answers for this lesson. Enter the access code from your teacher to start.');
    }
    const messages = state.chats[lesson.id] || (state.chats[lesson.id] = []);
    const log = h('div', { class: 'chat-log', 'aria-live': 'polite' });
    const input = h('textarea', { placeholder: 'Ask about this lesson…', 'aria-label': 'Message to the tutor', rows: '1' });
    const sendBtn = h('button', { class: 'btn', type: 'submit' }, 'Send');
    let busy = false;

    const bubble = (m) => h('div', { class: 'bubble ' + m.role + (m.error ? ' error' : '') + (m.pending ? ' typing' : '') },
      m.role === 'user' ? m.content : richText(m.content));

    const suggestions = [
      'Explain the main idea of this lesson in a simple way',
      'Give me a hint for Question 1',
      'Test me on the key vocabulary',
    ];
    const draw = () => {
      if (!messages.length) {
        log.replaceChildren(h('div', { class: 'chat-empty' },
          h('h3', null, 'Ask me anything about this lesson'),
          h('p', null, 'I can explain ideas, give hints and comment on your answers. I will not write your answers for you.'),
          h('div', { class: 'prompts' }, suggestions.map((s) => h('button', { type: 'button', onclick: () => send(s) }, s)))));
      } else {
        log.replaceChildren(...messages.map(bubble));
        log.scrollTop = log.scrollHeight;
      }
    };

    async function send(text) {
      text = (text || '').trim();
      if (!text || busy) return;
      busy = true;
      sendBtn.disabled = true;
      input.value = '';
      const history = messages.filter((m) => !m.error && m.content).map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: 'user', content: text });
      const reply = { role: 'assistant', content: '', pending: true };
      messages.push({ role: 'user', content: text }, reply);
      draw();

      const fail = (message) => { reply.content = message; reply.error = true; };
      try {
        const res = await fetch('/api/tutor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token },
          body: JSON.stringify({ lessonId: lesson.id, messages: history }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          if (res.status === 401) { lockAgain(); return; }
          fail(data.error || 'The tutor is not available right now.');
        } else {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            reply.content += decoder.decode(chunk.value, { stream: true });
            const last = log.lastElementChild;
            if (last) { last.replaceChildren(...richText(reply.content)); log.scrollTop = log.scrollHeight; }
          }
          if (!reply.content.trim()) fail('The tutor did not reply. Please try again.');
        }
      } catch (e) {
        fail('The connection was lost. Please try again.');
      }
      reply.pending = false;
      busy = false;
      sendBtn.disabled = false;
      draw();
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input.value); }
    });
    const form = h('form', { class: 'chat-form', onsubmit: (e) => { e.preventDefault(); send(input.value); } }, input, sendBtn);

    draw();
    if (state.pendingTutor && state.pendingTutor.lessonId === lesson.id) {
      const text = state.pendingTutor.text;
      state.pendingTutor = null;
      setTimeout(() => send(text), 0);
    }

    return h('div', null,
      state.session.tutorReady ? null
        : h('p', { class: 'notice' }, 'The AI tutor has not been switched on yet. Your teacher needs to add the tutor key to the app.'),
      h('section', { class: 'card chat' },
        h('div', { class: 'chat-top' },
          h('div', { class: 'avatar' }, 'T'),
          h('div', null, h('strong', null, 'Lesson tutor'), h('span', null, lesson.title))),
        log, form));
  }

  function lessonView(ctx, tabId) {
    const { course, unit, lesson } = ctx;
    const tab = TABS.find((t) => t.id === tabId) || TABS[0];
    const open = canOpen(course.id);
    const body = { learn: learnTab, source: sourceTab, listening: listeningTab, speaking: speakingTab,
      questions: questionsTab, practice: practiceTab, tutor: tutorTab }[tab.id](ctx);
    const entry = state.skills[lesson.id] || {};

    return h('div', null,
      crumbs({ text: 'Courses', href: '#/' }, { text: fullName(course), href: '#/course/' + course.id }, { text: unit.title }),
      h('header', { class: 'page-head', style: 'margin-bottom:0' },
        h('div', { class: 'tags' },
          h('span', { class: 'tag ' + courseTone(course) }, 'Lesson ' + ctx.number + ' of ' + course.lessonCount),
          h('span', { class: 'tag' }, lesson.minutes + ' min'),
          state.done[lesson.id] ? h('span', { class: 'tag green' }, icon('check'), 'Completed') : null),
        h('h1', null, lesson.title),
        h('p', { class: 'lead' }, lesson.summary),
        h('div', { class: 'skills-bar' }, SKILLS.map((k) =>
          h('a', { href: '#/lesson/' + lesson.id + '/' + k.tab },
            h('span', { class: 'skill' + (entry[k.id] ? ' on' : ''), 'data-skill': lesson.id + ':' + k.id }, k.label[0]), k.label)))),
      h('nav', { class: 'tabs', 'aria-label': 'Lesson sections' }, TABS.map((t) =>
        h('a', { class: 'tab' + (t.id === tab.id ? ' on' : ''), href: '#/lesson/' + lesson.id + '/' + t.id,
          'aria-current': t.id === tab.id ? 'page' : null },
          t.locked && !open ? icon('lock') : null, t.label))),
      body,
      h('div', { class: 'pager' },
        ctx.prev ? h('a', { class: 'btn ghost small', href: '#/lesson/' + ctx.prev.lesson.id }, '‹ ' + ctx.prev.lesson.title) : h('span'),
        ctx.next ? h('a', { class: 'btn ghost small', href: '#/lesson/' + ctx.next.lesson.id }, ctx.next.lesson.title + ' ›') : h('span')));
  }

  // ---- library
  const libraryFilter = { text: '', course: '', kind: '' };

  function libraryView() {
    const kinds = [];
    Object.values(state.index).forEach((item) => {
      const kind = sourceKind(item.lesson.source);
      if (!kinds.includes(kind)) kinds.push(kind);
    });
    const results = h('div');

    const draw = () => {
      const needle = libraryFilter.text.trim().toLowerCase();
      const sections = [];
      let total = 0;
      state.courses.forEach((course) => {
        if (libraryFilter.course && libraryFilter.course !== course.id) return;
        const units = [];
        course.units.forEach((unit) => {
          const rows = unit.lessons.filter((lesson) => {
            const s = lesson.source;
            if (libraryFilter.kind && sourceKind(s) !== libraryFilter.kind) return false;
            if (!needle) return true;
            return [s.title, s.type, s.theme || '', s.text, lesson.title, unit.title].join(' ').toLowerCase().includes(needle);
          });
          if (!rows.length) return;
          total += rows.length;
          units.push(h('div', { class: 'lib-unit' },
            h('h3', null, unit.title),
            h('div', { class: 'card rows' }, rows.map((lesson) => {
              const s = lesson.source;
              const words = s.text.trim().split(/\s+/).length;
              return h('a', { class: 'row', href: '#/lesson/' + lesson.id + '/source' },
                h('span', { class: 'row-num' }, s.listening ? '♪' : '❝'),
                h('span', { class: 'row-main' },
                  h('strong', null, s.title),
                  h('span', null, 'Lesson ' + state.index[lesson.id].number + ': ' + lesson.title)),
                h('span', { class: 'row-meta' },
                  h('span', { class: 'tag ' + courseTone(course) }, s.type),
                  h('span', { class: 'tag' }, words + ' words')),
                h('span', { class: 'row-arrow', 'aria-hidden': 'true' }, '›'));
            }))));
        });
        if (units.length) {
          sections.push(h('section', { class: 'lib-course' },
            h('h2', null, fullName(course), h('span', { class: 'tag ' + courseTone(course) }, course.code)),
            units));
        }
      });
      results.replaceChildren(
        h('p', { style: 'color:var(--muted);font-size:.9rem;margin-top:14px' }, plural(total, 'source') + ' found'),
        ...(sections.length ? sections : [h('div', { class: 'card empty' }, 'No sources match your search. Try a different word or clear the filters.')]));
    };

    const search = h('input', { type: 'search', id: 'lib-q', placeholder: 'Search titles, topics or words in the text', value: libraryFilter.text,
      oninput: () => { libraryFilter.text = search.value; draw(); } });
    const courseSel = h('select', { id: 'lib-course', onchange: () => { libraryFilter.course = courseSel.value; draw(); } },
      h('option', { value: '' }, 'All courses'),
      state.courses.map((c) => h('option', { value: c.id }, fullName(c) + ' (' + c.code + ')')));
    courseSel.value = libraryFilter.course;
    const kindSel = h('select', { id: 'lib-kind', onchange: () => { libraryFilter.kind = kindSel.value; draw(); } },
      h('option', { value: '' }, 'All types'),
      kinds.map((k) => h('option', { value: k }, k)));
    kindSel.value = libraryFilter.kind;

    draw();
    return h('div', null,
      crumbs({ text: 'Courses', href: '#/' }, { text: 'Library' }),
      h('header', { class: 'page-head' },
        h('h1', null, 'Source library'),
        h('p', { class: 'lead' }, 'Every reading text, model answer and listening script in one place, arranged by course, topic and lesson.')),
      h('div', { class: 'card filters' },
        h('div', null, h('label', { for: 'lib-q' }, 'Search'), search),
        h('div', null, h('label', { for: 'lib-course' }, 'Course'), courseSel),
        h('div', null, h('label', { for: 'lib-kind' }, 'Type'), kindSel)),
      results);
  }

  function notFound() {
    return h('div', { class: 'card empty', style: 'margin-top:40px' },
      h('h2', null, 'Page not found'),
      h('p', { style: 'margin:10px 0 18px' }, 'That page does not exist.'),
      h('a', { class: 'btn', href: '#/' }, 'Back to courses'));
  }

  // ------------------------------------------------------------ teacher page
  const teacher = { token: store.get('ec.teacher', null), data: null, loading: false, group: '', created: null, open: null, detail: null, approve: null };

  async function tapi(path, body) {
    const opts = { headers: { Authorization: 'Bearer ' + teacher.token } };
    if (body) { opts.method = 'POST'; opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    try {
      const res = await fetch(path, opts);
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && path !== '/api/teacher/login') teacherLogout();
      return { ok: res.ok, status: res.status, data };
    } catch (e) {
      return { ok: false, status: 0, data: { error: 'Could not reach the server. Check your connection.' } };
    }
  }

  function teacherLogout() {
    teacher.token = null; teacher.data = null; teacher.created = null; teacher.open = null;
    store.set('ec.teacher', null);
    route();
  }

  async function teacherRefresh() {
    teacher.loading = true;
    const res = await tapi('/api/teacher/overview');
    teacher.loading = false;
    if (res.ok) { teacher.data = res.data; route(); }
    else if (res.status !== 401) { teacher.data = { error: res.data.error || 'The student list could not be loaded.', students: [], courses: [] }; route(); }
  }

  function teacherLogin() {
    const setup = !!state.adminSetup;
    const input = h('input', { type: 'password', id: 'teacher-pass', autocomplete: setup ? 'new-password' : 'current-password' });
    const again = h('input', { type: 'password', id: 'teacher-pass2', autocomplete: 'new-password' });
    const err = h('p', { class: 'err', role: 'alert' });
    const submit = h('button', { class: 'btn', type: 'submit' }, setup ? 'Create password and open' : 'Open admin panel');
    const open = (token) => {
      teacher.token = token;
      store.set('ec.teacher', token);
      state.adminSetup = false;
      state.adminPassword = true;
      route();
    };
    const form = h('form', { class: 'card login-card', onsubmit: async (e) => {
      e.preventDefault();
      if (!input.value) return;
      if (setup && input.value.length < 8) { err.textContent = 'Use at least 8 characters.'; return; }
      if (setup && input.value !== again.value) { err.textContent = 'The two passwords are not the same.'; return; }
      submit.disabled = true;
      const res = await tapi(setup ? '/api/teacher/setup' : '/api/teacher/login', { password: input.value });
      submit.disabled = false;
      if (res.ok) { open(res.data.token); return; }
      if (res.status === 409 && res.data.setup) { state.adminSetup = true; route(); return; }
      if (res.status === 403 && setup) { state.adminSetup = false; state.adminPassword = true; route(); return; }
      err.textContent = res.data.error || 'That password is not right.';
      input.select();
    } },
      h('div', { class: 'login-mark' }, 'AQ'),
      h('h1', null, setup ? 'Set up the admin panel' : 'Admin panel'),
      h('p', { class: 'login-tag' }, setup
        ? 'Choose a password that only you know. You will use it every time you open the admin panel.'
        : 'Create student codes and follow their progress.'),
      googleButton('teacher', (res) => {
        if (res.ok && res.data.teacherToken) open(res.data.teacherToken);
        else err.textContent = res.data.error || 'That Google account is not on the admin list.';
      }),
      state.google && (setup || state.adminPassword) ? h('p', { class: 'login-or' }, 'or use a password') : null,
      setup || state.adminPassword ? h('label', { for: 'teacher-pass' }, setup ? 'New admin password (8 characters or more)' : 'Admin password') : null,
      setup || state.adminPassword ? input : null,
      setup ? h('label', { for: 'teacher-pass2' }, 'Type it again') : null,
      setup ? again : null,
      err, setup || state.adminPassword ? submit : null);
    setTimeout(() => input.focus(), 0);
    return h('div', { class: 'login' }, form, h('p', { class: 'login-foot' }, h('a', { href: '#/' }, 'Back to student login')));
  }

  const joinLink = (code) => location.origin + '/#/join/' + encodeURIComponent(code);
  function copyButton(label, text, cls) {
    const button = h('button', { class: cls || 'btn ghost small', type: 'button', onclick: () => {
      const done = () => { button.textContent = 'Copied'; setTimeout(() => { button.textContent = label; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => window.prompt('Copy this:', text));
      else window.prompt('Copy this:', text);
    } }, label);
    return button;
  }

  // One-tap login: a personal link of the form /#/join/CODE logs the student straight in.
  let joining = null;
  function joinView(code) {
    if (joining !== code) {
      joining = code;
      api('/api/unlock', { body: { code } }).then(async (res) => {
        if (res.ok) {
          await finishLogin(res.data);
        } else {
          state.joinError = res.data.error || 'That link did not work. Type your code instead.';
        }
        joining = null;
        history.replaceState(null, '', location.pathname + location.search + '#/');
        route();
      });
    }
    return h('p', { class: 'loading' }, 'Logging you in…');
  }

  const ticks = (item) => SKILLS.map((k) => h('span', { class: 'skill' + (item[k.id] ? ' on' : ''), title: k.label }, k.label[0]));
  const pct = (value) => (value == null ? '–' : value + '%');

  function teacherView() {
    if (!teacher.token) return teacherLogin();
    if (!teacher.data) {
      if (!teacher.loading) teacherRefresh();
      return h('p', { class: 'loading' }, 'Loading students…');
    }
    const data = teacher.data;
    const students = data.students || [];
    const groups = [];
    students.forEach((st) => { if (!groups.includes(st.group)) groups.push(st.group); });
    const shown = students.filter((st) => !teacher.group || st.group === teacher.group);
    const personal = students.filter((st) => st.kind === 'student');
    const courseName = (id) => (id === '*' ? 'All courses' : ((data.courses || []).find((c) => c.id === id) || { name: id }).name);

    // -- add students
    const names = h('textarea', { id: 't-names', rows: '5', placeholder: 'One student name on each line' });
    const group = h('input', { type: 'text', id: 't-group', placeholder: 'For example: Year 9 Class A', maxlength: '40', value: teacher.group && teacher.group !== 'Shared class codes' ? teacher.group : '' });
    const boxes = (data.courses || []).map((c) => {
      const box = h('input', { type: 'checkbox', value: c.id });
      return { box, node: h('label', null, box, h('span', null, c.name)) };
    });
    const addErr = h('p', { class: 'err', role: 'alert' });
    const addBtn = h('button', { class: 'btn', type: 'submit' }, 'Create codes');
    const addForm = h('form', { class: 'card panel', onsubmit: async (e) => {
      e.preventDefault();
      const list = names.value.split('\n').map((n) => n.trim()).filter(Boolean);
      const courses = boxes.filter((b) => b.box.checked).map((b) => b.box.value);
      if (!list.length) { addErr.textContent = 'Type at least one student name.'; return; }
      if (!courses.length) { addErr.textContent = 'Tick at least one course.'; return; }
      addBtn.disabled = true;
      const res = await tapi('/api/teacher/students', { names: list, group: group.value, courses });
      addBtn.disabled = false;
      if (!res.ok) { addErr.textContent = res.data.error || 'The codes could not be created.'; return; }
      teacher.created = { group: group.value.trim(), list: res.data.created };
      teacherRefresh();
    } },
      h('h2', null, 'Add students'),
      h('p', { class: 'act-intro' }, 'Type one name or a whole class. Each student gets a short personal code and a one-tap login link.'),
      h('div', { class: 't-form' },
        h('div', null, h('label', { for: 't-names' }, 'Student names'), names),
        h('div', null,
          h('label', { for: 't-group' }, 'Class'), group,
          h('span', { class: 't-label' }, 'Courses they can open'),
          h('div', { class: 'checks' }, boxes.map((b) => b.node)))),
      addErr, addBtn);

    // -- codes just created
    let createdCard = null;
    if (teacher.created) {
      const text = teacher.created.list.map((c) => c.name + '\nCode: ' + c.code + '\nLink: ' + joinLink(c.code)).join('\n\n');
      const copy = copyButton('Copy whole list', text, 'btn small');
      createdCard = h('section', { class: 'card panel t-created' },
        h('h2', null, plural(teacher.created.list.length, 'new code') + (teacher.created.group ? ' for ' + teacher.created.group : '')),
        h('p', { class: 'act-intro' }, 'Send each student their own link or code. Opening the link logs them in with one tap. The codes also stay in the table below.'),
        h('table', { class: 'ttable' }, h('tbody', null, teacher.created.list.map((c) => h('tr', null,
          h('td', null, c.name), h('td', null, h('code', null, c.code)),
          h('td', null, copyButton('Copy login link', joinLink(c.code))),
          h('td', null, copyButton('Copy message', 'Hello ' + c.name + ". Here is your login for AlQady's Academy.\nOpen this link: " + joinLink(c.code) + '\nOr type this code: ' + c.code)))))),
        h('div', { class: 'q-foot' }, copy,
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => window.print() }, 'Print'),
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => { teacher.created = null; route(); } }, 'Hide')));
    }

    // -- students table
    const filter = h('select', { 'aria-label': 'Class', onchange: () => { teacher.group = filter.value; teacher.open = null; route(); } },
      h('option', { value: '' }, 'All classes'), groups.map((g) => h('option', { value: g }, g || 'No class')));
    filter.value = teacher.group;

    const download = h('button', { class: 'btn ghost small', type: 'button', onclick: () => {
      const cell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const lines = [['Name', 'Class', 'Code', 'Courses', 'Last active', 'Lessons completed', 'Skills completed', 'Reading %', 'Listening %', 'Status']];
      shown.forEach((st) => lines.push([st.name, st.group, st.code, st.courses.map(courseName).join('; '), st.lastSeen || st.lastWork,
        st.done, st.skills, st.reading, st.listening, st.active ? 'Active' : 'Switched off']));
      const blob = new Blob(['﻿' + lines.map((l) => l.map(cell).join(',')).join('\n')], { type: 'text/csv' });
      const link = h('a', { href: URL.createObjectURL(blob), download: 'students.csv' });
      document.body.append(link); link.click(); link.remove();
    } }, 'Download as spreadsheet');

    const rows = [];
    shown.forEach((st) => {
      const isOpen = teacher.open === st.code;
      const nameBtn = h('button', { class: 't-name', type: 'button', 'aria-expanded': isOpen ? 'true' : 'false', onclick: async () => {
        if (isOpen) { teacher.open = null; route(); return; }
        teacher.open = st.code; teacher.detail = null; route();
        const res = await tapi('/api/teacher/student?code=' + encodeURIComponent(st.code));
        if (res.ok && teacher.open === st.code) { teacher.detail = res.data.lessons; route(); }
      } }, st.name);
      const actions = st.kind !== 'student' ? h('span', { class: 't-muted' }, 'Set in app settings') : h('span', { class: 't-actions' },
        st.pending || !st.active ? null : copyButton('Copy link', joinLink(st.code)),
        st.pending ? h('button', { class: 'btn small', type: 'button', onclick: () => {
          teacher.approve = teacher.approve === st.code ? null : st.code; teacher.open = null; route();
        } }, 'Approve') : h('button', { class: 'btn ghost small', type: 'button', onclick: async () => {
          await tapi('/api/teacher/student', { code: st.code, active: !st.active }); teacherRefresh();
        } }, st.active ? 'Switch off' : 'Switch on'),
        h('button', { class: 'btn ghost small danger', type: 'button', onclick: async () => {
          if (!window.confirm('Remove ' + st.name + ' and all of their saved progress? This cannot be undone.')) return;
          await tapi('/api/teacher/student', { code: st.code, remove: true }); teacher.open = null; teacherRefresh();
        } }, 'Remove'));
      rows.push(h('tr', { class: st.active || st.pending ? '' : 'off' },
        h('td', null, nameBtn,
          st.pending ? h('span', { class: 'tag gold' }, 'Waiting') : st.active ? null : h('span', { class: 'tag' }, 'Off'),
          st.email ? h('div', { class: 't-muted' }, st.email) : null),
        h('td', null, st.group || '–'),
        h('td', null, h('code', null, st.code)),
        h('td', null, st.lastSeen || st.lastWork || 'Never'),
        h('td', { class: 'num' }, String(st.done)),
        h('td', { class: 'num' }, String(st.skills)),
        h('td', { class: 'num' }, pct(st.reading)),
        h('td', { class: 'num' }, pct(st.listening)),
        h('td', null, actions)));
      if (isOpen) {
        const detail = teacher.detail;
        rows.push(h('tr', { class: 't-detail' }, h('td', { colspan: '9' },
          h('p', { class: 't-muted' }, 'Courses: ' + st.courses.map(courseName).join(', ')),
          !detail ? h('p', { class: 'loading' }, 'Loading…')
            : !detail.length ? h('p', null, 'No work saved yet.')
            : h('table', { class: 'ttable inner' },
              h('thead', null, h('tr', null, ['Lesson', 'Skills', 'Reading check', 'Listening', 'Completed', 'Last worked on'].map((t) => h('th', null, t)))),
              h('tbody', null, detail.map((d) => h('tr', null,
                h('td', null, h('strong', null, d.title), h('br'), h('span', { class: 't-muted' }, d.course)),
                h('td', null, h('span', { class: 'skills' }, ticks(d))),
                h('td', { class: 'num' }, d.reading || '–'),
                h('td', { class: 'num' }, d.listening || '–'),
                h('td', null, d.done ? 'Yes' : '–'),
                h('td', null, d.updated))))))));
      }
      if (st.pending && teacher.approve === st.code) {
        const cls = h('input', { type: 'text', placeholder: 'Class, for example: Year 9 Class A', maxlength: '40', 'aria-label': 'Class' });
        const picks = (data.courses || []).map((c) => {
          const box = h('input', { type: 'checkbox', value: c.id });
          return { box, node: h('label', null, box, h('span', null, c.name)) };
        });
        const problem = h('p', { class: 'err', role: 'alert' });
        rows.push(h('tr', { class: 't-detail' }, h('td', { colspan: '9' },
          h('p', null, h('strong', null, 'Approve ' + st.name), ' (' + st.email + '). Choose the class and the courses this student may open.'),
          h('div', { class: 't-approve' }, cls, h('div', { class: 'checks' }, picks.map((b) => b.node))),
          problem,
          h('button', { class: 'btn small', type: 'button', onclick: async () => {
            const courses = picks.filter((b) => b.box.checked).map((b) => b.box.value);
            if (!courses.length) { problem.textContent = 'Tick at least one course.'; return; }
            const res = await tapi('/api/teacher/student', { code: st.code, approve: true, group: cls.value, courses });
            if (!res.ok) { problem.textContent = res.data.error || 'Could not approve this student.'; return; }
            teacher.approve = null;
            teacherRefresh();
          } }, 'Approve and give access'))));
      }
    });

    const table = h('div', { class: 't-scroll' }, h('table', { class: 'ttable' },
      h('thead', null, h('tr', null, ['Student', 'Class', 'Code', 'Last active', 'Lessons completed', 'Skills completed', 'Reading', 'Listening', ''].map((t) => h('th', null, t)))),
      h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colspan: '9' }, 'No students yet. Add your first class above.')))));

    return h('div', { class: 'teacher' },
      h('header', { class: 'page-head' },
        h('div', { class: 'tags' }, h('span', { class: 'tag navy' }, 'Admin panel')),
        h('h1', null, 'Students and progress'),
        h('p', { class: 'lead' }, plural(personal.filter((st) => !st.pending).length, 'student') + ' with access'
          + (personal.some((st) => st.pending) ? ', and ' + personal.filter((st) => st.pending).length + ' waiting for your approval' : '')
          + '. Click a name to see their work lesson by lesson.'),
        h('div', { class: 'hero-actions' },
          h('button', { class: 'btn ghost small', type: 'button', onclick: teacherRefresh }, 'Refresh'),
          h('a', { class: 'btn ghost small', href: '#/' }, 'Student view'),
          h('button', { class: 'btn ghost small', type: 'button', onclick: async () => {
            const next = window.prompt('New admin password (8 characters or more):');
            if (!next) return;
            const res = await tapi('/api/teacher/password', { password: next });
            if (res.ok) { teacher.token = res.data.token; store.set('ec.teacher', teacher.token); window.alert('The admin password has been changed.'); }
            else window.alert(res.data.error || 'The password could not be changed.');
          } }, 'Change password'),
          h('button', { class: 'btn ghost small', type: 'button', onclick: teacherLogout }, 'Log out of admin panel'))),
      data.error ? h('p', { class: 'notice error' }, data.error) : null,
      data.saved === false ? h('p', { class: 'notice error' }, 'Warning: on the current hosting plan, student codes and progress are kept only until the app restarts. Add a permanent disk (see DEPLOY.md) before giving codes to students.') : null,
      addForm, createdCard,
      h('section', { class: 'card panel' },
        h('div', { class: 't-bar' }, h('h2', null, 'Students'), filter, download),
        h('p', { class: 'act-intro' }, 'Skills completed counts Reading, Listening, Speaking and Writing ticks across all lessons. Reading and Listening show the average quiz score.'),
        table));
  }

  // -------------------------------------------------------------- router
  let lastPath = null;
  function route() {
    stopSpeech();
    cleanups.forEach((fn) => fn());
    cleanups = [];
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    let view;
    let nav = 'home';
    if (parts[0] === 'teacher' || parts[0] === 'admin') { view = teacherView(); nav = ''; }
    else if (parts[0] === 'join' && parts[1]) { view = joinView(decodeURIComponent(parts[1])); nav = ''; }
    else if (!state.ready) { view = loginView(); nav = ''; }
    else if (!parts.length) view = homeView();
    else if (parts[0] === 'library') { view = libraryView(); nav = 'library'; }
    else if (parts[0] === 'course') {
      const course = state.courses.find((c) => c.id === parts[1]);
      view = course ? courseView(course) : notFound();
    } else if (parts[0] === 'lesson' && state.index[parts[1]]) view = lessonView(state.index[parts[1]], parts[2]);
    else view = notFound();

    app.replaceChildren(view);
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === nav));
    const path = parts.slice(0, 2).join('/');
    if (path !== lastPath) window.scrollTo(0, 0);
    lastPath = path;
  }

  // Welcome screen with the academy photo, shown on the first visit on this device.
  function showWelcome() {
    if (store.get('ec.welcomed', false) || location.hash.length > 2) return;
    const close = () => {
      store.set('ec.welcomed', true);
      screen.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const enter = h('button', { class: 'enter', type: 'button', 'aria-label': "Welcome to AlQady's Academy. Learn. Excel. Inspire. Get started", onclick: close },
      h('img', { src: '/img/welcome.jpg', alt: '' }));
    const screen = h('div', { class: 'welcome', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Welcome' },
      enter, h('button', { class: 'skip', type: 'button', onclick: close }, 'Skip'));
    document.body.append(screen);
    document.addEventListener('keydown', onKey);
    enter.focus();
  }

  async function start() {
    window.addEventListener('hashchange', route);
    const config = await api('/api/config');
    state.google = config.ok ? config.data.googleClientId : '';
    state.adminPassword = config.ok ? config.data.adminPassword : true;
    state.adminSetup = config.ok ? config.data.adminSetup : false;
    if (state.token) {
      const session = await api('/api/session');
      if (session.ok && session.data.unlocked) {
        state.session = session.data;
        adoptUser();
        await loadContent();
      } else if (session.ok) {
        state.token = null;
        store.set('ec.token', null);
      } else {
        state.loadError = true;
      }
    }
    renderAccess();
    route();
    showWelcome();
  }

  start();
})();
