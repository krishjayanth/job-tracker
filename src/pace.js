// Keeping within Groq's limits. Every answer says how much of the minute's allowance is
// left, so requests are spaced to fit it instead of being sent until one is refused. The
// day's allowance only shows once it's used up: Groq then says how long to wait, and
// nothing is sent before that. Kept per client (one per key) and per model, as Groq counts.

// What Groq's free plan allows for the main model, until its answers say otherwise.
const FREE = { tokensPerMinute: 8_000, tokensPerDay: 200_000, requestsPerDay: 1_000 };
const TOKENS_PER_EMAIL = 2_800; // until some have been read
const DAY = 86_400;

const known = new WeakMap(); // client -> Map of model -> what's known of its limits
function limitsOf(client, model) {
  if (!known.has(client)) known.set(client, new Map());
  const models = known.get(client);
  if (!models.has(model)) models.set(model, { until: 0 });
  return models.get(model);
}

// How long Groq says to wait after a 429, in seconds. The SDK's headers are a Headers
// object, read with get(); the message ("try again in 14m24s") says it too.
export function retryAfterSeconds(err) {
  const header = err.headers?.get?.('retry-after');
  if (header && Number.isFinite(Number(header))) return Number(header);
  const said = String(err.message ?? '').match(/try again in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)(ms|s))?/i);
  if (said && (said[1] || said[2] || said[3])) {
    const [, h = 0, m = 0, n = 0, unit] = said;
    return Math.ceil(h * 3600 + m * 60 + (unit === 'ms' ? n / 1000 : Number(n)));
  }
  return 10;
}

// The minute's allowance fills up again steadily, so what's left grows with time.
const tokensNow = (l, now) => Math.min(l.tokensPerMinute, l.tokensLeft + ((now - l.tokensAt) / 60_000) * l.tokensPerMinute);

// Seconds until a request of about this many tokens fits; 0 when it can go now.
export function readyIn(client, model, tokens, now = Date.now()) {
  const l = limitsOf(client, model);
  const paused = Math.max(0, (l.until - now) / 1000);
  if (!l.tokensPerMinute) return paused;
  const short = Math.min(tokens, l.tokensPerMinute) - tokensNow(l, now);
  return Math.max(paused, (short / l.tokensPerMinute) * 60, 0);
}

// Counted when it's sent, so two requests at once don't both use the same room.
export function sending(client, model, tokens, now = Date.now()) {
  const l = limitsOf(client, model);
  if (!l.tokensPerMinute) return;
  l.tokensLeft = tokensNow(l, now) - tokens;
  l.tokensAt = now;
}

// What an answer's headers say is left, and what it cost.
export function answered(client, model, headers, usage, now = Date.now()) {
  const l = limitsOf(client, model);
  const read = name => {
    const v = headers?.get?.(`x-ratelimit-${name}`);
    return v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
  };
  const perMinute = read('limit-tokens'), left = read('remaining-tokens');
  if (perMinute && left != null) Object.assign(l, { tokensPerMinute: perMinute, tokensLeft: left, tokensAt: now });
  l.requestsPerDay = read('limit-requests') ?? l.requestsPerDay;
  l.requestsLeft = read('remaining-requests') ?? l.requestsLeft;
  const used = usage?.total_tokens;
  if (used) l.tokensPerEmail = l.tokensPerEmail ? l.tokensPerEmail * 0.8 + used * 0.2 : used;
}

// Refused: nothing more until Groq says so. Its message names the limit, which is the only
// place the day's token allowance is ever given. Returns the wait in seconds.
export function refused(client, model, err, now = Date.now()) {
  const l = limitsOf(client, model);
  const wait = retryAfterSeconds(err);
  l.until = Math.max(l.until, now + wait * 1000);
  const [, kind, limit] = String(err.message ?? '').match(/\((TPD|RPD)\): Limit (\d+)/) || [];
  if (kind === 'TPD') l.tokensPerDay = Number(limit);
  if (kind === 'RPD') Object.assign(l, { requestsPerDay: Number(limit), requestsLeft: 0 });
  return wait;
}

// About how many seconds reading this many emails takes: as fast as the minute's allowance
// lets it go while the day's lasts, then as fast as the day's comes back.
export function secondsToRead(client, model, emails, now = Date.now()) {
  if (emails <= 0) return 0;
  const l = limitsOf(client, model);
  const each = l.tokensPerEmail || TOKENS_PER_EMAIL;
  const perMinute = (l.tokensPerMinute || FREE.tokensPerMinute) / each;
  // A higher limit per minute is a paid plan, which has no limit on tokens per day unless Groq says one.
  const paid = l.tokensPerMinute > FREE.tokensPerMinute;
  const tokensPerDay = l.tokensPerDay || (paid ? Infinity : FREE.tokensPerDay);
  const requestsPerDay = l.requestsPerDay || FREE.requestsPerDay;
  const perDay = Math.min(tokensPerDay / each, requestsPerDay);
  const paused = Math.max(0, (l.until - now) / 1000);
  const today = Math.min(emails, paused > 60 ? 0 : Math.min(perDay, l.requestsLeft ?? Infinity));
  return Math.round(paused + (today / perMinute) * 60 + ((emails - today) / perDay) * DAY);
}
