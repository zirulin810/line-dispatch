import { test } from "node:test";
import assert from "node:assert/strict";
import { handleFetch, makeDeps, parseMarker, previewUrlFor } from "../src/index.js";
import { signLine } from "../src/crypto.js";
import {
  ADMIN, STAFF, STRANGER, SITE, REPO,
  makeEnv, setup, textEvent, followEvent, postbackEvent, groupEvent, workflowComment, readyBody, jobCompleted,
  pushes, replies, replyText, ghCalls, createdIssues, comments, merges,
} from "./helpers.js";

const T0 = Date.parse("2026-09-28T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const decide = (a, round, n = 7) => `a=${a}&s=${SITE.id}&n=${n}&r=${round}`;

// 已審核的 STAFF 開一件，並跑到「已通知、等上線」；回傳這一輪的 id
async function readyRequest(t, { requester = STAFF } = {}) {
  if (requester !== ADMIN) await t.approve(requester);
  await t.line([textEvent(requester, "營業時間改成週日公休")]);
  await t.report(7, readyBody(12, 7), iso(T0 + 60_000));
  return (await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.id;
}

// ── 簽章 ──

test("LINE 簽章不符 → 401，什麼都不做", async () => {
  const t = setup();
  const res = await t.line([textEvent(STAFF, "hi")], { signature: "bogus" });
  assert.equal(res.status, 401);
  assert.equal(t.calls.length, 0);
});

test("LINE 沒帶簽章 → 401", async () => {
  const t = setup();
  const res = await t.line([textEvent(STAFF, "hi")], { signature: "" });
  assert.equal(res.status, 401);
  assert.equal(t.calls.length, 0);
});

test("GitHub 簽章不符 → 401，什麼都不做", async () => {
  const t = setup();
  const res = await t.github("check_run", jobCompleted(), { signature: "sha256=00" });
  assert.equal(res.status, 401);
  assert.equal(t.calls.length, 0);
});

test("LINE 的 Verify（空事件）回 200", async () => {
  const t = setup();
  assert.equal((await t.line([])).status, 200);
});

test("LINE 重送的事件略過，不會重複開件", async () => {
  const t = setup();
  await t.approve(STAFF);
  const ev = textEvent(STAFF, "營業時間改成週日公休");
  ev.deliveryContext.isRedelivery = true;
  await t.line([ev]);
  assert.equal(createdIssues(t.calls).length, 0);
});

// ── 好友審核 ──

test("陌生人加好友 → 通知管理者（名字＋網站／忽略按鈕），對方收到「已通知管理員」", async () => {
  const t = setup();
  await t.line([followEvent(STRANGER)]);
  const [toAdmin] = pushes(t.calls, ADMIN);
  const [text, buttons] = toAdmin.body.messages;
  assert.match(text.text, /新好友：路人/);
  assert.deepEqual(buttons.template.actions.map((a) => a.label), ["範例網站", "忽略"]);
  assert.match(replyText(t.calls), /已經通知管理員/);
  assert.equal((await t.env.STATE.get(`member:${STRANGER}`, "json")).status, "pending");
  assert.equal(createdIssues(t.calls).length, 0);
});

test("已經是好友、沒審核過的人第一次傳訊息 → 通知管理者，不開件；再傳也只通知一次", async () => {
  const t = setup();
  await t.line([textEvent(STRANGER, "幫我改首頁")]);
  await t.line([textEvent(STRANGER, "哈囉？")]);
  assert.equal(pushes(t.calls, ADMIN).length, 1);
  assert.equal(createdIssues(t.calls).length, 0);
  assert.match(replyText(t.calls, 1), /已經通知管理員/);
});

test("管理者按［範例網站］→ 對方收到使用說明，之後私訊直接開件", async () => {
  const t = setup();
  await t.line([followEvent(STRANGER)]);
  t.clearCalls();
  await t.line([postbackEvent(ADMIN, `a=grant&u=${STRANGER}&s=${SITE.id}`)]);
  assert.match(replyText(t.calls), /已開放 路人 修改範例網站/);
  assert.match(pushes(t.calls, STRANGER)[0].body.messages[0].text, /可以用 LINE 修改範例網站/);
  t.clearCalls();
  await t.line([textEvent(STRANGER, "營業時間改成週日公休")]);
  assert.equal(createdIssues(t.calls).length, 1);
  assert.equal(createdIssues(t.calls)[0].url, `https://api.github.com/repos/${REPO}/issues`);
});

test("管理者按［忽略］→ 之後的訊息不理、不再通知", async () => {
  const t = setup();
  await t.line([followEvent(STRANGER)]);
  await t.line([postbackEvent(ADMIN, `a=ignore&u=${STRANGER}`)]);
  t.clearCalls();
  await t.line([textEvent(STRANGER, "幫我改首頁")]);
  await t.line([followEvent(STRANGER)]);
  assert.equal(t.calls.length, 0);
});

test("按了［忽略］後再按［範例網站］→ 改成開放，對方收到使用說明", async () => {
  const t = setup();
  await t.line([followEvent(STRANGER)]);
  await t.line([postbackEvent(ADMIN, `a=ignore&u=${STRANGER}`)]);
  t.clearCalls();
  await t.line([postbackEvent(ADMIN, `a=grant&u=${STRANGER}&s=${SITE.id}`)]);
  assert.match(replyText(t.calls), /已開放 路人 修改範例網站/);
  assert.equal(pushes(t.calls, STRANGER).length, 1);
  t.clearCalls();
  await t.line([textEvent(STRANGER, "營業時間改成週日公休")]);
  assert.equal(createdIssues(t.calls).length, 1);
});

test("已開放的人再按［忽略］→ 收回權限；重複按同一個 → 告知目前狀態", async () => {
  const t = setup();
  await t.line([followEvent(STRANGER)]);
  await t.line([postbackEvent(ADMIN, `a=grant&u=${STRANGER}&s=${SITE.id}`)]);
  t.clearCalls();
  await t.line([postbackEvent(ADMIN, `a=grant&u=${STRANGER}&s=${SITE.id}`)]);
  assert.match(replyText(t.calls), /已經可以修改範例網站/);
  assert.equal(pushes(t.calls).length, 0); // 不重複傳使用說明
  t.clearCalls();
  await t.line([postbackEvent(ADMIN, `a=ignore&u=${STRANGER}`)]);
  assert.match(replyText(t.calls), /已收回 路人 的權限/);
  t.clearCalls();
  await t.line([postbackEvent(ADMIN, `a=ignore&u=${STRANGER}`)]);
  assert.match(replyText(t.calls), /目前已經是忽略狀態/);
  t.clearCalls();
  await t.line([textEvent(STRANGER, "幫我改首頁")]);
  assert.equal(t.calls.length, 0);
});

test("不是管理者按審核按鈕 → 拒絕", async () => {
  const t = setup();
  await t.line([followEvent(STRANGER)]);
  t.clearCalls();
  await t.line([postbackEvent(STRANGER, `a=grant&u=${STRANGER}&s=${SITE.id}`)]);
  assert.match(replyText(t.calls), /只有管理員/);
  assert.equal((await t.env.STATE.get(`member:${STRANGER}`, "json")).status, "pending");
});

test("管理者自己傳訊息不用審核，直接開件", async () => {
  const t = setup();
  await t.line([textEvent(ADMIN, "營業時間改成週日公休")]);
  assert.equal(createdIssues(t.calls).length, 1);
  assert.equal(pushes(t.calls, ADMIN).length, 0);
});

// ── 只用私訊 ──

test("被拉進群組 → 自動退出，不處理群組訊息", async () => {
  const t = setup();
  await t.line([groupEvent("join"), groupEvent("message")]);
  assert.equal(t.calls.filter((c) => c.url.endsWith("/group/C_group/leave")).length, 2);
  assert.equal(createdIssues(t.calls).length, 0);
  assert.equal(pushes(t.calls).length, 0);
});

// ── 開件與追加 ──

test("開件：帶標籤的 issue、回「收到」", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  const [created] = createdIssues(t.calls);
  assert.deepEqual(created.body.labels, ["line-request"]);
  assert.match(created.body.body, /來自 LINE：阿姨/);
  assert.match(replyText(t.calls), /收到，處理中（#7）/);
  assert.deepEqual(await t.env.STATE.get(`open:${STAFF}`, "json"), { site: SITE.id, issue: 7 });
});

test("還有未結案的件時再傳 → 留言到同一個 issue，不開新件", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  t.clearCalls();
  await t.line([textEvent(STAFF, "字再大一點")]);
  assert.equal(createdIssues(t.calls).length, 0);
  assert.match(comments(t.calls)[0].url, /\/issues\/7\/comments$/);
  assert.match(replyText(t.calls), /收到，處理中（#7）/);
});

test("舊件已在 GitHub 上關掉或刪掉 → 新訊息開新件", async () => {
  for (const opt of ["closedIssues", "deletedIssues"]) {
    const list = [];
    const t = setup({ [opt]: list });
    await t.approve(STAFF);
    await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
    list.push(7);
    t.clearCalls();
    await t.line([textEvent(STAFF, "電話改成 06-1234567")]);
    assert.equal(comments(t.calls).length, 0, opt);
    assert.equal(createdIssues(t.calls).length, 1, opt);
    assert.match(replyText(t.calls), /#8/, opt);
  }
});

test("非文字訊息 → 回覆只看得懂文字", async () => {
  const t = setup();
  await t.approve(STAFF);
  const ev = textEvent(STAFF, "");
  ev.message = { type: "image", id: "1" };
  await t.line([ev]);
  assert.equal(createdIssues(t.calls).length, 0);
  assert.match(replyText(t.calls), /文字/);
});

// ── 改好通知 ──

test("workflow 回報改好 → 只推給提出者（含按鈕），管理者不會收到", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  t.clearCalls();
  await t.report(7, readyBody(12, 7), iso(T0 + 60_000));
  const [toStaff] = pushes(t.calls, STAFF);
  const [text, buttons] = toStaff.body.messages;
  assert.match(text.text, /範例網站 #7 改好了/);
  assert.match(text.text, /週日公休/);
  assert.match(text.text, /https:\/\/line-7\.my-site\.pages\.dev/);
  assert.doesNotMatch(text.text, /line-request:status|PR：/);
  assert.deepEqual(buttons.template.actions.map((a) => a.label), ["看預覽", "上線", "取消這件"]);
  assert.equal(pushes(t.calls, ADMIN).length, 0);
});

test("check_run 重送（同一個 job 跑完送兩次）→ 只通知一次", async () => {
  const t = setup();
  await readyRequest(t);
  t.clearCalls();
  await t.jobDone();
  assert.equal(pushes(t.calls).length, 0);
});

test("別的 repo 的 check_run → 不理，也不去讀留言", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  t.postComment(7, readyBody(12, 7), iso(T0 + 60_000));
  t.clearCalls();
  await t.jobDone({ repo: "someone/else" });
  assert.equal(ghCalls(t.calls, "GET", "/comments").length, 0);
  assert.equal(pushes(t.calls).length, 0);
});

test("不是 github-actions[bot] 留的回報 → 不理，只認 bot 的", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "那個字改大一點")]);
  t.clearCalls();
  t.postComment(7, readyBody(12, 7), iso(T0 + 60_000), "someone");
  await t.jobDone();
  assert.equal(pushes(t.calls).length, 0);
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.status, "working");

  t.postComment(7, "<!-- line-request:status=question -->\n請問是哪一頁？", iso(T0 + 2 * 60_000));
  t.postComment(7, readyBody(13, 7), iso(T0 + 3 * 60_000), "someone"); // 比 bot 的新，但不算
  await t.jobDone();
  assert.match(pushes(t.calls, STAFF)[0].body.messages[0].text, /哪一頁/);
});

