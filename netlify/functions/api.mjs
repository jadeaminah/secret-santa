// Secret Santa back end: saves wish lists and runs the draw.
// Uses Netlify Blobs, which turns on automatically when the site is deployed.
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes } from "node:crypto";

const store = () => getStore({ name: "secret-santa", consistency: "strong" });
const ok = (data) => Response.json({ ok: true, ...data });
const fail = (error, status = 400) => Response.json({ ok: false, error }, { status });

const clean = (s, max) => String(s ?? "").trim().slice(0, max);
const idOf = (name) => clean(name, 40).toLowerCase().replace(/\s+/g, " ");
const hash = (pin, salt) => createHash("sha256").update(salt + ":" + pin).digest("hex");
const validPin = (pin) => /^\d{4}$/.test(String(pin ?? ""));

function cleanWishes(list) {
  return [0, 1, 2].map((i) => {
    const w = (Array.isArray(list) && list[i]) || {};
    let u = clean(w.u, 600);
    if (u && !/^https?:\/\//i.test(u)) u = "https://" + u;
    u = u.replace(/^http:\/\//i, "https://");
    if (u && !/^https:\/\/[^\s]+\.[^\s]+/.test(u)) u = "";
    return { t: clean(w.t, 120), u };
  });
}

async function getConfig(s) {
  return (await s.get("config", { type: "json" })) || { title: "", budget: "$30", date: "Exchange happens: Christmas Day", status: "open", excl: [] };
}
async function getPeople(s) {
  const { blobs } = await s.list({ prefix: "people/" });
  const all = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" })));
  return all.filter(Boolean);
}
async function checkPerson(s, name, pin) {
  const p = await s.get("people/" + idOf(name), { type: "json" });
  if (!p || p.pin !== hash(String(pin), p.salt)) return null;
  return p;
}
async function checkAdmin(s, pin) {
  const a = await s.get("admin", { type: "json" });
  return !!a && a.pin === hash(String(pin), a.salt);
}
const publicPerson = (p) => ({ id: p.id, name: p.name, revealed: !!p.revealed });

// Find a random draw where nobody gets themselves or someone they're paired with.
function makeDraw(ids, excl) {
  const blocked = new Set();
  for (const [a, b] of excl) { blocked.add(a + "|" + b); blocked.add(b + "|" + a); }
  for (let tries = 0; tries < 20000; tries++) {
    const r = [...ids];
    for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [r[i], r[j]] = [r[j], r[i]]; }
    if (ids.every((g, i) => g !== r[i] && !blocked.has(g + "|" + r[i]))) {
      return Object.fromEntries(ids.map((g, i) => [g, r[i]]));
    }
  }
  return null;
}

export default async (req) => {
  if (req.method !== "POST") return fail("Use POST", 405);
  let body;
  try { body = await req.json(); } catch { return fail("Bad request"); }
  const s = store();
  const cfg = await getConfig(s);
  const a = body.action;

  // ---------- anyone ----------
  if (a === "state") {
    const people = await getPeople(s);
    const adminSet = !!(await s.get("admin"));
    return ok({ config: { title: cfg.title, budget: cfg.budget, date: cfg.date, status: cfg.status }, people: people.map(publicPerson), adminSet });
  }

  if (a === "join") {
    const name = clean(body.name, 40);
    if (!name) return fail("Add your name.");
    if (!validPin(body.pin)) return fail("Your PIN needs to be 4 numbers.");
    if (cfg.status === "drawn") return fail("The draw already happened, so new people can't join. Ask the organizer.");
    const id = idOf(name);
    if (await s.get("people/" + id)) return fail("That name is already in. If it's you, log in instead. If not, add a last initial.");
    const salt = randomBytes(8).toString("hex");
    const p = { id, name, salt, pin: hash(String(body.pin), salt), wishes: cleanWishes(body.wishes), revealed: false };
    await s.setJSON("people/" + id, p);
    return ok({ me: { name: p.name, wishes: p.wishes }, match: null, status: cfg.status });
  }

  if (a === "login" || a === "save" || a === "reveal") {
    const p = await checkPerson(s, body.name, body.pin);
    if (!p) return fail("That name and PIN don't match.");
    if (a === "save") { p.wishes = cleanWishes(body.wishes); await s.setJSON("people/" + p.id, p); }
    let match = null;
    if (cfg.status === "drawn") {
      if (a === "reveal" && !p.revealed) { p.revealed = true; await s.setJSON("people/" + p.id, p); }
      if (p.revealed) {
        const draw = await s.get("draw", { type: "json" });
        const to = draw && draw.pairs[p.id];
        const r = to && (await s.get("people/" + to, { type: "json" }));
        if (r) match = { name: r.name, wishes: r.wishes };
      }
    }
    return ok({ me: { name: p.name, wishes: p.wishes }, match, status: cfg.status, revealed: !!p.revealed });
  }

  // ---------- organizer ----------
  if (a === "setAdmin") {
    if (await s.get("admin")) return fail("An organizer PIN is already set.");
    if (!validPin(body.pin)) return fail("The organizer PIN needs to be 4 numbers.");
    const salt = randomBytes(8).toString("hex");
    await s.setJSON("admin", { salt, pin: hash(String(body.pin), salt) });
    return ok({});
  }

  if (!a?.startsWith("admin")) return fail("Unknown action");
  if (!(await checkAdmin(s, body.adminPin))) return fail("Wrong organizer PIN.", 403);

  if (a === "adminLogin") {
    const people = await getPeople(s);
    return ok({ config: cfg, people: people.map(publicPerson) });
  }
  if (a === "adminConfig") {
    cfg.title = clean(body.title, 50); cfg.budget = clean(body.budget, 20); cfg.date = clean(body.date, 40);
    await s.setJSON("config", cfg);
    return ok({ config: cfg });
  }
  if (a === "adminRemove") {
    if (cfg.status === "drawn") return fail("Reset the draw before removing people.");
    const id = idOf(body.id);
    await s.delete("people/" + id);
    cfg.excl = (cfg.excl || []).filter(([x, y]) => x !== id && y !== id);
    await s.setJSON("config", cfg);
    return ok({ config: cfg });
  }
  if (a === "adminPair") {
    if (cfg.status === "drawn") return fail("Reset the draw before changing pairs.");
    const x = idOf(body.a), y = idOf(body.b);
    if (!x || !y || x === y) return fail("Pick two different people.");
    cfg.excl = (cfg.excl || []).filter(([p, q]) => !((p === x && q === y) || (p === y && q === x)));
    if (!body.remove) cfg.excl.push([x, y]);
    await s.setJSON("config", cfg);
    return ok({ config: cfg });
  }
  if (a === "adminDraw") {
    if (cfg.status === "drawn") return fail("The draw already happened.");
    const people = await getPeople(s);
    if (people.length < 3) return fail("You need at least 3 people.");
    const pairs = makeDraw(people.map((p) => p.id), cfg.excl || []);
    if (!pairs) return fail("There's no way to draw with these no-draw pairs. Remove one and try again.");
    await s.setJSON("draw", { pairs, at: Date.now() });
    cfg.status = "drawn";
    await s.setJSON("config", cfg);
    return ok({ config: cfg });
  }
  if (a === "adminReset") {
    await s.delete("draw");
    const people = await getPeople(s);
    await Promise.all(people.map((p) => s.setJSON("people/" + p.id, { ...p, revealed: false })));
    cfg.status = "open";
    await s.setJSON("config", cfg);
    return ok({ config: cfg });
  }
  return fail("Unknown action");
};

export const config = { path: "/api" };
