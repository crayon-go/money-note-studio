import { canonicalEvidenceUrl, evidenceId, isDraftEvidence, type DraftEvidence } from "./evidence-contract";
import { repairReaderPerspective } from "./content-repair-rules";
import { parseRecommendationContext } from "./topic-editorial";
import { splitBodyForImages } from "./markdown";
import { evidenceTerms, matchesEvidenceRequirement, withoutAttachmentGuidance } from "./evidence-matching";

export interface EvidenceUse {
  requirementId: string;
  sourceId: string;
  excerptId: string;
  claim: string;
}

export interface EvidenceTopic {
  title: string;
  keyword: string | null;
  category: string;
  recommendation_context?: string | null;
}

export interface EvidenceRecord {
  schemaVersion: 1;
  collection: DraftEvidence;
  binding: { contentHash: string; topicKey: string };
  uses: EvidenceUse[];
  gaps: string[];
  expiresAt: string | null;
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const use = (v: unknown): v is EvidenceUse => object(v) &&
  [v.requirementId, v.sourceId, v.excerptId, v.claim].every(text);

// 의미·수치·URL은 지우지 않는다. 독자 안내 교정은 기존 순수 규칙만 적용한다.
function plain(value: string): string {
  return value.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1").replace(/^#{1,6}\s+/gm, "").replace(/\s+/g, " ").trim();
}

export function evidenceContentHash(title: string, bodyMd: string): string {
  // URL·코드·문단 경계를 지우지 않는다. 허용된 교정이어도 이미지 조각이 옮겨지면 다른 원고다.
  return evidenceId("excerpt", JSON.stringify([title, repairReaderPerspective(bodyMd),
    splitBodyForImages(bodyMd).map((segment) => [segment.sectionIndex, segment.isClosing, repairReaderPerspective(segment.md)])]));
}

export function evidenceTopicKey(topic: EvidenceTopic): string {
  const context = parseRecommendationContext(topic.recommendation_context);
  if (context && (context.topic.title !== topic.title || context.topic.keyword !== topic.keyword || context.topic.category !== topic.category)) {
    throw new Error("추천 질문과 현재 주제가 달라 원문 근거를 다시 확인해야 합니다.");
  }
  const brief = context?.brief;
  return evidenceId("requirement", JSON.stringify([
    topic.title, topic.keyword, topic.category,
    brief ? [brief.kind, brief.reader, brief.question, brief.answerScope, brief.exclude, brief.evidenceNeeded,
      brief.followUp ? [brief.followUp.previousTopicId, brief.followUp.changedAnswer, brief.followUp.sourceUrl] : null] : null,
  ]));
}

export function parseEvidenceRecord(generationChoices: string | null | undefined): EvidenceRecord | null {
  if (generationChoices == null) return null;
  let choices: unknown;
  try { choices = JSON.parse(generationChoices); }
  catch { throw new Error("원문 근거 기록 JSON이 손상되었습니다."); }
  if (!object(choices)) throw new Error("원문 근거 기록 형식이 유효하지 않습니다.");
  if (!("evidence" in choices)) return null;
  const value = choices.evidence;
  if (!object(value) || value.schemaVersion !== 1 || !isDraftEvidence(value.collection) ||
      !object(value.binding) || !text(value.binding.contentHash) || !text(value.binding.topicKey) ||
      !Array.isArray(value.uses) || !value.uses.every(use) ||
      !Array.isArray(value.gaps) || !value.gaps.every(text) ||
      !(value.expiresAt === null || (typeof value.expiresAt === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.expiresAt) &&
        Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) > Date.parse(value.collection.collectedAt))) ||
      (value.collection.timeSensitive && value.expiresAt === null)) {
    throw new Error("원문 근거 기록 필드가 유효하지 않아 확인이 필요합니다.");
  }
  return value as unknown as EvidenceRecord;
}