test("這一輪有多則 bot 回報 → 以最新一則為準", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  t.clearCalls();
  t.postComment(7, "<!-- line-request:status=question -->\n請問是哪一頁？", iso(T0 + 60_000));
  t.postComment(7, "沒有標記的一般留言", iso(T0 + 90_000));
  t.postComment(7, readyBody(12, 7), iso(T0 + 2 * 60_000));
  await t.jobDone();
  const msgs = pushes(t.calls, STAFF);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].body.messages[0].text, /範例網站 #7 改好了/);
});

test("上一輪的舊回報不算這一輪", async () => {
  const t = setup();
  await readyRequest(t); // 第一輪的回報（T0+1 分）留在 issue 上
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "字再大一點")]);
  t.clearCalls();
  await t.jobDone();
  assert.equal(pushes(t.calls).length, 0);
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.status, "working");
  // 這一輪開始前 30 秒內的回報仍算這一輪（時鐘誤差）；更早的不算
  t.postComment(7, readyBody(12, 7, "太早了"), iso(T0 + 10 * 60_000 - 31_000));
  await t.jobDone();
  assert.equal(pushes(t.calls).length, 0);
  await t.report(7, readyBody(12, 7, "字放大了"), iso(T0 + 10 * 60_000 - 20_000));
  assert.match(pushes(t.calls, STAFF)[0].body.messages[0].text, /字放大了/);
});

