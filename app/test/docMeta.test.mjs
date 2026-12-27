// 직접 고친 제목·저자(meta.json)와 번역 캐시 재사용 — 파일 단위 결정적 검증. 실행: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module, { createRequire } from "node:module";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "galpi-meta-"));
// 번들은 electron 을 밖에서 찾는다 — 데이터 폴더만 임시 폴더로 돌려준다.
const load = Module._load;
Module._load = (id, ...rest) => (id === "electron" ? { app: { getPath: () => root } } : load(id, ...rest));
const require = createRequire(import.meta.url);
const dist = (n) => require(path.join(import.meta.dirname, "..", "dist-test", `${n}.cjs`));
const D = dist("docMeta");
const T = dist("translationCache");
const S = dist("segment");

const docDir = path.join(root, "Galpi", "docs", "d1");
fs.mkdirSync(docDir, { recursive: true });
const base = { title: "OP-REVF220050", authors: "Thomson Press", year: 2026, blocks: [] };
fs.writeFileSync(path.join(docDir, "document.json"), JSON.stringify(base));

test("서지: 고친 값이 추출값을 덮고, 추출값과 같거나 비우면 저장하지 않는다", async () => {
  await D.writeDocMeta(docDir, { title: "  Competition for\nAttention ", authors: "Kim, Lee", year: "2023" });
  assert.deepEqual(D.withDocMeta(base, docDir), { ...base, title: "Competition for Attention", authors: "Kim, Lee", year: 2023 });
  await D.writeDocMeta(docDir, { title: "", authors: "Thomson Press", year: "" });
  assert.equal(fs.existsSync(D.metaFile(docDir)), false);
  assert.deepEqual(D.withDocMeta(base, docDir), base);
});

test("서지: 깨진 meta.json·엉뚱한 연도는 무시", async () => {
  fs.writeFileSync(D.metaFile(docDir), "{oops");
  assert.deepEqual(D.readDocMeta(docDir), {});
  await D.writeDocMeta(docDir, { title: "New", year: "99999" });
  assert.deepEqual(D.readDocMeta(docDir), { title: "New" });
});

test("번역 캐시: 모델·프롬프트가 바뀌어도 기존 번역을 쓰고, 여러 개면 최신", async () => {
  const c = await T.TranslationCache.open("d1");
  const ctx = (model, promptVersion = "blk-full-1") => ({ lang: "ko", model, promptVersion });
  const e = (ko, ts, model) => ({ ko, ts, model, in: 1, out: 1 });
  c.set("Hello  world", ctx("neon"), e("옛것", "2026-12-26T00:00:00Z", "neon"));
  assert.equal(c.get("Hello world", ctx("helium"))?.ko, "옛것");
  assert.equal(c.get("Hello world", ctx("helium", "blk-prefix-1"))?.ko, "옛것");
  c.set("Hello world", ctx("helium"), e("새것", "2026-12-27T00:00:00Z", "helium"));
  assert.equal(c.get("Hello world", ctx("neon"))?.ko, "새것");
  await c.flush();
  const again = await T.TranslationCache.open("d1");
  assert.equal(again.get("Hello world", ctx("carbon"))?.ko, "새것");
  assert.equal(again.get("Other", ctx("carbon")), null);
});

test("번역 응답: JSON 에 없는 이스케이프가 있어도 모든 문단을 읽는다", () => {
  const raw = String.raw`[{"id":"b1","seg":[{"en":["cost \$5"],"ko":"비용 \$5, 50\% 와 \"인용\""}]},{"id":"b2","seg":[{"en":["x"],"ko":"둘째"}]}]`;
  const got = S.parseBlocksJson(raw);
  assert.deepEqual(got.map((b) => b.id), ["b1", "b2"]);
  assert.match(JSON.stringify(got[0]), /50\\\\%/);
});
