import assert from "node:assert/strict";
import { collectDraftEvidence } from "../src/lib/draft-evidence";
import { canonicalEvidenceUrl, isDraftEvidence } from "../src/lib/evidence-contract";

export async function runEvidenceContinuityTests(): Promise<void> {
  const old = "https://www.fsc.go.kr/no010101/100";
  const next = "https://www.fsc.go.kr/no010101/101";
  const irrelevant = "https://www.fsc.go.kr/no010101/102";
  const input = {
    title: "청약통장 납입한도와 소득요건", keyword: "청약통장", category: "부동산::청약·분양",
    brief: { kind: "search" as const, reader: "신청 조건을 확인하는 가입자", question: "청약통장 납입한도와 소득요건은 무엇인가?",
      answerScope: ["청약통장 납입한도", "청약통장 소득요건"], evidenceNeeded: ["청약통장 납입한도"], exclude: [] },
    today: new Date("2026-09-20T00:00:00.000Z"), sourceUrls: [old, next, irrelevant],
  };
  let revised = false;
  const requests: string[] = [];
  const fetcher: typeof fetch = async (value) => {
    const url = String(value);
    requests.push(url);
    const body = url === old ? `청약통장 납입한도는 연 ${revised ? "600" : "500"}만원이며 신청 전에 해당 한도와 납입 기간을 확인해야 합니다.`
      : url === next ? "청약통장 소득요건은 연소득 5000만원 이하이며 신청자는 해당 소득을 확인할 자료를 제출해야 합니다."
        : "다른 지원제도의 일반적인 신청 안내는 별도 자료로 확인해야 합니다.";
    return new Response(`<article><h1>청약통장 안내</h1><p>${body}</p></article>`, { headers: { "content-type": "text/html;charset=utf-8" } });
  };
  const first = await collectDraftEvidence(input, { credentials: null, fetch: fetcher,
    limits: { queryLimit: 1, sourceLimit: 1, attempts: 1, timeoutSec: 3 } });
  assert.equal(first.status, "insufficient");
  assert.equal(first.requirements.filter((requirement) => requirement.status === "available").length, 1);
  requests.length = 0;
  revised = true;
  const resumed = await collectDraftEvidence({ ...input, today: new Date("2026-09-21T00:00:00.000Z"),
    recovery: { attempt: 1, missingRequirements: [first.requirements[1].id], previous: first } },
  { credentials: null, fetch: fetcher, limits: { queryLimit: 1, sourceLimit: 2, attempts: 1, timeoutSec: 3 } });
  assert.deepEqual(requests, [old, next]);
  assert.equal(resumed.status, "ready");
  assert.ok(isDraftEvidence(resumed));
  assert.ok(resumed.sources[0].excerpts.some((excerpt) => excerpt.text.includes("600만원")));
  assert.notEqual(resumed.sources[0].retrievedAt, first.sources[0].retrievedAt);
  assert.ok(first.sources[0].excerpts.some((excerpt) => excerpt.text.includes("500만원")), "과거 원문은 보존한다");

  // 같은 콘텐츠의 메뉴 별칭 때문에 다른 필수 자료의 조회 자리를 잃지 않는다.
  const primary = "https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?cntntsId=100&mi=1";
  const alias = "https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?cntntsId=100&mi=2";
  const other = "https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?cntntsId=101&mi=1";
  requests.length = 0;
  const deduped = await collectDraftEvidence({ ...input, sourceUrls: [primary, alias, other] }, {
    credentials: null, limits: { queryLimit: 1, sourceLimit: 2, attempts: 1, timeoutSec: 3 },
    fetch: async (value) => {
      requests.push(String(value));
      return fetcher(String(value).includes("cntntsId=100") ? old : next);
    },
  });
  assert.deepEqual(requests.filter((url) => url.includes("nts.go.kr")), [primary, other]);
  assert.equal(deduped.status, "ready");
  assert.equal(deduped.sources[0].url, canonicalEvidenceUrl(primary));
  assert.ok(isDraftEvidence(deduped));
}
