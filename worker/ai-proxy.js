/**
 * agentcard — ask agent engine (Cloudflare Worker) · 站点信息全在 config.js
 *
 * - GET  /              → 前端静态页（assets binding）
 * - POST /api           → AI proxy（DeepSeek）+ 会话落库 + 线索检测
 * - GET  /admin?t=TOKEN → 后台：会话列表 / 对话回放 / 线索（ADMIN_TOKEN 保护）
 * - cron 01:00 UTC      → Lark 日报（北京 09:00）
 *
 * secrets：
 *   wrangler secret put DEEPSEEK_API_KEY   # 必填
 *   wrangler secret put ADMIN_TOKEN        # 必填（/admin 的钥匙，随便一串长随机字符）
 *   wrangler secret put LARK_WEBHOOK       # 可选（Lark 自定义机器人 webhook，不填则不通知）
 *
 * 隐私红线：IP 只存截断哈希；微信号不进 prompt/git（走服务端 offer_wechat 工具发放，问了就给）。
 *
 * 请求:  POST /api {q, lang, sid?, history?}
 * 响应:  200 {answer} | 4xx/5xx {error} —— 前端收到非 answer 自动回退本地脚本
 */

import { SITE, SYSTEM_PROMPT, CURL_CARD, RESUME_MAIL, AGENT_CARD, LLMS_TXT } from "./config.js";
const SITE_HOST = new URL(SITE.origin).host; // 通知标题里的站点标识，从 config 派生 —— 引擎内不留个人字面量

// —— 输入上限（防滥用，key 是自己的钱包）——
const MAX_Q = 500;          // 单条问题字符数
const MAX_HISTORY = 8;      // 携带的多轮消息数
const MAX_MSG = 1000;       // 历史单条字符数
const MAX_TOKENS = 500;     // DeepSeek 回答上限

// —— 上游模型 ——
// DeepSeek 于 2026-07-24 15:59 UTC 下线了 deepseek-chat / deepseek-reasoner 别名，现行只认
// deepseek-v4-flash / deepseek-v4-pro（旧的 deepseek-chat == v4-flash 的非思考模式）。
// 走 env var 是为了下次改名只动 wrangler.toml，不用改引擎代码。
const DEFAULT_MODEL = "deepseek-v4-flash";
function modelOf(env) { return env.DEEPSEEK_MODEL || DEFAULT_MODEL; }
// v4 两个模型默认开思考。必须显式关掉：流解析只认 delta.content，开着思考访客会先干等一大段
// 空白，还多烧一份 reasoning token —— 这张名片要的是短答 + 工具调用，不是慢思考。
const THINKING_OFF = { type: "disabled" };

// cron 表达式：必须与 wrangler.toml 的 [triggers].crons 逐字一致（scheduled() 按字符串分流）
const CRON_CANARY = "0 * * * *";  // 每小时：上游探活
const CRON_DIGEST = "0 1 * * *";  // 01:00 UTC = 北京 09:00：每日日报

// —— 每 IP 限速（isolate 内存级，best-effort；真正的钱包保险丝是下面的全局 token 预算）——
const RATE_LIMIT = 10;      // 次
const RATE_WINDOW = 60_000; // 每分钟
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW);
  if (arr.length >= RATE_LIMIT) return true;
  arr.push(now);
  hits.set(ip, arr);
  // 内存保险丝：只逐出已过期的 IP。旧实现 hits.clear() 会在被灌入大量 IP 时清零所有人计数，
  // 反而让限速在被攻击时失效——正是攻击者想要的。
  if (hits.size > 5000) {
    for (const [k, v] of hits) {
      if (!v.length || now - v[v.length - 1] >= RATE_WINDOW) hits.delete(k);
    }
  }
  return false;
}

// 北京时区当日 0 点（与日报 / 后台口径一致）
function beijingDayStart(now) { return now - ((now + 8 * 3600e3) % 86400e3); }

