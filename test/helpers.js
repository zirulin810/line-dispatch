// 測試用的假 KV、假 fetch 與事件產生器

import { handleFetch, makeDeps } from "../src/index.js";
import { signGithub, signLine } from "../src/crypto.js";

export const ADMIN = "U_admin";
export const STAFF = "U_staff";
export const STRANGER = "U_stranger";
export const REPO = "my-org/my-site";
export const SITE = { id: "mysite", name: "範例網站", repo: REPO, pagesProject: "my-site" };

export function fakeKV() {
  const m = new Map();
  return {
    map: m,
    async get(key, type) {
      const v = m.get(key);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key, value) {
      m.set(key, value);
    },
    async delete(key) {
      m.delete(key);
    },
    async list({ prefix }) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

export function makeEnv() {
  return {
    STATE: fakeKV(),
    LINE_CHANNEL_SECRET: "line-secret",
    LINE_CHANNEL_ACCESS_TOKEN: "line-token",
    ADMIN_USER_ID: ADMIN,
    GITHUB_TOKEN: "gh-token",
    GITHUB_WEBHOOK_SECRET: "gh-secret",
    ISSUE_LABEL: "line-request",
    SITES: [SITE],
  };
}

// 記錄所有對外呼叫，依網址回假資料
// issueComments：{ issue 編號: 留言陣列 }，測試中途可以直接改（t.issueComments）
// failComments／throwComments：讀這些 issue 的留言時回 500／直接丟錯（模擬 GitHub API 出錯）
// prTitles：{ PR 編號: 標題 }，讀 PR（GET /pulls/{pr}）時回傳；沒指定的 PR 回 defaultPrTitle(pr)
// failPr／throwPr：讀這些 PR 時回 500／直接丟錯
export const defaultPrTitle = (pr) => `feat: 假的 PR 標題 #${pr}`;
export function fakeFetch({
  nextIssue = 7, mergeOk = true, closedIssues = [], deletedIssues = [], issueComments = {},
  failComments = [], throwComments = [], prTitles = {}, failPr = [], throwPr = [],
} = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    const u = String(url);
    calls.push({ url: u, method, body });
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    const names = { [STAFF]: "阿姨", [STRANGER]: "路人", [ADMIN]: "哈咪瓜" };
    const profile = /\/profile\/([^/]+)$/.exec(u);
    if (profile) return json({ displayName: names[profile[1]] ?? "某人" });
    if (u.endsWith("/issues") && method === "POST") return json({ number: nextIssue++ }, 201);
    const commentList = method === "GET" && /\/issues\/(\d+)\/comments\?/.exec(u);
    if (commentList && throwComments.includes(Number(commentList[1]))) throw new Error("network down");
    if (commentList && failComments.includes(Number(commentList[1]))) return json({ message: "Server Error" }, 500);
    if (commentList) return json(issueComments[commentList[1]] ?? []);
    const issueGet = method === "GET" && /\/issues\/(\d+)$/.exec(u);
    if (issueGet && deletedIssues.includes(Number(issueGet[1]))) return json({ message: "Not Found" }, 404);
    if (issueGet) return json({ state: closedIssues.includes(Number(issueGet[1])) ? "closed" : "open" });
    const prGet = method === "GET" && /\/pulls\/(\d+)$/.exec(u);
    if (prGet && throwPr.includes(Number(prGet[1]))) throw new Error("network down");
    if (prGet && failPr.includes(Number(prGet[1]))) return json({ message: "Server Error" }, 500);
    if (prGet) {
      const n = prGet[1];
      return json({ number: Number(n), state: "open", title: n in prTitles ? prTitles[n] : defaultPrTitle(Number(n)) });
    }
    if (u.includes("/merge")) return mergeOk ? json({ merged: true }) : json({ message: "conflict" }, 405);
    return json({});
  };
  return { impl, calls };
}

export function setup(opts = {}) {
  const env = makeEnv();
  const issueComments = opts.issueComments ?? {};
  const f = fakeFetch({ ...opts, issueComments });
  let clock = opts.now ?? Date.parse("2026-09-28T10:00:00Z");
  const deps = makeDeps(env, f.impl, () => clock);
  const t = {
    env,
    deps,
    calls: f.calls,
    issueComments, // GitHub 上各 issue 的留言（假資料），可中途增減
    setNow: (v) => (clock = v),
    clearCalls: () => (f.calls.length = 0),
    async line(events, { signature } = {}) {
      const body = JSON.stringify({ destination: "x", events });
      const sig = signature ?? (await signLine(env.LINE_CHANNEL_SECRET, body));
      return handleFetch(
        new Request("https://w.example/line/webhook", { method: "POST", body, headers: { "x-line-signature": sig } }),
        env,
        deps,
      );
    },
    async github(event, payload, { signature, repo } = {}) {
      repo ??= REPO;
      const body = JSON.stringify({ repository: { full_name: repo }, ...payload });
      const sig = signature ?? (await signGithub(env.GITHUB_WEBHOOK_SECRET, body));
      return handleFetch(
        new Request("https://w.example/github/webhook", {
          method: "POST",
          body,
          headers: { "x-hub-signature-256": sig, "x-github-event": event },
        }),
        env,
        deps,
      );
    },
    // workflow 在 issue 留下回報留言（只寫進假的 GitHub，不送 webhook）
    postComment(issue, body, createdAt, login = "github-actions[bot]") {
      (issueComments[issue] ??= []).push(botComment(body, createdAt, login));
    },
    // workflow 的 edit job 跑完：GitHub 送 check_run completed
    jobDone(opts = {}) {
      return this.github("check_run", jobCompleted(opts), { repo: opts.repo });
    },
    // 留回報＋job 跑完，一次做完（最常見的情境）
    async report(issue, body, createdAt, opts = {}) {
      this.postComment(issue, body, createdAt);
      return this.jobDone(opts);
    },
    // 讓某人通過審核（直接寫 KV，省得每個測試都走一遍審核流程）
    async approve(userId, name = "阿姨") {
      await env.STATE.put(`member:${userId}`, JSON.stringify({ name, status: "approved", sites: [SITE.id] }));
    },
  };
  return t;
}

// ── 事件產生器（預設是私訊）──
const base = (userId, extra = {}) => ({
  replyToken: `rt-${Math.random()}`,
  source: { type: "user", userId },
  deliveryContext: { isRedelivery: false },
  ...extra,
});

export const textEvent = (userId, text) => ({
  type: "message",
  ...base(userId),
  message: { type: "text", id: "1", text },
});

export const followEvent = (userId) => ({ type: "follow", ...base(userId) });

export const postbackEvent = (userId, data) => ({ type: "postback", ...base(userId), postback: { data } });

export const groupEvent = (type, groupId = "C_group") => ({
  type,
  replyToken: `rt-${Math.random()}`,
  source: { type: "group", groupId, userId: STAFF },
  message: type === "message" ? { type: "text", id: "1", text: "hi" } : undefined,
  deliveryContext: { isRedelivery: false },
});

export const workflowComment = (issue, body, createdAt, login = "github-actions[bot]") => ({
  action: "created",
  issue: { number: issue },
  comment: { user: { login }, body, created_at: createdAt },
});

// GitHub 留言 API 回傳的一則留言
export const botComment = (body, createdAt, login = "github-actions[bot]") => ({
  user: { login }, body, created_at: createdAt,
});

// check_run webhook 的 payload（預設：line-request.yml 的 edit job 成功跑完）
export const jobCompleted = ({
  action = "completed", name = "edit", slug = "github-actions", conclusion = "success",
} = {}) => ({
  action,
  check_run: { name, app: { slug }, status: "completed", conclusion },
});

export const readyBody = (pr, issue, summary = "把關於我們的營業時間改成週日公休。",
  preview = `https://line-${issue}.my-site.pages.dev`) =>
  `<!-- line-request:status=ready;pr=${pr};branch=line/${issue};preview=${preview} -->\n${summary}\n\n預覽：${preview}\nPR：#${pr}`;

// ── 篩出某種呼叫 ──
export const pushes = (calls, to) =>
  calls.filter((c) => c.url.endsWith("/message/push") && (!to || c.body.to === to));
export const replies = (calls) => calls.filter((c) => c.url.endsWith("/message/reply"));
export const replyText = (calls, i = 0) => replies(calls)[i]?.body.messages.map((m) => m.text ?? "").join("\n");
export const ghCalls = (calls, method, pathPart) =>
  calls.filter((c) => c.url.includes("api.github.com") && c.method === method && c.url.includes(pathPart));
export const createdIssues = (calls) => calls.filter((c) => c.method === "POST" && c.url.endsWith("/issues"));
export const comments = (calls) => ghCalls(calls, "POST", "/comments");
export const merges = (calls) => ghCalls(calls, "PUT", "/merge");
