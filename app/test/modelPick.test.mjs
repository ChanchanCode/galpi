// 모델 자동 선택 결정적 검증 — 이름을 박아 둔 기본 모델이 제공자에서 사라져도 앱이 스스로 고르는지.
// 실측 배경: agy 1.5.13 은 gemini-3.7-flash-low 를 "not recognized" 로 거부하고, Gemini API 는 새 키에
// gemini-2.5-flash-lite 를 404 로 막았다. Gemini 3.x 는 thinkingBudget 0 을 400 으로 거부했다.
// 실행: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const dist = (n) => require(path.join(import.meta.dirname, "..", "dist-test", `${n}.cjs`));
const M = dist("models");
const R = dist("restAuto");
const B = dist("restBackend");

// agy 1.5.13 실측 목록 (2026-11-22)
const AGY_NOW = ["gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"];

test("agy: 번역은 최신 Flash low, 채팅은 최신 Flash medium", () => {
  assert.equal(M.pickAgyModel(AGY_NOW, "translate"), "gemini-3.8-flash-low");
  assert.equal(M.pickAgyModel(AGY_NOW, "chat"), "gemini-3.8-flash-medium");
});

test("agy: 버전이 섞여 있으면 가장 높은 버전 (3.10 > 3.8)", () => {
  const ids = ["gemini-3.8-flash-low", "gemini-3.10-flash-low", "gemini-3.9-flash-medium"];
  assert.equal(M.pickAgyModel(ids, "translate"), "gemini-3.10-flash-low");
  assert.equal(M.pickAgyModel(ids, "chat"), "gemini-3.9-flash-medium");
});

test("agy: 같은 단계가 없으면 가까운 단계, Flash 가 없으면 아무 Gemini, 그것도 없으면 첫 모델", () => {
  assert.equal(M.pickAgyModel(["gemini-4.0-flash-high", "gemini-4.0-flash-medium"], "translate"), "gemini-4.0-flash-medium");
  assert.equal(M.pickAgyModel(["claude-sonnet-4-6", "gemini-4.0-pro-low"], "translate"), "gemini-4.0-pro-low");
  assert.equal(M.pickAgyModel(["claude-sonnet-4-6"], "chat"), "claude-sonnet-4-6");
  assert.equal(M.pickAgyModel([], "chat"), null);
});

// agy 1.6.4 실측 목록 (2026-12-27) — flash 라는 이름이 없어졌다
const AGY_RENAMED = ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low", "gemini-4-carbon-medium",
  "gemini-4-carbon-high", "gemini-4-carbon-low", "gemini-helium-high", "gemini-helium-low", "gemini-4-hydrogen-high", "gemini-4-hydrogen-low",
  "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "claude-sonnet-5-5-low"];

test("agy: 이름이 바뀌어도 low/medium 을 고르고, 목록 순서가 바뀌어도 같은 모델", () => {
  const t = M.pickAgyModel(AGY_RENAMED, "translate"), c = M.pickAgyModel(AGY_RENAMED, "chat");
  assert.match(t, /^gemini-.*-low$/);
  assert.match(c, /^gemini-.*-medium$/);
  assert.equal(M.pickAgyModel([...AGY_RENAMED].reverse(), "translate"), t);
  assert.equal(M.pickAgyModel([...AGY_RENAMED].sort(), "chat"), c);
  assert.ok(M.rankAgyModels(AGY_RENAMED, "translate").every((id) => !/orchestrator|claude/.test(id)));
});

test("agy 실측: 계열별 low 만 재고, 토큰이 비슷하면 빠른 쪽, 채팅은 같은 계열 medium", () => {
  const c = M.probeCandidates(AGY_RENAMED);
  assert.deepEqual([...c].sort(), ["gemini-4-carbon-low", "gemini-4-hydrogen-low", "gemini-4-neon-low", "gemini-helium-low"]);
  const best = M.choosePick([
    { model: "gemini-4-carbon-low", tokens: 1532, ms: 15486 }, { model: "gemini-4-hydrogen-low", tokens: 1465, ms: 7102 },
    { model: "gemini-helium-low", tokens: 1983, ms: 5000 }, { model: "gemini-4-neon-low", tokens: 3841, ms: 23524 },
  ]);
  assert.equal(best, "gemini-4-hydrogen-low");
  assert.equal(M.pickAgyModel(AGY_RENAMED, "translate", best), best);
  assert.equal(M.pickAgyModel([...AGY_RENAMED, "gemini-4-hydrogen-medium"], "chat", best), "gemini-4-hydrogen-medium");
  assert.match(M.pickAgyModel(AGY_RENAMED, "chat", best), /-medium$/); // 같은 계열에 medium 이 없으면 high 로 가지 않는다
  assert.equal(M.pickAgyModel(AGY_NOW, "translate", best), "gemini-3.8-flash-low"); // 고른 모델이 사라졌다
  assert.equal(M.choosePick([]), null);
  // 배포에 넣은 실측값: 후보 목록이 같을 때만 맞고, 그 수치로 고른 모델과 일치한다
  assert.equal(M.SEED_PICK.key, [...c].sort().join(","));
  assert.equal(M.choosePick(M.SEED_PICK.results), M.SEED_PICK.model);
});