test("workflow 反問 → 推給提出者", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "那個字改大一點")]);
  t.clearCalls();
  await t.report(7, "<!-- line-request:status=question -->\n請問是哪一頁？", iso(T0 + 60_000));
  assert.match(pushes(t.calls, STAFF)[0].body.messages[0].text, /哪一頁/);
  assert.equal(pushes(t.calls, ADMIN).length, 0);
});

test("workflow 失敗 → 通知提出者與管理者", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  t.clearCalls();
  const body = "<!-- line-request:status=error -->\n沒有完成\n\n執行紀錄：https://github.com/x/actions/runs/1";
  await t.report(7, body, iso(T0 + 60_000), { conclusion: "failure" }); // job 失敗也照樣去讀回報
  assert.equal(pushes(t.calls, STAFF).length, 1);
  assert.match(pushes(t.calls, ADMIN)[0].body.messages[0].text, /範例網站 #7 執行失敗[\s\S]*actions\/runs\/1/);
});

// ── 觸發條件：只認 edit job 跑完的 check_run ──

test("job 被略過（skipped）、沒有新回報 → 有去讀留言，但什麼都不通知", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  t.clearCalls();
  await t.jobDone({ conclusion: "skipped" });
  assert.equal(ghCalls(t.calls, "GET", "/issues/7/comments").length, 1);
  assert.equal(pushes(t.calls).length, 0);
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.status, "working");
});

test("不是 edit job 跑完的 check_run → 不理，也不去讀留言", async () => {
  const cases = [
    ["別的 app（Cloudflare Pages）", { slug: "cloudflare-workers-and-pages" }],
    ["別的 job 名稱", { name: "build" }],
    ["created（剛開始跑）", { action: "created" }],
    ["rerequested", { action: "rerequested" }],
  ];
  for (const [label, opts] of cases) {
    const t = setup();
    await t.approve(STAFF);
    await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
    t.postComment(7, readyBody(12, 7), iso(T0 + 60_000));
    t.clearCalls();
    await t.jobDone(opts);
    assert.equal(ghCalls(t.calls, "GET", "/comments").length, 0, label);
    assert.equal(pushes(t.calls).length, 0, label);
    assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.notified, false, label);
  }
});

