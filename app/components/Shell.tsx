// Desktop sidebar + phone bottom tab bar (section 4). Badges: Review count, Deals follow-ups,
// Every screen is always in the menu: nothing is hidden behind a Settings switch (owner, 26 Sep
// 2026).
// Four tabs (owner, 13 Nov 2026): Home · Add · Posts in the bar and a More tab that opens a sheet
// with every other screen, so nothing is desktop-only. "Add" takes photos and videos together (the
// old Dump and Photos); "Posts" is everything planned, posted and waiting (the old Calendar);
// looking at new posts (the old Review) is one row on Home, on Posts and under More.
import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useApp } from "../state";
import { wordsFor } from "@shared/creatorSettings";
import { Icon, type IconName } from "./Icon";
import { Tour } from "./Tour";
import { Wordmark } from "./Wordmark";
import { FreeAiNote } from "./FreeAiNote";
import { studio } from "../lib/studio";
import { get, post } from "../lib/api";
import "../styles/photos.css";
import type { WhatsNew } from "@shared/photoPosts";

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  /** A short word for the phone bar, where the full label does not fit. */
  short?: string;
  badge?: (s: ShellCounts) => string | number | undefined;
  group: "daily" | "business" | "setup";
  /** Shown only in a studio whose registry has this part (Me.clipping): its make-up, never a Settings switch. */
  needs?: "lanes" | "workView" | "brandExamples";
}

const NAV: NavItem[] = [
  { to: "/", label: "Home", icon: "home", group: "daily" },
  { to: "/dump", label: "Add", icon: "dump", group: "daily" },
  { to: "/calendar", label: "Posts", icon: "calendar", group: "daily" },
  { to: "/review", label: "New posts to look at", short: "Review", icon: "review", badge: (s) => s.reviewCount || undefined, group: "daily" },
  // Clipping is a main-nav button in EVERY studio, on the phone's bottom bar and the desktop sidebar,
  // shown whether Clipping is switched on, off or has no storage yet (owner, 21 Dec 2026). No `needs`:
  // the page itself says what state it is in. Guard: validator clipping-everywhere, tests/unit/clipping-everywhere.test.ts.
  { to: "/clipping", label: "Clipping", icon: "clip", group: "daily" },
  // The rebuild (phase 2), only in studios that have them: each content type's queue and rules, and
  // every upload's progress with every clip and reason.
  { to: "/lanes", label: "Lanes", icon: "calendar", group: "daily", needs: "lanes" },
  { to: "/work", label: "Work", icon: "review", group: "daily", needs: "workView" },
  { to: "/photos", label: "Photo sets", icon: "photo", group: "business" },
  { to: "/deals", label: "Deals", icon: "deals", badge: (s) => s.followups || undefined, group: "business" },
  { to: "/brain", label: "Client Brain", icon: "brain", group: "business" },
  // The rebuild (phase 3): links to videos she likes, read when moments and words are picked.
  { to: "/brand-examples", label: "Brand examples", icon: "brain", group: "business", needs: "brandExamples" },
  { to: "/research", label: "Research", icon: "research", group: "business" },
  { to: "/stats", label: "Stats", icon: "stats", group: "business" },
  { to: "/voice", label: "Voice overs", icon: "voice", group: "business" },
  // Where a creator connects Instagram and TikTok and, below them, her own optional services and keys.
  // The Setup tab is gone (owner, 13 Nov 2026): its keys live at the bottom of Connections.
  { to: "/settings/connections", label: "Connections", icon: "connect", group: "setup" },
  { to: "/settings", label: "Settings", icon: "settings", group: "setup" },
  { to: "/help", label: "Help", icon: "help", group: "setup" },
];

// The phone's bottom bar. Clipping stays here, never only under More (validator clipping-everywhere).
const TABS = ["/", "/dump", "/review", "/calendar", "/clipping"];

export interface ShellCounts {
  reviewCount: number;
  followups: number;
}

/** Privacy and Terms (public pages served by the Worker, worker/routes/legal.ts), in the footer of
 *  every screen: the desktop sidebar's foot, the phone Menu sheet, the login card. Plain links, not
 *  router links: the pages are not part of the app. Validator legal-pages checks all three. */
export function LegalLinks() {
  return (
    <footer className="legal-links" aria-label="Privacy and terms">
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
    </footer>
  );
}

/**
 * Log out of this device: ends the session (POST /api/auth/logout) and reloads to the login card.
 * In the sidebar foot and the phone Menu sheet, so every screen has it (until 7 Oct 2026 the route
 * existed and nothing in the app called it: found live on sample1).
 */
export function LogOutButton() {
  const [busy, setBusy] = useState(false);
  async function logOut() {
    setBusy(true);
    try {
      await post("/api/auth/logout");
    } catch {
      // The session cookie is cleared server-side when it can be; the reload shows where we stand.
    }
    window.location.assign("/");
  }
  return (
    <button type="button" className="log-out" onClick={logOut} disabled={busy}>
      {busy ? "Logging out…" : "Log out"}
    </button>
  );
}

