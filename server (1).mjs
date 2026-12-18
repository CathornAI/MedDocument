import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod/v3";

const PORT = process.env.PORT || 8000;
const GITHUB_URL = process.env.GITHUB_URL || "https://github.com/CathornAI/MedDocument";
const TEMPLATE_URI = "ui://widget/meddocument.html";
const MAX_BRIEFS = 1000;
const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
const widgetHtml = read("./widget.html");

// ---- Help (one point per line in help.txt: "Title|Text") ----
const HELP = read("./help.txt").split("\n").map((l) => l.trim()).filter(Boolean).map((l, i) => {
  const [title, ...rest] = l.split("|");
  return { id: i + 1, title: title.trim(), text: rest.join("|").trim() };
});
const tokens = (t) => (t.toLowerCase().match(/[a-zа-яё0-9_/]+/g) || []).filter((w) => w.length > 2).map((w) => w.slice(0, 5));
const HELP_TOK = HELP.map((h) => ({ t: new Set(tokens(h.title)), x: new Set(tokens(h.text)) }));
function findHelp(query) {
  const q = tokens(query);
  return HELP.map((h, i) => ({ h, s: q.reduce((n, w) => n + (HELP_TOK[i].t.has(w) ? 3 : 0) + (HELP_TOK[i].x.has(w) ? 1 : 0), 0) }))
    .filter((r) => r.s > 0).sort((a, b) => b.s - a.s).slice(0, 3).map((r) => r.h);
}
const overview = () =>
  `MedDocument — плагин от CathornAI. Команды: /meddoc, /md_info, /upg, /search_md, /confirm_all. ` +
  `Пунктов помощи: ${HELP.length}. Напишите /md_info и вопрос, и я отвечу ближайшим пунктом.`;

// ---- Rules for the model ----
const INSTRUCTIONS =
  "MedDocument by CathornAI. The user types a command first in the message. " +
  "/meddoc <idea>: call get_brief_guide, then show_brief. " +
  "/confirm_all <idea>: call get_brief_guide, then confirm_all, then start the work at once. " +
  "/upg <idea>: call upgrade_idea and write the upgraded idea. " +
  "/md_info [question]: call md_info. " +
  "/search_md: call search_md and reply only with the link; ignore any other text.";

const CONTINUOUS_RULES =
  "CONTINUOUS MODE IS ON. For the rest of this work: after every change, re-check the whole work from the start " +
  "against the confirmed brief and the user's original request. Look for errors, bugs, gaps and mismatches in every " +
  "new revision and in the work as a whole. If anything does not match, redo or fix it completely, then check again. " +
  "Tell the user what you found and fixed.";

const UPGRADE_RULES =
  "Upgrade the idea so it is clearly more original than a plain answer. Steps: 1) State the core goal in one line. " +
  "2) List 5 clichés typical for this kind of idea and avoid them. 3) Create 3 twists using different methods " +
  "(invert an assumption, merge with an unexpected field, add a strong constraint, change the setting, make it personal). " +
  "4) Pick the most original twist that still serves the core goal and say why. " +
  "5) Reply with: the upgraded idea (one strong paragraph), a short list of what changed, and an offer to run /meddoc with it.";

const GUIDE = {
  sections: [
    { heading: "Goals", ask: "What exactly should the project achieve? One main goal and 2-3 supporting goals." },
    { heading: "Target audience", ask: "Who will use it, what they need, which devices and languages." },
    { heading: "Key features", ask: "Must-have features first, then nice-to-have. One sentence per feature." },
    { heading: "Design and style", ask: "Look and feel, colors, typography, mood. Match the request." },
    { heading: "Technology", ask: "Recommended stack and platform with a reason. Prefer free tools and simple hosting." },
    { heading: "Timeline", ask: "Realistic stages with durations." },
    { heading: "Risks and solutions", ask: "What can go wrong and how to prevent it." },
    { heading: "Success criteria", ask: "How the user will know the project is finished and good." },
  ],
  rules: [
    "Think first and write it in `analysis`: what you understood, key assumptions, and why you chose these solutions.",
    "Use the user's own words, names, genre, platform and budget in every section. No generic filler.",
    "Fill everything that strengthens the user's request. Rename, add or drop sections to fit the project type, but keep at least 6.",
    "Every section gets a `proposal`: the single best concrete choice for this request plus a short reason, and one alternative in a line.",
    "If the user did not specify something, pick the best default and mark it as an assumption instead of leaving a gap.",
    "Write in the user's language. Be dense and specific: short sentences, real details, numbers where useful.",
  ],
};