test("issue_comment webhook 不再處理：就算是有效的 bot 回報也不通知", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  t.clearCalls();
  const res = await t.github("issue_comment", workflowComment(7, readyBody(12, 7), iso(T0 + 60_000)));
  assert.equal(res.status, 200);
  assert.equal(ghCalls(t.calls, "GET", "/comments").length, 0);
  assert.equal(pushes(t.calls).length, 0);
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.status, "working");
});

test("同時有兩件在等，這次只有一件有回報 → 只通知那一件；另一件之後有回報再通知", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.approve(STRANGER, "路人");
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]); // #7
  await t.line([textEvent(STRANGER, "電話改成 06-1234567")]); // #8
  t.clearCalls();

  await t.report(8, readyBody(13, 8, "電話改好了"), iso(T0 + 60_000));
  assert.equal(pushes(t.calls, STAFF).length, 0);
  assert.match(pushes(t.calls, STRANGER)[0].body.messages[0].text, /範例網站 #8 改好了[\s\S]*電話改好了/);
  const r7 = await t.env.STATE.get(`req:${SITE.id}:7`, "json");
  assert.equal(r7.round.status, "working");
  assert.equal(r7.round.notified, false);

  t.clearCalls();
  await t.report(7, readyBody(12, 7), iso(T0 + 2 * 60_000));
  assert.match(pushes(t.calls, STAFF)[0].body.messages[0].text, /範例網站 #7 改好了/);
  assert.equal(pushes(t.calls, STRANGER).length, 0); // #8 已通知過，不重複
});

test("讀某一件的留言時 GitHub 出錯 → 不影響其他件的通知", async () => {
  for (const opt of ["failComments", "throwComments"]) {
    const t = setup({ [opt]: [7] });
    await t.approve(STAFF);
    await t.approve(STRANGER, "路人");
    await t.line([textEvent(STAFF, "營業時間改成週日公休")]); // #7（讀留言會出錯）
    await t.line([textEvent(STRANGER, "電話改成 06-1234567")]); // #8
    t.postComment(7, readyBody(12, 7), iso(T0 + 60_000));
    t.postComment(8, readyBody(13, 8), iso(T0 + 60_000));
    t.clearCalls();
    const res = await t.jobDone();
    assert.equal(res.status, 200, opt);
    assert.equal(pushes(t.calls, STAFF).length, 0, opt);
    assert.equal(pushes(t.calls, STRANGER).length, 1, opt);
  }
});

test("已結案的件、別的網站的件不會被掃到", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  // 別的網站還在等回報的件（同一個 issue 編號也不能混）
  await t.env.STATE.put("req:othersite:7", JSON.stringify({
    site: "othersite", issue: 7, userId: STRANGER, name: "路人", state: "open", pr: null, branch: "line/7",
    round: { id: "x", startedAt: T0, status: "working", readyAt: null, summary: null, previewUrl: null, notified: false },
  }));
  await t.github("issues", { action: "closed", issue: { number: 7 } });
  t.postComment(7, readyBody(12, 7), iso(T0 + 60_000));
  t.clearCalls();
  await t.jobDone();
  assert.equal(ghCalls(t.calls, "GET", "/comments").length, 0);
  assert.equal(pushes(t.calls).length, 0);
});

// ── 上線權限 ──

test("提出者按［上線］→ 合併、刪分支；提出者收到已上線，管理者收到「網站 用戶 上線＋變更連結」", async () => {
  const t = setup();
  const round = await readyRequest(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, decide("approve", round))]);
  const [merge] = merges(t.calls);
  assert.equal(merge.url, `https://api.github.com/repos/${REPO}/pulls/12/merge`);
  assert.equal(ghCalls(t.calls, "DELETE", "/git/refs/heads/line/7").length, 1);
  assert.match(replyText(t.calls), /已上線/);
  const [toAdmin] = pushes(t.calls, ADMIN);
  assert.equal(
    toAdmin.body.messages[0].text,
    `範例網站 阿姨 上線\n上線內容：https://github.com/${REPO}/pull/12/files`,
  );
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).state, "merged");
  assert.equal(await t.env.STATE.get(`open:${STAFF}`), null);

  t.clearCalls();
  await t.line([postbackEvent(STAFF, decide("approve", round))]); // 重按
  assert.equal(merges(t.calls).length, 0);
  assert.match(replyText(t.calls), /已經處理過/);
});

test("不是提出者按［上線］（包括管理者）→ 拒絕，不合併", async () => {
  for (const who of [ADMIN, STRANGER]) {
    const t = setup();
    const round = await readyRequest(t);
    t.clearCalls();
    await t.line([postbackEvent(who, decide("approve", round))]);
    assert.equal(merges(t.calls).length, 0, who);
    assert.match(replyText(t.calls), /只有提出這件修改的人/, who);
  }
});

