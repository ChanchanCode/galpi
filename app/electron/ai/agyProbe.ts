// agy 모델 실측 선택 — 구글이 모델 이름을 바꿔도 가장 싼 것을 스스로 찾는다.
//
// 이름만으로는 어느 계열이 싼지 알 수 없다(neon/carbon/helium/hydrogen). 같은 low 라도 thinking 때문에 토큰이 2~3배
// 차이 난다(실측 2026-12-27, 같은 배치: hydrogen 1,465 · carbon 1,532 · helium 1,891 · neon 3,841 · neon-high 6,534).
// → 후보 목록이 바뀔 때만, 계열별 최저 단계 모델에 실제 배치 크기의 같은 글을 두 번씩 번역시켜 비교한다.
//   짧은 글 한 번으로는 순위가 뒤집힌다(실측: thinking 이 붙었다 안 붙었다 한다). 지금 목록은 models.SEED_PICK 에 넣어 두어 재지 않는다.
// `/usage` 잔량 차이는 쓰지 않는다: 실패한 호출에도 움직이고 음수도 나온다(실측).
import { activeAccount } from "./agy";
import { poolOptions } from "./agyBackend";
import { AgyPool } from "./agyPool";
import { agyModels, choosePick, needsProbe, probeCandidates, savePick, type ProbeResult } from "./models";
import { promptFor } from "./prompts";
import { parseBlocksJson, prepare, resolve } from "./segment";
import { AIError } from "./types";

const SAMPLE = [
  "We find that stocks with high retail ownership earn lower average returns. The effect is concentrated among small firms with volatile earnings, and it survives controls for size, value, and momentum. This suggests that household demand, rather than exposure to systematic risk, drives part of the cross-section of expected returns.",
  "Let $r_{i,t}$ denote the excess return of stock $i$ in month $t$. We estimate the regression separately for each month and report time-series averages of the coefficients. Standard errors are adjusted for serial correlation using twelve lags.",
  "A natural concern is that our measure of ownership simply proxies for other stock characteristics that are known to predict returns. To address this concern, we first sort stocks into quintiles based on market capitalization and then, within each size quintile, into quintiles based on the change in retail ownership over the previous quarter. The return spread between the top and bottom ownership quintiles is negative in every size group, although it is statistically significant only among the three smallest. The magnitude of the spread declines monotonically with size, which is consistent with the idea that arbitrage is more costly for small stocks.",
  "We next examine whether the results reflect information or price pressure. If retail investors trade on information, the initial price impact should be permanent. If instead they push prices away from fundamentals, returns should reverse once the demand shock subsides. We track cumulative returns for twenty-four months after portfolio formation and find that roughly two thirds of the initial effect is reversed within one year. The reversal is stronger for stocks with high idiosyncratic volatility and low institutional ownership, where limits to arbitrage are likely to be most severe.",
  "Finally, we consider the implications for investor welfare. Because households tend to buy after prices have risen and sell after prices have fallen, their realized returns are lower than the returns of the stocks they hold. We estimate that the gap amounts to about 1.5 percentage points per year for the average account, and that it is concentrated among the most active traders. Transaction costs explain less than half of the difference, and the remainder is attributable to poor timing.",
];
const RUNS = 2;
const TIMEOUT_MS = 90_000;
const RETRY_MS = 6 * 3600_000;

let running = false;
let notBefore = 0;

async function probeOnce(model: string, home: string): Promise<ProbeResult | null> {
  const blocks = SAMPLE.map((text, i) => ({ id: `p${i}`, prep: prepare(text) }));
  const prompt = `${promptFor("translate.blocks").system}\n\n---\n\n${JSON.stringify(blocks.map((b) => ({ id: b.id, text: b.prep.text })))}`;
  const pool = new AgyPool(poolOptions("translate", home), model);
  const t0 = Date.now();
  try {
    const r = await pool.runTurn(prompt, new AbortController().signal, () => {}, TIMEOUT_MS);
    const got = parseBlocksJson(r.text);
    const ok = blocks.every((b) => {
      const g = got.find((x) => x.id === b.id);
      return !!g && /[가-힣]{2}/.test(resolve(b.prep, g, b.id, "full").ko);
    });
    const tokens = r.usage.out + r.usage.think;
    return ok && tokens > 0 ? { model, tokens, ms: Date.now() - t0 } : null;
  } finally {
    pool.dispose();
  }
}

async function probe(model: string, home: string): Promise<ProbeResult | null> {
  let tokens = 0, ms = 0;
  for (let i = 0; i < RUNS; i++) {
    const r = await probeOnce(model, home);
    if (!r) return null; // 한 번이라도 문단을 빠뜨리면 쓰지 않는다
    tokens += r.tokens;
    ms += r.ms;
  }
  return { model, tokens: Math.round(tokens / RUNS), ms: Math.round(ms / RUNS) };
}

/** 아직 재지 않은 목록이면 뒤에서 잰다. 부르는 쪽은 기다리지 않는다 — 그동안은 규칙(단계·버전)으로 고른 모델을 쓴다. */
export function probeInBackground(): void {
  if (running || Date.now() < notBefore) return;
  running = true;
  void (async () => {
    const { models, live } = await agyModels(false);
    const ids = models.map((m) => m.id);
    if (!live || !(await needsProbe(ids))) return;
    notBefore = Date.now() + RETRY_MS;
    const { home } = await activeAccount();
    const results: ProbeResult[] = [];
    for (const id of probeCandidates(ids)) {
      try {
        const r = await probe(id, home);
        if (r) results.push(r);
      } catch (err) {
        // 한도·로그인 문제면 더 재 봐야 다 실패한다. 반쪽 결과로 정하지 않고 나중에 다시 잰다.
        if (err instanceof AIError && ["rate_limit", "auth", "canceled"].includes(err.kind)) return;
        console.warn(`[model] ${id} 측정 실패:`, err);
      }
    }
    const best = choosePick(results);
    if (best) await savePick(ids, best, results);
  })()
    .catch((err) => console.warn("[model] 자동 선택 측정 실패:", err))
    .finally(() => {
      running = false;
    });
}