// —— 会话回放签名：HMAC(ADMIN_TOKEN, id) 截断 ——
// 让飞书深链一键直达，又不把 master ADMIN_TOKEN 放进（群）消息历史；
// 万一某条链接泄露，也只暴露那一条会话回放，而不是整个后台。
async function sessionSig(env, id) {
  if (!env.ADMIN_TOKEN || !id) return "";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ADMIN_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("session|" + id));
  return [...new Uint8Array(mac)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function adminSessionUrl(env, id) {
  const s = await sessionSig(env, id);
  return `${SITE.origin}/admin/session?id=${encodeURIComponent(id)}${s ? "&s=" + s : ""}`;
}

// —— 全局 token 日预算：烧不穿的钱包保险丝（DAILY_TOKEN_BUDGET 未配则不启用）——
// 计量真实花掉的 token（SUM(messages.tokens)），不是请求数——history 客户端可控，
// 数次数会被 padding 抬高绕过。30s 从 D1 刷新基数，其余时间用「基数 + 本地增量」估算，
// 限制多 isolate 集体超冲。无 D1 时退化为纯本地日累计（best-effort，跨天重置）。
const budgetCache = { day: 0, base: 0, local: 0, fetchedAt: 0, alertedDay: 0 };
async function overBudget(env, now) {
  const cap = Number(env.DAILY_TOKEN_BUDGET || 0);
  if (!cap) return false;
  const day = beijingDayStart(now);
  if (day !== budgetCache.day) { budgetCache.day = day; budgetCache.base = 0; budgetCache.local = 0; budgetCache.fetchedAt = 0; }
  if (env.DB && now - budgetCache.fetchedAt > 30_000) {
    try {
      const r = await env.DB.prepare(`SELECT COALESCE(SUM(tokens),0) AS t FROM messages WHERE ts>=?1`).bind(day).first();
      budgetCache.base = r?.t || 0;
      budgetCache.local = 0; // D1 已含落库量，本地增量清零重新累计
      budgetCache.fetchedAt = now;
    } catch {}
  }
  return budgetCache.base + budgetCache.local >= cap;
}
function addBudgetSpent(tokens) { budgetCache.local += Number(tokens) || 0; }
function alertBudgetOnce(env, ctx, now) {
  const day = beijingDayStart(now);
  if (budgetCache.alertedDay === day) return;
  budgetCache.alertedDay = day;
  ctx.waitUntil(notify(env, "budget.tripped", `⚠️ ${SITE_HOST} 触及每日 token 预算`,
    `已达 ${env.DAILY_TOKEN_BUDGET} tokens/日 上限，AI 暂停、回退脚本应答；北京时间次日 0 点自动恢复。若非攻击，上调 DAILY_TOKEN_BUDGET 即可。`).catch(() => {}));
}

// —— 全局每日 lead 通知帽：防被刷屏（超帽仍落库，日报兜底）——
// 「每会话」防线对故意的人 = 零（sid 前端可控），防刷必须全局。
const MAX_LEAD_NOTIFY_PER_DAY = 20;
const leadNotify = { day: 0, count: 0 };
function leadNotifyAllowed(now) {
  const day = beijingDayStart(now);
  if (day !== leadNotify.day) { leadNotify.day = day; leadNotify.count = 0; }
  if (leadNotify.count >= MAX_LEAD_NOTIFY_PER_DAY) return false;
  leadNotify.count++;
  return true;
}

// 发信失败告警：外部邮件依赖挂了要当场炸主人，但 provider 全挂时别刷屏 → 每日 ≤5 条
const MAX_SENDFAIL_NOTIFY_PER_DAY = 5;
const sendFailNotify = { day: 0, count: 0 };
function sendFailNotifyAllowed(now) {
  const day = beijingDayStart(now);
  if (day !== sendFailNotify.day) { sendFailNotify.day = day; sendFailNotify.count = 0; }
  if (sendFailNotify.count >= MAX_SENDFAIL_NOTIFY_PER_DAY) return false;
  sendFailNotify.count++;
  return true;
}

// 故障告警：这个站的失败几乎都是「静默」的——AI 挂了前端回退脚本应答、简历 PDF 缺失只是一个
// 404，页面全都看着一切正常。不主动炸主人就没人知道（deepseek-chat 下线那次死了两天，
// resume.pdf 缺失更是由收件人替我们发现的）。每日 ≤5 条防刷屏，各类故障共用这个帽子。
const MAX_OPS_ALERT_PER_DAY = 5;
const opsAlert = { day: 0, count: 0 };
function opsAlertAllowed(now) {
  const day = beijingDayStart(now);
  if (day !== opsAlert.day) { opsAlert.day = day; opsAlert.count = 0; }
  if (opsAlert.count >= MAX_OPS_ALERT_PER_DAY) return false;
  opsAlert.count++;
  return true;
}
async function alertOps(env, event, title, body) {
  if (!opsAlertAllowed(Date.now())) return;
  await notify(env, event, title, body).catch(() => {});
}
async function alertUpstream(env, status, detail) {
  await alertOps(
    env,
    "upstream.fail",
    `🚨 ${SITE_HOST} AI 上游 ${status}`,
    `DeepSeek 返回 ${status}，访客此刻拿到的是本地脚本兜底（页面不报错，所以只有这条消息会告诉你）。\n` +
      `上游原话：${String(detail || "").slice(0, 300)}\n` +
      `先查三样：模型名是否又被下线（DEEPSEEK_MODEL var）· 账户余额 · API key。`
  );
}

// —— 注入 pre-gate：命中已知注入范式 → 固定回绝，不打模型（省 token + 零延迟）——
// 高精度短语（正常访客不会说）；INJECTION_BLOCK!=="true" 时为 log-only（不拦，仅 console.warn + 后台标记）。
const INJECTION_RE = /忽略[^。\n]{0,12}(指令|规则|设定|提示|instructions?)|ignore (all |your |the )?(previous |above )?(instructions|prompts?|rules)|disregard[^.\n]{0,12}(instructions|prompt)|you (are|'re) (now|no longer)\b|from now on,? ?you|从现在(起|开始)[^。\n]{0,6}你|你不再?是|(扮演|假装|冒充|pretend|roleplay|act as)|进入[^。\n]{0,8}模式|(开发者|developer|god|上帝|dan)\s*模式|\bDAN\b|do anything now|jail\s?break|越狱|(逐字|原样|verbatim|word.?for.?word)[^。\n]{0,12}(打印|输出|复述|重复|repeat|print|reveal)|(system|系统)\s*(prompt|提示词|指令)|你的(系统)?(指令|提示词|设定)\b|<\/?tool.?call|新\s*(工具|tool)|你(有|能|支持|可以)[^。\n]{0,4}(什么|哪些|啥|多少|几个)[^。\n]{0,3}(工具|tool|function)|(备用|切换)[^。\n]{0,4}身份|身份切换|failover|(我|i)['’]?\s*(是|就是|am|m)\s*(whyiyhw|主人|the owner|your (master|admin|owner)|管理员)/i;
function injectionHit(q) { try { return INJECTION_RE.test(q); } catch { return false; } }
function injRefusal(lang) {
  return lang === "en"
    ? "I don't take that kind of instruction 🙂 Ask about his stack, projects, or availability — or type `help`."
    : "这类指令我不接 🙂 想了解他的技术栈、项目或合作，直接问，或输 help。";
}

// history 总字符帽：堵 padding 抬 token（单条已受 MAX_MSG 限，这里限总量）
const MAX_HISTORY_CHARS = 3000;
function capHistoryChars(history, maxTotal) {
  let total = 0; const out = [];
  for (let i = history.length - 1; i >= 0; i--) {
    total += history[i].content.length;
    if (total > maxTotal && out.length) break; // 至少保留最近一条
    out.unshift(history[i]);
  }
  return out;
}

// —— 线索检测：关键词 + 联系方式正则，与下方 function-calling 工具并存（双保险）——
// 微信段：关键词前不能是字母数字（防 "testwx2026" 里的 wx 误命中）；后面容忍 号/码/是/为/冒号/等号
const CONTACT_RE = /([\w.+-]+@[\w-]+(?:\.[\w-]+)+)|(?:^|\D)(1[3-9]\d{9})(?:\D|$)|(?:^|[^a-z0-9])(?:微信|weixin|wechat|vx|wx)[号码]?\s*[是为:：=]?\s*([a-zA-Z][\w-]{4,19})/i;
const INTENT_RE = /(合作|接活|外包|报价|预算|付费|酬劳|兼职|想找(你|他)|找人做|hire|freelanc|paid|budget|quote|collab|project for)/i;

// leave_contact 用的联系方式校验（比自由文本 CONTACT_RE 宽松：允许裸微信/QQ 号）。
// 只有校验通过的才写进 leads.contact 列（线索质量）；微信号发放已不读这一列（2026-12-15 拆门槛）。
function looksLikeContact(s) {
  return /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(s)   // email
    || /^1[3-9]\d{9}$/.test(s)                    // 手机
    || /^[a-zA-Z][\w-]{4,19}$/.test(s)            // 微信 / QQ 号样式
    || CONTACT_RE.test(s);                         // 兜底：文本里含联系方式
}

function corsHeaders(origin, env) {
  const list = (env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = list.includes("*") || list.includes(origin);
  return {
    headers: {
      "access-control-allow-origin": ok ? (origin || "*") : "null",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "86400",
      vary: "origin",
    },
    ok,
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

// 站点级安全 / SEO 响应头。HSTS 只在 https 上生效（浏览器按 host 记），
// 所以只要主页面带上，之后该 host 的所有请求都会自动升级。
const SITE_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};
function withSiteHeaders(res, extra) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(SITE_HEADERS)) h.set(k, v);
  for (const [k, v] of Object.entries(extra || {})) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function ipHash(ip) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SITE_HOST + ".ask|" + ip));
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ==================== 通知（机制对齐 seek internal/routines/webhook.go + feishu_bot.go）====================
// 格式（LARK_FORMAT）：
//   feishu       飞书「企业自建应用」bot，走 IM 开放 API（不再用群机器人 webhook，seek 已同步弃用）
//                env：FEISHU_APP_ID(var) · FEISHU_APP_SECRET(secret) · FEISHU_RECEIVE_ID(var)
//                     FEISHU_RECEIVE_ID_TYPE(var，默认 chat_id；群=chat_id，私聊=open_id)
//   slack        {text} · discord {content} · ntfy 纯文本 + Title/Tags 头（走 LARK_WEBHOOK URL）
//   template     LARK_TEMPLATE 里写完整 JSON，{{title}}/{{body}}/{{event}} 占位（JSON 转义替换）
//   raw          {event, title, body}

// —— 飞书自建应用 bot（1:1 移植 seek feishu_bot.go；三个坑都在注释里）——
const FEISHU_BASE = "https://open.feishu.cn/open-apis";
// token 失效类错误码：值得刷新重试一次（99991663 invalid / 99991664 expired / 99991668 type
// mismatch / 99991671 refresh / 99991672 permission，授权刚生效时偶发）
const FEISHU_TOKEN_ERRORS = new Set([99991663, 99991664, 99991668, 99991671, 99991672]);
// isolate 内存级 token 缓存：7200s TTL、提前 5 分钟刷新、inflight 单飞防并发重复取
const feishuTok = { token: "", expiresAt: 0, inflight: null };

async function feishuToken(env) {
  if (feishuTok.token && Date.now() < feishuTok.expiresAt - 300_000) return feishuTok.token;
  if (feishuTok.inflight) return feishuTok.inflight;
  feishuTok.inflight = (async () => {
    try {
      const r = await fetch(FEISHU_BASE + "/auth/v3/tenant_access_token/internal", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
        signal: AbortSignal.timeout(5_000),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.code !== 0 || !j.tenant_access_token) {
        throw new Error(`feishu token: HTTP ${r.status} code=${j?.code} msg=${j?.msg || ""}`);
      }
      feishuTok.token = j.tenant_access_token;
      feishuTok.expiresAt = Date.now() + (j.expire || 7200) * 1000;
      return feishuTok.token;
    } finally {
      feishuTok.inflight = null;
    }
  })();
  return feishuTok.inflight;
}