test("Claude 正在改的時候按舊的［上線］→ 回「正在修改中」，不合併", async () => {
  const t = setup();
  const oldRound = await readyRequest(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "字再大一點")]);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, decide("approve", oldRound))]);
  assert.equal(merges(t.calls).length, 0);
  assert.match(replyText(t.calls), /正在修改中/);
});

test("合併失敗 → 告知提出者並通知管理者，件保持開著", async () => {
  const t = setup({ mergeOk: false });
  const round = await readyRequest(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, decide("approve", round))]);
  assert.match(replyText(t.calls), /上線失敗/);
  assert.match(pushes(t.calls, ADMIN)[0].body.messages[0].text, /合併失敗/);
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).state, "open");
});

test("改好通知上的［取消這件］→ 關 PR 與 issue、刪分支，不通知管理者", async () => {
  const t = setup();
  await readyRequest(t);
  const data = pushes(t.calls, STAFF)[0].body.messages[1].template.actions[2].data;
  t.clearCalls();
  await t.line([postbackEvent(STAFF, data)]);
  assert.equal(merges(t.calls).length, 0);
  assert.equal(ghCalls(t.calls, "PATCH", "/pulls/12")[0].body.state, "closed");
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7")[0].body.state, "closed");
  assert.match(replyText(t.calls), /#7 已取消/);
  assert.equal(pushes(t.calls).length, 0);
});

test("改版前發出的［退回］→ 當成取消", async () => {
  const t = setup();
  const round = await readyRequest(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, decide("reject", round))]);
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7")[0].body.state, "closed");
  assert.match(replyText(t.calls), /#7 已取消/);
});

test("管理者自己提的件：上線內容附在回覆裡，不另外推播", async () => {
  const t = setup();
  const round = await readyRequest(t, { requester: ADMIN });
  t.clearCalls();
  await t.line([postbackEvent(ADMIN, decide("approve", round))]);
  assert.equal(merges(t.calls).length, 1);
  assert.match(replyText(t.calls), /已上線[\s\S]*範例網站 哈咪瓜 上線\n上線內容：/);
  assert.equal(pushes(t.calls).length, 0);
});

// ── 用對話取消 ──

const cancelBody = "<!-- line-request:status=cancel -->\n對方表示不用改了，等對方確認取消。";

// STAFF 開件、改好一次，然後說「算了」→ workflow 回報取消；回傳取消這一輪的 id
async function cancelRequested(t) {
  await readyRequest(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "算了，不用改了")]);
  await t.report(7, cancelBody, iso(T0 + 11 * 60_000));
  return (await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.id;
}

test("提出者說不做了（已有預覽）→ 只傳「要取消嗎」文字，不附按鈕，還沒結案", async () => {
  const t = setup();
  await readyRequest(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "算了，不用改了")]);
  t.clearCalls();
  await t.report(7, cancelBody, iso(T0 + 11 * 60_000));
  const msgs = pushes(t.calls, STAFF)[0].body.messages;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].type, "text"); // 不附按鈕
  assert.equal(msgs[0].text, "要取消範例網站 #7 嗎？要繼續的話直接回覆我就好。");
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).state, "open");
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7").length, 0);
  assert.equal(pushes(t.calls, ADMIN).length, 0);
});

test("提出者說不做了（還沒有任何修改）→ 「要取消嗎」＋［取消這件］", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "算了")]);
  t.clearCalls();
  await t.report(7, cancelBody, iso(T0 + 60_000));
  const msgs = pushes(t.calls, STAFF)[0].body.messages;
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].template.text, /要取消範例網站 #7 嗎？/);
  assert.deepEqual(msgs[0].template.actions.map((a) => a.label), ["取消這件"]);
});

test("按［取消這件］→ 關 PR、issue、刪分支，回「已取消」；之後的新訊息開新件", async () => {
  const t = setup();
  const round = await cancelRequested(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, `a=cancel&s=${SITE.id}&n=7&r=${round}`)]);
  assert.equal(ghCalls(t.calls, "PATCH", "/pulls/12")[0].body.state, "closed");
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7")[0].body.state, "closed");
  assert.equal(ghCalls(t.calls, "DELETE", "/git/refs/heads/line/7").length, 1);
  assert.match(replyText(t.calls), /#7 已取消/);
  assert.equal(merges(t.calls).length, 0);
  t.clearCalls();
  await t.line([textEvent(STAFF, "電話改成 06-1234567")]);
  assert.equal(createdIssues(t.calls).length, 1);
  assert.equal(comments(t.calls).length, 0);
});

test("說不做了之後又直接回覆 → 接著改同一件，那顆［取消這件］失效", async () => {
  const t = setup();
  const round = await cancelRequested(t);
  t.setNow(T0 + 12 * 60_000);
  t.clearCalls();
  await t.line([textEvent(STAFF, "還是改好了，字改成紅色")]);
  assert.match(comments(t.calls)[0].url, /\/issues\/7\/comments$/);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, `a=cancel&s=${SITE.id}&n=7&r=${round}`)]);
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7").length, 0);
  assert.match(replyText(t.calls), /比較舊/);
});