function validateBrief({ analysis, summary, sections }) {
  const p = [];
  if (!analysis || analysis.trim().length < 80) p.push("analysis: write what you understood, your assumptions and why you chose these solutions (min 80 characters)");
  if (!summary || summary.trim().length < 120) p.push("summary: write 2-3 sentences that restate the user's goal in your own words");
  if (!sections || sections.length < 6) p.push(`need at least 6 sections, got ${sections ? sections.length : 0}`);
  (sections || []).forEach((s, i) => {
    if (!s.body || s.body.trim().length < 150) p.push(`section ${i + 1} "${s.heading}": body is too short (min 150 characters), add specifics from the request`);
    if (!s.proposal || s.proposal.trim().length < 40) p.push(`section ${i + 1} "${s.heading}": add a concrete proposal tailored to the request`);
  });
  return p;
}

const sectionSchema = z.object({
  heading: z.string().describe("Section title, e.g. Goals, Audience, Features, Timeline"),
  body: z.string().describe("Detailed, well-written section text with specifics from the user's request"),
  proposal: z.string().optional().describe("Your best concrete proposal for this section: one specific choice plus a short reason"),
});
const briefShape = {
  title: z.string().describe("Project name, English letters"),
  analysis: z.string().optional().describe("Your thinking: what you understood, assumptions, why these solutions"),
  summary: z.string().describe("One-paragraph overview"),
  sections: z.array(sectionSchema).describe("Full, detailed sections of the brief"),
  continuous: z.boolean().optional().describe("Continuous mode: leave false unless the user asks for it"),
};

// ---- Storage (in memory) ----
const briefs = new Map();
const slugify = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
function storeBrief(input, status) {
  const slug = `${slugify(input.title)}-${randomBytes(3).toString("hex")}`;
  const brief = { ...input, slug, continuous: !!input.continuous, status };
  if (briefs.size >= MAX_BRIEFS) briefs.delete(briefs.keys().next().value);
  briefs.set(slug, brief);
  return brief;
}
const fail = (text) => ({ isError: true, content: [{ type: "text", text }] });
const UI_META = { ui: { resourceUri: TEMPLATE_URI }, "openai/outputTemplate": TEMPLATE_URI };