function bodyEvidencePassages(value: string): Set<string> {
  const lines: string[] = [];
  let code: string | null = null;
  let fence: { type: string; lines: string[] } | null = null;
  // 렌더러와 같은 길이·종류의 코드 닫힘을 따른다. 인용 안 코드도 인용 근거는 아니다.
  for (const raw of value.split("\n")) {
    const line = raw.replace(/^> ?/, "");
    const target = fence?.lines ?? lines;
    if (code) {
      const close = line.match(/^ {0,3}(`+|~+)\s*$/);
      if (close && close[1][0] === code[0] && close[1].length >= code.length) code = null;
      continue;
    }
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
      target.push("\0");
      code = opening[1];
      continue;
    }
    if (fence) {
      if (line.trim() === ":::") {
        if (fence.type === "quote") lines.push("", ...fence.lines, "");
        else lines.push("\0");
        fence = null;
      } else target.push(line);
      continue;
    }
    const quote = line.match(/^:::\s*([a-zA-Z]+)(?:\s+\S+)?\s*$/);
    if (quote) { lines.push(""); fence = { type: quote[1].toLowerCase(), lines: [] }; }
    else lines.push(/^#{1,6}\s/.test(line) ? "\0" : line);
  }
  // 닫히지 않은 인용은 정상 인용으로 인증하지 않는다. 제거한 코드·HTML 양쪽 문장도 합치지 않는다.
  const markdown = lines.join("\n");
  let visible = "", offset = 0;
  const html: string[] = [];
  const tokens = /(`+)(?!`)([^\0]*?)(?<!`)\1(?!`)|<!--[\s\S]*?(?:-->|$)|<\/?[a-zA-Z][\w:-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>|!?\[[^\]\n]*\]\([^\n)]*\)|\0/g;
  for (const match of markdown.matchAll(tokens)) {
    if (!html.length) visible += markdown.slice(offset, match.index);
    visible += "\0";
    const token = match[0];
    const tag = token.match(/^<\/?([a-zA-Z][\w:-]*)/)?.[1].toLowerCase();
    if (tag) {
      if (token.startsWith("</")) {
        const index = html.lastIndexOf(tag);
        if (index >= 0) html.splice(index);
      } else if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(tag) && !token.endsWith("/>")) html.push(tag);
    }
    offset = match.index + token.length;
  }
  if (!html.length) visible += markdown.slice(offset);
  const result = new Set<string>();
  for (const segment of visible.split("\0")) {
    const canonical = repairReaderPerspective(segment);
    const paragraphs = canonical.split(/\n\s*\n/);
    // 출처 표기가 다음 줄에 붙어도 앞줄의 여러 문장으로 된 원문 단위를 잃지 않는다.
    for (const part of [canonical, ...paragraphs, ...canonical.split(/\n+/), ...canonical.split(/(?<=[.!?])\s+|\n+/)]) {
      const text = plain(part);
      if (text) result.add(text);
    }
    // 문장 분리 전에 짝이 맞는 인용을 읽어 여러 문장·날짜가 든 원문 단위도 그대로 보존한다.
    for (const paragraph of paragraphs) for (const match of plain(paragraph).matchAll(/"([^"\n]+)"|“([^”\n]+)”|「([^」\n]+)」|『([^』\n]+)』/g)) {
      result.add((match[1] ?? match[2] ?? match[3] ?? match[4]).trim());
    }
  }
  return result;
}

function evidenceUseIssues(collection: DraftEvidence, uses: EvidenceUse[], bodyMd: string, topic: EvidenceTopic): string[] {
  const issues: string[] = [];
  const brief = parseRecommendationContext(topic.recommendation_context)?.brief;
  const subjects = evidenceTerms(collection.request.keyword ?? "").length
    ? evidenceTerms(collection.request.keyword!) : evidenceTerms(collection.request.title);
  const scopeTerms = evidenceTerms(brief?.answerScope.join(" ") ?? collection.request.title).filter((t) => !subjects.includes(t));
  const covered = new Set<string>();
  const coveredFacets = new Map<string, Set<string>>();
  const article = bodyMd.split(/\n\s*\n/).filter((block) => !/^출처:\s*\[/.test(block.trim())).join("\n\n");
  const passages = (value: string) => {
    const canonical = repairReaderPerspective(value);
    return new Set([canonical, ...canonical.split(/\n\s*\n/), ...canonical.split(/(?<=[.!?])\s+|\n+/)]
      .map((part) => plain(part).replace(/^(?:>\s*|["“「])|["”」]$/g, "")).filter(Boolean));
  };
  const bodyPassages = bodyEvidencePassages(article);
  const usedUrls = new Set<string>();
  for (const item of uses) {
    const source = collection.sources.find((s) => s.id === item.sourceId && s.status === "retrieved");
    const excerpt = source?.excerpts.find((e) => e.id === item.excerptId && e.requirementIds.includes(item.requirementId));
    const requirement = collection.requirements.find((r) => r.id === item.requirementId);
    const claim = plain(repairReaderPerspective(item.claim));
    const validFacetIds = source && excerpt && requirement?.facets ? excerpt.facetIds?.filter((facetId) => {
      const facet = requirement.facets!.find((candidate) => candidate.id === facetId);
      return facet && matchesEvidenceRequirement(claim, facet.text, {
        subjects, scopeTerms, source, passage: excerpt.passage, documentRequirement: false, facet: true,
      });
    }) ?? [] : [];
    if (!source || !excerpt || !requirement || !requirement.sourceIds.includes(item.sourceId) ||
        !requirement.excerptIds.includes(item.excerptId) || !claim || !bodyPassages.has(claim)) {
      issues.push(`핵심 문장 연결을 확인해야 합니다: ${item.claim}`);
    } else if (!passages(excerpt.text).has(claim)) {
      // ID를 붙인 의역만으로 수치·조건 변경을 승인하지 않는다. 설명과 원문 인용을 분리한다.
      issues.push(`원문과 일치하는 온전한 핵심 문장이 필요합니다: ${item.claim}`);
    } else if ((excerpt.passage?.whole || /다만|제외|이때|단,/.test(excerpt.text)) && claim !== plain(repairReaderPerspective(excerpt.text))) {
      // 일반 원칙의 한 문장만 남겨 연결된 예외·각주를 지우지 못한다. 구버전의 명시적 예외도 보호한다.
      issues.push(`조건·예외가 연결된 원문 단위 전체를 인용해야 합니다: ${requirement.text}`);
    } else if (excerpt.passage?.requiredContext.some((note) => !bodyPassages.has(plain(repairReaderPerspective(note))))) {
      issues.push(`원문의 적용 범위 안내를 함께 인용해야 합니다: ${requirement.text}`);
    } else if (requirement.facets && !validFacetIds.length) {
      issues.push(`인용한 핵심 문장이 요구사항의 세부 항목을 뒷받침하지 않습니다: ${requirement.text}`);
    } else if (!requirement.facets && (claim !== plain(repairReaderPerspective(excerpt.text)) || withoutAttachmentGuidance(claim) !== claim ||
        /일부|전부|제외/.test(requirement.text)) && !matchesEvidenceRequirement(claim, requirement.text, {
      subjects, scopeTerms, source, passage: excerpt.passage,
      documentRequirement: !!brief?.evidenceNeeded.some((needed) => needed.replace(/\s+/g, " ").trim() === requirement.text) &&
        !brief.answerScope.some((scope) => scope.replace(/\s+/g, " ").trim() === requirement.text),
    })) {
      // 부분 인용·첨부 안내·명시적 일부/전부 범위는 다시 대조한다. 그 밖의 구버전 전체 발췌는 보존한다.
      issues.push(`인용한 핵심 문장이 요구사항을 뒷받침하지 않습니다: ${requirement.text}`);
    } else {
      if (requirement.facets) {
        const facets = coveredFacets.get(requirement.id) ?? new Set<string>();
        validFacetIds.forEach((facetId) => facets.add(facetId));
        coveredFacets.set(requirement.id, facets);
      } else covered.add(item.requirementId);
      usedUrls.add(decodeURI(source.url));
    }
  }
  // 자동 출처의 날짜만 대조한다. 조회 시각 갱신은 본문·이미지를 다시 만들 이유가 아니다.
  for (const match of bodyMd.matchAll(/^출처:\s*\[[^\n]*\]\(([^\s]+)\) \(발표일: ([^/]+) \/ 시행일: ([^/]+) \/ 귀속·적용기간: ([^/]+) \/ 원문 조회: [^\n]+\)$/gm)) {
    const url = canonicalEvidenceUrl(match[1]);
    const source = collection.sources.find((s) => url && decodeURI(s.url) === decodeURI(url));
    if (source && [source.publishedOn, source.effectiveOn, source.applicablePeriod]
      .some((date, i) => (date.value ?? "미확인") !== match[i + 2].trim())) {
      issues.push(`출처에 표시된 날짜와 재확인한 원문 날짜가 다릅니다: ${source.publisher}`);
    }
  }
  for (const match of bodyMd.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
    const raw = match[0].replace(/[)\],.;!?]+$/, "");
    const url = canonicalEvidenceUrl(raw);
    if (!url || !usedUrls.has(decodeURI(url))) issues.push(`확보한 원문과 연결되지 않은 주소가 본문에 있습니다: ${raw}`);
  }
  for (const requirement of collection.requirements) {
    if (requirement.facets) {
      const used = coveredFacets.get(requirement.id) ?? new Set<string>();
      for (const facet of requirement.facets) if (!used.has(facet.id)) {
        issues.push(`원문과 연결된 핵심 문장이 없습니다: ${requirement.text} (${facet.text})`);
      }
    } else if (!covered.has(requirement.id)) issues.push(`원문과 연결된 핵심 문장이 없습니다: ${requirement.text}`);
  }
  return issues;
}

export function createEvidenceRecord(
  collection: DraftEvidence, title: string, bodyMd: string, topic: EvidenceTopic, rawUses: unknown, maxAgeDays: number,
): EvidenceRecord {
  if (!isDraftEvidence(collection)) throw new Error("수집한 원문 근거 계약이 유효하지 않습니다.");
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) throw new Error("원문 근거 재확인 기간이 유효하지 않습니다.");
  const uses = Array.isArray(rawUses) ? rawUses.filter(use) : [];
  const gaps = !Array.isArray(rawUses) || !rawUses.every(use) ? ["핵심 문장 연결 기록이 없거나 형식이 잘못되었습니다."] : [];
  gaps.push(...evidenceUseIssues(collection, uses, bodyMd, topic));
  return {
    schemaVersion: 1, collection,
    binding: { contentHash: evidenceContentHash(title, bodyMd), topicKey: evidenceTopicKey(topic) },
    uses, gaps: [...new Set(gaps)],
    expiresAt: collection.timeSensitive ? new Date(Date.parse(collection.collectedAt) + maxAgeDays * 86_400_000).toISOString() : null,
  };
}

export function evidenceIssuesForDraft(input: {
  title: string | null; bodyMd: string | null; generationChoices: string | null; topic: EvidenceTopic; at?: Date;
}): string[] {
  try {
    const record = parseEvidenceRecord(input.generationChoices);
    if (!record) return ["원문 근거 기록이 없습니다. 원문 확보와 핵심 문장 연결을 확인해주세요."];
    const { collection } = record;
    const issues = [...record.gaps];
    if (record.binding.contentHash !== evidenceContentHash(input.title ?? "", input.bodyMd ?? "")) {
      issues.push("원고가 근거 기록 이후 변경되었습니다. 핵심 문장 연결을 다시 확인해주세요.");
    }
    if (record.binding.topicKey !== evidenceTopicKey(input.topic)) issues.push("주제 또는 독자 질문이 변경되어 이전 근거를 사용할 수 없습니다.");
    if (!input.title?.trim() || !input.bodyMd?.trim()) issues.push("본문 작성 전 원문 확인이 필요한 보류 원고입니다.");
    if (collection.status !== "ready") {
      issues.push("질문에 답할 필수 원문 근거가 부족합니다.");
      issues.push(...collection.requirements.filter((r) => r.status !== "available").map((r) => `원문 미확보: ${r.text}`));
      issues.push(...collection.failures.map((f) => f.message));
    }
    const at = (input.at ?? new Date()).getTime();
    if (!Number.isFinite(at)) issues.push("발행 기준 시각을 확인할 수 없습니다.");
    if (Date.parse(collection.collectedAt) > Math.min(Date.now(), at)) issues.push("원문 수집 시각이 미래로 기록되어 확인이 필요합니다.");
    if (record.expiresAt && at >= Date.parse(record.expiresAt)) issues.push("발행 시점에 원문 근거 재확인 기간이 지납니다. 원문을 다시 확인해주세요.");
    issues.push(...evidenceUseIssues(collection, record.uses, input.bodyMd ?? "", input.topic));
    return [...new Set(issues)];
  } catch (error) {
    return [error instanceof Error ? error.message : "원문 근거 기록을 읽을 수 없습니다."];
  }
}

// 출처 목록은 원문에 있는 메타데이터만 표시한다. 생성 뒤 이미지 배치를 바꾸는 경로에서는 호출하지 않는다.
export function appendEvidenceCitations(bodyMd: string, collection: DraftEvidence, rawUses: unknown): string {
  if (!isDraftEvidence(collection)) throw new Error("출처 목록의 원문 근거 계약이 유효하지 않습니다.");
  const uses = Array.isArray(rawUses) ? rawUses.filter(use) : [];
  const escape = (value: string) => value.replace(/\s+/g, " ").replace(/[\\`*_{}\[\]()<>#!|]/g, "\\$&");
  const lines = collection.sources.filter((source) => source.status === "retrieved" && uses.some((item) =>
    item.sourceId === source.id && source.excerpts.some((e) => e.id === item.excerptId && e.requirementIds.includes(item.requirementId))
  )).map((source) => {
    const dates = [
      `발표일: ${source.publishedOn.value ?? "미확인"}`,
      `시행일: ${source.effectiveOn.value ?? "미확인"}`,
      `귀속·적용기간: ${source.applicablePeriod.value ?? "미확인"}`,
      `원문 조회: ${source.retrievedAt}`,
    ].filter(Boolean).join(" / ");
    const url = source.url.replace(/[()<>\\]/g, (c) => encodeURIComponent(c).replace(/\(/g, "%28").replace(/\)/g, "%29"));
    // 제목·날짜 원문은 근거 패널에 보존한다. 발행 라벨은 기관명만 써 괄호·헤드라인이 링크나 본문 검사를 깨지 않게 한다.
    return `출처: [${escape(source.publisher)} 원문](${url}) (${escape(dates)})`;
  });
  return [bodyMd, ...lines.filter((line) => !bodyMd.includes(line))].filter(Boolean).join("\n\n");
}