export function Shell() {
  const { me, counts, health } = useApp();
  const loc = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const items = NAV.filter((n) => !n.needs || me?.[n.needs] === true);
  const allOk = health.every((h) => h.light === "green" || h.light === "grey");
  const badge = (n: NavItem) => n.badge?.(counts);
  const menuItems = items.filter((n) => !TABS.includes(n.to));
  const menuBadge = menuItems.reduce((sum, n) => sum + (Number(badge(n)) || 0), 0);
  const inMenu = menuItems.some((n) => (n.to === "/" ? loc.pathname === "/" : loc.pathname.startsWith(n.to)));

  // The sheet closes on navigation and on Escape.
  useEffect(() => setMenuOpen(false), [loc.pathname, loc.search]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => (e.key === "Escape" ? setMenuOpen(false) : undefined);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  const link = (n: NavItem, bar = false) => (
    <NavLink key={n.to} to={n.to} end={n.to === "/" || n.to === "/settings"}>
      <Icon name={n.icon} />
      {bar && n.short ? n.short : n.label === "Client Brain" ? wordsFor(me?.wording).brain : n.label}
      {badge(n) ? (
        <span className="badge" aria-label={`${badge(n)} waiting`}>
          {badge(n)}
        </span>
      ) : null}
    </NavLink>
  );

  return (
    <div className="shell">
      <aside className="sidebar">
        <NavLink to="/" className="brand" aria-label={`${studio().appName} home`}>
          <Wordmark />
        </NavLink>
        <nav className="nav" aria-label="Main">
          {items.filter((n) => n.group === "daily").map((n) => link(n))}
          <hr className="nav-rule" />
          {items.filter((n) => n.group === "business").map((n) => link(n))}
          <hr className="nav-rule" />
          {items.filter((n) => n.group === "setup").map((n) => link(n))}
        </nav>
        <div className="sidebar-foot">
          <NavLink to="/settings" className="row">
            <span className={`dot ${allOk ? "green" : "yellow"}`} aria-hidden="true" />
            {allOk ? "All systems OK" : "Something needs you"}
          </NavLink>
          <div className="who" title={me?.email}>
            {me?.email}
          </div>
          <LogOutButton />
          <LegalLinks />
        </div>
      </aside>
      <main className="main" id="main">
        <BackLink />
        <FreeAiNote />
        <WhatsNewNote />
        <Outlet />
        <Tour />
      </main>
      {menuOpen ? <button type="button" className="more-back" aria-label="Close the menu" onClick={() => setMenuOpen(false)} /> : null}
      <div className="more-sheet" id="more-sheet" hidden={!menuOpen}>
        <nav aria-label="More screens">{menuItems.map((n) => link(n))}</nav>
        <LogOutButton />
        <LegalLinks />
      </div>
      <nav className="tabbar" aria-label="Main">
        {items.filter((n) => TABS.includes(n.to)).map((n) => link(n, true))}
        <button type="button" data-menu className={inMenu ? "active" : ""} aria-expanded={menuOpen} aria-controls="more-sheet" onClick={() => setMenuOpen((v) => !v)}>
          <Icon name={menuOpen ? "close" : "more"} />
          More
          {menuBadge ? (
            <span className="badge" aria-label={`${menuBadge} waiting`}>
              {menuBadge}
            </span>
          ) : null}
        </button>
      </nav>
    </div>
  );
}

/**
 * The one-time "What's new" note (studios/<slug>.json "whatsNew"; worker/routes/whatsNew.ts): the
 * owner sees it once, at the top of the screen, until she taps Got it. Never again after that.
 */
function WhatsNewNote() {
  const [note, setNote] = useState<WhatsNew | null>(null);
  useEffect(() => {
    void get<{ note: WhatsNew | null }>("/api/whats-new")
      .then((r) => setNote(r.note))
      .catch(() => undefined);
  }, []);
  if (!note) return null;
  return (
    <section className="whats-new" role="status" aria-label={note.title}>
      <h2>{note.title}</h2>
      <ul>
        {note.lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <button
        type="button"
        className="btn block"
        data-primary
        onClick={() => {
          setNote(null);
          void post(`/api/whats-new/${encodeURIComponent(note.id)}/seen`).catch(() => undefined);
        }}
      >
        Got it
      </button>
    </section>
  );
}

/**
 * make-it-calm: a written way back on every screen but Home ("← Back"), to where she was; to Home
 * when there is nowhere to go back to (she opened the link straight from an email).
 */
function BackLink() {
  const loc = useLocation();
  const navigate = useNavigate();
  if (loc.pathname === "/") return null;
  // The Rejected bin says where its way back goes: the Posts list it was opened from.
  if (loc.pathname === "/calendar/bin")
    return (
      <Link className="back-link" to="/calendar">
        ← Back to Posts
      </Link>
    );
  return (
    <a
      href="/"
      className="back-link"
      onClick={(e) => {
        e.preventDefault();
        if (window.history.length > 1 && (window.history.state as { idx?: number } | null)?.idx) navigate(-1);
        else navigate("/");
      }}
    >
      ← Back
    </a>
  );
}
