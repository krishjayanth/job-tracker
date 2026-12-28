const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Show the nav's bottom edge only once content is scrolling underneath it.
const nav = document.querySelector('.nav');
const updateNav = () => nav.classList.toggle('scrolled', scrollY > 4);
addEventListener('scroll', updateNav, { passive: true });
updateNav();

// Reveal sections as they come into view (once each). The margin starts them a little below the
// screen's edge, so they are already settling by the time they're seen.
const revealer = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    e.target.classList.add('in');
    revealer.unobserve(e.target);
  }
}, { rootMargin: '0px 0px 15% 0px', threshold: 0 });
document.querySelectorAll('[data-reveal]').forEach(el => revealer.observe(el));

// The product shot starts tipped back in its frame and flattens as the page scrolls, tied 1:1 to
// scroll, while the words above drift up a little (after Aceternity's Container Scroll Animation).
const frame = document.querySelector('.frame');
const heroCopy = document.querySelector('.hero-copy');
if (frame && !reduceMotion) {
  let raf = 0;
  const tilt = () => {
    raf = 0;
    const p = Math.min(1, Math.max(0, scrollY / (innerHeight * .6)));
    frame.style.setProperty('--tilt', `${(1 - p) * 20}deg`);
    frame.style.setProperty('--lift', String(1.04 - .04 * p));
    heroCopy?.style.setProperty('--rise', `${-p * 60}px`);
  };
  addEventListener('scroll', () => { raf ||= requestAnimationFrame(tilt); }, { passive: true });
  tilt();
}

// Cards: the edge nearest the pointer lights up, and the light glides round as the pointer moves
// (after Aceternity's Glowing Effect). Within 64px of a card counts as near it. The angle always
// turns the short way round, so the light never spins all the way back.
const glowCards = [...document.querySelectorAll('.glow-card')];
if (glowCards.length && matchMedia('(hover: hover)').matches) {
  const PROXIMITY = 64;
  let pointer = null, raf = 0;
  const follow = () => {
    raf = 0;
    if (!pointer) return;
    for (const card of glowCards) {
      const r = card.getBoundingClientRect();
      const near = pointer.x > r.left - PROXIMITY && pointer.x < r.right + PROXIMITY &&
        pointer.y > r.top - PROXIMITY && pointer.y < r.bottom + PROXIMITY;
      card.style.setProperty('--active', near ? '1' : '0');
      if (!near) continue;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const target = Math.atan2(pointer.y - cy, pointer.x - cx) * 180 / Math.PI + 90;
      const current = Number(card.dataset.angle || target);
      const next = current + ((((target - current) % 360) + 540) % 360) - 180;
      card.dataset.angle = String(next);
      card.style.setProperty('--start', String(next));
    }
  };
  document.addEventListener('pointermove', e => { pointer = { x: e.clientX, y: e.clientY }; raf ||= requestAnimationFrame(follow); }, { passive: true });
  addEventListener('scroll', () => { raf ||= requestAnimationFrame(follow); }, { passive: true });
}

// Live demo: two reels roll through one line of sight. An email stops on the line, the words that
// give it away lift off, pass through nuj and land on the application the other reel has brought
// round to meet them. One thing carries the whole story, so the eye never has to jump.
const demo = document.querySelector('.demo');
// With reduced motion the page's own markup stays as it is: read emails and what they became.
if (demo && !reduceMotion) runDemo(demo);