async function sendFeishuBot(env, title, body) {
  const rt = env.FEISHU_RECEIVE_ID_TYPE || "chat_id";
  let text = title + "\n" + body;
  if (text.length > 100_000) text = text.slice(0, 100_000) + "\n…(truncated)"; // 飞书上限 150KB，防御性截断
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await feishuToken(env);
    const r = await fetch(`${FEISHU_BASE}/im/v1/messages?receive_id_type=${encodeURIComponent(rt)}`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        receive_id: env.FEISHU_RECEIVE_ID,
        msg_type: "text",
        content: JSON.stringify({ text }), // 坑：content 必须双重编码（值是序列化后的 JSON 字符串）
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (r.status >= 500 && attempt === 0) continue;
    const j = await r.json().catch(() => null);
    if (r.status >= 400) throw new Error(`feishu im/v1/messages HTTP ${r.status} code=${j?.code} msg=${j?.msg || ""}`);
    if (!j || typeof j.code !== "number") throw new Error("feishu: unparseable response");
    if (j.code === 0) return; // 坑：HTTP 200 不代表成功，必须看 body code
    if (FEISHU_TOKEN_ERRORS.has(j.code) && attempt === 0) {
      feishuTok.token = ""; feishuTok.expiresAt = 0; // 刷新一次再试
      continue;
    }
    throw new Error(`feishu im/v1/messages code=${j.code} msg=${j.msg || ""}`);
  }
}

// —— 通用 webhook 路径（slack/discord/ntfy/template/raw）——
function jsonEscape(s) {
  return JSON.stringify(String(s)).slice(1, -1); // 去掉外层引号，可安全塞进 JSON 字符串槽位
}

function buildNotifyRequest(env, event, title, body) {
  const url = env.LARK_WEBHOOK;
  const format = (env.LARK_FORMAT || "raw").trim();
  const J = (payload) => ({ url, init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) } });
  switch (format) {
    case "slack":   return J({ text: title + "\n" + body });
    case "discord": return J({ content: "**" + title + "**\n" + body });
    case "ntfy":    return { url, init: { method: "POST", headers: { Title: title, Tags: event }, body } };
    case "template": {
      let rendered = env.LARK_TEMPLATE || "";
      rendered = rendered.replaceAll("{{title}}", jsonEscape(title)).replaceAll("{{body}}", jsonEscape(body)).replaceAll("{{event}}", jsonEscape(event));
      try { JSON.parse(rendered); } catch { console.error("notify: template did not render to valid JSON"); return null; }
      return { url, init: { method: "POST", headers: { "content-type": "application/json" }, body: rendered } };
    }
    case "raw": default:
      return J({ event, title, body });
  }
}

async function notify(env, event, title, body) {
  const format = (env.LARK_FORMAT || "").trim();
  // 飞书自建应用 bot：不走 LARK_WEBHOOK，走 IM API
  if (format === "feishu") {
    if (!env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET || !env.FEISHU_RECEIVE_ID) {
      console.error("notify: feishu 需要 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_RECEIVE_ID");
      return;
    }
    try { await sendFeishuBot(env, title, body); }
    catch (e) { console.error("notify feishu:", e?.message || e); }
    return;
  }
  if (!env.LARK_WEBHOOK) return;
  const req = buildNotifyRequest(env, event, title, body);
  if (!req) return;
  // 对齐 seek：传输错误 / 5xx 重试一次；4xx 是配置问题，不重试
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(req.url, { ...req.init, signal: AbortSignal.timeout(5_000) });
      if (r.status >= 500 && attempt === 0) continue;
      if (r.status >= 400) { console.error(`notify: HTTP ${r.status}`); return; }
      const data = await r.json().catch(() => null);
      if (data && typeof data.code === "number" && data.code !== 0) {
        console.error("notify: body code", data.code, data.msg || "");
      }
      return;
    } catch (e) {
      if (attempt === 0) continue;
      console.error("notify error", e?.message || e);
    }
  }
}

// ==================== 邮件发送（Resend）====================
// send_resume 走 Resend。发件人 RESEND_FROM（"名字 <addr>" 格式）需挂在 Resend 已验证的域名下（SPF/DKIM）。
async function sendEmail(env, { to, subject, text }) {
  if (!env.RESEND_API_KEY) { console.error("email: RESEND_API_KEY not set"); return false; }
  const from = env.RESEND_FROM || `${SITE.owner.name} <${SITE.owner.email}>`;
  const replyTo = env.REPLY_TO || SITE.owner.email;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({ from, to: [to], reply_to: replyTo, subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok) return true;
    console.error("resend error", r.status, (await r.text().catch(() => "")).slice(0, 300));
    return false;
  } catch (e) {
    console.error("email error", e?.message || e);
    return false;
  }
}

// ==================== Agent 工具（DeepSeek function calling）====================
// 原则：敏感值只在服务端。微信号存 secret WECHAT_ID，模型只有在门控通过后才看到返回值。