test("取消按鈕只有提出者按得動", async () => {
  const t = setup();
  await readyRequest(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "算了")]);
  await t.report(7, cancelBody, iso(T0 + 11 * 60_000));
  const round = (await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.id;
  t.clearCalls();
  for (const who of [ADMIN, STRANGER]) {
    await t.line([postbackEvent(who, `a=cancel&s=${SITE.id}&n=7&r=${round}`)]);
  }
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7").length, 0);
  assert.match(replyText(t.calls, 0), /只有提出這件修改的人/);
});

test("反問之後說算了 → 一樣能確認取消並結案", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "那個字改大一點")]);
  await t.report(7, "<!-- line-request:status=question -->\n哪一頁？", iso(T0 + 60_000));
  t.setNow(T0 + 5 * 60_000);
  await t.line([textEvent(STAFF, "算了不用了")]);
  await t.report(7, cancelBody, iso(T0 + 6 * 60_000));
  const round = (await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.id;
  t.clearCalls();
  await t.line([postbackEvent(STAFF, `a=cancel&s=${SITE.id}&n=7&r=${round}`)]);
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7")[0].body.state, "closed");
  assert.equal(ghCalls(t.calls, "PATCH", "/pulls/").length, 0); // 還沒有 PR
  assert.equal(await t.env.STATE.get(`open:${STAFF}`), null);
});

test("還沒有任何修改時，反問、沒有要改的、失敗的通知只附［取消這件］，按下直接結案", async () => {
  const cases = [
    ["question", "<!-- line-request:status=question -->\n這需要處理圖片，目前沒辦法。"],
    ["nochange", "<!-- line-request:status=nochange -->\n看起來已經是這樣了。"],
    ["error", "<!-- line-request:status=error -->\n沒有完成"],
  ];
  for (const [status, body] of cases) {
    const t = setup();
    await t.approve(STAFF);
    await t.line([textEvent(STAFF, "把網頁 icon 放大")]);
    t.clearCalls();
    await t.report(7, body, iso(T0 + 60_000));
    const msgs = pushes(t.calls, STAFF)[0].body.messages;
    assert.deepEqual(msgs.at(-1).template.actions.map((a) => a.label), ["取消這件"], status);
    const btn = msgs.at(-1).template.actions[0];
    t.clearCalls();
    await t.line([postbackEvent(STAFF, btn.data)]);
    assert.equal(ghCalls(t.calls, "PATCH", "/issues/7")[0].body.state, "closed", status);
    assert.match(replyText(t.calls), /#7 已取消/, status);
    assert.equal(await t.env.STATE.get(`open:${STAFF}`), null, status);
  }
});

// ── 舊的［上線］按鈕：直到出現更新的預覽前都有效 ──

const oldApproveData = (t) => pushes(t.calls, STAFF)[0].body.messages[1].template.actions[1].data;

test("預覽出來後又傳訊息、Claude 回「沒有要改的」→ 不附按鈕，舊的［上線］照樣能按", async () => {
  const t = setup();
  await readyRequest(t);
  const data = oldApproveData(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "顏色沒問題，直接上線")]);
  t.clearCalls();
  await t.report(7, "<!-- line-request:status=nochange -->\n可以直接上線。", iso(T0 + 11 * 60_000));
  const msgs = pushes(t.calls, STAFF)[0].body.messages;
  assert.deepEqual(msgs.map((m) => m.type), ["text"]);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, data)]);
  assert.equal(merges(t.calls)[0].url, `https://api.github.com/repos/${REPO}/pulls/12/merge`);
  assert.match(replyText(t.calls), /已上線/);
});

test("Claude 反問或對方說不做了之後，舊的［上線］也照樣能按", async () => {
  for (const body of ["<!-- line-request:status=question -->\n哪一段？", cancelBody]) {
    const t = setup();
    await readyRequest(t);
    const data = oldApproveData(t);
    t.setNow(T0 + 10 * 60_000);
    await t.line([textEvent(STAFF, "字體顏色有點跑掉？")]);
    await t.report(7, body, iso(T0 + 11 * 60_000));
    t.clearCalls();
    await t.line([postbackEvent(STAFF, data)]);
    assert.equal(merges(t.calls).length, 1, body);
  }
});

test("出現更新的預覽後 → 舊的［上線］失效，新的才能按", async () => {
  const t = setup();
  await readyRequest(t);
  const oldData = oldApproveData(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "字再大一點")]);
  t.clearCalls();
  await t.report(7, readyBody(12, 7, "字放大了"), iso(T0 + 11 * 60_000));
  const newData = oldApproveData(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, oldData)]);
  assert.equal(merges(t.calls).length, 0);
  assert.match(replyText(t.calls), /比較舊/);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, newData)]);
  assert.equal(merges(t.calls).length, 1);
});

