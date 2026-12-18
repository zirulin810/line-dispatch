// 規格：docs/規格-上線標題.md
// 按［上線］時，squash 合併的 commit 標題沿用 PR 標題、內文留空；讀不到 PR 或標題空白時退回「LINE 修改 #<issue>」

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN, STAFF, SITE, REPO,
  setup, textEvent, postbackEvent, readyBody,
  pushes, replyText, ghCalls, merges,
} from "./helpers.js";

const T0 = Date.parse("2026-09-28T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const decide = (a, round, n = 7) => `a=${a}&s=${SITE.id}&n=${n}&r=${round}`;
const PR_URL = `https://api.github.com/repos/${REPO}/pulls/12`;

// 已審核的 STAFF 開一件（issue #7、PR #12），跑到「已通知、等上線」；回傳這一輪的 id
async function readyRequest(t) {
  await t.approve(STAFF);
  await t.line([textEvent(STAFF, "營業時間改成週日公休")]);
  await t.report(7, readyBody(12, 7), iso(T0 + 60_000));
  return (await t.env.STATE.get(`req:${SITE.id}:7`, "json")).round.id;
}

// 按［上線］，回傳這次動作送出的所有呼叫
async function pressApprove(t) {
  const round = await readyRequest(t);
  t.clearCalls();
  await t.line([postbackEvent(STAFF, decide("approve", round))]);
  return t.calls;
}

const prReads = (calls) => calls.filter((c) => c.method === "GET" && c.url === PR_URL);

// 合併後的流程照舊：刪分支、狀態變 merged、提出者收到已上線、管理者收到通知
async function assertMergedFlow(t) {
  assert.equal(ghCalls(t.calls, "DELETE", "/git/refs/heads/line/7").length, 1);
  assert.match(replyText(t.calls), /已上線/);
  assert.doesNotMatch(replyText(t.calls), /上線失敗/);
  const [toAdmin] = pushes(t.calls, ADMIN);
  assert.equal(
    toAdmin.body.messages[0].text,
    `範例網站 阿姨 上線\n上線內容：https://github.com/${REPO}/pull/12/files`,
  );
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).state, "merged");
  assert.equal(await t.env.STATE.get(`open:${STAFF}`), null);
}

test("按［上線］→ 先讀 PR，再用 PR 標題當 commit 標題、內文空字串、squash 合併", async () => {
  const title = "feat: 頁尾拿掉營業時間（LINE 修改 #7）";
  const t = setup({ prTitles: { 12: title } });
  const calls = await pressApprove(t);

  const reads = prReads(calls);
  assert.equal(reads.length, 1, "要向 GitHub 讀一次 PR #12");
  const merge = merges(calls);
  assert.equal(merge.length, 1);
  assert.equal(merge[0].url, `${PR_URL}/merge`);
  assert.ok(calls.indexOf(reads[0]) < calls.indexOf(merge[0]), "讀 PR 要在合併之前");
  assert.equal(merge[0].body.merge_method, "squash");
  assert.equal(merge[0].body.commit_title, title);
  assert.equal(merge[0].body.commit_message, "");
  await assertMergedFlow(t);
});

test("PR 標題原樣沿用，不檢查格式也不改 PR 標題", async () => {
  const title = "隨便寫的標題，不符合規則";
  const t = setup({ prTitles: { 12: title } });
  const calls = await pressApprove(t);
  const [merge] = merges(calls);
  assert.equal(merge.body.commit_title, title);
  assert.equal(merge.body.commit_message, "");
  assert.equal(ghCalls(calls, "PATCH", "/pulls/12").length, 0, "不改 PR");
});

test("讀 PR 回 500 → 退回「LINE 修改 #7」照樣合併，內文空字串，不回覆上線失敗", async () => {
  const t = setup({ failPr: [12] });
  const calls = await pressApprove(t);
  assert.equal(prReads(calls).length, 1);
  const merge = merges(calls);
  assert.equal(merge.length, 1);
  assert.equal(merge[0].body.merge_method, "squash");
  assert.equal(merge[0].body.commit_title, "LINE 修改 #7");
  assert.equal(merge[0].body.commit_message, "");
  await assertMergedFlow(t);
});

test("讀 PR 時請求直接失敗（丟錯）→ 退回「LINE 修改 #7」照樣合併，不回覆上線失敗", async () => {
  const t = setup({ throwPr: [12] });
  const calls = await pressApprove(t);
  const merge = merges(calls);
  assert.equal(merge.length, 1);
  assert.equal(merge[0].body.merge_method, "squash");
  assert.equal(merge[0].body.commit_title, "LINE 修改 #7");
  assert.equal(merge[0].body.commit_message, "");
  await assertMergedFlow(t);
});

test("PR 標題是空字串 → 退回「LINE 修改 #7」照樣合併", async () => {
  const t = setup({ prTitles: { 12: "" } });
  const calls = await pressApprove(t);
  const merge = merges(calls);
  assert.equal(merge.length, 1);
  assert.equal(merge[0].body.commit_title, "LINE 修改 #7");
  assert.equal(merge[0].body.commit_message, "");
  await assertMergedFlow(t);
});

test("讀到 PR 標題但合併失敗 → 跟原本一樣回覆上線失敗、通知管理者、件保持開著", async () => {
  const t = setup({ mergeOk: false, prTitles: { 12: "feat: 頁尾拿掉營業時間（LINE 修改 #7）" } });
  const calls = await pressApprove(t);
  assert.equal(merges(calls)[0].body.commit_title, "feat: 頁尾拿掉營業時間（LINE 修改 #7）");
  assert.match(replyText(calls), /上線失敗/);
  assert.match(pushes(calls, ADMIN)[0].body.messages[0].text, /合併失敗/);
  assert.equal((await t.env.STATE.get(`req:${SITE.id}:7`, "json")).state, "open");
});

test("［取消這件］不讀 PR、不合併", async () => {
  const t = setup();
  await readyRequest(t);
  const data = pushes(t.calls, STAFF)[0].body.messages[1].template.actions[2].data;
  t.clearCalls();
  await t.line([postbackEvent(STAFF, data)]);
  assert.equal(prReads(t.calls).length, 0);
  assert.equal(merges(t.calls).length, 0);
});
