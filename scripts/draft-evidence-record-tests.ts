import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { evidenceId, isDraftEvidence, type DraftEvidence } from "../src/lib/evidence-contract";
import { countBodyChars, mdToHtml, splitBodyForImages } from "../src/lib/markdown";
import { repairReaderPerspective } from "../src/lib/content-repair-rules";
import { collectDraftEvidence } from "../src/lib/draft-evidence";
import { SOURCE_UNIT_FIXTURES } from "./official-evidence-tests";
import { appendEvidenceCitations, createEvidenceRecord, evidenceContentHash, evidenceIssuesForDraft, parseEvidenceRecord,
  type EvidenceTopic, type EvidenceUse } from "../src/lib/draft-evidence-record";

// 실제 자료를 인증하는 도구가 아니라 격리 테스트에서만 쓰는 명시적인 원문 픽스처다.
export function createDraftEvidenceFixture(title: string, bodyMd: string, topic: EvidenceTopic, at = new Date()) {
  const requirement = "예금의 적용 조건 안내";
  const requirementId = evidenceId("requirement", requirement);
  const url = "https://www.fsc.go.kr/no010101/evidence-test-fixture";
  const sourceId = evidenceId("source", url);
  const excerptId = evidenceId("excerpt", bodyMd || "본문 작성 전 테스트 원문");
  const unknown = { value: null, raw: null };
  const collection: DraftEvidence = {
    schemaVersion: 2, collectedAt: at.toISOString(), collectedOn: at.toISOString().slice(0, 10),
    request: { title: topic.title, keyword: topic.keyword, category: topic.category, question: topic.title,
      requirements: [requirement], kind: "search", requestedPeriod: null },
    requirements: [{ id: requirementId, text: requirement, status: "available", sourceIds: [sourceId], excerptIds: [excerptId] }],
    sources: [{ id: sourceId, url, requestedUrl: url, publisher: "금융위원회", title: "예금 안내 테스트 원문",
      retrievedAt: at.toISOString(), status: "retrieved", documentStatus: "final", publishedOn: unknown,
      effectiveOn: unknown, applicablePeriod: unknown,
      excerpts: [{ id: excerptId, text: bodyMd || "본문 작성 전 테스트 원문", requirementIds: [requirementId] }] }],
    status: "ready", failures: [], timeSensitive: false,
  };
  const uses: EvidenceUse[] = bodyMd.trim() ? [{ requirementId, sourceId, excerptId, claim: bodyMd }] : [];
  return { collection, uses, record: createEvidenceRecord(collection, title, bodyMd, topic, uses, 7) };
}

export function evidenceChoicesForFixture(title: string, bodyMd: string, topic: EvidenceTopic, choices: string | null = null): string {
  return JSON.stringify({ ...(choices ? JSON.parse(choices) : {}), evidence: createDraftEvidenceFixture(title, bodyMd, topic).record });
}