test("之後那輪執行失敗 → 不附按鈕，舊的［上線］照樣能按（預覽網址顯示的就是分支最新內容）", async () => {
  const t = setup();
  await readyRequest(t);
  const data = oldApproveData(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "字再大一點")]);
  t.clearCalls();
  await t.report(7, "<!-- line-request:status=error -->\n沒有完成", iso(T0 + 11 * 60_000));
  assert.ok(pushes(t.calls, STAFF)[0].body.messages.every((m) => m.type === "text"));
  t.clearCalls();
  await t.line([postbackEvent(STAFF, data)]);
  assert.equal(merges(t.calls).length, 1);
});

test("已有預覽、Claude 又在改的時候按［上線］或［取消這件］→ 回「正在修改中」", async () => {
  const t = setup();
  await readyRequest(t);
  const acts = pushes(t.calls, STAFF)[0].body.messages[1].template.actions;
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "字再大一點")]);
  for (const a of acts.slice(1)) {
    t.clearCalls();
    await t.line([postbackEvent(STAFF, a.data)]);
    assert.equal(merges(t.calls).length, 0, a.label);
    assert.equal(ghCalls(t.calls, "PATCH", "/issues/7").length, 0, a.label);
    assert.match(replyText(t.calls), /正在修改中/, a.label);
  }
});

test("舊的［取消這件］不會因為這個規則復活：只對發出它的那一輪有效", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "那個字改大一點")]);
  await t.report(7, "<!-- line-request:status=question -->\n哪一頁？", iso(T0 + 60_000));
  const data = pushes(t.calls, STAFF)[0].body.messages[1].template.actions[0].data;
  t.setNow(T0 + 5 * 60_000);
  await t.line([textEvent(STAFF, "首頁")]);
  await t.report(7, "<!-- line-request:status=question -->\n哪一段？", iso(T0 + 6 * 60_000));
  t.clearCalls();
  await t.line([postbackEvent(STAFF, data)]);
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7").length, 0);
});

test("反問後對方接著回覆 → 那顆［取消這件］就失效", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "那個字改大一點")]);
  await t.report(7, "<!-- line-request:status=question -->\n哪一頁？", iso(T0 + 60_000));
  const btn = pushes(t.calls, STAFF)[0].body.messages.at(-1).template.actions[0];
  t.setNow(T0 + 5 * 60_000);
  await t.line([textEvent(STAFF, "首頁")]);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, btn.data)]);
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7").length, 0);
  assert.match(replyText(t.calls), /比較舊/);
});

test("［取消這件］只有提出者按得動", async () => {
  const t = setup();
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "把網頁 icon 放大")]);
  await t.report(7, "<!-- line-request:status=question -->\n沒辦法", iso(T0 + 60_000));
  const btn = pushes(t.calls, STAFF)[0].body.messages.at(-1).template.actions[0];
  t.clearCalls();
  await t.line([postbackEvent(ADMIN, btn.data)]);
  assert.equal(ghCalls(t.calls, "PATCH", "/issues/7").length, 0);
});

// ── KV 同步延遲 ──

// 模擬「GitHub 那邊剛寫進去、LINE 這邊還讀到舊資料」：把這件的狀態蓋回收到回報之前的樣子
async function makeStale(t, issue = 7) {
  const key = `req:${SITE.id}:${issue}`;
  const req = await t.env.STATE.get(key, "json");
  req.pr = null;
  req.round = { ...req.round, status: "working", notified: false, summary: null, previewUrl: null };
  await t.env.STATE.put(key, JSON.stringify(req));
}

test("剛收到「改好了」就按［上線］（讀到還沒同步的舊狀態）→ 照樣合併，PR 編號取自按鈕", async () => {
  const t = setup();
  await readyRequest(t);
  const btn = pushes(t.calls, STAFF)[0].body.messages[1].template.actions[1];
  assert.match(btn.data, /pr=12/);
  await makeStale(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, btn.data)]);
  assert.equal(merges(t.calls)[0].url, `https://api.github.com/repos/${REPO}/pulls/12/merge`);
  assert.match(pushes(t.calls, ADMIN)[0].body.messages[0].text, /pull\/12\/files/);
});

test("剛收到「要取消嗎」就按改好通知上的［取消這件］（讀到還在改的舊狀態）→ 查 GitHub 回報後照樣取消", async () => {
  const t = setup();
  await readyRequest(t);
  const btn = pushes(t.calls, STAFF)[0].body.messages[1].template.actions[2];
  assert.equal(btn.label, "取消這件");
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "算了")]);
  await t.report(7, cancelBody, iso(T0 + 11 * 60_000));
  await makeStale(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, btn.data)]);
  assert.equal(ghCalls(t.calls, "PATCH", "/pulls/12")[0].body.state, "closed");
  assert.match(replyText(t.calls), /#7 已取消/);
});

test("剛收到反問就按舊的［上線］（讀到還在改的舊狀態）→ 查 GitHub 回報後照樣合併", async () => {
  const t = setup();
  await readyRequest(t);
  const data = oldApproveData(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "哪裡可以再調？")]);
  const q = "<!-- line-request:status=question -->\n要調哪一段？";
  await t.report(7, q, iso(T0 + 11 * 60_000));
  await makeStale(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, data)]);
  assert.equal(merges(t.calls)[0].url, `https://api.github.com/repos/${REPO}/pulls/12/merge`);
});

