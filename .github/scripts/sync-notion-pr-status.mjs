#!/usr/bin/env node
/**
 * POC — synchronise l’état des PRs GitHub dans un ticket Notion.
 *
 * Résolution du ticket (dans l’ordre) :
 * 1. URL Notion dans le body de la PR
 * 2. ID ticket (ex. TAS-248) dans : titre PR, description, branche, messages de commit,
 *    commentaires (conversation, review, inline — bots exclus)
 *
 * Sur chaque ticket résolu (refresh complet) :
 * - découvrir toutes les PR liées (tags flexibles + lignes « PR #N » + PR courante)
 * - fetch GitHub de chaque PR → tags contenu, section « GitHub PRs » (+ commits ticket),
 *   colonnes « PR status » / « PR done » (terminées/total)
 * Résolution pages : ID/URL côté GitHub + Search Notion « PR #N » (sens inverse, pas de scan full DB)
 *
 * Tags acceptés : #PR50, #PR 50, PR #50, PR#50, #50PR, #50 PR, 50#PR, 50 #PR
 * → hors section : « 🟢 PR #50 » (icône = état, sans texte) + lien sur « PR #50 »
 * → section « GitHub PRs » : « 🟢 PR #50 · Open · titre · JJ/MM/AA - HHhMM »
 *   commits : « sha · message · JJ/MM/AA - HHhMM » (sha + PR #N = liens)
 *   skip si fingerprint identique (dates incluses), sinon upsert ligne par ligne
 * Les blocs utilisateur sous « GitHub PRs » ne sont pas supprimés.
 *
 * Description GitHub : section « Tickets liés » (ID cliquable, nom, date du lien).
 * La date est posée à la première écriture et conservée ensuite.
 * IDs ticket : tout préfixe de la forme PREFIX-123. Notion confirme que la page existe.
 * NOTION_ID_PREFIX (virgules autorisées) limite la recherche quand il est défini.
 *
 * Secret GitHub : NOTION_API_VR
 * Data sources : NOTION_DATA_SOURCE_IDS ci-dessous
 *
 * Env optionnelles :
 * - NOTION_ID_PROPERTY, NOTION_ID_PREFIX, NOTION_VERSION
 */

const NOTION_DATA_SOURCE_IDS = ["40804205-6850-806d-b489-000b8b09ba97"];

const NOTION_TOKEN = process.env.NOTION_TOKEN;
const NOTION_ID_PROPERTY = process.env.NOTION_ID_PROPERTY || " ID";
const NOTION_ID_PREFIX = (process.env.NOTION_ID_PREFIX || "").trim().toUpperCase();
const NOTION_VERSION = process.env.NOTION_VERSION || "2026-03-11";

const PR_NUMBER = process.env.PR_NUMBER || "";
const PR_TITLE = process.env.PR_TITLE || "";
const PR_BODY = process.env.PR_BODY || "";
const PR_HEAD_REF = process.env.PR_HEAD_REF || "";
const PR_HTML_URL = process.env.PR_HTML_URL || "";
const PR_STATE = process.env.PR_STATE || "open";
const PR_DRAFT = process.env.PR_DRAFT === "true";
const PR_MERGED = process.env.PR_MERGED === "true";
const PR_COMMENT = process.env.PR_COMMENT || "";

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY || "";

const NOTION_URL_RE = /https?:\/\/(?:[a-z0-9-]+\.)*(?:notion\.so|notion\.site|notion\.com)\/[^\s)>\]"']+/gi;
const TICKET_ID_RE = /\b([A-Za-z][A-Za-z0-9]{0,15})-(\d+)\b/g;
const PR_LABEL_STATUS = "Open|Closed|Merged|Draft";
/** Formes flexibles de tag PR (capture le numéro). */
const FLEX_PR_TAG_RE = /#PR\s*(\d+)\b|PR\s*#\s*(\d+)\b|#\s*(\d+)\s*PR\b|(\d+)\s*#PR\b/gi;
/** Label sync contenu (avec ou sans ancien « · Open ») ou section. */
const PR_LABEL_RE = /(?:[🟢🔴💟📝]\s*)?PR\s*#(\d+)(?:\s*·\s*(?:Open|Closed|Merged|Draft))?/gi;
/** Commit sous une PR dans la section. */
const SECTION_COMMIT_LINE_RE = /^[a-f0-9]{7}\s*·/i;
/**
 * Ligne section complète : « 🟢 PR #50 · Open · titre/date » (≥ 2 séparateurs · après le n°)
 * — pas le tag court contenu « 🟢 PR #50 ».
 */