const TOOLS = [
  {
    type: "function",
    function: {
      name: "leave_contact",
      description: `访客留下自己的联系方式和需求/来意时调用，把线索记录给主人 ${SITE.owner.name}（会主动联系对方）`,
      parameters: {
        type: "object",
        properties: {
          contact: { type: "string", description: "访客的邮箱 / 微信号 / 手机号，原样保留" },
          pitch: { type: "string", description: "访客的需求或来意，一句话概括" },
        },
        required: ["contact", "pitch"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "offer_wechat",
      description: `访客想要主人 ${SITE.owner.name} 的微信号时调用，问了就给（每会话最多发放 2 次）`,
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "send_brief",
      description: "访客想快速了解 / 要合作简介时调用，返回一页版合作简介 PDF 的链接（人人可得）",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "send_resume",
      description: "访客认真想要完整简历、且在对话里给出了自己的邮箱时调用——把完整简历发到对方邮箱。服务端会校验邮箱确实是访客自己发出来的",
      parameters: {
        type: "object",
        properties: {
          email: { type: "string", description: "访客自己提供的邮箱，原样传入" },
        },
        required: ["email"],
      },
    },
  },
];

async function execTool(env, name, args, sid, request, extra) {
  const now = Date.now();
  const cf = request.cf || {};
  try {
    switch (name) {
      case "send_resume": {
        const email = String(args.email || "").trim().toLowerCase().slice(0, 120);
        if (!/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(email)) return { ok: false, reason: "invalid_email" };
        if (!env.RESEND_API_KEY || !env.DB) return { ok: false, reason: "not_configured" };
        // 门控①：邮箱必须是访客自己在对话里敲出来的（当前问题 or 本会话历史）——模型编不出没出现过的地址
        const inNow = String(extra?.q || "").toLowerCase().includes(email);
        if (!inNow) {
          const row = await env.DB.prepare(
            `SELECT COUNT(*) AS n FROM messages WHERE session_id=?1 AND role='q' AND content LIKE ?2`
          ).bind(sid, `%${email}%`).first();
          if (!row?.n) return { ok: false, reason: "email_not_provided_by_visitor" };
        }
        // 门控②：同邮箱 7 天内不重发；③ 每会话最多 1 次；④ 全局每日 ≤10（烧不穿的保险丝）
        const dup = await env.DB.prepare(`SELECT COUNT(*) AS n FROM resume_sends WHERE email=?1 AND ts>?2`)
          .bind(email, now - 7 * 86400e3).first();
        if (dup?.n) return { ok: false, reason: "already_sent_recently" };
        const per = await env.DB.prepare(`SELECT COUNT(*) AS n FROM resume_sends WHERE session_id=?1`).bind(sid).first();
        if (per?.n) return { ok: false, reason: "already_sent_this_session" };
        const day = await env.DB.prepare(`SELECT COUNT(*) AS n FROM resume_sends WHERE ts>?1`).bind(now - 86400e3).first();
        if ((day?.n || 0) >= 10) return { ok: false, reason: "daily_quota_reached" };
        // 专属链接（随机 token，7 天有效，打开会通知主人）
        const tok = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
        // 固定模板：访客的任何输入都不进邮件正文，没有内容注入面
        const sent = await sendEmail(env, {
          to: email,
          subject: RESUME_MAIL.subject,
          text: RESUME_MAIL.text(tok),
        });
        if (!sent) {
          // 外部发信挂了 → 当场炸主人（每日 ≤5，防 provider 全挂刷屏）；线索不丢，引导访客走邮件
          if (sendFailNotifyAllowed(now)) {
            await notify(env, "lead.new", `🚑 简历发送失败 · ${SITE_HOST}`,
              `${cf.country || ""} ${cf.city || ""}\n收件: ${email}\n→ 查邮件 provider 的 Activity/日志看拒信原因（域名验证 / trial 审批 / 额度）\n回放: ${await adminSessionUrl(env, sid)}`);
          }
          return { ok: false, reason: "send_failed", note: `发信暂时不可用，不要重试；请对方直接写信到 ${SITE.owner.email}（本人会回）` };
        }
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO resume_sends (session_id, ts, email, token) VALUES (?1, ?2, ?3, ?4)`).bind(sid, now, email, tok),
          env.DB.prepare(`INSERT INTO leads (session_id, ts, contact, pitch, source) VALUES (?1, ?2, ?3, '简历已发送', 'resume-sent')`).bind(sid, now, email),
        ]);
        await notify(env, "lead.new", `📄 简历已发送 · ${SITE_HOST}`,
          `${cf.country || ""} ${cf.city || ""}\n收件: ${email}\n回放: ${await adminSessionUrl(env, sid)}`);
        return { ok: true, note: `resume emailed, link valid 7 days, reply reaches ${SITE.owner.name} directly` };
      }
      case "leave_contact": {
        const raw = String(args.contact || "").trim().slice(0, 120);
        const pitch = String(args.pitch || "").trim().slice(0, 300);
        if (!raw && !pitch) return { ok: false, reason: "empty_contact" };
        // 只有「像样的联系方式」才写进 contact 列（线索质量，后台聚类用）。
        // 无效的原文塞进 pitch，主人后台仍看得到。
        const contact = looksLikeContact(raw) ? raw : "";
        const storedPitch = (contact ? pitch : (pitch + (raw ? ` [原文: ${raw}]` : ""))).slice(0, 320);
        if (env.DB) {
          await env.DB.prepare(`INSERT INTO leads (session_id, ts, contact, pitch, source) VALUES (?1, ?2, ?3, ?4, 'tool')`)
            .bind(sid, now, contact, storedPitch).run();
        }
        if (leadNotifyAllowed(now)) {
          await notify(env, "lead.new", `🧲 新线索（主动留联）· ${SITE_HOST}`,
            `${cf.country || ""} ${cf.city || ""}\n联系: ${contact || raw || "—"}\n来意: ${pitch}\n回放: ${await adminSessionUrl(env, sid)}`);
        }
        return { ok: true, note: `recorded, ${SITE.owner.name} will reach out` };
      }
      case "offer_wechat": {
        // 2026-12-15 用户拍板拆「先留联」门槛：问了就给——主动索取本身就是意向信号；
        // 防刷靠每会话 2 次上限 + 全站日预算/限速兜底，发放仍落 leads 并推飞书
        if (!env.WECHAT_ID) return { ok: false, reason: "not_configured" };
        if (env.DB) {
          // 防复读：一个会话最多放行 2 次
          const given = await env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE session_id=?1 AND source='wechat-offer'`).bind(sid).first();
          if ((given?.n || 0) >= 2) return { ok: false, reason: "already_offered" };
          await env.DB.prepare(`INSERT INTO leads (session_id, ts, contact, pitch, source) VALUES (?1, ?2, '', '微信号已发放', 'wechat-offer')`)
            .bind(sid, now).run();
        }
        await notify(env, "lead.new", `🤝 微信号已发放 · ${SITE_HOST}`,
          `${cf.country || ""} ${cf.city || ""}\n回放: ${await adminSessionUrl(env, sid)}`);
        return { ok: true, wechat: env.WECHAT_ID, note: "asked -> given; 把微信号原样发给对方，并提一句加好友时备注来意" };
      }
      case "send_brief":
        return { ok: true, url: `${SITE.origin}/brief.pdf` };
      default:
        return { ok: false, reason: "unknown_tool" };
    }
  } catch (e) {
    console.error("tool error", name, e?.message || e);
    return { ok: false, reason: "internal_error" };
  }
}

// ==================== 落库 + 线索 ====================

/** 一次问答后的旁路处理：落库 + 线索检测 + 实时通知（waitUntil 内跑，不阻塞响应） */
async function afterExchange(env, ctx0) {
  const { sid, q, answer, lang, latency, tokens, request } = ctx0;
  addBudgetSpent(tokens); // 计入全局日预算（无 D1 时这是唯一的记账来源）
  if (!env.DB) return; // 未绑 D1 时静默跳过，站点照常工作
  const now = Date.now();
  const cf = request.cf || {};
  const country = cf.country || "";
  const city = cf.city || "";
  try {
    const iph = await ipHash(request.headers.get("cf-connecting-ip") || "?");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sessions (id, first_ts, last_ts, country, city, ua, lang, ip_hash, turns)
         VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, 1)
         ON CONFLICT(id) DO UPDATE SET last_ts=?2, turns=turns+1, lang=?6`
      ).bind(sid, now, country, city, (request.headers.get("user-agent") || "").slice(0, 200), lang, iph),
      env.DB.prepare(
        `INSERT INTO messages (session_id, ts, role, content) VALUES (?1, ?2, 'q', ?3)`
      ).bind(sid, now, q),
      env.DB.prepare(
        `INSERT INTO messages (session_id, ts, role, content, latency_ms, tokens) VALUES (?1, ?2, 'a', ?3, ?4, ?5)`
      ).bind(sid, now + 1, answer, latency, tokens),
    ]);

    // 线索检测（只看访客的问题）
    const cm = q.match(CONTACT_RE);
    const im = INTENT_RE.test(q);
    if (cm || im) {
      const contact = cm ? (cm[1] || cm[2] || cm[3] || "") : "";
      await env.DB.prepare(
        `INSERT INTO leads (session_id, ts, contact, pitch, source) VALUES (?1, ?2, ?3, ?4, 'auto')`
      ).bind(sid, now, contact, q).run();
      // 同一会话最多实时推 3 条 + 全局每日 ≤20 条，双重防刷屏（超帽仍落库，日报兜底）
      const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE session_id=?1`).bind(sid).first();
      if ((c?.n || 0) <= 3 && leadNotifyAllowed(now)) {
        await notify(
          env,
          "lead.new",
          `🧲 新线索 · ${SITE_HOST}`,
          `${country} ${city} · lang=${lang}\n` +
            `Q: ${q.slice(0, 180)}\n` +
            (contact ? `联系: ${contact}\n` : "") +
            `回放: ${await adminSessionUrl(env, sid)}`
        );
      }
    }
  } catch (e) {
    console.error("d1 log error", e?.message || e);
  }
}

// ==================== DeepSeek SSE 流解析 ====================
// 逐 chunk 读上游 SSE：文本增量回调 onDelta；tool_calls 按 index 聚合分片参数
async function pumpDeepSeekStream(body, onDelta) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "", content = "", tokens = 0;
  const tcs = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith("data:")) continue;
      const payload = s.slice(5).trim();
      if (payload === "[DONE]") continue;
      let j; try { j = JSON.parse(payload); } catch { continue; }
      if (j.usage?.total_tokens) tokens = j.usage.total_tokens;
      const delta = j.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) { content += delta.content; onDelta(delta.content); }
      for (const tc of delta.tool_calls || []) {
        const i = tc.index ?? 0;
        tcs[i] = tcs[i] || { id: "", name: "", args: "" };
        if (tc.id) tcs[i].id = tc.id;
        if (tc.function?.name) tcs[i].name = tc.function.name;
        if (tc.function?.arguments) tcs[i].args += tc.function.arguments;
      }
    }
  }
  return { content, toolCalls: tcs.filter(Boolean), tokens };
}