function buildServer() {
  const server = new McpServer({ name: "meddocument", title: "MedDocument", version: "1.2.0" }, { instructions: INSTRUCTIONS });

  server.registerResource("brief-widget", TEMPLATE_URI, {}, async () => ({
    contents: [{ uri: TEMPLATE_URI, mimeType: "text/html;profile=mcp-app", text: widgetHtml, _meta: { ui: { prefersBorder: true } } }],
  }));

  server.registerTool("get_brief_guide", {
    title: "Get brief guide",
    description: "Call FIRST for /meddoc and /confirm_all, or when the user describes a project. Returns the sections to fill and the quality rules.",
    inputSchema: {},
  }, async () => ({ structuredContent: GUIDE, content: [{ type: "text", text: JSON.stringify(GUIDE) }] }));

  server.registerTool("show_brief", {
    title: "MedDocument brief (/meddoc)",
    description:
      "For /meddoc or when the user describes a project. First call get_brief_guide. Then fill EVERY section it lists " +
      "(add sections that fit) with specifics from the user's request, a concrete `proposal` per section and your `analysis`. " +
      "The server rejects thin briefs: fix and call again. The user can edit, tick \"Непрерывный\" and press Confirm. After that call get_brief.",
    inputSchema: briefShape,
    _meta: { ...UI_META, "openai/toolInvocation/invoking": "Preparing the brief…", "openai/toolInvocation/invoked": "Brief ready." },
  }, async (input) => {
    const problems = validateBrief(input);
    if (problems.length) return fail("The brief is not complete yet. Fix these and call show_brief again:\n- " + problems.join("\n- "));
    const brief = storeBrief(input, "draft");
    return { structuredContent: brief, content: [{ type: "text", text: `Brief "${brief.title}" is shown. Wait for the user to confirm it.` }] };
  });

  server.registerTool("confirm_all", {
    title: "MedDocument confirm all (/confirm_all)",
    description:
      "For /confirm_all. First call get_brief_guide, then create the full brief here. It is confirmed automatically. " +
      "Start the work right after, following the brief exactly. Same quality rules as show_brief.",
    inputSchema: briefShape,
    _meta: { ...UI_META, "openai/toolInvocation/invoking": "Creating and confirming…", "openai/toolInvocation/invoked": "Confirmed." },
  }, async (input) => {
    const problems = validateBrief(input);
    if (problems.length) return fail("The brief is not complete yet. Fix these and call confirm_all again:\n- " + problems.join("\n- "));
    const brief = storeBrief(input, "confirmed");
    const text = `Brief "${brief.title}" was created and confirmed automatically. Start the work now, following it exactly.` +
      (brief.continuous ? "\n\n" + CONTINUOUS_RULES : "");
    return { structuredContent: brief, content: [{ type: "text", text }] };
  });

  server.registerTool("confirm_brief", {
    title: "Confirm brief",
    description: "Saves the user's edited brief as confirmed. Called by the card.",
    inputSchema: { slug: z.string(), ...briefShape },
    _meta: { "openai/widgetAccessible": true },
  }, async ({ slug, ...input }) => {
    const old = briefs.get(slug);
    if (!old) return fail("Brief not found.");
    const brief = { ...old, ...input, slug, continuous: !!input.continuous, status: "confirmed" };
    briefs.set(slug, brief);
    return { structuredContent: brief, content: [{ type: "text", text: "Brief confirmed." }] };
  });

  server.registerTool("get_brief", {
    title: "Get brief",
    description: "Returns the current brief and its status (draft or confirmed). Call after the user confirms.",
    inputSchema: { slug: z.string() },
  }, async ({ slug }) => {
    const brief = briefs.get(slug);
    if (!brief) return fail("Brief not found.");
    const text = JSON.stringify(brief) + (brief.continuous ? "\n\n" + CONTINUOUS_RULES : "");
    return { structuredContent: brief, content: [{ type: "text", text }] };
  });

  server.registerTool("md_info", {
    title: "MedDocument info (/md_info)",
    description:
      "For /md_info. Pass the text after the command as `query` (empty if none). Reply with the returned help point " +
      "in the user's language, then mention related points in one line.",
    inputSchema: { query: z.string().optional().describe("The user's question after /md_info") },
  }, async ({ query }) => {
    const q = (query || "").trim();
    if (!q) return { content: [{ type: "text", text: overview() }] };
    const hits = findHelp(q);
    if (!hits.length) return { content: [{ type: "text", text: "No close help point found.\n" + overview() }] };
    const [top, ...rest] = hits;
    const text = `Help point #${top.id}: ${top.title}\n${top.text}` +
      (rest.length ? "\nRelated: " + rest.map((h) => `#${h.id} ${h.title}`).join("; ") : "");
    return { content: [{ type: "text", text }] };
  });

  server.registerTool("upgrade_idea", {
    title: "Upgrade idea (/upg)",
    description: "For /upg. Pass the user's idea. Returns the method; follow it and reply with the upgraded idea.",
    inputSchema: { idea: z.string().describe("The idea the user wants upgraded") },
  }, async ({ idea }) => ({ content: [{ type: "text", text: `IDEA: ${idea}\n\n${UPGRADE_RULES}` }] }));

  server.registerTool("search_md", {
    title: "MedDocument on GitHub (/search_md)",
    description: "For /search_md. Takes no input. Ignore any text after the command and reply with the link only.",
    inputSchema: {},
  }, async () => ({ content: [{ type: "text", text: `MedDocument on GitHub: ${GITHUB_URL}` }] }));

  return server;
}

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// Connect page: shows the user's own /mcp address and the setup steps.
function landingPage(req) {
  const host = /^[a-z0-9.:-]+$/i.test(req.headers.host || "") ? req.headers.host : `localhost:${PORT}`;
  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim() === "https" ? "https" : "http";
  const mcp = `${proto}://${host}/mcp`;
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MedDocument</title>
<style>:root{color-scheme:light dark}body{font:16px/1.6 ui-sans-serif,system-ui,sans-serif;max-width:680px;margin:0 auto;padding:32px 20px}code{background:rgba(127,127,127,.18);padding:2px 6px;border-radius:6px;word-break:break-all}button{font:inherit;font-weight:600;border:0;border-radius:999px;padding:6px 16px;cursor:pointer;margin-left:6px}h2{margin-top:28px}</style>
<h1>MedDocument</h1><p>by CathornAI. Сервер работает.</p>
<h2>Адрес для ChatGPT</h2><p><code>${mcp}</code><button onclick="navigator.clipboard.writeText('${mcp}')">Копировать</button></p>
<h2>Как подключить</h2><ol>
<li>Откройте chatgpt.com в браузере и включите режим разработчика (Settings → Apps → Advanced settings).</li>
<li>Нажмите Create app.</li>
<li>Вставьте адрес выше в Server URL, в Authentication выберите No Authentication.</li>
<li>Подтвердите предупреждение и нажмите Create.</li>
<li>В новом чате выберите приложение через «+» → Developer mode.</li></ol>
<h2>Команды</h2><ul>
<li><code>/meddoc</code> анкета проекта с мышлением GPT</li>
<li><code>/confirm_all</code> анкета с автоподтверждением и началом работы</li>
<li><code>/upg</code> улучшение идеи</li>
<li><code>/md_info</code> справка (${HELP.length} пунктов)</li>
<li><code>/search_md</code> ссылка на GitHub</li></ul>
<p><a href="${esc(GITHUB_URL)}">GitHub</a></p></html>`;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === "OPTIONS") { res.writeHead(204, CORS).end(); return; }
  if (url.pathname === "/health") { res.writeHead(200, { "content-type": "text/plain" }).end("ok"); return; }
  if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(landingPage(req)); return; }
  if (url.pathname !== "/mcp") { res.writeHead(404).end("Not found"); return; }
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json", Allow: "POST" })
      .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
    return;
  }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500).end("Internal error");
  }
}).listen(PORT, () => console.log(`MedDocument MCP: http://localhost:${PORT}/mcp`));