export async function runDraftEvidenceRecordTests(): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("순수 근거 기록 테스트는 네트워크를 사용하지 않습니다."); };
  try {
    const title = "예금 조건 안내";
    const body = "내 계좌의 재원 구성을 확인해야 한다.\n\n예시 원금은 100만원이다.";
    const topic = { title, keyword: "예금", category: "금융" };
    const at = new Date("2026-01-01T01:00:00.000Z");
    const { collection, uses, record } = createDraftEvidenceFixture(title, body, topic, at);
    const choices = JSON.stringify({ evidence: record });
    const issues = (overrides: Partial<Parameters<typeof evidenceIssuesForDraft>[0]> = {}) =>
      evidenceIssuesForDraft({ title, bodyMd: body, topic, generationChoices: choices, at, ...overrides });
    assert.deepEqual(issues(), []);
    assert.deepEqual(parseEvidenceRecord(choices), record);
    assert.equal(parseEvidenceRecord(null), null);
    assert.equal(parseEvidenceRecord(undefined), null);
    assert.equal(parseEvidenceRecord('{"model":"old-studio"}'), null);
    for (const raw of ["", "{", "[]", "null", '{"evidence":null}', '{"evidence":{}}',
      JSON.stringify({ evidence: { ...record, schemaVersion: 2 } })]) assert.throws(() => parseEvidenceRecord(raw));
    assert.match(issues({ generationChoices: null }).join(" "), /원문 근거 기록이 없습니다/);
    assert.match(issues({ generationChoices: '{"evidence":null}' }).join(" "), /유효하지/);
    assert.ok(issues({ title: "다른 예금 조건" }).length);
    assert.ok(issues({ bodyMd: body.replace("100", "200") }).length);
    assert.ok(issues({ bodyMd: `${body}\n\n새 사실이다.` }).length);
    assert.ok(issues({ topic: { ...topic, keyword: "대출" } }).length);
    assert.ok(issues({ topic: { ...topic, recommendation_context: "broken" } }).length);
    assert.deepEqual(issues({ bodyMd: body.replace("내 계좌", "계좌") }), []);
    for (const editedBody of [body.replace("100만원", "**100만원**"), body.replace("\n\n", "\n"),
      body.replace("예시 원금", "예시  원금"), body.replace("100만원", "`100만원`")]) {
      assert.match(issues({ bodyMd: editedBody }).join(" "), /원고가 근거 기록 이후 변경/);
      assert.notEqual(evidenceContentHash(title, editedBody), evidenceContentHash(title, body));
    }
    assert.notEqual(evidenceContentHash(title, body), evidenceContentHash(`**${title}**`, body));
    assert.notEqual(evidenceContentHash(title, "[안내](https://www.fsc.go.kr/__guide__)"),
      evidenceContentHash(title, "[안내](https://www.fsc.go.kr/guide)"));
    assert.notEqual(evidenceContentHash("내 계좌", body), evidenceContentHash("계좌", body));
    assert.notEqual(evidenceContentHash(title, "내가 든 예금은 이익이 났다."), evidenceContentHash(title, "가입한 예금은 이익이 났다."));

    // 교정 결과의 전체 본문은 같아도 같은 장수의 이미지 경계가 옮겨지면 다른 원고다.
    const guidance = "내 계좌의 재원 구성을 확인해야 한다.";
    const boundaryBody = `${"가".repeat(400 - countBodyChars(guidance))}\n\n${guidance}\n\n짧은 설명이다.\n\n${"나".repeat(410)}\n\n${"다".repeat(410)}`;
    const repairedBoundaryBody = repairReaderPerspective(boundaryBody);
    const oldSegments = splitBodyForImages(boundaryBody);
    const nextSegments = splitBodyForImages(repairedBoundaryBody);
    assert.notEqual(boundaryBody, repairedBoundaryBody);
    assert.equal(oldSegments.length, nextSegments.length);
    assert.notDeepEqual(oldSegments.map((s) => repairReaderPerspective(s.md)), nextSegments.map((s) => s.md));
    assert.notEqual(evidenceContentHash(title, boundaryBody), evidenceContentHash(title, repairedBoundaryBody));

    // 새 해시로 바인딩해도 숫자 일부·제목만 붙인 연결은 본문과 원문의 온전한 문장이 아니다.
    const numeric = createDraftEvidenceFixture(title, "원금은 10만원이다.", topic, at);
    const changedAmountBody = "원금은 110만원이다.";
    for (const claim of ["10", "110", "10만원", "110만원", "원금은 10만원이다.", changedAmountBody]) {
      const invalid = createEvidenceRecord(numeric.collection, title, changedAmountBody, topic, [{ ...numeric.uses[0], claim }], 7);
      const reasons = issues({ bodyMd: changedAmountBody, generationChoices: JSON.stringify({ evidence: invalid }) });
      assert.ok(reasons.some((reason) => /핵심 문장/.test(reason)), claim);
      assert.ok(reasons.every((reason) => !/원고가 근거 기록 이후 변경/.test(reason)), claim);
    }
    const titleOnly = createDraftEvidenceFixture(title, title, topic, at);
    const unrelatedBody = "조건은 약관에서 확인한다.";
    const titleOnlyRecord = createEvidenceRecord(titleOnly.collection, title, unrelatedBody, topic, titleOnly.uses, 7);
    assert.match(issues({ bodyMd: unrelatedBody, generationChoices: JSON.stringify({ evidence: titleOnlyRecord }) }).join(" "), /핵심 문장 연결/);

    const facetTopic = { title: "경제 지표별 속도", keyword: "경제 지표", category: "경제뉴스 해설" };
    const facetCollection = await collectDraftEvidence({ ...facetTopic, today: at,
      brief: { kind: "search", reader: "독자", question: "지표별 속도는?",
        answerScope: ["GDP 성장률·물가·고용의 속도 값"], evidenceNeeded: [], exclude: [] },
      sourceUrls: ["https://www.bok.or.kr/indicator/facet-record"],
    }, { credentials: null, limits: { queryLimit: 1, sourceLimit: 1, attempts: 1, timeoutSec: 1 }, fetch: async () => new Response(`<article><h1>경제 지표 공식 발표</h1>
      <h2>GDP 성장률</h2><p>GDP 성장률은 전기 대비 0.7% 증가해 직전 분기보다 성장 속도가 높아졌다.</p>
      <h2>물가</h2><p>물가는 전년 동월 대비 2.1% 상승해 지난달보다 상승 속도가 낮아졌다.</p>
      <h2>고용</h2><p>고용은 취업자 수가 전년 동월보다 12만 명 증가해 증가 속도가 둔화했다.</p></article>`, { headers: { "content-type": "text/html" } }) });
    assert.equal(facetCollection.status, "ready");
    const facetRequirement = facetCollection.requirements[0];
    const facetSource = facetCollection.sources[0];
    const facetUses = facetSource.excerpts.map((excerpt) => ({ requirementId: facetRequirement.id,
      sourceId: facetSource.id, excerptId: excerpt.id, claim: excerpt.text }));
    const facetBody = facetUses.map((item) => item.claim).join("\n\n");
    assert.deepEqual(createEvidenceRecord(facetCollection, facetTopic.title, facetBody, facetTopic, facetUses, 7).gaps, []);
    const partialFacet = createEvidenceRecord(facetCollection, facetTopic.title, facetBody, facetTopic, facetUses.slice(0, 2), 7);
    assert.ok(partialFacet.gaps.some((gap) => gap.includes("고용의 속도 값")), "일부 source_use만 제출하면 남은 facet을 보류한다");
    assert.ok(!partialFacet.gaps.some((gap) => gap.includes("GDP 성장률)")));
    assert.ok(!partialFacet.gaps.some((gap) => gap.includes("물가)")));

    const conjunctionTopic = { title: "퇴직연금 수익률 공시", keyword: "퇴직연금", category: "배당·연금" };
    const conjunctionCollection = await collectDraftEvidence({ ...conjunctionTopic, today: at,
      brief: { kind: "search", reader: "가입자", question: "퇴직연금 수익률 공시는 어떻게 이뤄지는가?",
        answerScope: ["산출 대상과 공시 주기"], evidenceNeeded: [], exclude: [] },
      sourceUrls: ["https://www.fss.or.kr/pension/facet-record"],
    }, { credentials: null, limits: { queryLimit: 1, sourceLimit: 1, attempts: 1, timeoutSec: 1 }, fetch: async () => new Response(`<article>
      <h1>퇴직연금 수익률 공식 안내</h1>
      <h2>산출 대상</h2><p>퇴직연금 수익률의 산출 대상은 원리금보장형 상품과 실적배당형 상품이다.</p>
      <h2>공시 주기</h2><p>퇴직연금 수익률의 공시 주기는 매 분기이며 정해진 기준일에 공개한다.</p></article>`,
      { headers: { "content-type": "text/html" } }) });
    assert.equal(conjunctionCollection.status, "ready");
    const conjunctionRequirement = conjunctionCollection.requirements[0];
    const conjunctionSource = conjunctionCollection.sources[0];
    const conjunctionUses = conjunctionSource.excerpts.map((excerpt) => ({ requirementId: conjunctionRequirement.id,
      sourceId: conjunctionSource.id, excerptId: excerpt.id, claim: excerpt.text }));
    const conjunctionBody = conjunctionUses.map((item) => item.claim).join("\n\n");
    assert.deepEqual(createEvidenceRecord(conjunctionCollection, conjunctionTopic.title, conjunctionBody, conjunctionTopic, conjunctionUses, 7).gaps, []);
    for (const [use, missing] of [[conjunctionUses[0], "공시 주기"], [conjunctionUses[1], "산출 대상"]] as const) {
      const partial = createEvidenceRecord(conjunctionCollection, conjunctionTopic.title, use.claim, conjunctionTopic, [use], 7);
      assert.ok(partial.gaps.some((gap) => gap.includes(missing)), `원고 연결에서 ${missing} facet 누락을 보류한다`);
    }

    const literal = createDraftEvidenceFixture(title, unrelatedBody, topic, at);
    for (const url of ["https://example.com/unsupported", "https://www.fsc.go.kr/unlinked-original"]) {
      const linkedBody = `${unrelatedBody}\n\n[추가 안내](${url})`;
      const linkedRecord = createEvidenceRecord(literal.collection, title, linkedBody, topic, literal.uses, 7);
      assert.match(issues({ bodyMd: linkedBody, generationChoices: JSON.stringify({ evidence: linkedRecord }) }).join(" "), /확보한 원문과 연결되지 않은 주소/);
    }

    const income = "청약통장 소득 요건은 연소득 5000만원 이하이다.";
    const age = "청약통장 연령 제한은 만 19세 이상이다.";
    const paragraph = `${income} ${age}`;
    const qualificationTopic = { title: "청약통장 가입 요건", keyword: "청약통장", category: "금융" };
    const qualification = await collectDraftEvidence({ ...qualificationTopic, today: at,
      brief: { kind: "search", reader: "가입자", question: "청약통장 가입 요건은?",
        answerScope: ["소득 요건", "연령 제한"], evidenceNeeded: [], exclude: [] },
      sourceUrls: ["https://www.nts.go.kr/guide/qualification"],
    }, { credentials: null, fetch: async () => new Response(`<article><h1>청약통장 가입 요건</h1><p>${paragraph}</p></article>`,
      { headers: { "content-type": "text/html" } }) });
    assert.equal(qualification.status, "ready");
    const qualificationUses = qualification.requirements.map((r) => ({ requirementId: r.id,
      sourceId: r.sourceIds[0], excerptId: r.excerptIds[0], claim: age }));
    const missingIncome = createEvidenceRecord(qualification, qualificationTopic.title, age, qualificationTopic, qualificationUses, 7);
    assert.ok(missingIncome.gaps.some((gap) => gap.includes("소득 요건")), "연령 문장에 문단의 소득 요구사항을 상속하지 않는다");
    assert.ok(!missingIncome.gaps.some((gap) => gap === "원문과 연결된 핵심 문장이 없습니다: 연령 제한"));
    for (const validUses of [qualificationUses.map((item, i) => ({ ...item, claim: i === 0 ? income : age })),
      qualificationUses.map((item) => ({ ...item, claim: paragraph }))]) {
      const valid = createEvidenceRecord(qualification, qualificationTopic.title, paragraph, qualificationTopic, validUses, 7);
      assert.deepEqual(valid.gaps, []);
    }
    // 과거 수집기가 전체 안내문에 부여한 ready·요구사항 ID와 빈 gaps를 그대로 재현한다.
    for (const guidance of ["청약통장 소득 요건의 자세한 내용은 첨부파일에서 확인할 수 있습니다.",
      "청약통장 소득 요건의 자세한 내용은 붙임 자료를 확인하시기 바랍니다.",
      "청약통장 소득 요건의 자세한 내용은 첨부파일을 참고해 주시기 바랍니다."]) {
      for (const legacyBody of [guidance, `${guidance} ${age}`, `${paragraph} ${guidance}`]) {
        const legacy = structuredClone(qualification);
        const excerptId = evidenceId("excerpt", legacyBody);
        legacy.sources[0].excerpts = [{ id: excerptId, text: legacyBody, requirementIds: legacy.requirements.map((r) => r.id) }];
        legacy.requirements.forEach((r) => { r.excerptIds = [excerptId]; });
        assert.equal(isDraftEvidence(legacy), true);
        const uses = qualificationUses.map((use) => ({ ...use, excerptId, claim: legacyBody }));
        const record = createEvidenceRecord(legacy, qualificationTopic.title, legacyBody, qualificationTopic, uses, 7);
        const currentIssues = evidenceIssuesForDraft({ title: qualificationTopic.title, bodyMd: legacyBody,
          topic: qualificationTopic, at, generationChoices: JSON.stringify({ evidence: { ...record, gaps: [] } }) });
        if (legacyBody.startsWith(paragraph)) {
          assert.deepEqual(record.gaps, []);
          assert.deepEqual(currentIssues, [], "실질 조건을 함께 인용한 기존 전체 발췌는 유지한다");
        } else {
          assert.ok(record.gaps.some((gap) => gap.includes("소득 요건")));
          assert.ok(currentIssues.some((gap) => gap.includes("소득 요건")), "전체 발췌와 빈 gaps도 첨부 안내의 의미를 우회하지 않는다");
        }
      }
    }
    for (const legacyBody of ["약정서는 창구에서 별도로 교부한다.", "붙임 자료는 신청할 때 반드시 제출해야 한다."]) {
      const legacy = createDraftEvidenceFixture(title, legacyBody, topic, at);
      assert.deepEqual(issues({ bodyMd: legacyBody, generationChoices: JSON.stringify({ evidence: legacy.record }) }), [],
        "명확한 안내가 없는 구버전 전체 발췌에는 새 요구어 검사를 강제하지 않는다");
    }

    for (const rawUses of [null, [], [{}], [{ ...uses[0], claim: "원고에 없는 주장" }],
      [{ ...uses[0], sourceId: "source_wrong" }], [{ ...uses[0], requirementId: "requirement_wrong" }],
      [{ ...uses[0], excerptId: "excerpt_wrong" }]]) {
      const invalid = createEvidenceRecord(collection, title, body, topic, rawUses, 7);
      assert.ok(issues({ generationChoices: JSON.stringify({ evidence: invalid }) }).length);
    }
    const malformedCollection = structuredClone(collection);
    malformedCollection.sources[0].excerpts[0].text = "원문이 바뀌었다.";
    assert.throws(() => createEvidenceRecord(malformedCollection, title, body, topic, uses, 7));
    const insufficient = structuredClone(collection);
    insufficient.sources[0].excerpts = [];
    insufficient.requirements[0] = { ...insufficient.requirements[0], status: "missing", sourceIds: [], excerptIds: [] };
    insufficient.status = "insufficient";
    insufficient.failures = [{ source: insufficient.sources[0].id, message: "제안·개정안은 현행 규칙의 근거로 쓰지 않습니다." }];
    const held = createEvidenceRecord(insufficient, title, body, topic, uses, 7);
    assert.match(issues({ generationChoices: JSON.stringify({ evidence: held }) }).join(" "), /제안·개정안/);
    const timed = createEvidenceRecord({ ...collection, timeSensitive: true }, title, body, topic, uses, 7);
    assert.equal(timed.expiresAt, "2026-01-08T01:00:00.000Z");
    assert.deepEqual(issues({ generationChoices: JSON.stringify({ evidence: timed }), at: new Date("2026-01-07T01:00:00.000Z") }), []);
    assert.match(issues({ generationChoices: JSON.stringify({ evidence: timed }), at: new Date(timed.expiresAt!) }).join(" "), /기간이 지납니다/);
    assert.throws(() => parseEvidenceRecord(JSON.stringify({ evidence: { ...timed, expiresAt: null } })));
    assert.match(issues({ at: new Date("2025-12-31T23:00:00.000Z") }).join(" "), /미래/);
    const future = createDraftEvidenceFixture(title, body, topic, new Date(Date.now() + 86_400_000));
    assert.match(issues({ generationChoices: JSON.stringify({ evidence: future.record }), at: new Date(Date.now() + 172_800_000) }).join(" "), /미래/);

    const dated = structuredClone(collection);
    dated.sources[0].title = "예금 [안내](주소) <문서>";
    dated.sources[0].publishedOn = { value: "2025-12-01", raw: "2025-12-01" };
    dated.sources[0].effectiveOn = { value: "2026-01-01", raw: "2026-01-01 시행" };
    dated.sources[0].applicablePeriod = { value: "2026", raw: "2026년 귀속" };
    const cited = appendEvidenceCitations(body, dated, [...uses, ...uses]);
    assert.equal(cited.split("출처:").length, 2);
    assert.ok(cited.startsWith(body));
    assert.equal(dated.sources[0].title, "예금 [안내](주소) <문서>");
    assert.ok(!cited.includes("\\[안내"), "발행 링크는 통제된 기관명만 사용한다");
    assert.ok(cited.includes(`[${dated.sources[0].publisher} 원문](${dated.sources[0].url}) (`));
    const anchors = [...mdToHtml(cited).matchAll(/<a href="([^"]+)"[^>]*>([^<]*)<\/a>/g)];
    assert.deepEqual(anchors.map((match) => ({ href: match[1], label: match[2] })),
      [{ href: dated.sources[0].url, label: `${dated.sources[0].publisher} 원문` }]);
    for (const label of ["발표일:", "시행일:", "귀속·적용기간:", "원문 조회:"]) assert.ok(cited.includes(label));
    assert.equal(appendEvidenceCitations(cited, dated, uses), cited);
    assert.equal(appendEvidenceCitations(body, collection, []), body);
    const finalRecord = createEvidenceRecord(dated, title, cited, topic, uses, 7);
    assert.deepEqual(issues({ bodyMd: cited, generationChoices: JSON.stringify({ evidence: finalRecord }) }), []);
    for (const [field, value] of [["publishedOn", "2025-12-02"], ["effectiveOn", "2025-12-31"], ["applicablePeriod", "2025"]] as const) {
      const updated = structuredClone(dated);
      updated.sources[0][field] = { value, raw: value };
      const rechecked = createEvidenceRecord(updated, title, cited, topic, uses, 7);
      assert.match(rechecked.gaps.join(" "), /출처.*날짜/, field);
      // 저장된 gaps가 없어도 공통 검사가 실제 자동 출처 텍스트를 다시 대조한다.
      assert.match(issues({ bodyMd: cited, generationChoices: JSON.stringify({ evidence: { ...rechecked, gaps: [] } }) }).join(" "), /출처.*날짜/, field);
      const rewritten = appendEvidenceCitations(body, updated, uses);
      const candidate = createEvidenceRecord(updated, title, rewritten, topic, uses, 7);
      assert.deepEqual(issues({ bodyMd: rewritten, generationChoices: JSON.stringify({ evidence: candidate }) }), []);
    }
    const laterRetrieval = structuredClone(dated);
    laterRetrieval.sources[0].retrievedAt = "2026-01-01T02:00:00.000Z";
    laterRetrieval.sources[0].effectiveOn.raw = "시행일: 2026년 1월 1일";
    const sameDates = createEvidenceRecord(laterRetrieval, title, cited, topic, uses, 7);
    assert.deepEqual(issues({ bodyMd: cited, generationChoices: JSON.stringify({ evidence: sameDates }) }), [],
      "조회 시각과 같은 날짜의 원문 표기만 달라지면 출처를 다시 쓰지 않는다");
    assert.equal(splitBodyForImages(cited).at(-1)?.label, "출처");
    for (const changed of [cited.replace("발표일: 2025-12-01", "발표일: 2025-12-02"),
      cited.replace(dated.sources[0].url, "https://www.fsc.go.kr/unverified-source")]) {
      assert.notEqual(evidenceContentHash(title, changed), evidenceContentHash(title, cited));
      assert.match(issues({ bodyMd: changed, generationChoices: JSON.stringify({ evidence: finalRecord }) }).join(" "), /원고가 근거 기록 이후 변경/);
    }
    const root = { schemaVersion: 1, model: "test", contentRepair: { schemaVersion: 1, records: [] }, unrelated: true };
    const attached = JSON.parse(evidenceChoicesForFixture(title, body, topic, JSON.stringify(root)));
    delete attached.evidence;
    assert.deepEqual(attached, root);
    const editor = await readFile(path.join(process.cwd(), "src/app/edit/[id]/page.tsx"), "utf8");
    assert.match(editor, /<EvidencePanel draft=\{draft\}/);
    assert.match(editor, /disabled=\{dirty \|\| busy/);
    assert.match(editor, /editableDraftKey\(current\) !== content/);
    assert.match(editor, /evidenceIssuesForDraft\(\{ title: draft.title, bodyMd: draft.body_md/);
    assert.match(editor, /const canRetry = issues.length > 0 && !locked && !dirty && !busy && !disabled/);
    assert.match(editor, /확인하고 재작성 대기/);
    assert.match(editor, /onRetryGeneration=\{\(\) => recheckEvidence\(true\)\}/);
    assert.doesNotMatch(editor, /from ["']@\/lib\/(?:draft-evidence|content-repair|db)["']/);
    await runStructuredEvidenceRecordTests();
    runMarkdownEvidenceQuoteTests();
  } finally { globalThis.fetch = originalFetch; }
}

async function runStructuredEvidenceRecordTests(): Promise<void> {
  const at = new Date("2026-09-23T00:00:00.000Z");
  for (const [html, keyword, scope] of [
    [SOURCE_UNIT_FIXTURES.pension, "IRP 연금계좌 이체", ["연금계좌 이체와 인출", "퇴직연금계좌 일부 금액 이체", "연금계좌취급자 변경과 명세서 통보"]],
    [SOURCE_UNIT_FIXTURES.rent, "월세액 세액공제", ["총급여와 종합소득금액", "무주택 세대와 임대차계약증서 주소지", "월세액 세액공제 비율과 한도"]],
  ] as const) {
    const topic = { title: keyword, keyword, category: "금융" };
    const collection = await collectDraftEvidence({ ...topic, today: at, sourceUrls: ["https://www.nts.go.kr/guide/record-units"],
      brief: { kind: "search", reader: "독자", question: `${keyword} 조건은?`, answerScope: [...scope], evidenceNeeded: [], exclude: [] },
    }, { credentials: null, limits: { queryLimit: 1, sourceLimit: 1, attempts: 1, timeoutSec: 1 },
      fetch: async () => new Response(html, { headers: { "content-type": "text/html" } }) });
    assert.equal(collection.status, "ready");
    const source = collection.sources[0];
    const uses = collection.requirements.map((r) => {
      const excerpt = source.excerpts.find((e) => e.requirementIds.includes(r.id))!;
      return { requirementId: r.id, sourceId: source.id, excerptId: excerpt.id, claim: excerpt.text };
    });
    const notes = [...new Set(source.excerpts.flatMap((e) => e.passage?.requiredContext ?? []))];
    const body = [...new Set([...uses.map((u) => u.claim), ...notes])].join("\n\n");
    const record = createEvidenceRecord(collection, keyword, body, topic, uses, 7);
    assert.deepEqual(record.gaps, []);
    const formattedBody = [...new Set(uses.map((use) => use.claim))].map((claim) => `:::quote\n${claim}\n:::`).join("\n\n") +
      notes.map((note) => `\n\n원문에 붙은 공동 조건은 "${note}"이다.`).join("");
    assert.deepEqual(createEvidenceRecord(collection, keyword, formattedBody, topic, uses, 7).gaps, [], "실제 작성 문법에서도 전체 인용과 공동 조건을 확인한다");
    assert.deepEqual(evidenceIssuesForDraft({ title: keyword, bodyMd: body, topic, at,
      generationChoices: JSON.stringify({ evidence: record }) }), []);
    assert.deepEqual(parseEvidenceRecord(JSON.stringify({ evidence: record })), record);
    if (keyword.startsWith("IRP")) {
      const excerpt = source.excerpts[0];
      for (const claim of [excerpt.text.split(/(?<=\.)\s+/)[0],
        "일부 금액이 이체*되는 경우에는 연금계좌의 인출순서에 따라 이체되는 것으로 함",
        "퇴직연금계좌에 있는 일부 금액이 이체되는 경우",
        excerpt.text.replace("* 퇴직연금계좌에 있는 일부 금액이 이체되는 경우 제외", "")]) {
        const partial = createEvidenceRecord(collection, keyword, claim, topic, uses.map((u) => ({ ...u, claim })), 7);
        assert.ok(partial.gaps.length, claim);
        assert.ok(evidenceIssuesForDraft({ title: keyword, bodyMd: claim, topic, at,
          generationChoices: JSON.stringify({ evidence: { ...partial, gaps: [] } }) }).length, "공통 검사도 잘린 조건을 거절한다");
      }
      // 메타데이터 없는 과거 조각도 '일부 금액'의 일반 규칙으로 퇴직연금 예외를 승인하지 않는다.
      for (const claim of ["일부 금액이 이체되는 경우에는 연금계좌의 인출순서에 따라 이체되는 것으로 함.",
        "사망일부터 사망확인일까지 인출한 연금계좌 금액은 피상속인의 소득으로 계산한다."]) {
        const legacy = structuredClone(collection);
        const id = evidenceId("excerpt", claim);
        legacy.sources[0].excerpts = [{ id, text: claim, requirementIds: legacy.requirements.map((r) => r.id) }];
        legacy.requirements.forEach((r) => { r.excerptIds = [id]; delete r.facets; });
        assert.equal(isDraftEvidence(legacy), true, "구버전 필드 부재는 손상이 아니다");
        const legacyRecord = createEvidenceRecord(legacy, keyword, claim, topic, uses.map((u) => ({ ...u, excerptId: id, claim })), 7);
        assert.ok(legacyRecord.gaps.some((gap) => gap.includes("퇴직연금계좌 일부 금액 이체")));
      }
      const legacy = structuredClone(collection);
      legacy.sources[0].excerpts.forEach((e) => { delete e.passage; });
      assert.deepEqual(createEvidenceRecord(legacy, keyword, body, topic, uses, 7).gaps, [], "온전한 구버전 인용은 유지한다");
    } else {
      assert.ok(notes.length);
      const housing = notes.find((note) => note.includes("85㎡") && note.includes("4억원"));
      assert.ok(housing, "주택 요건은 선택되지 않은 발췌에만 남겨 두지 않는다");
      assert.ok(uses.every((use) => !use.claim.includes("85㎡")), "대상자·혜택만 선택한 기존 재현 조건을 유지한다");
      assert.ok(source.excerpts.filter((e) => e.text.includes("총급여")).every((e) => e.passage?.requiredContext.includes(housing)));
      for (const omitted of [body.replace(housing, ""), body.replace(housing, housing.replace(" 또는 ", " 그리고 "))]) {
        const missingHousing = createEvidenceRecord(collection, keyword, omitted, topic, uses, 7);
        assert.match(missingHousing.gaps.join(" "), /적용 범위 안내/, "주택 조건 누락·OR 변경은 전체 요구사항 ID를 연결해도 차단한다");
        assert.match(evidenceIssuesForDraft({ title: keyword, bodyMd: omitted, topic, at,
          generationChoices: JSON.stringify({ evidence: { ...missingHousing, gaps: [] } }) }).join(" "), /적용 범위 안내/);
      }
      const withoutHousing = body.replace(housing, "");
      assert.doesNotMatch(withoutHousing, /85㎡|4억원/);
      assert.match(withoutHousing, /2024\.12\.31/);
      assert.deepEqual(createEvidenceRecord(collection, keyword, body, topic, uses, 7).gaps, [], "주택·대상자·혜택·날짜 안내를 모두 인용하면 승인한다");
      for (const altered of [body.replace(notes[0], ""), body.replace("2024.12.31.기준 주택 등기현황", "2026년 귀속 기준")]) {
        const missing = createEvidenceRecord(collection, keyword, altered, topic, uses, 7);
        assert.match(missing.gaps.join(" "), /적용 범위 안내/);
        assert.match(evidenceIssuesForDraft({ title: keyword, bodyMd: altered, topic, at,
          generationChoices: JSON.stringify({ evidence: { ...missing, gaps: [] } }) }).join(" "), /적용 범위 안내/);
      }
    }
  }
}

function runMarkdownEvidenceQuoteTests(): void {
  const topic = { title: "예금의 보호 조건", keyword: "예금자보호", category: "금융" };
  const quote = "동일한 금융회사 내에서 예금자 1인이 보호받을 수 있는 총금액입니다. 이때, 해당 금융회사에 대출이 있는 경우에는 예금에서 대출금을 먼저 상환시키고 남은 예금을 기준으로 보호합니다.";
  const note = "본 안내는 2024.12.31.기준 현황에 따른 안내입니다. 실제 위 요건에 따른 적용 대상인지 판단해야 합니다.";
  const at = new Date("2026-09-23T00:00:00.000Z");
  const { collection, uses } = createDraftEvidenceFixture(topic.title, quote, topic, at);
  collection.sources[0].excerpts[0].passage = { kind: "list", headings: ["보호 조건"], requiredContext: [note], whole: true };
  const validNote = `\n\n적용 범위에 관해서는 "${note}"라고 명시돼 있다.`;
  const check = (bodyMd: string, claim = quote) => createEvidenceRecord(collection, topic.title, bodyMd, topic,
    uses.map((use) => ({ ...use, claim })), 7);
  const outside = `원문은 "${quote}"라고 설명한다.`;
  for (const body of [
    `원문을 인용한다.\n\n:::quote\n${quote}\n:::\n\n이어서 해설한다.`,
    `::: quote\n${quote}\n:::`,
    `:::QUOTE\n${quote}\n:::`,
    `:::quote\n${quote}\n(공식 기관, 원문 안내)\n:::`,
    outside,
    `공식 안내는 “${quote}”라고 설명한다.`,
    `공식 안내는 「${quote}」라고 설명한다.`,
    `공식 안내는 『${quote}』라고 설명한다.`,
    `> ${quote.replace(" 이때,", "\n> 이때,")}`,
    `:::quote\n${quote.replace(" 이때,", "\n이때,")}\n:::`,
    `\`\`\`html\n<script>\n"${quote}"\n\`\`\`\n\n${outside}`,
    `:::quote\n\`\`\`text\n인용 근거로 쓰지 않는 코드 예시다.\n:::\n\`\`\`\n\n${quote}\n:::`,
  ]) {
    assert.deepEqual(check(body + validNote).gaps, [], body);
  }
  assert.match(mdToHtml(`:::quote\n${quote}\n:::`), /<blockquote/);
  assert.deepEqual(check(`:::quote\n${quote}\n(공식 기관, 원문 안내)\n:::\n\n:::quote\n${note}\n(공식 기관, 기준 안내)\n:::`).gaps, []);
  assert.ok(mdToHtml(outside).includes("&quot;"), "인라인 따옴표는 실제 본문에 표시된다");
  const first = quote.split(". ")[0] + ".";
  const changed = quote.replace("금융회사", "지점");
  for (const [body, claim] of [
    [`:::quote\n${first}\n:::`, first],
    [`원문은 "${first}"라고 설명한다.`, first],
    [`:::quote\n${changed}\n:::`, changed],
    [`원문은 “${changed}”라고 설명한다.`, changed],
    [`설명 문구 ${quote} 부연 문구`, quote],
    [`"${first}" 그리고 "${quote.slice(first.length).trim()}"`, quote],
    [`"${first} \`코드 예시\` ${quote.slice(first.length).trim()}"`, quote],
    [`${first}\n\n\`\`\`text\n코드 예시\n\`\`\`\n\n${quote.slice(first.length).trim()}`, quote],
    [`:::quote\n${quote}`, quote],
    [`"${quote}`, quote],
  ]) assert.ok(check(body + validNote, claim).gaps.length, "형식 지원으로 짧은 인용·범위 변경·분리된 단어를 승인하지 않는다");
  for (const body of [
    `\`\`\`text\n${quote}\n\`\`\``,
    `~~~~text\n:::quote\n${quote}\n:::\n~~~~`,
    `\`\`\`\`text\n\`\`\`\n${outside}\n\`\`\`\``,
    `\`\`\`text\n${quote}`,
    `> \`\`\`text\n> ${quote}\n> \`\`\``,
    `:::quote\n\`\`\`text\n${quote}\n\`\`\`\n:::`,
    `코드 예시는 \`${outside}\`이다.`,
    `코드 예시는 \`\`단일 \` 문자와 ${outside}\`\`이다.`,
    `<span title="${quote}">다른 글자</span>`,
    `<div hidden>\n\n${outside}\n\n</div>`,
    `<script>\n\n${outside}\n\n</script>`,
    `<!--\n\n${outside}\n\n-->`,
    `:::quote\n<span>${outside}</span>\n:::`,
    `# ${outside}`,
    `![${outside}](/image.png)`,
    `[다른 글자](/guide "${quote}")`,
  ]) assert.ok(check(body + validNote).gaps.length, "코드·HTML·제목·속성은 본문 인용이 아니다");
  for (const hiddenNote of [`\`\`\`\n${note}\n\`\`\``, `<div hidden>${note}</div>`, `\`${note}\``]) {
    assert.match(check(`${outside}\n\n${hiddenNote}`).gaps.join(" "), /적용 범위 안내/, "공동 조건도 실제 본문 인용이어야 한다");
  }
  const heldBody = `:::quote\n${first}\n:::${validNote}`;
  const held = check(heldBody, first);
  assert.ok(evidenceIssuesForDraft({ title: topic.title, bodyMd: heldBody, topic, at,
    generationChoices: JSON.stringify({ evidence: { ...held, gaps: [] } }) }).length, "저장된 gaps가 없어도 공통 검사는 온전한 단위를 요구한다");
  const secondQuote = "원금과 소정이자를 합하여 1인당 1억원까지만 보호되며 초과금액은 보호되지 않습니다.";
  const secondId = evidenceId("excerpt", secondQuote);
  collection.sources[0].excerpts.push({ id: secondId, text: secondQuote, requirementIds: [uses[0].requirementId] });
  collection.requirements[0].excerptIds.push(secondId);
  const combinedUses = [...uses, { ...uses[0], excerptId: secondId, claim: secondQuote }];
  const combinedBody = `공식 안내는 "${quote}"라고 설명한다. 이어서 "${secondQuote}"라고 명시한다.${validNote}`;
  assert.deepEqual(createEvidenceRecord(collection, topic.title, combinedBody, topic, combinedUses, 7).gaps, [], "한 문단의 서로 다른 온전한 인용도 각각 연결한다");
}

export async function runDraftEvidenceApiTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR, "격리 DB가 있어야 API 테스트를 실행합니다.");
  assert.notEqual(path.resolve(process.env.NAVER_BLOG_DATA_DIR), path.resolve(process.cwd(), "data"));
  const { db } = await import("../src/lib/db");
  const { SQL_NOW } = await import("../src/lib/kst");
  const { GET, PATCH } = await import("../src/app/api/drafts/[id]/route");
  const { POST } = await import("../src/app/api/drafts/[id]/evidence/route");
  const { currentDraftImageOperation, tryAcquireDraftImageLock, releaseDraftImageLock } = await import("../src/lib/draft-image-lock");
  const { getSetting, setSetting } = await import("../src/lib/settings-store");
  const conn = db();
  const topic = { title: "예금 조건 안내", keyword: "예금", category: "금융" };
  const body = "예금의 조건은 약관에서 확인한다.";
  const other = { contentRepair: { schemaVersion: 1, records: [] }, extra: { preserved: true } };
  const topicId = Number(conn.prepare(`INSERT INTO topics(title,keyword,category,status,created_at)
    VALUES (?,?,?,'review',${SQL_NOW})`).run(topic.title, topic.keyword, topic.category).lastInsertRowid);
  const initial = evidenceChoicesForFixture(topic.title, body, topic, JSON.stringify(other));
  const draftId = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generation_choices,generated_at,updated_at)
    VALUES (?,?,?,?,${SQL_NOW},${SQL_NOW})`).run(topicId, topic.title, body, initial).lastInsertRowid);
  const params = { params: Promise.resolve({ id: String(draftId) }) };
  const url = `http://localhost/api/drafts/${draftId}`;
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  let document = "<html><title>테스트 빈 문서</title><body>원문 없음</body></html>";
  let duringFetch: (() => void) | undefined;
  const mockFetch = async () => {
    fetches++;
    assert.ok(currentDraftImageOperation(draftId));
    const action = duringFetch;
    duringFetch = undefined;
    action?.();
    return new Response(document, { headers: { "content-type": "text/html" } });
  };
  globalThis.fetch = mockFetch;
  const row = () => conn.prepare("SELECT * FROM drafts WHERE id=?").get(draftId) as { body_md: string; generation_choices: string };
  const get = async () => (await GET(new Request(url), params)).json() as Promise<{ revision: string; evidenceIssues: string[] }>;
  const post = (payload: unknown) => POST(new Request(`${url}/evidence`, { method: "POST", body: JSON.stringify(payload) }), params);
  try {
    const before = row();
    const loaded = await get();
    assert.deepEqual(loaded.evidenceIssues, []);
    assert.equal(fetches, 0);
    assert.deepEqual(row(), before);
    assert.equal((await PATCH(new Request(url, { method: "PATCH", body: JSON.stringify({ body_md: "다른 내용" }) }), params)).status, 409);
    assert.equal((await post({ expectedRevision: "old" })).status, 409);
    assert.equal((await post({ expectedRevision: loaded.revision, uses: [] })).status, 400);
    for (const injected of [{ evidenceRecheck: { inputKey: "client-forged" } },
      { generation_choices: JSON.stringify({ evidenceRecheck: { inputKey: "client-forged" } }) }]) {
      // 기존 PATCH는 알 수 없는 필드를 무시하지만 저장 허용 목록 밖의 표식은 쓰지 않는다.
      assert.equal((await PATCH(new Request(url, { method: "PATCH", body: JSON.stringify({ expectedRevision: loaded.revision, ...injected }) }), params)).status, 200);
      assert.equal((await post({ expectedRevision: loaded.revision, ...injected })).status, 400);
      assert.deepEqual(row(), before, "클라이언트가 재확인 출처 기록을 주입할 수 없다");
    }
    assert.equal((await post({ expectedRevision: loaded.revision, sourceUrls: ["https://example.com/"] })).status, 400);
    assert.equal(fetches, 0);
    for (const status of ["processing", "submitted", "submitted_unverified"]) {
      conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at) VALUES (?, '2030-01-01 10:00:00','morning',?,${SQL_NOW})`).run(draftId, status);
      assert.equal((await post({ expectedRevision: loaded.revision })).status, 409);
      assert.equal((await post({ expectedRevision: loaded.revision, retryGeneration: true })).status, 409);
      assert.equal(fetches, 0);
      assert.deepEqual(row(), before);
      conn.prepare("DELETE FROM publish_schedules WHERE draft_id=?").run(draftId);
    }
    // 재작성 대기는 별도 명시적 요청이다. 원문 조회 없이 상태만 바꾸고 모든 원고 자료를 보존한다.
    assert.equal((await post({ retryGeneration: true })).status, 400);
    assert.equal((await post({ expectedRevision: "stale", retryGeneration: true })).status, 409);
    assert.equal((await post({ expectedRevision: loaded.revision, retryGeneration: "true" })).status, 400);
    assert.equal((await post({ expectedRevision: loaded.revision, retryGeneration: true, sourceUrls: [] })).status, 400);
    const lease = tryAcquireDraftImageLock(draftId, "테스트 이미지 작업");
    assert.ok(lease);
    try {
      assert.equal((await post({ expectedRevision: loaded.revision, retryGeneration: true })).status, 409);
    } finally { releaseDraftImageLock(lease); }
    conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
      VALUES (?, '2030-01-01 10:00:00','morning','pending',${SQL_NOW})`).run(draftId);
    const pendingBefore = conn.prepare("SELECT * FROM publish_schedules WHERE draft_id=?").get(draftId);
    assert.equal((await post({ expectedRevision: loaded.revision, retryGeneration: true })).status, 409);
    assert.deepEqual(conn.prepare("SELECT * FROM publish_schedules WHERE draft_id=?").get(draftId), pendingBefore);
    conn.prepare("DELETE FROM publish_schedules WHERE draft_id=?").run(draftId);
    const newer = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generated_at,updated_at)
      VALUES (?, '새 원고', '다른 원고다.',${SQL_NOW},${SQL_NOW})`).run(topicId).lastInsertRowid);
    assert.equal((await post({ expectedRevision: loaded.revision, retryGeneration: true })).status, 409);
    conn.prepare("DELETE FROM drafts WHERE id=?").run(newer);
    conn.prepare(`INSERT INTO draft_body_images(draft_id,payload,generated_at) VALUES (?, ?,${SQL_NOW})`)
      .run(draftId, JSON.stringify({ images: [{ sectionIndex: -1, status: "done", imageUrl: "/test-preserved.png" }] }));
    const imagesBefore = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(draftId);
    for (const [status, choices] of [["review", null], ["review_done", initial]] as const) {
      conn.prepare("UPDATE topics SET status=? WHERE id=?").run(status, topicId);
      conn.prepare("UPDATE drafts SET body_md=?,generation_choices=? WHERE id=?").run("근거 연결이 없는 기존 본문이다.", choices, draftId);
      const preserved = row();
      const topicBefore = conn.prepare("SELECT * FROM topics WHERE id=?").get(topicId) as Record<string, unknown>;
      const retry = await post({ expectedRevision: (await get()).revision, retryGeneration: true });
      assert.equal(retry.status, 200);
      const retryResult = await retry.json() as { queuedForGeneration: boolean; topic_status: string; message: string };
      assert.equal(retryResult.queuedForGeneration, true);
      assert.equal(retryResult.topic_status, "queued");
      assert.match(retryResult.message, /기존 본문·근거·이미지는 유지/);
      assert.deepEqual(row(), preserved);
      assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(draftId), imagesBefore);
      assert.deepEqual(conn.prepare("SELECT * FROM topics WHERE id=?").get(topicId), { ...topicBefore, status: "queued" });
      assert.equal((await post({ expectedRevision: (await get()).revision, retryGeneration: true })).status, 409);
      assert.equal(currentDraftImageOperation(draftId), undefined);
    }
    assert.equal(fetches, 0);
    conn.prepare("UPDATE drafts SET body_md=?,generation_choices=? WHERE id=?").run(body, initial, draftId);
    conn.prepare("UPDATE topics SET status='review' WHERE id=?").run(topicId);
    conn.prepare("DELETE FROM draft_body_images WHERE draft_id=?").run(draftId);
    const response = await post({ expectedRevision: loaded.revision });
    assert.equal(response.status, 200);
    const result = await response.json() as { queuedForGeneration: boolean; evidenceIssues: string[] };
    assert.equal(result.queuedForGeneration, false);
    assert.ok(result.evidenceIssues.length);
    assert.equal(row().body_md, body);
    const persisted = JSON.parse(row().generation_choices);
    delete persisted.evidence;
    assert.deepEqual(persisted, other);
    assert.equal(currentDraftImageOperation(draftId), undefined);

    // recoveryPending·evidence·cache 중 최신 수집의 성공 HTML은 발췌가 없어도 첫 명시 URL로 다시 읽는다.
    const previousRecord = parseEvidenceRecord(row().generation_choices)!;
    previousRecord.collection.collectedAt = new Date(Date.now() - 180_000).toISOString();
    const pendingCollection = structuredClone(previousRecord.collection);
    pendingCollection.collectedAt = new Date(Date.now() - 120_000).toISOString();
    const cacheCollection = structuredClone(previousRecord.collection);
    cacheCollection.collectedAt = new Date(Date.now() - 60_000).toISOString();
    const unknown = { value: null, raw: null };
    const zeroExcerptUrl = "https://www.fsc.go.kr/no010101/retrieved-zero-excerpt";
    const unsupportedUrl = "https://www.fsc.go.kr/no010101/unsupported-prior";
    const unavailableUrl = "https://www.fsc.go.kr/no010101/unavailable-prior";
    cacheCollection.sources.unshift(
      { id: evidenceId("source", zeroExcerptUrl), url: zeroExcerptUrl, requestedUrl: zeroExcerptUrl, publisher: "금융위원회",
        title: "이전 HTML", retrievedAt: cacheCollection.collectedAt, status: "retrieved", documentStatus: "final",
        publishedOn: unknown, effectiveOn: unknown, applicablePeriod: unknown, excerpts: [] },
      { id: evidenceId("source", unsupportedUrl), url: unsupportedUrl, requestedUrl: unsupportedUrl, publisher: "금융위원회",
        title: "지원하지 않는 이전 자료", retrievedAt: cacheCollection.collectedAt, status: "unsupported", documentStatus: "unknown",
        publishedOn: unknown, effectiveOn: unknown, applicablePeriod: unknown, excerpts: [] },
      { id: evidenceId("source", unavailableUrl), url: unavailableUrl, requestedUrl: unavailableUrl, publisher: "금융위원회",
        title: "읽지 못한 이전 자료", retrievedAt: cacheCollection.collectedAt, status: "unavailable", documentStatus: "unknown",
        publishedOn: unknown, effectiveOn: unknown, applicablePeriod: unknown, excerpts: [] },
    );
    assert.equal(isDraftEvidence(cacheCollection), true);
    const recoveryKey = `api-source-priority-${draftId}`;
    const priorityChoices = JSON.stringify({ ...other, evidence: previousRecord,
      recoveryPending: { cause: "source_gap", reasons: ["원문 부족"], collection: pendingCollection } });
    conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?").run(priorityChoices, draftId);
    conn.prepare(`INSERT INTO recovery_sessions(input_key,draft_id,topic_id,draft_ids,original_json,attempts_json,cache_json,status,reasons_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'[]',?,'held','[]',${SQL_NOW},${SQL_NOW})`)
      .run(recoveryKey, draftId, topicId, JSON.stringify([draftId]), JSON.stringify({}), JSON.stringify({ collection: cacheCollection }));
    const requestedUrls: string[] = [];
    globalThis.fetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(document, { headers: { "content-type": "text/html" } });
    };
    const priorityResponse = await post({ expectedRevision: (await get()).revision });
    assert.equal(priorityResponse.status, 200);
    assert.equal(requestedUrls[0], zeroExcerptUrl, "최신 수집의 발췌 없는 성공 HTML을 먼저 재조회한다");
    assert.ok(!requestedUrls.slice(0, 1).includes(unsupportedUrl));
    assert.ok(!requestedUrls.slice(0, 1).includes(unavailableUrl));
    conn.prepare("DELETE FROM recovery_sessions WHERE input_key=?").run(recoveryKey);
    globalThis.fetch = mockFetch;

    // 오래된 순서의 무관한 HTML이 상한을 채워도, 관련 원문과 미지원 PDF 탐색 자리는 먼저 확보한다.
    const rankTopic = { title: "코스피 상장 통계 확인", keyword: "코스피 상장", category: "국내주식" };
    const rankContext = {
      version: 1, createdAt: "2026-09-23T03:00:00.000Z", topic: rankTopic,
      brief: { kind: "search", reader: "시장 통계를 확인하는 독자", question: "코스피 상장 통계와 신규 상장 구분은 무엇인가?",
        answerScope: ["코스피 상장 통계 수치", "코스피 신규 상장 구분"], exclude: [],
        evidenceNeeded: ["한국거래소 코스피 상장 통계 원문", "한국거래소 코스피 신규 상장 보고서"] },
      volume: { status: "unavailable", query: rankTopic.keyword, matchedKeyword: null, pc: null, mobile: null,
        monthlyTotal: null, adCompetition: null, fetchedAt: null, reason: "격리 테스트" },
      blogTitles: { status: "unavailable", query: rankTopic.keyword, titles: [], opportunityScore: null,
        summary: "격리 테스트", sampleCount: 0, fetchedAt: null },
      sources: [],
    } as const;
    const firstRequirement = rankContext.brief.answerScope[0];
    const secondRequirement = rankContext.brief.answerScope[1];
    const firstRequirementId = evidenceId("requirement", firstRequirement);
    const secondRequirementId = evidenceId("requirement", secondRequirement);
    const relevantHtml = "https://global.krx.co.kr/contents/GLB/05/0501/0501010000/krx-kospi-listing-statistics.html";
    const relevantPdf = "https://global.krx.co.kr/contents/GLB/99/kospi-new-listing-report.pdf";
    const relevantExcerpt = "코스피 상장 통계 수치는 한국거래소의 공식 집계 기준으로 구분한다.";
    const relevantExcerptId = evidenceId("excerpt", relevantExcerpt);
    const rankedSource = (sourceUrl: string, sourceTitle: string): DraftEvidence["sources"][number] => ({
      id: evidenceId("source", sourceUrl), url: sourceUrl, requestedUrl: sourceUrl, publisher: "금융위원회", title: sourceTitle,
      retrievedAt: rankContext.createdAt, status: "retrieved", documentStatus: "final",
      publishedOn: unknown, effectiveOn: unknown, applicablePeriod: unknown, excerpts: [],
    });
    const irrelevant = Array.from({ length: 6 }, (_, index) => rankedSource(`https://www.fsc.go.kr/no010101/irrelevant-${index + 1}`, `무관한 금융 안내 ${index + 1}`));
    const relevantSource: DraftEvidence["sources"][number] = {
      ...rankedSource(relevantHtml, "코스피 상장 통계"), publisher: "한국거래소",
      excerpts: [{ id: relevantExcerptId, text: relevantExcerpt, requirementIds: [firstRequirementId] }],
    };
    const pdfSource: DraftEvidence["sources"][number] = {
      ...rankedSource(relevantPdf, "코스피 신규 상장 보고서"), publisher: "한국거래소", status: "unsupported", format: "pdf",
      documentStatus: "unknown",
    };
    const irrelevantDiscovery = [
      { ...rankedSource("https://www.fsc.go.kr/no010101/irrelevant-attachment", "무관한 첨부"), status: "unsupported" as const },
      { ...rankedSource("https://www.fsc.go.kr/no010101/irrelevant-unavailable", "무관한 미응답 자료"), status: "unavailable" as const },
    ];
    const rankCollection: DraftEvidence = {
      schemaVersion: 2, collectedAt: rankContext.createdAt, collectedOn: "2026-09-23",
      request: { title: rankTopic.title, keyword: rankTopic.keyword, category: rankTopic.category,
        question: rankContext.brief.question, requirements: [...rankContext.brief.answerScope], kind: "search", requestedPeriod: null },
      requirements: [
        { id: firstRequirementId, text: firstRequirement, status: "available", sourceIds: [relevantSource.id], excerptIds: [relevantExcerptId] },
        { id: secondRequirementId, text: secondRequirement, status: "missing", sourceIds: [], excerptIds: [] },
      ],
      sources: [...irrelevant, relevantSource, ...irrelevantDiscovery, pdfSource], status: "insufficient", failures: [], timeSensitive: false,
    };
    assert.equal(isDraftEvidence(rankCollection), true);
    const rankTopicWithContext = { ...rankTopic, recommendation_context: JSON.stringify(rankContext) };
    const rankChoices = JSON.stringify({ ...other,
      evidence: createEvidenceRecord(rankCollection, rankTopic.title, body, rankTopicWithContext, [], 7) });
    const choicesBeforeRank = row().generation_choices;
    const settingBefore = getSetting("evidence_source_limit");
    const clientIdBefore = process.env.NAVER_CLIENT_ID;
    const clientSecretBefore = process.env.NAVER_CLIENT_SECRET;
    try {
      setSetting("evidence_source_limit", "6");
      delete process.env.NAVER_CLIENT_ID;
      delete process.env.NAVER_CLIENT_SECRET;
      conn.prepare("UPDATE topics SET title=?,keyword=?,category=?,recommendation_context=? WHERE id=?")
        .run(rankTopic.title, rankTopic.keyword, rankTopic.category, rankTopicWithContext.recommendation_context, topicId);
      conn.prepare("UPDATE drafts SET title=?,body_md=?,generation_choices=? WHERE id=?").run(rankTopic.title, body, rankChoices, draftId);
      const rankedRequests: string[] = [];
      globalThis.fetch = async (input) => {
        rankedRequests.push(String(input));
        if (String(input) === relevantPdf) return new Response("not-pdf", { headers: { "content-type": "application/pdf" } });
        return new Response("<article><h1>격리 원문</h1><p>이 문서는 네트워크 없이 출처 조회 순서만 확인하기 위한 충분히 긴 테스트 본문이다.</p></article>",
          { headers: { "content-type": "text/html" } });
      };
      const rankedResponse = await post({ expectedRevision: (await get()).revision });
      assert.equal(rankedResponse.status, 200);
      assert.equal(rankedRequests.length, 6, "설정된 원문 조회 상한만 사용한다");
      assert.equal(rankedRequests[0], relevantHtml, "발췌가 있는 관련 HTML을 오래된 배열 순서보다 먼저 읽는다");
      assert.equal(rankedRequests[5], relevantPdf, "누락 요구사항과 관련된 미지원 PDF에 탐색 한 자리를 남긴다");
      assert.ok(!rankedRequests.includes(irrelevantDiscovery[0].url), "관련 없는 미지원 문서는 관련 discovery보다 뒤에 둔다");
      assert.ok(!rankedRequests.includes(irrelevantDiscovery[1].url), "관련 없는 조회 실패 문서는 관련 discovery보다 뒤에 둔다");
      assert.ok(!rankedRequests.includes(irrelevant[4].url));
      assert.ok(!rankedRequests.includes(irrelevant[5].url));
    } finally {
      if (settingBefore === null) conn.prepare("DELETE FROM settings WHERE key='evidence_source_limit'").run();
      else setSetting("evidence_source_limit", settingBefore);
      if (clientIdBefore === undefined) delete process.env.NAVER_CLIENT_ID; else process.env.NAVER_CLIENT_ID = clientIdBefore;
      if (clientSecretBefore === undefined) delete process.env.NAVER_CLIENT_SECRET; else process.env.NAVER_CLIENT_SECRET = clientSecretBefore;
      conn.prepare("UPDATE topics SET title=?,keyword=?,category=?,recommendation_context=NULL WHERE id=?")
        .run(topic.title, topic.keyword, topic.category, topicId);
      conn.prepare("UPDATE drafts SET title=?,body_md=?,generation_choices=? WHERE id=?").run(topic.title, body, choicesBeforeRank, draftId);
      globalThis.fetch = mockFetch;
    }

    const savedChoices = row().generation_choices;
    duringFetch = () => conn.prepare("UPDATE drafts SET tags='concurrent' WHERE id=?").run(draftId);
    assert.equal((await post({ expectedRevision: (await get()).revision })).status, 409);
    assert.equal(row().generation_choices, savedChoices);
    assert.equal(currentDraftImageOperation(draftId), undefined);
    duringFetch = () => conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
      VALUES (?, '2030-01-01 10:00:00','morning','processing',${SQL_NOW})`).run(draftId);
    assert.equal((await post({ expectedRevision: (await get()).revision })).status, 409);
    assert.equal(row().generation_choices, savedChoices);
    conn.prepare("DELETE FROM publish_schedules WHERE draft_id=?").run(draftId);
    const edited = await PATCH(new Request(url, { method: "PATCH", body: JSON.stringify({ expectedRevision: (await get()).revision, body_md: "예금의 조건은 달라졌다." }) }), params);
    assert.equal(edited.status, 200);
    assert.equal(row().generation_choices, savedChoices);
    assert.ok((await get()).evidenceIssues.length);

    // 새 근거를 확보해도 이미 바뀐 본문의 연결 승인은 두 번째 재조회로 지워지지 않는다.
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await post({ expectedRevision: (await get()).revision })).status, 200);
      assert.match((await get()).evidenceIssues.join(" "), /변경/);
    }

    // 빈 보류 원고는 필수 원문 확보 뒤에만 queued로 보낸다. 여기서 본문·이미지를 생성하지 않는다.
    const queuedTopic = { title: "청약통장 해지 납입 이력", keyword: "청약통장", category: "금융" };
    conn.prepare("UPDATE topics SET title=?,keyword=?,status='review' WHERE id=?").run(queuedTopic.title, queuedTopic.keyword, topicId);
    conn.prepare("UPDATE drafts SET title=?,body_md='',generation_choices=? WHERE id=?")
      .run(queuedTopic.title, evidenceChoicesForFixture(queuedTopic.title, "", queuedTopic), draftId);
    document = "<html><title>청약통장 해지 납입 이력 안내</title><body><article><p>청약통장 해지 뒤에는 기존 납입 이력을 그대로 인정하지 않으며, 다시 가입한 통장의 납입 이력은 새로 산정한다.</p></article></body></html>";
    const queueResponse = await post({ expectedRevision: (await get()).revision });
    assert.equal(queueResponse.status, 200);
    const queueResult = await queueResponse.json() as { queuedForGeneration: boolean; sourceRevalidated: boolean; revalidatedForRecovery: unknown };
    assert.equal(queueResult.queuedForGeneration, true, JSON.stringify(queueResult));
    assert.equal(queueResult.sourceRevalidated, false);
    assert.equal(queueResult.revalidatedForRecovery, null);
    assert.equal(JSON.parse(row().generation_choices).evidenceRecheck, undefined);
    assert.equal(row().body_md, "");
    assert.equal((conn.prepare("SELECT status FROM topics WHERE id=?").get(topicId) as { status: string }).status, "queued");

    const refreshedCollection = parseEvidenceRecord(row().generation_choices)!.collection;
    const source = refreshedCollection.sources.find((s) => s.excerpts.length)!;
    const excerpt = source.excerpts[0];
    const sourceUses = excerpt.requirementIds.map((requirementId) => ({ requirementId, sourceId: source.id, excerptId: excerpt.id, claim: excerpt.text }));
    const linked = createEvidenceRecord(refreshedCollection, queuedTopic.title, excerpt.text, queuedTopic, sourceUses, 7);
    conn.prepare("UPDATE drafts SET body_md=?,generation_choices=? WHERE id=?").run(excerpt.text, JSON.stringify({ ...other, evidence: linked }), draftId);
    conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(topicId);
    conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
      VALUES (?, '2030-01-01 10:00:00','morning','pending',${SQL_NOW})`).run(draftId);
    const sibling = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generated_at,updated_at)
      VALUES (?, '새 원고', '예약과 다른 원고다.',${SQL_NOW},${SQL_NOW})`).run(topicId).lastInsertRowid);
    const readyResponse = await post({ expectedRevision: (await get()).revision });
    assert.equal(readyResponse.status, 200);
    assert.deepEqual((await readyResponse.json() as { evidenceIssues: string[] }).evidenceIssues, []);
    assert.equal((conn.prepare("SELECT status FROM publish_schedules WHERE draft_id=?").get(draftId) as { status: string }).status, "pending");
    assert.equal((conn.prepare("SELECT body_md FROM drafts WHERE id=?").get(sibling) as { body_md: string }).body_md, "예약과 다른 원고다.");
    document = "<html><title>빈 원문</title><body>없음</body></html>";
    assert.equal((await post({ expectedRevision: (await get()).revision })).status, 200);
    assert.equal((conn.prepare("SELECT status FROM publish_schedules WHERE draft_id=?").get(draftId) as { status: string }).status, "failed");
    assert.equal((conn.prepare("SELECT status FROM topics WHERE id=?").get(topicId) as { status: string }).status, "review");
  } finally {
    globalThis.fetch = originalFetch;
    conn.prepare("DELETE FROM topics WHERE id=?").run(topicId);
  }
  await runEvidenceDateRefreshTests();
}

// 실제 수집·출처 합성 결과를 수동 재조회와 자동 복구에 함께 넣는다. 공급자는 모두 픽스처다.
async function runEvidenceDateRefreshTests(): Promise<void> {
  const { db } = await import("../src/lib/db");
  const { POST } = await import("../src/app/api/drafts/[id]/evidence/route");
  const { GET } = await import("../src/app/api/drafts/[id]/route");
  const { recoverDraft } = await import("../src/lib/draft-recovery");
  const { recoveryImageSourceKey } = await import("../src/lib/recovery-model");
  const { dataPath } = await import("../src/lib/data-path");
  const { SQL_NOW, kstStamp } = await import("../src/lib/kst");
  const { getSetting, setSetting } = await import("../src/lib/settings-store");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { TINY_PNG } = await import("./image-fixture");
  const conn = db();
  const settings = ["draft_staleness_days", "recovery_per_run", "recovery_collect_max_attempts", "recovery_write_max_attempts", "recovery_images_max_attempts"];
  const savedSettings = settings.map((key) => [key, getSetting(key)] as const);
  const originalFetch = globalThis.fetch;
  const ids: number[] = [];
  const sourceUrl = "https://www.nts.go.kr/guide/date-refresh";
  const quote = "청약통장 소득 요건은 연소득 5000만원 이하이다. 청약통장 가입자는 해당 소득 요건에 맞는 증빙을 제출해야 한다.";
  const document = (field: string) => `<html><head><meta name="date" content="${field === "publishedOn" ? "2025-01-02" : "2025-01-01"}"></head><article><h1>청약통장 소득 요건</h1><p>${quote}</p><p>시행일: ${field === "effectiveOn" ? "2025-02-02" : "2025-02-01"}</p><p>${field === "applicablePeriod" ? "2024" : "2025"}년 귀속</p></article></html>`;
  const response = (html: string) => new Response(html, { headers: { "content-type": "text/html" } });
  try {
    settings.forEach((key) => setSetting(key, key === "draft_staleness_days" ? "7" : "1"));
    for (const mode of ["manual", "recovery"] as const) for (const field of ["retrievedAt", "publishedOn", "effectiveOn", "applicablePeriod", ...(mode === "recovery" ? ["candidate", "source-gap"] : [])]) {
      const topic = { title: "청약통장 소득 요건", keyword: "청약통장", category: "금융" };
      const topicId = Number(conn.prepare(`INSERT INTO topics(title,keyword,category,status,created_at) VALUES (?,?,?,'scheduled',${SQL_NOW})`)
        .run(topic.title, topic.keyword, topic.category).lastInsertRowid);
      ids.push(topicId);
      const now = new Date();
      const collect = (html: string, today = now) => collectDraftEvidence({ ...topic, today, sourceUrls: [sourceUrl] },
        { credentials: null, fetch: async () => response(html) });
      const old = await collect(document("old"), new Date(now.getTime() - 8 * 86_400_000));
      assert.equal(old.status, "ready");
      const uses = old.requirements.map((r) => ({ requirementId: r.id, sourceId: r.sourceIds[0], excerptId: r.excerptIds[0], claim: quote }));
      const body = appendEvidenceCitations(quote, old, uses);
      const previous = field === "source-gap" ? await collect("<article><p>청약통장 소득 요건은 첨부파일을 확인하시기 바랍니다. 자세한 소득 요건 안내는 첨부 PDF에 수록되어 있습니다.</p></article>") : old;
      if (field === "source-gap") assert.equal(previous.status, "insufficient");
      const choices = JSON.stringify({ evidence: createEvidenceRecord(previous, topic.title, body, topic, uses, 7) });
      const draftId = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generation_choices,generated_at,updated_at) VALUES (?,?,?,?,${SQL_NOW},${SQL_NOW})`)
        .run(topicId, topic.title, body, choices).lastInsertRowid);
      const directory = dataPath("thumbnails", String(draftId));
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "date-fixture.png"), TINY_PNG);
      const imagePayload = (bodyMd: string) => ({ generatedAt: now.toISOString(), sourceKey: recoveryImageSourceKey(topic.title, bodyMd),
        images: [{ sectionIndex: -1, heading: "대표", status: "done" as const, imageUrl: `/api/drafts/${draftId}/thumbnails/images/date-fixture.png` }] });
      conn.prepare(`INSERT INTO draft_body_images(draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})`).run(draftId, JSON.stringify(imagePayload(body)));
      conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at) VALUES (?,?,'morning','pending',${SQL_NOW})`)
        .run(draftId, kstStamp(new Date(now.getTime() + 60_000)));
      const row = () => conn.prepare("SELECT * FROM drafts WHERE id=?").get(draftId) as { body_md: string; generation_choices: string };
      const images = () => conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(draftId) as { payload: string };
      const imagesBefore = images();
      const updated = await collect(document(field === "candidate" ? "effectiveOn" : field));
      assert.equal(updated.status, "ready");
      assert.equal(updated.sources[0].id, old.sources[0].id);
      assert.deepEqual(updated.sources[0].excerpts, old.sources[0].excerpts, "날짜 메타데이터만 달라지는 원문이다");
      const changedDate = !["retrievedAt", "source-gap"].includes(field);
      const shouldHold = changedDate && field !== "candidate";
      if (mode === "manual") {
        const params = { params: Promise.resolve({ id: String(draftId) }) };
        const url = `http://localhost/api/drafts/${draftId}`;
        const { revision } = await (await GET(new Request(url), params)).json() as { revision: string };
        globalThis.fetch = async () => response(document(field));
        const rechecked = await POST(new Request(`${url}/evidence`, { method: "POST", body: JSON.stringify({ expectedRevision: revision }) }), params);
        assert.equal(rechecked.status, 200);
        const result = await rechecked.json() as { evidenceIssues: string[] };
        if (shouldHold) assert.match(result.evidenceIssues.join(" "), /출처.*날짜/);
        else assert.deepEqual(result.evidenceIssues, []);
      } else {
        globalThis.fetch = async () => { assert.fail("복구는 주입한 공급자만 사용한다"); };
        const events: string[] = [];
        const before = row();
        const result = await recoverDraft(draftId, {}, {
          collect: async () => { events.push("collect"); return updated; },
          write: async (input) => {
            events.push("write");
            if (changedDate) assert.match(input.feedback.reasons.join(" "), /출처.*날짜/);
            assert.deepEqual(row(), before);
            assert.deepEqual(images(), imagesBefore);
            const bodyMd = field === "candidate" || field === "source-gap" ? appendEvidenceCitations(quote, updated, uses) : body;
            return { title: topic.title, bodyMd, topic, tags: "", metaDescription: "",
              choices: JSON.stringify({ evidence: createEvidenceRecord(updated, topic.title, bodyMd, topic, uses, 7) }) };
          },
          images: async (input) => {
            events.push("images");
            assert.ok(field === "candidate" || field === "source-gap", "날짜가 틀린 후보에는 이미지 작업을 시작하지 않는다");
            assert.deepEqual(row(), before);
            return imagePayload(input.candidate.bodyMd);
          },
        });
        assert.equal(result.status, shouldHold ? "held" : "ready", `${field}: ${result.reasons.join(" ")}`);
        assert.deepEqual(events, shouldHold ? ["collect", "write"] : field === "retrievedAt" ? ["collect"] : ["collect", "write", "images"]);
        if (shouldHold) assert.deepEqual(row(), before, "잘못된 날짜 후보가 원고·기록을 덮지 않는다");
      }
      assert.equal((conn.prepare("SELECT status FROM publish_schedules WHERE draft_id=?").get(draftId) as { status: string }).status,
        shouldHold ? "failed" : "pending");
      if (field !== "candidate" && field !== "source-gap") {
        assert.equal(row().body_md, body);
        // 복구 설치 시각은 갱신될 수 있지만 이미지 내용·원본 키·파일은 같아야 한다.
        if (mode === "recovery" && field === "retrievedAt") assert.equal(images().payload, imagesBefore.payload);
        else assert.deepEqual(images(), imagesBefore);
        assert.deepEqual(await readFile(path.join(directory, "date-fixture.png")), TINY_PNG);
      }
      if (!shouldHold) assert.deepEqual(evidenceIssuesForDraft({ title: topic.title, bodyMd: row().body_md,
        generationChoices: row().generation_choices, topic }), []);
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of savedSettings) {
      if (value === null) conn.prepare("DELETE FROM settings WHERE key=?").run(key);
      else setSetting(key, value);
    }
    for (const id of ids) {
      conn.prepare("DELETE FROM recovery_sessions WHERE topic_id=?").run(id);
      conn.prepare("DELETE FROM topics WHERE id=?").run(id);
    }
  }
}