test("讀到還在改、GitHub 上已經有更新的預覽（KV 還沒同步）→ 舊的［上線］失效", async () => {
  const t = setup();
  await readyRequest(t);
  const data = oldApproveData(t);
  t.setNow(T0 + 10 * 60_000);
  await t.line([textEvent(STAFF, "字再大一點")]);
  t.postComment(7, readyBody(12, 7, "字放大了"), iso(T0 + 11 * 60_000)); // 只留言，check_run 還沒到
  t.clearCalls();
  await t.line([postbackEvent(STAFF, data)]);
  assert.equal(merges(t.calls).length, 0);
  assert.match(replyText(t.calls), /比較舊/);
});

test("parseMarker 看得懂取消回報", () => {
  assert.equal(parseMarker(cancelBody).status, "cancel");
});

// ── 舊資料相容（改版前開的件）──

test("改版前的件（舊的 KV 鍵、沒有網站欄位）能繼續追加、收通知、上線", async () => {
  const t = setup();
  await t.approve(STAFF);
  // 模擬改版前留下的資料
  await t.env.STATE.put("user:" + STAFF, "10");
  await t.env.STATE.put("req:10", JSON.stringify({
    issue: 10, userId: STAFF, name: "阿姨", state: "open", pr: null, branch: "line/10",
    round: { id: "1", startedAt: T0, status: "working", readyAt: null, summary: null, previewUrl: null, notified: false },
  }));
  t.setNow(T0 + 60_000);
  await t.line([textEvent(STAFF, "字再大一點")]);
  assert.match(comments(t.calls)[0].url, /\/issues\/10\/comments$/);
  assert.equal(await t.env.STATE.get("req:10"), null); // 已搬到新鍵
  const moved = await t.env.STATE.get(`req:${SITE.id}:10`, "json");
  assert.equal(moved.site, SITE.id);

  await t.report(10, readyBody(11, 10), iso(T0 + 2 * 60_000));
  const round = (await t.env.STATE.get(`req:${SITE.id}:10`, "json")).round.id;
  t.clearCalls();
  await t.line([postbackEvent(STAFF, decide("approve", round, 10))]);
  assert.equal(merges(t.calls).length, 1);
  assert.equal(await t.env.STATE.get("user:" + STAFF), null);
});

test("改版前發出的［上線］按鈕（沒有帶網站）也能用", async () => {
  const t = setup();
  const round = await readyRequest(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, `a=approve&n=7&r=${round}`)]);
  assert.equal(merges(t.calls).length, 1);
});

// ── 在 GitHub 上直接處理 ──

test("直接在 GitHub 合併 PR → 同步狀態並通知提出者", async () => {
  const t = setup();
  await readyRequest(t);
  t.clearCalls();
  await t.github("pull_request", { action: "closed", pull_request: { merged: true, head: { ref: "line/7" } } });
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).state, "merged");
  assert.equal(pushes(t.calls, STAFF).length, 1);
  assert.equal(await t.env.STATE.get(`open:${STAFF}`), null);
});

// ── 小工具 ──

test("parseMarker 解析狀態、PR、分支、預覽，並去掉標記與 PR／預覽行", () => {
  const m = parseMarker(readyBody(12, 7, "改好了"));
  assert.equal(m.status, "ready");
  assert.equal(m.pr, "12");
  assert.equal(m.branch, "line/7");
  assert.equal(m.preview, "https://line-7.my-site.pages.dev");
  assert.equal(m.text, "改好了");
  assert.equal(parseMarker("一般留言"), null);
});

test("previewUrlFor 依 Cloudflare 規則轉分支名", () => {
  assert.equal(previewUrlFor(SITE, "line/7"), "https://line-7.my-site.pages.dev");
  assert.equal(previewUrlFor(SITE, "Fix/API"), "https://fix-api.my-site.pages.dev");
});

// ── 回應時機 ──

test("LINE webhook 先回 200，GitHub 呼叫在背景做完（不會因 LINE 斷線而被取消）", async () => {
  const env = makeEnv();
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const slowFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("api.github.com")) await gate;
    const data = String(url).endsWith("/issues") ? { number: 7 } : { displayName: "阿姨" };
    return new Response(JSON.stringify(data), { status: 200 });
  };
  const deps = makeDeps(env, slowFetch, () => T0);
  const ctx = { tasks: [], waitUntil(p) { this.tasks.push(p); } };

  const body = JSON.stringify({ events: [textEvent(ADMIN, "營業時間改成週日公休")] });
  const req = new Request("https://w.example/line/webhook", {
    method: "POST", body, headers: { "x-line-signature": await signLine(env.LINE_CHANNEL_SECRET, body) },
  });
  const res = await handleFetch(req, env, deps, ctx);
  assert.equal(res.status, 200);
  assert.equal(ctx.tasks.length, 1);
  assert.ok(!calls.some((u) => u.endsWith("/message/reply")));

  release();
  await Promise.all(ctx.tasks);
  assert.ok(calls.some((u) => u.endsWith("/message/reply")));
});