const SECTION_PR_FULL_LINE_RE = /(?:PR\s*#|#PR)\s*\d+\s*·\s*(?:Open|Closed|Merged|Draft)\s*·\s*\S/i;

const SECTION_TITLE = "GitHub PRs";
const LINKED_TICKETS_START = "<!-- notion-linked-tickets:start -->";
const LINKED_TICKETS_END = "<!-- notion-linked-tickets:end -->";
/** Limite Notion : 2 000 caractères par objet rich_text, pas par bloc. */
const NOTION_RICH_TEXT_CHUNK = 2000;
const PROP_PR_STATUS = "PR status";
const PROP_PR_DONE = "PR done";
/** Couleurs select Notion : default | gray | brown | orange | yellow | green | blue | purple | pink | red */
const PR_STATUS_OPTIONS = [
  { name: "None", color: "default" },
  { name: "Remaining", color: "yellow" },
  { name: "All open", color: "green" },
  { name: "All draft", color: "brown" },
  { name: "All merged", color: "purple" },
  { name: "All closed", color: "red" },
  { name: "All done", color: "blue" },
];
const DONE_PR_STATUSES = new Set(["Merged", "Closed"]);

const NOTION_MIN_INTERVAL_MS = 350;
const NOTION_MAX_429_RETRIES = 6;
/** Scan ID fallback : plafond pages (évite de vider le quota sur d’énormes boards). */
const MAX_ID_SCAN_PAGES = 300;

function fail(message, code = 1) {
  console.error(`❌ ${message}`);
  process.exit(code);
}

function resolveEventPrStatus() {
  if (PR_MERGED) return "Merged";
  if (PR_STATE === "closed") return "Closed";
  if (PR_DRAFT) return "Draft";
  return "Open";
}

function statusFromGithubPr(pr) {
  if (pr.merged_at || pr.merged) return "Merged";
  if (pr.state === "closed") return "Closed";
  if (pr.draft) return "Draft";
  return "Open";
}

function statusEmoji(status) {
  if (status === "Merged") return "💟";
  if (status === "Closed") return "🔴";
  if (status === "Draft") return "📝";
  return "🟢";
}

function formatPrTagLabel({ prNumber, status }) {
  return `${statusEmoji(status)} PR #${prNumber}`;
}

/** « 10/12/26 - 10h23 » (Europe/Paris). */
function formatFrDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("fr-FR", {
      timeZone: "Europe/Paris",
      day: "2-digit",
      month: "2-digit",
      year: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
      .formatToParts(d)
      .filter(p => p.type !== "literal")
      .map(p => [p.type, p.value]),
  );
  if (!parts.day || !parts.month || !parts.year || parts.hour == null || parts.minute == null) return "";
  return `${parts.day}/${parts.month}/${parts.year} - ${parts.hour}h${parts.minute}`;
}

function safePrTitle(title) {
  return String(title || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function safeCommitMessage(message) {
  return String(message || "")
    .split("\n")[0]
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

function textSeg(content, url) {
  if (!content) return null;
  if (url) return { type: "text", text: { content, link: { url } } };
  return { type: "text", text: { content } };
}

function richTextToPlain(parts) {
  return (parts || []).map(p => p?.text?.content || "").join("");
}

/** Normalise pour comparer Notion ↔ attendu (espaces, variation selectors emoji). */
function normalizeSectionPlain(text) {
  return String(text || "")
    .normalize("NFC")
    .replace(/\uFE0F/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** rich_text section : « 🟢 PR #50 · Open · titre · 10/12/26 - 10h23 » (lien sur « PR #50 »). */
function richTextPrSectionLine({ prNumber, status, title, url, updatedAt }) {
  const titlePart = safePrTitle(title);
  const when = formatFrDateTime(updatedAt);
  let suffix = ` · ${status}`;
  if (titlePart) suffix += ` · ${titlePart}`;
  if (when) suffix += ` · ${when}`;
  return [textSeg(`${statusEmoji(status)} `), textSeg(`PR #${prNumber}`, url), textSeg(suffix)].filter(Boolean);
}

/** rich_text commit : sha cliquable + message + datetime. */
function richTextCommitLine({ sha, message, url, date }) {
  const short = String(sha || "").slice(0, 7);
  const msg = safeCommitMessage(message);
  const when = formatFrDateTime(date);
  const parts = [textSeg(short, url)].filter(Boolean);
  let rest = "";
  if (msg) rest += ` · ${msg}`;
  if (when) rest += ` · ${when}`;
  if (rest) parts.push(textSeg(rest));
  return parts;
}

function extractPrNumberFromSectionLine(text) {
  const m = String(text || "").match(/(?:PR\s*#|#PR)\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

function buildExpectedSectionEntries(prInfos, ticketKeys) {
  return [...prInfos]
    .sort((a, b) => a.prNumber - b.prNumber)
    .map(pr => {
      const lineRich = richTextPrSectionLine(pr);
      const commits = (pr.commits || []).filter(c => textMentionsTicket(c.message, ticketKeys));
      return {
        prNumber: pr.prNumber,
        linePlain: richTextToPlain(lineRich),
        lineRich,
        commits: commits.map(c => {
          const lineRichCommit = richTextCommitLine(c);
          return {
            linePlain: richTextToPlain(lineRichCommit),
            lineRich: lineRichCommit,
          };
        }),
      };
    });
}

function sectionFingerprint(entries) {
  return entries
    .map(e => {
      const line = normalizeSectionPlain(e.linePlain);
      const commits = (e.commits || []).map(c => normalizeSectionPlain(c.linePlain)).join("\n");
      return `${line}\n${commits}`;
    })
    .join("\n---\n");
}

function acceptedTicketPrefixes() {
  if (!NOTION_ID_PREFIX) return null;
  return new Set(NOTION_ID_PREFIX.split(/[,\s]+/).filter(Boolean));
}

function textItemFrom(content, { annotations, link } = {}) {
  const item = { type: "text", text: { content } };
  if (link) item.text.link = { url: link };
  if (annotations) item.annotations = annotations;
  return item;
}

function pushTextChunks(out, content, options) {
  if (!content) return;
  for (let i = 0; i < content.length; i += NOTION_RICH_TEXT_CHUNK) {
    out.push(textItemFrom(content.slice(i, i + NOTION_RICH_TEXT_CHUNK), options));
  }
}

const STATUS_EMOJI_TAIL_RE = /[🟢🔴💟📝]\s*$/u;
const STATUS_EMOJI_HEAD_RE = /^[🟢🔴💟📝]\s*/u;

/**
 * Découpe seulement les segments `text` qui portent un tag PR.
 * Annotations, liens non-PR, mentions et équations restent en place.
 * Si le segment précédent finit déjà par un emoji de statut, on le remplace
 * au lieu d’en préfixer un second (évite 🟢 🟢 PR #N à chaque sync).
 */
function rewriteRichTextPreservingFormat(richText, prInfos) {
  const byNumber = new Map(prInfos.map(p => [Number(p.prNumber), p]));
  const out = [];

  for (const item of richText || []) {
    const content = item?.type === "text" ? item?.text?.content : null;
    if (typeof content !== "string") {
      out.push(item);
      continue;
    }

    const rewritten = replaceAllPrTagsInText(content, prInfos);
    if (!/PR\s*#\d+/i.test(rewritten)) {
      out.push(item);
      continue;
    }

    let body = rewritten;
    const prev = out[out.length - 1];
    const prevContent = prev?.type === "text" ? prev.text?.content : null;
    if (typeof prevContent === "string" && STATUS_EMOJI_TAIL_RE.test(prevContent) && STATUS_EMOJI_HEAD_RE.test(body)) {
      const label = body.match(STATUS_EMOJI_HEAD_RE)?.[0] || "";
      out[out.length - 1] = {
        ...prev,
        text: {
          ...(prev.text || {}),
          content: prevContent.replace(STATUS_EMOJI_TAIL_RE, label),
        },
      };
      body = body.replace(STATUS_EMOJI_HEAD_RE, "");
    }

    const annotations = item.annotations;
    const fallbackLink = item.text?.link?.url || null;
    const re = /PR\s*#(\d+)/gi;
    let last = 0;
    for (const match of body.matchAll(re)) {
      const prNumber = Number(match[1]);
      const pr = byNumber.get(prNumber);
      const start = match.index ?? 0;
      if (start > last) {
        pushTextChunks(out, body.slice(last, start), { annotations, link: fallbackLink });
      }
      pushTextChunks(out, `PR #${prNumber}`, { annotations, link: pr?.url || fallbackLink });
      last = start + match[0].length;
    }
    if (last < body.length) {
      pushTextChunks(out, body.slice(last), { annotations, link: fallbackLink });
    }
  }

  return out;
}

function richTextSignature(parts) {
  return JSON.stringify(
    (parts || []).map(item => {
      if (item?.type !== "text") {
        return { type: item?.type || "unknown", plain: item?.plain_text || "" };
      }
      return {
        type: "text",
        content: item.text?.content || "",
        link: item.text?.link?.url || null,
        annotations: item.annotations || null,
      };
    }),
  );
}

function computeGlobalPrStatus(prs) {
  const total = prs.length;
  if (total === 0) return { status: "None", done: "0/0" };

  const doneCount = prs.filter(p => DONE_PR_STATUSES.has(p.status)).length;
  const done = `${doneCount}/${total}`;

  const all = status => prs.every(p => p.status === status);
  if (all("Merged")) return { status: "All merged", done };
  if (all("Closed")) return { status: "All closed", done };
  // Tout terminé (Merged et/ou Closed mélangés)
  if (prs.every(p => DONE_PR_STATUSES.has(p.status))) return { status: "All done", done };
  if (all("Draft")) return { status: "All draft", done };
  if (all("Open")) return { status: "All open", done };
  return { status: "Remaining", done };
}

function notionHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${NOTION_TOKEN}`,
    "Notion-Version": NOTION_VERSION,
    "Content-Type": "application/json",
    ...extra,
  };
}

let notionNextSlotMs = 0;
/** data_source_id + database_id des boards suivis (cache). */
let trackedParentIdsPromise = null;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function notionFetch(path, { method = "GET", body } = {}, attempt = 0) {
  const now = Date.now();
  const wait = Math.max(0, notionNextSlotMs - now);
  if (wait) await sleep(wait);
  notionNextSlotMs = Date.now() + NOTION_MIN_INTERVAL_MS;

  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method,
    headers: notionHeaders(),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { message: text };
  }
  if (res.status === 429 && attempt < NOTION_MAX_429_RETRIES) {
    const headerSec = Number(res.headers.get("retry-after"));
    const retryAfterSec = Number.isFinite(headerSec) && headerSec > 0 ? headerSec : Math.min(60, 2 ** attempt);
    console.warn(
      `⏳ Notion 429 ${method} ${path} — retry dans ${retryAfterSec}s (${attempt + 1}/${NOTION_MAX_429_RETRIES})`,
    );
    await sleep(retryAfterSec * 1000);
    return notionFetch(path, { method, body }, attempt + 1);
  }
  if (!res.ok) {
    const detail = json.message || text;
    throw new Error(`Notion API ${res.status} ${method} ${path}: ${detail}`);
  }
  return json;
}

async function ensureTrackedParentIds() {
  if (trackedParentIdsPromise) return trackedParentIdsPromise;
  trackedParentIdsPromise = (async () => {
    const ids = new Set();
    for (const rawId of NOTION_DATA_SOURCE_IDS) {
      const dataSourceId = formatNotionId(rawId);
      ids.add(dataSourceId);
      try {
        const ds = await notionFetch(`/data_sources/${dataSourceId}`);
        if (ds?.id) ids.add(formatNotionId(ds.id));
        if (ds?.database_id) ids.add(formatNotionId(ds.database_id));
        if (ds?.parent?.database_id) ids.add(formatNotionId(ds.parent.database_id));
        if (ds?.parent?.data_source_id) ids.add(formatNotionId(ds.parent.data_source_id));
      } catch (err) {
        console.warn(`⚠️  Parent ids data_source ${dataSourceId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return ids;
  })();
  return trackedParentIdsPromise;
}

function pageBelongsToTrackedSources(page, trackedIds) {
  const parent = page?.parent || {};
  const candidates = [parent.database_id, parent.data_source_id].filter(Boolean).map(formatNotionId);
  return candidates.some(id => trackedIds.has(id));
}

/** Search workspace (pages accessibles à l’intégration), paginé. */
async function searchNotionPages(query) {
  const pages = [];
  let cursor;
  do {
    const body = {
      query,
      page_size: 25,
      filter: { property: "object", value: "page" },
    };
    if (cursor) body.start_cursor = cursor;
    const data = await notionFetch("/search", { method: "POST", body });
    for (const r of data.results || []) {
      if (r.object === "page") pages.push(r);
    }
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);
  return pages;
}

async function githubFetch(path, { method = "GET", body } = {}) {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) {
    throw new Error("GITHUB_TOKEN / GITHUB_REPOSITORY manquants");
  }
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "notion-pr-status-sync",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { message: text };
  }
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} ${method} ${path}: ${json.message || text}`);
  }
  return json;
}

function extractNotionPageIdFromUrl(url) {
  const cleaned = url.split("?")[0].split("#")[0];
  const match = cleaned.match(/([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (!match) return null;
  const raw = match[1].replace(/-/g, "").toLowerCase();
  if (raw.length !== 32) return null;
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
}

function findNotionUrls(text) {
  const urls = text.match(NOTION_URL_RE) || [];
  const out = [];
  for (const url of urls) {
    const id = extractNotionPageIdFromUrl(url);
    if (id) out.push({ pageId: id, source: `url:${url}` });
  }
  return out;
}

function extractTicketIds(text) {
  const allowed = acceptedTicketPrefixes();
  const found = new Map();
  TICKET_ID_RE.lastIndex = 0;
  let m;
  while ((m = TICKET_ID_RE.exec(text)) !== null) {
    const prefix = m[1].toUpperCase();
    const number = Number(m[2]);
    if (!Number.isFinite(number)) continue;
    if (allowed && !allowed.has(prefix)) continue;
    const raw = `${prefix}-${number}`;
    found.set(raw, { prefix, number, raw });
  }
  return [...found.values()];
}

function textMentionsTicket(text, ticketKeys) {
  if (!ticketKeys?.size) return false;
  const ids = extractTicketIds(text);
  return ids.some(t => ticketKeys.has(t.raw));
}

function collectPrNumbersFromText(text, into = new Set()) {
  FLEX_PR_TAG_RE.lastIndex = 0;
  for (const m of text.matchAll(FLEX_PR_TAG_RE)) {
    const n = Number(m[1] || m[2] || m[3] || m[4]);
    if (Number.isFinite(n)) into.add(n);
  }
  PR_LABEL_RE.lastIndex = 0;
  for (const m of text.matchAll(PR_LABEL_RE)) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) into.add(n);
  }
  return into;
}

function replacePrTagsInText(text, prNumber, label) {
  const n = String(prNumber);
  // Placeholder : évite que « PR #50 » dans un label déjà sync soit re-matché par le flex
  const ph = `\u0000PR${n}\u0000`;
  // Labels sync : « 🟢 PR #n » ou ancien « 🟢 PR #n · Open » (doublons inclus)
  const labelForN = new RegExp(
    `(?:[🟢🔴💟📝]\\s*)*PR\\s*#${n}(?:\\s*·\\s*(?:${PR_LABEL_STATUS})(?:\\s*·\\s*(?:${PR_LABEL_STATUS}))*)?\\b`,
    "gi",
  );
  const flexForN = new RegExp(`#PR\\s*${n}\\b|PR\\s*#\\s*${n}\\b|#\\s*${n}\\s*PR\\b|${n}\\s*#PR\\b`, "gi");
  let next = text.replace(labelForN, ph);
  next = next.replace(flexForN, ph);
  if (new RegExp(`^PR\\s*#?${n}\\s*$`, "i").test(next.trim())) {
    next = ph;
  }
  return next.split(ph).join(label);
}

function replaceAllPrTagsInText(text, prInfos) {
  let next = text;
  // Plus grands numéros d’abord pour éviter 5 vs 50
  const sorted = [...prInfos].sort((a, b) => b.prNumber - a.prNumber);
  for (const pr of sorted) {
    next = replacePrTagsInText(next, pr.prNumber, formatPrTagLabel(pr));
  }
  return next;
}

function isGithubPrSectionManagedLine(text) {
  const t = normalizeSectionPlain(text);
  return SECTION_COMMIT_LINE_RE.test(t) || SECTION_PR_FULL_LINE_RE.test(t);
}

async function fetchPrCommitMessages() {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !PR_NUMBER) return "";
  try {
    const commits = await fetchAllPrCommits(PR_NUMBER);
    return commits.map(c => c.message).join("\n");
  } catch (err) {
    console.warn(`⚠️  Impossible de lire les commits PR: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}

function isCommentEvent() {
  const name = process.env.GITHUB_EVENT_NAME || "";
  return name === "issue_comment" || name === "pull_request_review_comment" || name === "pull_request_review";
}

function shouldSkipCommentWithoutTicket() {
  if (!isCommentEvent()) return false;
  const text = PR_COMMENT.trim();
  if (!text) return true;
  if (findNotionUrls(text).length > 0) return false;
  return extractTicketIds(text).length === 0;
}

function isBotActor(user) {
  if (!user) return false;
  if (user.type === "Bot") return true;
  return /\[bot\]$/i.test(user.login || "");
}

async function fetchPrDiscussionText() {
  const chunks = [];
  if (GITHUB_TOKEN && GITHUB_REPOSITORY && PR_NUMBER) {
    const sources = [`/issues/${PR_NUMBER}/comments`, `/pulls/${PR_NUMBER}/comments`, `/pulls/${PR_NUMBER}/reviews`];
    try {
      for (const source of sources) {
        let page = 1;
        while (page <= 5) {
          const items = await githubFetch(`${source}?per_page=100&page=${page}`);
          if (!Array.isArray(items) || items.length === 0) break;
          for (const item of items) {
            if (isBotActor(item.user)) continue;
            if (item.body) chunks.push(item.body);
          }
          if (items.length < 100) break;
          page++;
        }
      }
    } catch (err) {
      console.warn(`⚠️  Impossible de lire les commentaires PR: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (PR_COMMENT) chunks.push(PR_COMMENT);
  return chunks.join("\n");
}

async function loadPullRequestContext() {
  const context = {
    title: PR_TITLE,
    body: PR_BODY,
    headRef: PR_HEAD_REF,
    htmlUrl: PR_HTML_URL,
  };
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !PR_NUMBER) return context;
  try {
    const pr = await githubFetch(`/pulls/${PR_NUMBER}`);
    if (pr?.title) context.title = pr.title;
    if (typeof pr?.body === "string") context.body = pr.body;
    if (pr?.head?.ref) context.headRef = pr.head.ref;
    if (pr?.html_url) context.htmlUrl = pr.html_url;
  } catch (err) {
    console.warn(`⚠️  Impossible de relire la PR: ${err instanceof Error ? err.message : String(err)}`);
  }
  return context;
}

async function fetchAllPrCommits(prNumber) {
  const out = [];
  let page = 1;
  while (page <= 5) {
    const commits = await githubFetch(`/pulls/${prNumber}/commits?per_page=100&page=${page}`);
    if (!Array.isArray(commits) || commits.length === 0) break;
    for (const c of commits) {
      out.push({
        sha: c.sha,
        message: c.commit?.message || "",
        url: c.html_url || `https://github.com/${GITHUB_REPOSITORY}/commit/${c.sha}`,
        date: c.commit?.committer?.date || c.commit?.author?.date || null,
      });
    }
    if (commits.length < 100) break;
    page++;
  }
  return out;
}

async function fetchPrInfo(prNumber) {
  const isEvent = String(prNumber) === String(PR_NUMBER);
  let pr = null;
  try {
    pr = await githubFetch(`/pulls/${prNumber}`);
  } catch (err) {
    if (!isEvent || !PR_HTML_URL) throw err;
    console.warn(`⚠️  Fetch PR #${prNumber}: ${err instanceof Error ? err.message : String(err)} — fallback event`);
  }

  const commits = await fetchAllPrCommits(prNumber).catch(() => []);
  return {
    prNumber: Number(prNumber),
    status: pr ? statusFromGithubPr(pr) : resolveEventPrStatus(),
    title: pr?.title || (isEvent ? PR_TITLE : "") || `PR #${prNumber}`,
    url: pr?.html_url || (isEvent ? PR_HTML_URL : "") || `https://github.com/${GITHUB_REPOSITORY}/pull/${prNumber}`,
    updatedAt: pr?.updated_at || null,
    commits,
  };
}

function formatNotionId(raw) {
  const id = String(raw).replace(/-/g, "");
  if (id.length !== 32) {
    throw new Error(`UUID Notion invalide: "${raw}" (attendu 32 hex)`);
  }
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

function readIdPayload(prop) {
  if (!prop) return null;
  return prop.unique_id || prop.auto_increment_id || null;
}

function pickPageForTicket(results, ticket, idPropertyName) {
  if (!results.length) return null;
  if (!ticket.prefix) return results[0].id;
  const match = results.find(page => {
    const prop = page.properties?.[idPropertyName] || page.properties?.ID;
    const uid = readIdPayload(prop);
    if (!uid) return true;
    const pagePrefix = (uid.prefix || "").toUpperCase();
    return !pagePrefix || pagePrefix === ticket.prefix;
  });
  return match?.id ?? null;
}

function findIdPropertyMeta(properties) {
  const props = properties || {};
  const preferredNames = [NOTION_ID_PROPERTY, "ID", "Identifiant", "Id"];
  for (const name of preferredNames) {
    if (props[name]) {
      return { name, type: props[name].type };
    }
  }
  const unique = Object.entries(props).find(([, p]) => p?.type === "unique_id" || p?.type === "auto_increment_id");
  if (unique) return { name: unique[0], type: unique[1].type };
  return null;
}

function buildTicketFilters(idMeta, ticket) {
  if (!idMeta) {
    throw new Error(`Aucune propriété ID trouvée (cherché: ${NOTION_ID_PROPERTY} / Identifiant).`);
  }
  const name = idMeta.name;
  if (idMeta.type === "unique_id") {
    return [{ property: name, unique_id: { equals: ticket.number } }];
  }
  if (idMeta.type === "auto_increment_id") {
    return [{ property: name, auto_increment_id: { equals: ticket.number } }];
  }
  if (idMeta.type === "rich_text") {
    return [{ property: name, rich_text: { equals: ticket.raw } }];
  }
  if (idMeta.type === "title") {
    return [{ property: name, title: { equals: ticket.raw } }];
  }
  if (idMeta.type === "number") {
    return [{ property: name, number: { equals: ticket.number } }];
  }
  throw new Error(`Type de propriété ID non supporté: ${name} (${idMeta.type})`);
}

async function queryTicketInDataSource(dataSourceId, body) {
  return notionFetch(`/data_sources/${dataSourceId}/query`, {
    method: "POST",
    body,
  });
}

function parseTicketNumberValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const m = value.trim().match(/^(?:[A-Za-z][A-Za-z0-9]{0,15}-)?(\d+)$/);
    if (m) return Number(m[1]);
  }
  if (value && typeof value === "object" && typeof value.number === "number") return value.number;
  return null;
}

function readTicketNumberFromPage(page, idPropertyName) {
  const prop = page.properties?.[idPropertyName] || page.properties?.ID;
  if (!prop) return null;
  const uid = readIdPayload(prop);
  return (
    parseTicketNumberValue(uid) ??
    parseTicketNumberValue(prop.number) ??
    parseTicketNumberValue(prop.auto_increment_id) ??
    parseTicketNumberValue(prop.unique_id) ??
    null
  );
}

function readTicketRawFromPage(page, idPropertyName) {
  const prop = page.properties?.[idPropertyName] || page.properties?.ID;
  if (!prop) return null;
  const uid = readIdPayload(prop);
  const num = readTicketNumberFromPage(page, idPropertyName);
  if (num == null) return null;
  const prefix = (uid?.prefix || NOTION_ID_PREFIX || "").toUpperCase();
  return prefix ? `${prefix}-${num}` : String(num);
}

/** Fallback léger : Search « STAT-212 » puis match propriété ID (pas de full DB). */
async function findPageBySearch(ticket, idPropertyName) {
  const trackedIds = await ensureTrackedParentIds();
  const queries = [ticket.raw, String(ticket.number)];
  if (ticket.prefix) queries.push(`${ticket.prefix}-${ticket.number}`);

  for (const q of [...new Set(queries.filter(Boolean))]) {
    const pages = await searchNotionPages(q);
    for (const page of pages) {
      if (page.archived) continue;
      if (!pageBelongsToTrackedSources(page, trackedIds)) continue;
      const prop = page.properties?.[idPropertyName] || page.properties?.ID;
      const num = readTicketNumberFromPage(page, idPropertyName);
      if (num !== ticket.number) continue;
      const uid = readIdPayload(prop);
      const prefix = (uid?.prefix || "").toUpperCase();
      if (ticket.prefix && prefix && prefix !== ticket.prefix) continue;
      console.log(`📂 Trouvé ${ticket.raw} via search « ${q} » → ${page.id}`);
      return page.id;
    }
  }
  return null;
}

/** Dernier recours plafonné (props query only, sans lire le body des pages). */
async function findPageByScanning(dataSourceId, ticket, idPropertyName) {
  let cursor;
  let scanned = 0;
  let sampleLogged = false;
  do {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const data = await queryTicketInDataSource(dataSourceId, body);
    for (const page of data.results || []) {
      scanned += 1;
      const prop = page.properties?.[idPropertyName] || page.properties?.ID;
      if (!sampleLogged) {
        sampleLogged = true;
        console.log(`🧪 Sample prop « ${idPropertyName} »: ${JSON.stringify(prop)}`);
      }
      const num = readTicketNumberFromPage(page, idPropertyName);
      if (num !== ticket.number) continue;
      const uid = readIdPayload(prop);
      const prefix = (uid?.prefix || "").toUpperCase();
      if (ticket.prefix && prefix && prefix !== ticket.prefix) continue;
      console.log(`📂 Trouvé ${ticket.raw} par scan plafonné (${scanned} pages) → ${page.id}`);
      return page.id;
    }
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor && scanned < MAX_ID_SCAN_PAGES);
  if (cursor) {
    console.warn(
      `⚠️  Scan data_source ${dataSourceId}: stop après ${scanned} page(s) (plafond ${MAX_ID_SCAN_PAGES}), pas de ${ticket.raw}`,
    );
  } else {
    console.warn(`⚠️  Scan data_source ${dataSourceId}: ${scanned} page(s), pas de ${ticket.raw}`);
  }
  return null;
}

async function findPageByUniqueId(ticket) {
  if (!NOTION_DATA_SOURCE_IDS.length) {
    throw new Error("NOTION_DATA_SOURCE_IDS est vide — ajoute au moins un data_source_id dans le script.");
  }

  let lastError = null;
  let idMetaFallback = { name: NOTION_ID_PROPERTY, type: "unique_id" };
  const sources = [];

  for (const rawId of NOTION_DATA_SOURCE_IDS) {
    const dataSourceId = formatNotionId(rawId);
    try {
      console.log(`📚 data_source=${dataSourceId}`);
      let properties = {};
      try {
        const ds = await notionFetch(`/data_sources/${dataSourceId}`);
        properties = ds.properties || {};
        console.log(`🧩 Props data_source: ${Object.keys(properties).join(", ") || "(vide)"}`);
      } catch (err) {
        console.warn(
          `⚠️  Impossible de lire le schéma data_source: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const idMeta = findIdPropertyMeta(properties) || idMetaFallback;
      idMetaFallback = idMeta;
      sources.push({ dataSourceId, idMeta });
      console.log(`🏷️  Lookup ID: ${idMeta.name} (${idMeta.type}) = ${ticket.raw}`);

      for (const filter of buildTicketFilters(idMeta, ticket)) {
        try {
          const data = await queryTicketInDataSource(dataSourceId, { page_size: 5, filter });
          const pageId = pickPageForTicket(data.results || [], ticket, idMeta.name);
          if (pageId) {
            console.log(`📂 Trouvé ${ticket.raw} via filtre → page ${pageId}`);
            return pageId;
          }
        } catch (err) {
          console.warn(`⚠️  Filtre ${JSON.stringify(filter)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      lastError = err;
      console.warn(`⚠️  data_source ${dataSourceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const searchedId = await findPageBySearch(ticket, idMetaFallback.name);
  if (searchedId) return searchedId;

  for (const { dataSourceId, idMeta } of sources) {
    try {
      const scannedId = await findPageByScanning(dataSourceId, ticket, idMeta.name);
      if (scannedId) return scannedId;
    } catch (err) {
      lastError = err;
      console.warn(`⚠️  scan ${dataSourceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (lastError) throw lastError;
  return null;
}

function buildPrStatusSelectOptions(existingOpts = []) {
  const byName = new Map(existingOpts.map(o => [o.name, o]));
  const merged = PR_STATUS_OPTIONS.map(({ name, color }) => {
    const ex = byName.get(name);
    if (ex?.id) return { id: ex.id, name, color };
    return { name, color };
  });
  // Conserver d’éventuelles options custom hors liste
  for (const o of existingOpts) {
    if (!PR_STATUS_OPTIONS.some(p => p.name === o.name)) {
      merged.push(o.id ? { id: o.id, name: o.name, color: o.color } : { name: o.name, color: o.color });
    }
  }
  return merged;
}

function prStatusOptionsNeedUpdate(existingOpts = []) {
  const byName = new Map(existingOpts.map(o => [o.name, o]));
  for (const { name, color } of PR_STATUS_OPTIONS) {
    const ex = byName.get(name);
    if (!ex || ex.color !== color) return true;
  }
  return false;
}

/** Crée PR status / PR done (+ options/couleurs) si absents ou désalignés. */
async function ensurePrSchema(dataSourceId) {
  const ds = await notionFetch(`/data_sources/${dataSourceId}`);
  const props = ds.properties || {};
  const patch = {};

  if (!props[PROP_PR_STATUS]) {
    patch[PROP_PR_STATUS] = {
      select: { options: buildPrStatusSelectOptions() },
    };
  } else if (props[PROP_PR_STATUS].type === "select") {
    const existingOpts = props[PROP_PR_STATUS].select?.options || [];
    if (prStatusOptionsNeedUpdate(existingOpts)) {
      patch[PROP_PR_STATUS] = {
        select: { options: buildPrStatusSelectOptions(existingOpts) },
      };
    }
  }

  if (!props[PROP_PR_DONE]) {
    patch[PROP_PR_DONE] = { rich_text: {} };
  }

  if (Object.keys(patch).length === 0) {
    console.log(`🧾 Schéma OK (${PROP_PR_STATUS}, ${PROP_PR_DONE})`);
    return;
  }

  await notionFetch(`/data_sources/${dataSourceId}`, {
    method: "PATCH",
    body: { properties: patch },
  });
  console.log(`🧾 Schéma mis à jour: ${Object.keys(patch).join(", ")}`);
}

async function ensurePrSchemaForAllSources() {
  for (const rawId of NOTION_DATA_SOURCE_IDS) {
    const dataSourceId = formatNotionId(rawId);
    try {
      await ensurePrSchema(dataSourceId);
    } catch (err) {
      console.warn(`⚠️  ensure schema ${dataSourceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function blockPlainText(block) {
  const type = block.type;
  const payload = block[type];
  if (!payload?.rich_text) return "";
  return payload.rich_text.map(t => t.plain_text || "").join("");
}

async function listAllChildren(blockId) {
  const blocks = [];
  let cursor;
  do {
    const q = cursor ? `?start_cursor=${encodeURIComponent(cursor)}&page_size=100` : "?page_size=100";
    const data = await notionFetch(`/blocks/${blockId}/children${q}`);
    blocks.push(...(data.results || []));
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);
  return blocks;
}

async function walkAllBlocks(pageId) {
  const out = [];
  const queue = [pageId];
  while (queue.length) {
    const parentId = queue.shift();
    const children = await listAllChildren(parentId);
    for (const block of children) {
      out.push(block);
      if (block.has_children) queue.push(block.id);
    }
  }
  return out;
}

function blockRichTextPayload(block) {
  const payload = block?.[block.type];
  if (!payload || !Array.isArray(payload.rich_text)) return null;
  return payload;
}

async function updateAllPrTaggedBlocks(pageId, prInfos) {
  const blocks = await walkAllBlocks(pageId);
  let updated = 0;
  let skipped = 0;

  for (const block of blocks) {
    const payload = blockRichTextPayload(block);
    if (!payload) continue;
    const current = blockPlainText(block);
    if (isGithubPrSectionManagedLine(current)) continue;
    // Ne pas toucher le titre de section
    if (current.trim() === SECTION_TITLE) continue;

    const nextRich = rewriteRichTextPreservingFormat(payload.rich_text, prInfos);
    if (richTextSignature(nextRich) === richTextSignature(payload.rich_text)) {
      skipped += 1;
      continue;
    }

    await notionFetch(`/blocks/${block.id}`, {
      method: "PATCH",
      body: {
        [block.type]: {
          rich_text: nextRich,
        },
      },
    });
    updated += 1;
  }

  console.log(`🏷️  Tags contenu: ${updated} maj, ${skipped} inchangé(s)`);
}

async function deleteBlock(blockId) {
  await notionFetch(`/blocks/${blockId}`, { method: "DELETE" });
}

async function ensureGithubPrsHeading(pageId, children) {
  const headingIdx = children.findIndex(
    b => (b.type === "heading_2" || b.type === "heading_3") && blockPlainText(b).trim() === SECTION_TITLE,
  );
  if (headingIdx >= 0) {
    return { headingId: children[headingIdx].id, headingIdx, children };
  }
  const createdHeading = await notionFetch(`/blocks/${pageId}/children`, {
    method: "PATCH",
    body: {
      children: [
        {
          object: "block",
          type: "heading_2",
          heading_2: {
            rich_text: [{ type: "text", text: { content: SECTION_TITLE } }],
          },
        },
      ],
    },
  });
  const headingId = createdHeading.results?.[0]?.id || null;
  const refreshed = await listAllChildren(pageId);
  const idx = refreshed.findIndex(b => b.id === headingId);
  return { headingId, headingIdx: idx, children: refreshed };
}

function collectSectionTopLevelBlocks(children, headingIdx) {
  const out = [];
  if (headingIdx < 0) return out;
  for (let i = headingIdx + 1; i < children.length; i++) {
    const b = children[i];
    if (b.type === "heading_2" || b.type === "heading_3") break;
    out.push(b);
  }
  return out;
}

async function readCurrentSectionEntries(sectionBlocks) {
  const entries = [];
  for (const block of sectionBlocks) {
    const linePlain = blockPlainText(block);
    const prNumber = extractPrNumberFromSectionLine(linePlain);
    let commitBlocks = [];
    if (block.has_children) {
      commitBlocks = await listAllChildren(block.id);
    }
    entries.push({
      id: block.id,
      prNumber,
      linePlain,
      commits: commitBlocks.map(c => ({ id: c.id, linePlain: blockPlainText(c) })),
    });
  }
  return entries;
}

async function syncCommitLines(prBlockId, expectedCommits, currentCommits) {
  let updated = 0;
  let afterId = null;
  const max = Math.max(expectedCommits.length, currentCommits.length);

  for (let i = 0; i < max; i++) {
    const exp = expectedCommits[i];
    const cur = currentCommits[i];
    if (exp && cur) {
      if (normalizeSectionPlain(cur.linePlain) !== normalizeSectionPlain(exp.linePlain)) {
        await notionFetch(`/blocks/${cur.id}`, {
          method: "PATCH",
          body: { bulleted_list_item: { rich_text: exp.lineRich } },
        });
        updated += 1;
      }
      afterId = cur.id;
    } else if (exp && !cur) {
      const body = {
        children: [
          {
            object: "block",
            type: "bulleted_list_item",
            bulleted_list_item: { rich_text: exp.lineRich },
          },
        ],
      };
      if (afterId) body.position = { type: "after_block", after_block: { id: afterId } };
      const created = await notionFetch(`/blocks/${prBlockId}/children`, { method: "PATCH", body });
      afterId = created.results?.[0]?.id || afterId;
      updated += 1;
    } else if (!exp && cur) {
      try {
        await deleteBlock(cur.id);
        updated += 1;
      } catch (err) {
        console.warn(`⚠️  Delete commit ${cur.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return updated;
}

async function appendPrSectionBlock(pageId, afterId, entry) {
  const body = {
    children: [
      {
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: { rich_text: entry.lineRich },
      },
    ],
  };
  if (afterId) body.position = { type: "after_block", after_block: { id: afterId } };
  const created = await notionFetch(`/blocks/${pageId}/children`, { method: "PATCH", body });
  const prBlockId = created.results?.[0]?.id || null;
  if (prBlockId && entry.commits.length) {
    await notionFetch(`/blocks/${prBlockId}/children`, {
      method: "PATCH",
      body: {
        children: entry.commits.map(c => ({
          object: "block",
          type: "bulleted_list_item",
          bulleted_list_item: { rich_text: c.lineRich },
        })),
      },
    });
  }
  return prBlockId;
}

/**
 * Section « GitHub PRs » : skip si fingerprint identique (texte + dates),
 * sinon upsert ligne par ligne (PR + commits).
 */
async function rebuildGithubPrsSection(pageId, prInfos, ticketKeys) {
  const expected = buildExpectedSectionEntries(prInfos, ticketKeys);
  const expectedFp = sectionFingerprint(expected);

  let children = await listAllChildren(pageId);
  const ensured = await ensureGithubPrsHeading(pageId, children);
  const headingId = ensured.headingId;
  children = ensured.children;
  const headingIdx = ensured.headingIdx;

  if (!headingId || headingIdx < 0) {
    console.warn(`⚠️  Impossible de créer/trouver le heading « ${SECTION_TITLE} »`);
    return;
  }

  const sectionBlocks = collectSectionTopLevelBlocks(children, headingIdx);
  const current = await readCurrentSectionEntries(sectionBlocks);
  const managedCurrent = current.filter(entry => isGithubPrSectionManagedLine(entry.linePlain));
  const currentFp = sectionFingerprint(
    managedCurrent.map(c => ({
      linePlain: c.linePlain,
      commits: c.commits.map(x => ({ linePlain: x.linePlain })),
    })),
  );

  if (currentFp === expectedFp && expected.length === managedCurrent.length) {
    console.log(`📚 Section « ${SECTION_TITLE} » inchangée (${expected.length} PR) — skip`);
    return;
  }

  const byPr = new Map();
  const orphans = [];
  for (const cur of managedCurrent) {
    if (cur.prNumber != null && Number.isFinite(cur.prNumber) && !byPr.has(cur.prNumber)) {
      byPr.set(cur.prNumber, cur);
    } else {
      orphans.push(cur);
    }
  }

  let afterId = headingId;
  let touched = 0;

  for (const entry of expected) {
    const cur = byPr.get(entry.prNumber);
    if (cur) {
      byPr.delete(entry.prNumber);
      if (normalizeSectionPlain(cur.linePlain) !== normalizeSectionPlain(entry.linePlain)) {
        await notionFetch(`/blocks/${cur.id}`, {
          method: "PATCH",
          body: { bulleted_list_item: { rich_text: entry.lineRich } },
        });
        touched += 1;
      }
      const commitTouched = await syncCommitLines(cur.id, entry.commits, cur.commits);
      touched += commitTouched;
      afterId = cur.id;
    } else {
      const createdId = await appendPrSectionBlock(pageId, afterId, entry);
      if (createdId) afterId = createdId;
      touched += 1;
      if (entry.commits.length) {
        console.log(`📝 PR #${entry.prNumber}: ${entry.commits.length} commit(s) ticket`);
      }
    }
  }

  for (const leftover of [...byPr.values(), ...orphans]) {
    try {
      await deleteBlock(leftover.id);
      touched += 1;
    } catch (err) {
      console.warn(`⚠️  Delete block ${leftover.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`📚 Section « ${SECTION_TITLE} » sync ligne à ligne (${expected.length} PR, ${touched} écriture(s))`);
}

async function updatePageGlobalProperties(pageId, prInfos) {
  const { status, done } = computeGlobalPrStatus(prInfos);
  try {
    const page = await notionFetch(`/pages/${pageId}`);
    const curStatus = page.properties?.[PROP_PR_STATUS]?.select?.name || "";
    const curDone = (page.properties?.[PROP_PR_DONE]?.rich_text || []).map(t => t.plain_text || "").join("");
    if (curStatus === status && curDone === done) {
      console.log(`🧾 ${PROP_PR_STATUS}/${PROP_PR_DONE} inchangés (${status} · ${done}) — skip`);
      return;
    }
  } catch (err) {
    console.warn(`⚠️  Lecture props: ${err instanceof Error ? err.message : String(err)}`);
  }

  await notionFetch(`/pages/${pageId}`, {
    method: "PATCH",
    body: {
      properties: {
        [PROP_PR_STATUS]: { select: { name: status } },
        [PROP_PR_DONE]: {
          rich_text: [{ type: "text", text: { content: done } }],
        },
      },
    },
  });
  console.log(`🧾 ${PROP_PR_STATUS}=${status} · ${PROP_PR_DONE}=${done}`);
}

async function collectPrNumbersFromPageContent(pageId) {
  const nums = new Set();
  const blocks = await walkAllBlocks(pageId);
  for (const block of blocks) {
    collectPrNumbersFromText(blockPlainText(block), nums);
  }
  return nums;
}

async function discoverPrNumbersOnPage(pageId) {
  const nums = await collectPrNumbersFromPageContent(pageId);
  if (PR_NUMBER) nums.add(Number(PR_NUMBER));
  return [...nums].filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
}

/**
 * Sens inverse (léger) : Search Notion « PR #N » / « #PRN », filtré aux data sources suivies.
 * Vérifie le contenu uniquement sur les hits (pas de parcours de tout le board).
 */
async function findPagesReferencingPr(prNumber) {
  const n = Number(prNumber);
  if (!Number.isFinite(n) || n <= 0) return [];

  const trackedIds = await ensureTrackedParentIds();
  const queries = [`PR #${n}`, `#PR${n}`, `PR#${n}`];
  const candidateIds = new Set();

  for (const q of queries) {
    const pages = await searchNotionPages(q);
    for (const page of pages) {
      if (page.archived) continue;
      if (!pageBelongsToTrackedSources(page, trackedIds)) continue;
      candidateIds.add(page.id);
    }
  }

  const found = [];
  for (const pageId of candidateIds) {
    try {
      const nums = await collectPrNumbersFromPageContent(pageId);
      if (nums.has(n)) found.push(pageId);
    } catch (err) {
      console.warn(`⚠️  Reverse verify ${pageId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`🔎 Reverse PR #${n}: ${candidateIds.size} candidat(s) search, ${found.length} lien(s) confirmé(s)`);
  return found;
}

async function resolveTicketKeysForPage(pageId, sourceHint) {
  const keys = new Set();
  if (sourceHint?.startsWith("id:")) {
    keys.add(sourceHint.slice(3));
  }
  try {
    const page = await notionFetch(`/pages/${pageId}`);
    const raw = readTicketRawFromPage(page, NOTION_ID_PROPERTY);
    if (raw) keys.add(raw);
  } catch (err) {
    console.warn(`⚠️  Lecture page ${pageId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return keys;
}

async function syncPage(pageId, source) {
  console.log(`🔗 Page ${pageId} (via ${source}) — refresh complet`);

  const ticketKeys = await resolveTicketKeysForPage(pageId, source);
  console.log(`🎫 Tickets page: ${[...ticketKeys].join(", ") || "(aucun)"}`);

  const prNumbers = await discoverPrNumbersOnPage(pageId);
  console.log(`🔍 PR découvertes: ${prNumbers.map(n => `#${n}`).join(", ") || "(aucune)"}`);

  const prInfos = [];
  for (const n of prNumbers) {
    try {
      const info = await fetchPrInfo(n);
      prInfos.push(info);
      console.log(`📦 PR #${n} → ${info.status} · ${info.title}`);
    } catch (err) {
      console.warn(`⚠️  Fetch PR #${n}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await updateAllPrTaggedBlocks(pageId, prInfos);
  await rebuildGithubPrsSection(pageId, prInfos, ticketKeys);
  await updatePageGlobalProperties(pageId, prInfos);
}

async function resolveTargetPages(haystack) {
  const targets = new Map();

  for (const hit of findNotionUrls(haystack)) {
    targets.set(hit.pageId, hit.source);
  }

  const tickets = extractTicketIds(haystack);
  const lookupErrors = [];
  for (const ticket of tickets) {
    console.log(`🔎 Ticket ID détecté: ${ticket.raw}`);
    try {
      const pageId = await findPageByUniqueId(ticket);
      if (!pageId) {
        console.warn(`⚠️  Aucune page Notion pour ${ticket.raw} (propriété ${NOTION_ID_PROPERTY})`);
        continue;
      }
      if (!targets.has(pageId)) targets.set(pageId, `id:${ticket.raw}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`⚠️  Lookup ${ticket.raw}: ${msg}`);
      lookupErrors.push(`${ticket.raw}: ${msg}`);
    }
  }

  if (tickets.length > 0 && targets.size === 0 && lookupErrors.length) {
    throw new Error(`Impossible de résoudre le(s) ticket(s) Notion (${lookupErrors.join(" | ")})`);
  }

  return targets;
}

async function main() {
  if (!NOTION_TOKEN) fail("NOTION_TOKEN manquant (secret GitHub NOTION_API_VR).");
  if (!PR_NUMBER) fail("PR_NUMBER manquant.");
  if (shouldSkipCommentWithoutTicket()) {
    console.log("ℹ️  Commentaire sans ticket Notion — skip.");
    process.exit(0);
  }

  const pullRequest = await loadPullRequestContext();
  if (!pullRequest.htmlUrl) fail("PR_HTML_URL manquant.");

  await ensurePrSchemaForAllSources();

  const commitMessages = await fetchPrCommitMessages();
  const discussion = await fetchPrDiscussionText();
  // La section gérée « Tickets liés » ne doit pas nourrir la détection (URL / ID dans un titre).
  const bodyWithoutManagedSection = String(pullRequest.body || "").replace(
    extractLinkedTicketsSection(pullRequest.body),
    "",
  );
  const haystack = [pullRequest.title, bodyWithoutManagedSection, pullRequest.headRef, commitMessages, discussion]
    .filter(Boolean)
    .join("\n");

  console.log(`📌 Event PR #${PR_NUMBER} — ${pullRequest.htmlUrl}`);
  console.log(`🌿 Branche: ${pullRequest.headRef || "(n/a)"}`);
  if (discussion) console.log("💬 Commentaires inclus dans la détection du ticket");

  const targets = await resolveTargetPages(haystack);

  // Pages qui taguent / listent déjà cette PR (ex. VR-1 a #50 alors que l’event ne cite que VR-2)
  for (const pageId of await findPagesReferencingPr(PR_NUMBER)) {
    if (!targets.has(pageId)) {
      targets.set(pageId, `pr-ref:#${PR_NUMBER}`);
      console.log(`🔗 Page liée via mention PR #${PR_NUMBER} → ${pageId}`);
    }
  }

  if (targets.size === 0) {
    console.log("ℹ️  Aucun ticket Notion trouvé (ni ID/URL côté Git, ni mention de cette PR dans Notion) — skip.");
    process.exit(0);
  }

  for (const [pageId, source] of targets) {
    await syncPage(pageId, source);
  }

  await updatePullRequestLinkedTickets(targets);

  console.log(`💟 Sync terminée (${targets.size} page(s) Notion)`);
}

function readPageTitle(page) {
  const props = page?.properties || {};
  const titleProp = Object.values(props).find(prop => prop?.type === "title");
  return (titleProp?.title || [])
    .map(part => part.plain_text || "")
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function readPageTicketId(page) {
  const fromProperty = readTicketRawFromPage(page, NOTION_ID_PROPERTY);
  if (fromProperty) return fromProperty.toUpperCase();
  for (const prop of Object.values(page?.properties || {})) {
    const uid = readIdPayload(prop);
    if (uid?.number == null) continue;
    const prefix = String(uid.prefix || "").toUpperCase();
    return prefix ? `${prefix}-${uid.number}` : String(uid.number);
  }
  return null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractLinkedTicketsSection(body) {
  const match = String(body || "").match(
    new RegExp(`${escapeRegExp(LINKED_TICKETS_START)}[\\s\\S]*?${escapeRegExp(LINKED_TICKETS_END)}`),
  );
  return match ? match[0] : "";
}

function parseExistingLinkDates(body) {
  const dates = new Map();
  const section = extractLinkedTicketsSection(body);
  const re = /\[([A-Za-z][A-Za-z0-9]{0,15}-\d+)\]\([^)]*\) — .*? — lié le (.+)$/gm;
  for (const match of section.matchAll(re)) {
    dates.set(match[1].toUpperCase(), match[2].trim());
  }
  return dates;
}

function upsertLinkedTicketsSection(body, section) {
  const source = String(body || "");
  if (source.includes(LINKED_TICKETS_START) && source.includes(LINKED_TICKETS_END)) {
    return source.replace(
      new RegExp(`${escapeRegExp(LINKED_TICKETS_START)}[\\s\\S]*?${escapeRegExp(LINKED_TICKETS_END)}`),
      () => section,
    );
  }
  const trimmed = source.replace(/^\s+/, "");
  return `${section}\n\n${trimmed}`.trimEnd() + "\n";
}

function buildLinkedTicketsSection(tickets) {
  const lines = tickets.map(ticket => `- [${ticket.id}](${ticket.url}) — ${ticket.name} — lié le ${ticket.linkedAt}`);
  return `${LINKED_TICKETS_START}\n## Tickets liés\n\n${lines.join("\n")}\n${LINKED_TICKETS_END}`;
}

async function updatePullRequestLinkedTickets(targets) {
  const ticketRows = [];

  for (const pageId of targets.keys()) {
    try {
      const page = await notionFetch(`/pages/${pageId}`);
      const id = readPageTicketId(page);
      if (!id) {
        console.warn(`⚠️  Page ${pageId}: ID ticket illisible, absente de la description PR`);
        continue;
      }
      ticketRows.push({
        id,
        url: page.url || `https://www.notion.so/${pageId.replace(/-/g, "")}`,
        name: readPageTitle(page) || "(sans titre)",
      });
    } catch (err) {
      console.warn(`⚠️  Lecture ticket ${pageId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  ticketRows.sort((a, b) => a.id.localeCompare(b.id, "fr"));
  if (!ticketRows.length) {
    console.warn("⚠️  Aucun ticket lisible pour la description de la PR");
    return;
  }

  // Body frais : un run en file ne doit pas écraser une description déjà sync / éditée.
  let currentBody = PR_BODY;
  try {
    const pr = await githubFetch(`/pulls/${PR_NUMBER}`);
    if (typeof pr?.body === "string") currentBody = pr.body;
  } catch (err) {
    console.warn(`⚠️  Lecture body PR #${PR_NUMBER}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const existingDates = parseExistingLinkDates(currentBody);
  const linkedAtNow = formatFrDateTime(new Date().toISOString());
  const tickets = ticketRows.map(row => ({
    ...row,
    linkedAt: existingDates.get(row.id) || linkedAtNow,
  }));

  const section = buildLinkedTicketsSection(tickets);
  const nextBody = upsertLinkedTicketsSection(currentBody, section);
  if (nextBody.trim() === String(currentBody || "").trim()) {
    console.log(`📝 Description PR #${PR_NUMBER}: tickets liés inchangés — skip`);
    return;
  }

  await githubFetch(`/pulls/${PR_NUMBER}`, { method: "PATCH", body: { body: nextBody } });
  console.log(`📝 Description PR #${PR_NUMBER}: ${tickets.length} ticket(s) lié(s)`);
}

main().catch(err => {
  fail(err instanceof Error ? err.message : String(err));
});