async function runDemo(demo) {
  // Each company has been applied to and answers twice. [stage, sender, subject, deadline], with the
  // words that decide the stage between asterisks.
  const COMPANIES = [
    { name: 'Wingtip', role: 'Marketing Associate', replies: [
      ['interview', 'wingtip@myworkday.com', '*Interview times* for Wingtip'],
      ['offer', 'wingtip@myworkday.com', 'Wingtip is making you an *offer*']] },
    { name: 'Halcyon', role: 'Data Analyst', replies: [
      ['interview', 'halcyon@myworkday.com', 'Your *phone screen* with Halcyon'],
      ['rejected', 'halcyon@myworkday.com', 'Halcyon is *not moving forward*']] },
    { name: 'Fabrikam', role: 'Backend Engineer', replies: [
      ['oa', 'support@codesignal.com', 'Your Fabrikam *coding assessment*', 'Nov 4'],
      ['interview', 'no-reply@hire.lever.co', 'Fabrikam wants to *interview* you']] },
    { name: 'Lumen Labs', role: 'Product Designer', replies: [
      ['interview', 'notifications@ashbyhq.com', "Let's *schedule your interview*"],
      ['offer', 'notifications@ashbyhq.com', 'Your *offer* from Lumen Labs']] },
    { name: 'Northwind', role: 'Software Engineer Intern', replies: [
      ['oa', 'support@hackerrank.com', 'Your Northwind *coding assessment*', 'Oct 30'],
      ['interview', 'no-reply@greenhouse-mail.io', 'Northwind wants to *interview* you']] },
  ];
  const LABELS = { applied: 'Applied', oa: 'Assessment', interview: 'Interview', offer: 'Offer', rejected: 'Rejected' };
  const COUNT = COMPANIES.length;
  const wrap = (n, size) => ((n % size) + size) % size; // works below zero too

  // Both reels are endless: emails and applications are numbered on and on, and the companies
  // repeat. Emails take turns between one company's first answer and the last one's second, so the
  // applications roll two on, one back: nuj finding the right one, not two lists in step.
  const emailAt = n => {
    const second = wrap(n, 2);
    const app = Math.floor(n / 2) - second;
    const [stage, from, subject, due] = COMPANIES[wrap(app, COUNT)].replies[second];
    return { app, stage, from, subject, due };
  };

  const mails = demo.querySelector('.mails');
  const apps = demo.querySelector('.apps');
  const core = demo.querySelector('.pipe-core');
  const trail = demo.querySelector('.trail');
  const stacked = matchMedia('(max-width: 52rem)');
  const play = (node, frames, options) => node.animate(frames, { fill: 'both', ...options }).finished;

  // Only animate while the demo is on screen and the tab is visible.
  let visible = false;
  let wake = () => {};
  // Arriving by a link straight to the demo can report "off screen" and "on screen" together: the last one counts.
  new IntersectionObserver(seen => { visible = seen.at(-1).isIntersecting; wake(); }, { threshold: .25 }).observe(demo);
  document.addEventListener('visibilitychange', () => wake());
  const ready = async () => { while (!visible || document.hidden) await new Promise(r => { wake = r; }); };

  const el = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
  const makePill = stage => el('span', `status s-${stage}`, LABELS[stage]);
  const setDue = (row, due) => {
    const role = row.querySelector('.role');
    role.textContent = COMPANIES.find(c => c.name === row.querySelector('.name').textContent).role;
    if (due) role.prepend(el('span', 'due', `Due ${due}`), ' ');
  };
  const makeMail = n => {
    const { from, subject } = emailAt(n);
    const mail = el('li', 'mail');
    const [before, key, after] = subject.split('*');
    const line = el('span', 'subj');
    line.append(before, el('span', n > now ? 'key' : 'key lit', key), after);
    mail.append(el('span', 'from', from), line);
    return mail;
  };
  const makeApp = n => {
    const { name, role } = COMPANIES[wrap(n, COUNT)];
    const row = el('li', 'app');
    const meta = el('span', 'meta');
    const slot = el('span', 'slot');
    meta.append(el('span', 'name', name), el('span', 'role', role));
    row.append(slot, meta);
    // What it has heard so far: the latest email up to now that is about it, if any.
    const latest = [2 * n + 3, 2 * n].find(m => m <= now);
    const { stage, due } = latest === undefined ? { stage: 'applied' } : emailAt(latest);
    slot.append(makePill(stage));
    setDue(row, due);
    return row;
  };

  // A reel keeps a few items either side of the line; CSS places and fades each by its distance.
  const REACH = 4;
  const makeReel = (list, make) => {
    const items = new Map();
    list.replaceChildren();
    return at => {
      for (let n = at - REACH; n <= at + REACH; n++) {
        if (items.has(n)) continue;
        const item = make(n);
        items.set(n, item);
        // In reading order, so the list still makes sense to a screen reader.
        const next = [...items.keys()].filter(m => m > n).sort((a, b) => a - b)[0];
        list.insertBefore(item, items.get(next) ?? null);
      }
      for (const [n, item] of items) {
        const off = n - at;
        if (Math.abs(off) > REACH) { item.remove(); items.delete(n); continue; }
        item.style.setProperty('--at', off);
        item.dataset.off = Math.abs(off);
        item.classList.toggle('ahead', off > 0);
        item.classList.toggle('behind', off < 0);
        item.setAttribute('aria-hidden', String(Math.abs(off) > 2)); // faded right out
      }
      return items.get(at);
    };
  };

  // On a busy computer a roll can run late, so nothing is aimed at an item until it has stopped.
  const settled = item => Promise.allSettled(item.getAnimations().map(a => a.finished));

  // Where something's centre is, measured inside the demo.
  const centre = node => {
    const box = demo.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    return { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top };
  };

  // Move the token along a curve with a line of light behind it. Both use the same easing over the
  // same path, so the light always ends exactly at the token. sizeAt gives its size along the way.
  const travel = async (token, a, b, { duration, easing, sizeAt, colour = 'var(--text)' }) => {
    const mid = stacked.matches ? (a.y + b.y) / 2 : (a.x + b.x) / 2;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', stacked.matches
      ? `M${a.x} ${a.y}C${a.x} ${mid} ${b.x} ${mid} ${b.x} ${b.y}`
      : `M${a.x} ${a.y}C${mid} ${a.y} ${mid} ${b.y} ${b.x} ${b.y}`);
    path.setAttribute('pathLength', '1');
    path.style.stroke = colour;
    trail.append(path);
    const length = path.getTotalLength();
    const frames = Array.from({ length: 31 }, (_, i) => {
      const p = path.getPointAtLength(length * i / 30);
      return { transform: `translate(${p.x}px, ${p.y}px) translate(-50%, -50%) scale(${sizeAt(i / 30)})` };
    });
    play(path, { strokeDashoffset: [.3, -.7] }, { duration, easing })
      .then(() => play(path, { strokeDashoffset: [-.7, -1] }, { duration: 180, easing: 'ease-out' }))
      .then(() => path.remove());
    await play(token, frames, { duration, easing });
  };

  // Email 9 is the last of a lap, and the one the page's own markup shows on the line.
  let now = 2 * COUNT - 1;
  const rollMails = makeReel(mails, makeMail);
  const rollApps = makeReel(apps, makeApp);
  rollMails(now);
  rollApps(emailAt(now).app);

  // About two and a half seconds an email: half a second to arrive, one to travel, the rest to be read.
  for (;;) {
    await ready();
    await sleep(60);
    now += 1;
    const { app, stage, due } = emailAt(now);

    // It rolls onto the line, and the words that matter light up as it settles.
    const mail = rollMails(now);
    await sleep(220);
    const key = mail.querySelector('.key');
    key.classList.add('lit');
    await Promise.all([sleep(360), settled(mail)]);

    // Those words lift off and are drawn in behind nuj, while the right application comes round.
    const words = el('span', 'token words', key.textContent);
    words.setAttribute('aria-hidden', 'true'); // the lists already say it
    demo.append(words);
    const hub = centre(core);
    // Long phrases shrink more, so whatever arrives is small enough to be hidden by the core.
    const small = Math.min(.45, core.offsetWidth * .8 / words.offsetWidth);
    const row = rollApps(app);
    await travel(words, centre(key), hub, { duration: 480, easing: 'cubic-bezier(.5, 0, .8, .6)', sizeAt: t => 1 + .06 * Math.sin(Math.PI * Math.min(1, t * 4)) + (small - 1) * t ** 1.6 });
    words.remove();

    // nuj takes them in and takes on the stage's colour.
    demo.style.setProperty('--stage', `var(--${stage})`);
    demo.classList.add('thinking');
    play(core, { transform: ['scale(1)', 'scale(1.05)', 'scale(1)'] }, { duration: 420, easing: 'ease-out', fill: 'none' });
    await Promise.all([sleep(90), settled(row)]);

    // They come out as a status and land on the application.
    const slot = row.querySelector('.slot');
    const old = slot.firstElementChild;
    const pill = makePill(stage);
    pill.style.visibility = 'hidden';
    slot.append(pill);
    const token = makePill(stage);
    token.classList.add('token');
    token.setAttribute('aria-hidden', 'true');
    demo.append(token);
    play(old, { opacity: [1, 0], transform: ['none', 'scale(.85)'] }, { duration: 200, delay: 120, easing: 'ease-out' }).then(() => old.remove());
    await travel(token, hub, centre(pill), { colour: `var(--${stage})`, duration: 460, easing: 'cubic-bezier(.3, .5, .2, 1)', sizeAt: t => .3 + .7 * Math.min(1, t / .6) });

    // The real status takes over in the same place.
    pill.style.visibility = '';
    token.remove();
    demo.classList.remove('thinking');
    setDue(row, due);
    await sleep(850);
  }
}