test("route: auto 를 받고, 예전 경로 형식도 그대로", () => {
  assert.deepEqual(M.parseRoute("auto"), { kind: "auto" });
  assert.deepEqual(M.parseRoute("agy:gemini-3.8-flash-medium"), { kind: "agy", model: "gemini-3.8-flash-medium" });
  assert.deepEqual(M.parseRoute("rest:gemini:gemini-3.5-flash-lite"), { kind: "rest", provider: "gemini", model: "gemini-3.5-flash-lite" });
  assert.equal(M.parseRoute("bogus"), null);
});

test("설정: 비었거나 예전 기본값이면 자동", () => {
  const s = (ai) => ({ ai });
  assert.equal(M.configuredRestModel(s({ models: { gemini: "gemini-2.5-flash-lite" } }), "gemini"), "");
  assert.equal(M.configuredRestModel(s({ models: { gemini: "" } }), "gemini"), "");
  assert.equal(M.configuredRestModel(s({ models: { gemini: "gemini-3.5-flash" } }), "gemini"), "gemini-3.5-flash");
  assert.equal(M.configuredChatModel(s({ chatModel: "agy:gemini-3.8-flash-medium" })), "auto");
  assert.equal(M.configuredChatModel(s({})), "auto");
  assert.equal(M.configuredChatModel(s({ chatModel: "rest:openai:gpt-5-mini" })), "rest:openai:gpt-5-mini");
});

test("Gemini 후보: flash-lite 정식 최신 → 스냅샷 → latest 별칭 → preview → flash, 음성·이미지·실험 제외", () => {
  const ids = [
    "gemini-2.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.5-flash-lite-preview-09-2026", "gemini-3.5-flash",
    "gemini-flash-lite-latest", "gemini-3.0-flash-lite-001", "gemini-3.5-pro", "gemini-3.5-flash-image",
    "gemini-3.5-flash-native-audio", "gemini-2.0-flash-exp", "gemini-3.5-flash-tts", "text-embedding-004", "gemma-3-27b-it",
  ];
  assert.deepEqual(R.rankRestModels("gemini", ids), [
    "gemini-3.5-flash-lite", "gemini-2.5-flash-lite", "gemini-3.0-flash-lite-001", "gemini-flash-lite-latest",
    "gemini-3.5-flash-lite-preview-09-2026", "gemini-3.5-flash",
  ]);
});

test("OpenAI·Claude 후보: 최신 mini · 최신 haiku", () => {
  assert.deepEqual(R.rankRestModels("openai", ["gpt-4o-mini", "gpt-5-mini", "gpt-4.1-mini", "gpt-5", "gpt-4o-mini-tts", "gpt-5-mini-2025-08-07"]),
    ["gpt-5-mini", "gpt-4.1-mini", "gpt-4o-mini"]);
  assert.deepEqual(R.rankRestModels("anthropic", ["claude-haiku-4-5-20251001", "claude-3-5-haiku-20241022", "claude-sonnet-4-6"]),
    ["claude-haiku-4-5-20251001", "claude-3-5-haiku-20241022"]);
});

test("thinking 후보: 2.5 flash 만 budget 0, 3.x 는 thinkingLevel, 모르면 붙이지 않는다", () => {
  assert.deepEqual(B.thinkingCandidates("gemini", "gemini-2.5-flash-lite"), [{ thinkingBudget: 0 }, null]);
  assert.deepEqual(B.thinkingCandidates("gemini", "gemini-3.5-flash-lite"), [{ thinkingLevel: "minimal" }, { thinkingLevel: "low" }, null]);
  assert.deepEqual(B.thinkingCandidates("gemini", "gemini-2.5-pro"), [null]);
  assert.equal(B.thinkingCandidates("openai", "gpt-4o-mini").length, 1);
  assert.equal(B.thinkingCandidates("openai", "gpt-5-mini").at(-1), null);
  assert.deepEqual(B.thinkingCandidates("anthropic", "claude-haiku-4-5-20251001"), [null]);
});