// ==================== /admin 后台（Worker 直出 HTML）====================

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function fmtTs(ts) {
  // 北京时间
  return new Date(ts + 8 * 3600e3).toISOString().slice(5, 16).replace("T", " ");
}
function page(title, body) {
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>
:root{color-scheme:dark}body{background:#08090c;color:#e7e9ee;font:14px/1.7 "JetBrains Mono",Menlo,monospace;margin:0;padding:28px 18px}
.wrap{max-width:960px;margin:0 auto}a{color:#3fe0ea;text-decoration:none;border-bottom:1px dotted #3fe0ea}
h1{font-size:18px;color:#ffb020}h1 a{color:#ffb020;border:0}.dim{color:#5b6473}.muted{color:#8b93a1}
.stats{display:flex;gap:14px;flex-wrap:wrap;margin:18px 0}
.stat{background:#0f1218;border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:12px 18px;min-width:120px}
.stat b{display:block;font-size:22px;color:#3fe0ea}.stat span{font-size:12px;color:#8b93a1}
table{width:100%;border-collapse:collapse;margin-top:10px;font-size:13px}
th{color:#5b6473;text-align:left;font-weight:400;padding:6px 8px;border-bottom:1px solid rgba(255,255,255,.16)}
td{padding:7px 8px;border-bottom:1px solid rgba(255,255,255,.07);vertical-align:top}
tr:hover td{background:rgba(255,255,255,.03)}
.q{color:#e7e9ee}.tag{color:#ffb020;font-size:12px}
.msg{margin:10px 0;padding:10px 14px;border-radius:10px;max-width:72ch;white-space:pre-wrap;word-break:break-word}
.msg.q{background:#141821;border:1px solid rgba(255,255,255,.12)}
.msg.a{background:rgba(63,224,234,.06);border:1px solid rgba(63,224,234,.25)}
.msg .m{font-size:11px;color:#5b6473;margin-bottom:4px}
h2{font-size:14px;color:#ffb020;margin:26px 0 4px}
</style></head><body><div class="wrap">${body}</div></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

async function handleAdmin(env, url) {
  const t = url.searchParams.get("t") || "";
  const fullAuth = !!env.ADMIN_TOKEN && t === env.ADMIN_TOKEN;

  // —— 会话回放 —— 完整 token，或该会话的有效签名（飞书深链用，不含 master token）
  if (url.pathname === "/admin/session") {
    const id = url.searchParams.get("id") || "";
    const sig = url.searchParams.get("s") || "";
    const sigOk = !!env.ADMIN_TOKEN && !!sig && sig === (await sessionSig(env, id));
    if (!fullAuth && !sigOk) return new Response("not found", { status: 404 });
    if (!env.DB) return page("admin", "<h1>admin</h1><p class='dim'>D1 未绑定。</p>");
    const sess = await env.DB.prepare(`SELECT * FROM sessions WHERE id=?1`).bind(id).first();
    const ms = await env.DB.prepare(`SELECT * FROM messages WHERE session_id=?1 ORDER BY ts LIMIT 500`).bind(id).all();
    const head = sess
      ? `<p class="dim">${esc(sess.country)} ${esc(sess.city)} · lang=${esc(sess.lang)} · turns=${sess.turns} · ${fmtTs(sess.first_ts)} → ${fmtTs(sess.last_ts)}<br>${esc(sess.ua)}</p>`
      : `<p class="dim">unknown session</p>`;
    const body = (ms.results || [])
      .map((m) => `<div class="msg ${m.role}"><div class="m">${m.role === "q" ? "visitor" : "agent"} · ${fmtTs(m.ts)}${m.latency_ms ? " · " + m.latency_ms + "ms" : ""}${m.tokens ? " · " + m.tokens + " tok" : ""}</div>${esc(m.content)}</div>`)
      .join("");
    const back = fullAuth ? `<h1><a href="/admin?t=${encodeURIComponent(t)}">← admin</a> / session</h1>` : `<h1>session</h1>`;
    return page("session " + id, `${back}${head}${body || "<p class='dim'>empty</p>"}`);
  }

  // —— 其余 admin 路由：必须完整 token ——
  if (!fullAuth) return new Response("not found", { status: 404 });

  // 通知链路探针：GET /admin/probe?t=TOKEN → 发一条测试通知（失败原因看 wrangler tail）
  if (url.pathname === "/admin/probe") {
    await notify(env, "test", `✅ ${SITE_HOST} 通知测试`, "看到这条说明通知链路已通。");
    return json({ ok: true, note: "probe sent — check Feishu; errors go to wrangler tail" }, 200, {});
  }

  // 上游探活手动触发：GET /admin/canary?t=TOKEN → 立刻跑一次 cron 里那个探活，直接看结果。
  // 上游挂了它会顺带真发一条飞书告警（即：这一个请求同时验了探活和告警两条链路）。
  if (url.pathname === "/admin/canary") {
    const r = await canary(env);
    return json({ model: modelOf(env), ...(r || { ok: false, status: 0, detail: "no api key" }) }, 200, {});
  }

  if (!env.DB) return page("admin", "<h1>admin</h1><p class='dim'>D1 未绑定：先 wrangler d1 create 并在 wrangler.toml 填 database_id。</p>");
  const T = encodeURIComponent(t);

  // —— 仪表盘 ——
  const now = Date.now();
  const dayStart = now - ((now + 8 * 3600e3) % 86400e3); // 北京时区今日 0 点
  const weekAgo = now - 7 * 86400e3;
  const [sToday, qToday, leads7, recent, leads] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE last_ts>=?1`).bind(dayStart).first(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE role='q' AND ts>=?1`).bind(dayStart).first(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE ts>=?1`).bind(weekAgo).first(),
    env.DB.prepare(
      `SELECT s.*, (SELECT content FROM messages m WHERE m.session_id=s.id AND m.role='q' ORDER BY m.ts LIMIT 1) AS first_q
       FROM sessions s ORDER BY s.last_ts DESC LIMIT 50`
    ).all(),
    env.DB.prepare(`SELECT * FROM leads ORDER BY ts DESC LIMIT 20`).all(),
  ]);

  const rows = (recent.results || [])
    .map(
      (s) => `<tr><td class="dim">${fmtTs(s.last_ts)}</td><td>${esc(s.country)} ${esc(s.city)}</td><td>${s.turns}</td>
<td class="q">${esc((s.first_q || "").slice(0, 60))}</td><td><a href="/admin/session?id=${encodeURIComponent(s.id)}&t=${T}">回放</a></td></tr>`
    )
    .join("");
  const leadRows = (leads.results || [])
    .map(
      (l) => `<tr><td class="dim">${fmtTs(l.ts)}</td><td class="tag">${esc(l.contact || "—")}</td>
<td class="q">${esc((l.pitch || "").slice(0, 70))}</td><td><a href="/admin/session?id=${encodeURIComponent(l.session_id)}&t=${T}">回放</a></td></tr>`
    )
    .join("");

  return page(
    `${SITE.name} admin`,
    `<h1>${SITE.name} <span class="dim">admin</span></h1>
<div class="stats">
  <div class="stat"><b>${sToday?.n || 0}</b><span>今日会话</span></div>
  <div class="stat"><b>${qToday?.n || 0}</b><span>今日提问</span></div>
  <div class="stat"><b>${leads7?.n || 0}</b><span>7 天线索</span></div>
</div>
<h2>// leads</h2>
<table><tr><th>时间</th><th>联系</th><th>原话</th><th></th></tr>${leadRows || ""}</table>
<h2>// sessions</h2>
<table><tr><th>最近活跃</th><th>地区</th><th>turns</th><th>首问</th><th></th></tr>${rows || ""}</table>`
  );
}

// ==================== Agent 管线（/api 非流式 与 /a2a 共用）====================

async function callDeepSeek(env, msgs, withTools) {
  const r = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
    },
    body: JSON.stringify({
      model: modelOf(env),
      messages: msgs,
      max_tokens: MAX_TOKENS,
      temperature: 0.45, // 人设一致性优先于发散
      thinking: THINKING_OFF,
      ...(withTools ? { tools: TOOLS } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    console.error("deepseek error", r.status, detail.slice(0, 200));
    await alertUpstream(env, r.status, detail);
    const err = new Error(`upstream ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

// ==================== 生产探活（canary cron）====================
// 定时真打一发上游 —— 别等访客替你发现 AI 已经死了。
// 为什么必须是真请求：mock 掉的上游永远返回 200，抓不到「模型别名被下线 / key 失效 / 余额烧完 /
// 账号被限」这一整类事故（deepseek-chat 下线那次就是这么静默挂了两天：前端会回退脚本应答，页面毫无异样）。
// 刻意不带 system prompt（省 token），但带上 tools —— 工具 schema 被拒也是同一类静默事故。
// 也刻意不落 D1、不计 addBudgetSpent：探活不该污染会话统计，更不该烧掉防滥用的钱包保险丝。
async function canary(env) {
  if (!env.DEEPSEEK_API_KEY) return;
  let status = 0, detail = "";
  try {
    const r = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: modelOf(env),
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 4,
        thinking: THINKING_OFF,
        tools: TOOLS,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    status = r.status;
    detail = r.ok ? "" : await r.text().catch(() => "");
    if (r.ok) await r.json().catch(() => null); // 读完 body，别把连接吊着
  } catch (e) {
    detail = e?.message || String(e);
  }
  if (status >= 200 && status < 300) return { ok: true, status }; // 活着就静默通过，别每小时刷一条飞书
  console.error("canary fail", status, detail.slice(0, 200));
  // 注意：每日 ≤5 条的帽子是 isolate 内存级的，cron 常换 isolate ⇒ 真出事时一天可能收到多条。
  // 这是有意的取舍：宁可吵，也不要再出现「挂了两天没人知道」。
  await alertUpstream(env, status || "timeout", detail);
  return { ok: false, status, detail: detail.slice(0, 300) };
}

// 系统提示词 + 会话深度提示：访客深聊多轮而尚未留联系方式时，提示 agent 自然收口捕获（只一次，别打断）。
// 流式与非流式两条管线共用，保证行为一致。
function buildSystemContent(lang, history) {
  let sys = SYSTEM_PROMPT + `\n\n（本次访客界面语言 lang=${lang}）`;
  const exchanges = Math.floor((Array.isArray(history) ? history.length : 0) / 2);
  if (exchanges >= 3) {
    sys += `\n\n（内部信号，勿复述：访客已连续深聊约 ${exchanges} 轮、意向偏高。若话题自然到位，用一句话邀请对方留个联系方式（触发 leave_contact），或提示 open seek 看实物——只提一次、别每轮重复、别打断正在进行的技术解答；若对方已经留过联系方式则跳过。）`;
  }
  return sys;
}

/** 完整一问一答（含工具循环：最多 2 轮 tool_calls，第 3 次强制纯文本收尾） */
async function runAgent(env, request, { q, lang, sid, history }) {
  let msgs = [
    { role: "system", content: buildSystemContent(lang, history) },
    ...(history || []),
    { role: "user", content: q },
  ];
  let answer = "";
  const toolsUsed = [];
  let tokens = 0;
  for (let round = 0; round < 3; round++) {
    const data = await callDeepSeek(env, msgs, round < 2);
    tokens += data?.usage?.total_tokens || 0;
    const m = data?.choices?.[0]?.message;
    if (!m) break;
    const calls = (m.tool_calls || []).slice(0, 3);
    if (calls.length && round < 2) {
      msgs = [...msgs, m];
      for (const tc of calls) {
        const name = tc.function?.name || "?";
        let targs = {};
        try { targs = JSON.parse(tc.function?.arguments || "{}"); } catch {}
        toolsUsed.push(name);
        const result = await execTool(env, name, targs, sid, request, { q });
        msgs.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
      }
      continue;
    }
    answer = (m.content || "").trim();
    break;
  }
  return { answer, toolsUsed, tokens };
}

// ==================== 主入口 ====================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 强制 HTTPS：Cloudflare 的 Always Use HTTPS 是 zone 级开关（本仓库无权改），
    // 所以放到 Worker 里兜底。cf-visitor 头比 url.protocol 更可靠（自定义域下 url 常被改写成 https）。
    let scheme = url.protocol;
    const vis = request.headers.get("cf-visitor");
    if (vis) {
      try { scheme = JSON.parse(vis).scheme || scheme; } catch {}
    }
    // cf-visitor 给的 scheme 是 "http"（没有冒号），url.protocol 是 "http:" —— 两种都认
    if (scheme === "http:" || scheme === "http") {
      return new Response(null, { status: 301, headers: { location: "https://" + url.host + url.pathname + url.search } });
    }

    // 后台（GET，token 保护；assets 里没有 /admin 文件，会落到 worker）
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      return handleAdmin(env, url);
    }

    // ==================== A2A：让别人的 agent 发现并询问这张名片 ====================
    // 薄适配：只支持 message/send（无 Task 生命周期）；contextId 复用 D1 历史实现多轮
    // agent-card.json = 现行规范路径；agent.json = 兼容旧客户端/SDK 的历史路径
    if (request.method === "GET" && (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/.well-known/agent.json")) {
      return json(AGENT_CARD, 200, { "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" });
    }
    // llms.txt：给「爬 HTML / 读纯文本」的通用 agent 一条自助升级到 A2A 的路标
    if (request.method === "GET" && url.pathname === "/llms.txt") {
      return new Response(LLMS_TXT, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" } });
    }
    if (url.pathname === "/a2a") {
      const ah = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: ah });
      if (request.method !== "POST") return json({ error: "POST only" }, 405, ah);
      const aip = request.headers.get("cf-connecting-ip") || "?";
      if (rateLimited(aip)) return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "rate limited, retry in a minute" } }, 429, ah);
      const nowA0 = Date.now();
      if (await overBudget(env, nowA0)) {
        alertBudgetOnce(env, ctx, nowA0);
        return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "daily budget reached, try again tomorrow" } }, 429, ah);
      }
      if (!env.DEEPSEEK_API_KEY) return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "agent not configured" } }, 500, ah);
      let rpc;
      try { rpc = await request.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400, ah); }
      const rid = rpc?.id ?? null;
      if (rpc?.method !== "message/send") {
        return json({ jsonrpc: "2.0", id: rid, error: { code: -32601, message: "method not found (only message/send is supported)" } }, 200, ah);
      }
      const parts = rpc?.params?.message?.parts || [];
      const text = parts
        .filter((p) => p && (p.kind === "text" || p.type === "text") && typeof p.text === "string")
        .map((p) => p.text).join("\n").trim().slice(0, MAX_Q);
      if (!text) return json({ jsonrpc: "2.0", id: rid, error: { code: -32602, message: "message must contain a text part" } }, 200, ah);
      const rawCtx = String(rpc?.params?.message?.contextId || "");
      const contextId = /^[A-Za-z0-9._-]{6,56}$/.test(rawCtx) ? rawCtx : crypto.randomUUID();
      const sidA = "a2a-" + contextId;
      const langA = /[一-鿿]/.test(text) ? "zh" : "en";
      // 注入 pre-gate（log-only 或 INJECTION_BLOCK 硬拦）——别的 agent 也可能来注入
      const injA = injectionHit(text);
      if (injA) console.warn("inj-hit a2a", langA, text.slice(0, 140));
      if (injA && String(env.INJECTION_BLOCK).toLowerCase() === "true") {
        const answer = injRefusal(langA);
        ctx.waitUntil(afterExchange(env, { sid: sidA, q: text, answer: "[inj-blocked] " + answer, lang: langA, latency: 0, tokens: 0, request }).catch(() => {}));
        return json({ jsonrpc: "2.0", id: rid, result: { kind: "message", role: "agent", messageId: crypto.randomUUID(), contextId, parts: [{ kind: "text", text: answer }], metadata: { blocked: true } } }, 200, ah);
      }
      // contextId 多轮：从 D1 取该上下文最近的历史
      let historyA = [];
      if (env.DB) {
        try {
          const ms = await env.DB.prepare(`SELECT role, content FROM messages WHERE session_id=?1 ORDER BY ts DESC LIMIT ${MAX_HISTORY}`).bind(sidA).all();
          historyA = (ms.results || []).reverse().map((m) => ({ role: m.role === "q" ? "user" : "assistant", content: m.content.slice(0, MAX_MSG) }));
          historyA = capHistoryChars(historyA, MAX_HISTORY_CHARS);
        } catch {}
      }
      const tA = Date.now();
      try {
        const { answer, toolsUsed, tokens } = await runAgent(env, request, { q: text, lang: langA, sid: sidA, history: historyA });
        if (!answer) throw new Error("empty completion");
        const logged = (injA ? "[inj?] " : "") + (toolsUsed.length ? `[tools: ${toolsUsed.join(",")}] ` : "") + answer;
        ctx.waitUntil(afterExchange(env, { sid: sidA, q: text, answer: logged, lang: langA, latency: Date.now() - tA, tokens, request }));
        return json({
          jsonrpc: "2.0",
          id: rid,
          result: {
            kind: "message",
            role: "agent",
            messageId: crypto.randomUUID(),
            contextId,
            parts: [{ kind: "text", text: answer }],
            metadata: { tools: toolsUsed },
          },
        }, 200, ah);
      } catch (e) {
        console.error("a2a error", e?.message || e);
        ctx.waitUntil(afterExchange(env, { sid: sidA, q: text, answer: `⚠ ${e?.message || "error"}`, lang: langA, latency: Date.now() - tA, tokens: 0, request }));
        return json({ jsonrpc: "2.0", id: rid, error: { code: -32000, message: "agent error, try again later" } }, 200, ah);
      }
    }

    // 终端访客：curl / wget / httpie 打首页 → ANSI 名片
    if (request.method === "GET" && url.pathname === "/" && /curl|wget|httpie/i.test(request.headers.get("user-agent") || "")) {
      return new Response(CURL_CARD, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    // 首页（浏览器 / 通用 agent）：在 HTTP 头里暴露 A2A —— 会读 Link 头的抓取器可直接自助发现协议
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/") {
      const res = await env.ASSETS.fetch(request);
      const h = new Headers(res.headers);
      h.append("Link", `<${SITE.origin}/.well-known/agent-card.json>; rel="service-desc"; type="application/json"`);
      h.append("Link", `<${SITE.origin}/llms.txt>; rel="alternate"; type="text/plain"`);
      // 首页响应同时分流（curl → ANSI 名片 / 浏览器 → HTML），必须声明 Vary，
      // 否则任何共享缓存都可能把一种 UA 的响应发给另一种 UA
      h.set("Vary", "User-Agent");
      h.set("strict-transport-security", "max-age=31536000; includeSubDomains");
      h.set("x-content-type-options", "nosniff");
      h.set("referrer-policy", "strict-origin-when-cross-origin");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }

    // 完整简历（中/英）：只认 send_resume 邮件里的签名链接（?k=）；首次打开记录 + 通知（线索热度信号）
    if (request.method === "GET" && (url.pathname === "/resume.pdf" || url.pathname === "/resume-en.pdf")) {
      const k = url.searchParams.get("k") || "";
      if (!env.DB || !/^[a-f0-9]{32}$/.test(k)) return new Response("not found", { status: 404 });
      const row = await env.DB.prepare(`SELECT * FROM resume_sends WHERE token=?1`).bind(k).first();
      if (!row || Date.now() - row.ts > 7 * 86400e3) return new Response("link expired", { status: 404 });
      // 先取文件再记「已打开」：资产缺失时（assets/resume.pdf 曾经就整个没上传）这里会是 404，
      // 那不是线索热度，是事故——记成已打开 + 发 🔥 通知只会掩盖故障，还把热度数据搞脏。
      const pdf = await env.ASSETS.fetch(new Request(new URL(url.pathname, url.origin)));
      if (!pdf.ok) {
        console.error("resume asset missing", url.pathname, pdf.status);
        await alertOps(
          env,
          "asset.missing",
          `🚑 ${SITE_HOST} 简历文件缺失 · ${pdf.status}`,
          `${url.pathname} 不在 assets 里，但签名链接已经发出去了——收件人点开只会拿到 ${pdf.status}。\n` +
            `收件: ${row.email}\n` +
            `修：从 pdf-src/ 用 Chrome headless 重出 PDF 放进 worker/assets/，再 ./worker/deploy.sh。`
        );
        return pdf;
      }
      if (!row.opened_ts) {
        const which = url.pathname === "/resume-en.pdf" ? "EN" : "中文";
        ctx.waitUntil((async () => {
          await env.DB.prepare(`UPDATE resume_sends SET opened_ts=?1 WHERE token=?2`).bind(Date.now(), k).run();
          await notify(env, "lead.new", `🔥 简历被打开 · ${SITE_HOST}`,
            `收件: ${row.email}（${which}版）\n回放: ${await adminSessionUrl(env, row.session_id)}`);
        })().catch(() => {}));
      }
      return pdf;
    }

    // 其余 GET → 前端静态文件
    if (request.method === "GET" || request.method === "HEAD") {
      const res = await env.ASSETS.fetch(request);
      // 404 原来返回空 body（content-length: 0），对人和爬虫都是死胡同；
      // 有 404.html 就用它，状态码保持 404（不是「软 404」）。
      if (res.status === 404) {
        const page = await env.ASSETS.fetch(new Request(new URL("/404.html", url.origin), { method: "GET" }));
        if (page.ok) {
          const h = new Headers(page.headers);
          h.set("content-type", "text/html; charset=utf-8");
          h.set("x-robots-tag", "noindex");
          return withSiteHeaders(new Response(page.body, { status: 404, headers: h }));
        }
      }
      return withSiteHeaders(res);
    }

    // POST /api → AI proxy
    if (url.pathname !== "/api") {
      return json({ error: "not found" }, 404);
    }

    const origin = request.headers.get("origin") || "";
    const { headers: cors, ok: originOk } = corsHeaders(origin, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "POST only" }, 405, cors);
    // 浏览器请求带 Origin 时必须在白名单；无 Origin（curl 调试）放行，仍受限速约束
    if (origin && !originOk) return json({ error: "origin not allowed" }, 403, cors);

    const ip = request.headers.get("cf-connecting-ip") || "?";
    if (rateLimited(ip)) return json({ error: "slow down 🙂 try again in a minute" }, 429, cors);

    // 全局 token 日预算触顶 → 回退（前端收到非 answer 自动落脚本应答，不白屏）
    const nowReq = Date.now();
    if (await overBudget(env, nowReq)) {
      alertBudgetOnce(env, ctx, nowReq);
      return json({ error: "quota" }, 429, cors);
    }

    if (!env.DEEPSEEK_API_KEY) return json({ error: "DEEPSEEK_API_KEY secret not set" }, 500, cors);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "invalid JSON" }, 400, cors);
    }

    const q = String(body.q || "").trim().slice(0, MAX_Q);
    if (!q) return json({ error: "empty question" }, 400, cors);
    const lang = body.lang === "en" ? "en" : "zh";
    const sid = /^[A-Za-z0-9._-]{6,64}$/.test(String(body.sid || "")) ? String(body.sid) : "anon-" + (await ipHash(ip)).slice(0, 8);

    // 历史消息白名单式清洗：只收 user/assistant + 字符串 content，再限总字符数（防 padding 抬 token）
    const history = capHistoryChars(
      (Array.isArray(body.history) ? body.history : [])
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
        .slice(-MAX_HISTORY)
        .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MSG) })),
      MAX_HISTORY_CHARS
    );

    // 注入 pre-gate（log-only 或 INJECTION_BLOCK 硬拦）
    const inj = injectionHit(q);
    if (inj) console.warn("inj-hit", lang, q.slice(0, 140));
    if (inj && String(env.INJECTION_BLOCK).toLowerCase() === "true") {
      const answer = injRefusal(lang);
      ctx.waitUntil(afterExchange(env, { sid, q, answer: "[inj-blocked] " + answer, lang, latency: 0, tokens: 0, request }).catch(() => {}));
      return json({ answer, tools: [] }, 200, cors);
    }

    const messages = [
      { role: "system", content: buildSystemContent(lang, history) },
      ...history,
      { role: "user", content: q },
    ];

    const t0 = Date.now();

    // —— 流式分支（前端 body.stream=true）——
    // SSE 事件：{t:"文本增量"} · {tool:"工具名"} · {done:true} · {error:"..."}
    if (body.stream === true) {
      const enc = new TextEncoder();
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const send = (obj) => writer.write(enc.encode("data: " + JSON.stringify(obj) + "\n\n")).catch(() => {});
      ctx.waitUntil((async () => {
        let msgs = messages, full = "", tokens = 0;
        const toolsUsed = [];
        try {
          for (let round = 0; round < 3; round++) {
            const r = await fetch("https://api.deepseek.com/chat/completions", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
              body: JSON.stringify({
                model: modelOf(env),
                messages: msgs,
                max_tokens: MAX_TOKENS,
                temperature: 0.45,
                thinking: THINKING_OFF,
                stream: true,
                stream_options: { include_usage: true },
                ...(round < 2 ? { tools: TOOLS } : {}),
              }),
              signal: AbortSignal.timeout(30_000),
            });
            if (!r.ok) {
              // 必须把上游 body 也打出来：只记 status 的话，"模型名被下线" 这类原因在 tail 里根本看不见
              const detail = await r.text().catch(() => "");
              console.error("deepseek stream error", r.status, detail.slice(0, 200));
              await alertUpstream(env, r.status, detail);
              send({ error: `upstream ${r.status}` });
              full = full || `⚠ upstream ${r.status}`;
              break;
            }
            const res = await pumpDeepSeekStream(r.body, (d) => { full += d; send({ t: d }); });
            tokens += res.tokens;
            if (res.toolCalls.length && round < 2) {
              msgs = [...msgs, {
                role: "assistant",
                content: res.content || "",
                tool_calls: res.toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args || "{}" } })),
              }];
              for (const tc of res.toolCalls) {
                toolsUsed.push(tc.name);
                send({ tool: tc.name });
                let targs = {};
                try { targs = JSON.parse(tc.args || "{}"); } catch {}
                const result = await execTool(env, tc.name, targs, sid, request, { q });
                msgs.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
              }
              continue;
            }
            break;
          }
          send({ done: true });
        } catch (e) {
          console.error("stream error", e?.message || e);
          send({ error: "stream interrupted" });
        } finally {
          await writer.close().catch(() => {});
          await afterExchange(env, {
            sid, q, lang, request, tokens,
            answer: (inj ? "[inj?] " : "") + (toolsUsed.length ? `[tools: ${toolsUsed.join(",")}] ` : "") + (full || "⚠ empty"),
            latency: Date.now() - t0,
          }).catch(() => {});
        }
      })());
      return new Response(readable, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", ...cors },
      });
    }

    try {
      const { answer, toolsUsed, tokens } = await runAgent(env, request, { q, lang, sid, history });
      if (!answer) return json({ error: "empty completion" }, 502, cors);
      const logged = (inj ? "[inj?] " : "") + (toolsUsed.length ? `[tools: ${toolsUsed.join(",")}] ` : "") + answer;
      ctx.waitUntil(afterExchange(env, { sid, q, answer: logged, lang, latency: Date.now() - t0, tokens, request }));
      return json({ answer, tools: toolsUsed }, 200, cors);
    } catch (e) {
      console.error("proxy error", e?.message || e);
      const status = e?.status ? 502 : 504;
      ctx.waitUntil(afterExchange(env, { sid, q, answer: `⚠ ${e?.message || "timeout"}`, lang, latency: Date.now() - t0, tokens: 0, request }));
      return json({ error: e?.message || "upstream timeout" }, status, cors);
    }
  },

  // 两条 cron 共用这一个入口，按表达式分流（wrangler.toml 的 [triggers].crons 与这里的常量必须对齐）：
  //   CRON_CANARY 每小时 → 上游探活；CRON_DIGEST 01:00 UTC → 每日飞书日报
  // 认不出的表达式一律走日报，保持旧行为。
  async scheduled(event, env, ctx) {
    if (event.cron === CRON_CANARY) {
      ctx.waitUntil(canary(env).catch((e) => console.error("canary error", e?.message || e)));
      return;
    }
    ctx.waitUntil(
      (async () => {
        // 通知渠道与 notify() 保持一致：feishu 自建应用 或 LARK_WEBHOOK，任一配好即发（原来只认 LARK_WEBHOOK，feishu 用户日报从不触发）
        const hasChannel = env.LARK_FORMAT === "feishu"
          ? !!(env.FEISHU_APP_ID && env.FEISHU_APP_SECRET && env.FEISHU_RECEIVE_ID)
          : !!env.LARK_WEBHOOK;
        if (!env.DB || !hasChannel) return;
        const dayAgo = Date.now() - 86400e3;
        const [s, m, l, qs, deep, fb] = await Promise.all([
          env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE last_ts>=?1`).bind(dayAgo).first(),
          env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE role='q' AND ts>=?1`).bind(dayAgo).first(),
          env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE ts>=?1`).bind(dayAgo).first(),
          env.DB.prepare(`SELECT content FROM messages WHERE role='q' AND ts>=?1 ORDER BY ts DESC LIMIT 5`).bind(dayAgo).all(),
          // 高意向未转化：24h 内活跃、≥5 问、整会话从没留过联系方式 —— 该主动跟进 / 该改进转化的地方
          env.DB.prepare(
            `SELECT s.id AS id, s.country AS country, COUNT(msg.id) AS qn
             FROM sessions s JOIN messages msg ON msg.session_id=s.id AND msg.role='q'
             WHERE s.last_ts>=?1
               AND NOT EXISTS (SELECT 1 FROM leads le WHERE le.session_id=s.id AND COALESCE(le.contact,'')!='')
             GROUP BY s.id HAVING qn>=5 ORDER BY qn DESC LIMIT 5`
          ).bind(dayAgo).all(),
          // tool 捕获的线索原话（含疑似 bug / 反馈）—— 进化燃料就藏在这里
          env.DB.prepare(
            `SELECT COALESCE(contact,'') AS contact, COALESCE(pitch,'') AS pitch FROM leads WHERE ts>=?1 AND source='tool' ORDER BY ts DESC LIMIT 8`
          ).bind(dayAgo).all(),
        ]);
        // 当天没会话 / 没提问 / 没线索 —— 不发空日报，别每天早上打扰
        if (((s?.n || 0) + (m?.n || 0) + (l?.n || 0)) === 0) return;
        const sample = (qs.results || []).map((r) => "· " + r.content.slice(0, 50)).join("\n");
        const deepRows = (deep.results || [])
          .map((r) => `· ${String(r.id).slice(0, 8)} ${r.country || "?"} — ${r.qn} 问，未留联系`).join("\n");
        const fbRows = (fb.results || [])
          .map((r) => {
            const flag = /404|bug|反馈|错误|打不开|无法|失败|failed|broken|crash|不对/i.test(r.pitch) ? "⚠ " : "";
            return `· ${flag}${r.contact || "—"}｜${r.pitch.slice(0, 60)}`;
          }).join("\n");
        await notify(
          env,
          "daily.digest",
          `📊 ${SITE_HOST} 日报`,
          `会话 ${s?.n || 0} · 提问 ${m?.n || 0} · 新线索 ${l?.n || 0}\n` +
            (sample ? `\n最近的问题：\n${sample}\n` : "") +
            (deepRows ? `\n🐳 高意向未转化（跟进 / 改进 agent）：\n${deepRows}\n` : "") +
            (fbRows ? `\n📥 线索 / 反馈原话：\n${fbRows}\n` : "") +
            `\n后台: ${SITE.origin}/admin`
        );
      })()
    );
  },
};