// "Request an invite": check as you go, send, then thank them in place of the form.
const joinForm = document.getElementById('join-form');
if (joinForm) {
  const msg = document.getElementById('join-msg');
  const say = (text, isError = false) => { msg.textContent = text; msg.classList.toggle('err', isError); };
  const email = joinForm.elements.email;
  const name = joinForm.elements.name;
  const emailOk = () => /^[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}$/i.test(email.value.trim());
  // Only flag the address once they've left the field, not while they're typing it.
  email.addEventListener('blur', () => { if (email.value) email.setAttribute('aria-invalid', String(!emailOk())); });
  email.addEventListener('input', () => { if (email.getAttribute('aria-invalid') === 'true' && emailOk()) email.removeAttribute('aria-invalid'); });

  joinForm.addEventListener('submit', async e => {
    e.preventDefault();
    if (!name.value.trim()) { say('Add your name.', true); return name.focus(); }
    if (!emailOk()) { email.setAttribute('aria-invalid', 'true'); say("That email address doesn't look right.", true); return email.focus(); }
    const button = joinForm.querySelector('button[type="submit"]');
    button.disabled = true;
    say('Sending…');
    try {
      const res = await fetch('/api/access-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(joinForm))),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "That didn't go through. Try again in a moment");
      document.getElementById('join-email').textContent = data.email;
      joinForm.hidden = true;
      const done = document.getElementById('join-done');
      done.hidden = false;
      done.focus();
    } catch (err) {
      say(`${err.message}.`.replace(/\.\.$/, '.'), true);
      button.disabled = false;
    }
  });
}

const beams = document.querySelector('.beams');
if (beams) drawBeams(beams);

function drawBeams(fig) {
  const svg = fig.querySelector('.beam-paths');
  const hub = fig.querySelector('.beam-hub');
  const ins = [...fig.querySelectorAll('.beam-in .node')];
  const outs = [...fig.querySelectorAll('.beam-out .node')];
  const NS = 'http://www.w3.org/2000/svg';
  const make = (name, attrs) => {
    const node = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };
  const CYCLE = 4.2; // seconds: platforms send, nuj sorts, stages receive, a short rest
  const TRAVEL = 1.1; // seconds a pulse takes along one curve

  const beam = (id, x1, y1, x2, y2, color, begin) => {
    const mid = (x1 + x2) / 2;
    const d = `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`;
    svg.append(make('path', { class: 'track', d }));
    if (reduceMotion) return null;

    // The band starts just before the curve and ends just past it; outside it the gradient is clear.
    const band = (x2 - x1) * .5;
    const grad = make('linearGradient', { id, gradientUnits: 'userSpaceOnUse', x1: x1 - band, x2: x1, y1: 0, y2: 0 });
    for (const [offset, opacity] of [[0, 0], [.75, 1], [1, 0]]) {
      grad.append(make('stop', { offset, style: `stop-color:${color};stop-opacity:${opacity}` }));
    }
    const f = (TRAVEL / CYCLE).toFixed(3);
    const slide = (attr, from, to) => grad.appendChild(make('animate', {
      attributeName: attr, values: `${from};${to};${to}`, keyTimes: `0;${f};1`,
      calcMode: 'spline', keySplines: '.45 0 .25 1;0 0 1 1',
      dur: `${CYCLE}s`, begin: `${begin}s`, repeatCount: 'indefinite',
    }));
    const anim = slide('x1', x1 - band, x2);
    slide('x2', x1, x2 + band);
    svg.querySelector('defs').append(grad);
    svg.append(make('path', { class: 'pulse', d, stroke: `url(#${id})` }));
    return anim;
  };

  let landings = [];
  const draw = () => {
    landings.forEach(clearTimeout);
    landings = [];
    svg.replaceChildren(make('defs', {}));
    const box = fig.getBoundingClientRect();
    const h = hub.getBoundingClientRect();
    const hubLeft = h.left - box.left;
    const hubRight = h.right - box.left;
    const hubY = h.top - box.top + h.height / 2;
    const fan = (i, n) => (i - (n - 1) / 2) * 7; // curves meet the hub slightly apart, not in one point

    ins.forEach((node, i) => {
      const r = node.getBoundingClientRect();
      const anim = beam(`beam-in-${i}`, r.right - box.left, r.top - box.top + r.height / 2, hubLeft, hubY + fan(i, ins.length), 'var(--text)', i * .18);
      // The hub lights up as each pulse arrives.
      const land = () => landings.push(setTimeout(() => {
        hub.classList.add('hit');
        landings.push(setTimeout(() => hub.classList.remove('hit'), 120));
      }, TRAVEL * 1000 * .9));
      anim?.addEventListener('beginEvent', land);
      anim?.addEventListener('repeatEvent', land);
    });
    outs.forEach((node, i) => {
      const r = node.getBoundingClientRect();
      beam(`beam-out-${i}`, hubRight, hubY + fan(i, outs.length), r.left - box.left, r.top - box.top + r.height / 2, getComputedStyle(node).color, 1.4 + i * .22);
    });
    svg.setCurrentTime?.(0);
  };

  new ResizeObserver(draw).observe(fig);
  document.fonts?.ready.then(draw);
  // Only run the light while the diagram is on screen.
  new IntersectionObserver(seen => {
    const e = seen.at(-1); // the latest, if several come at once
    if (e.isIntersecting) svg.unpauseAnimations?.(); else svg.pauseAnimations?.();
  }).observe(fig);
}
