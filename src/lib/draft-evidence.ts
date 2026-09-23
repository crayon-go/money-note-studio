import type { EditorialBrief } from "./topic-editorial";
import { kstDateKey } from "./kst";
import { settingDef, validateSettingInput } from "./settings-registry";
import { evidenceTerms as terms, matchesEvidenceRequirement, withoutAttachmentGuidance } from "./evidence-matching";
import { extractPdfEvidence, hasPdfMagic, PdfEvidenceError, PDF_EVIDENCE_LIMITS, type PdfExtractorDependencies } from "./evidence-pdf";
import {
  canonicalEvidenceUrl, evidenceFacetId, evidenceId, evidenceRequirementFacets, officialEvidencePublisher,
  type DraftEvidence, type EvidenceDate, type EvidenceSource, type EvidenceFailureCode, type EvidenceRequestAttempt,
} from "./evidence-contract";

export { buildEvidencePrompt, type DraftEvidence } from "./evidence-contract";

export interface EvidenceLimits { queryLimit: number; sourceLimit: number; attempts: number; timeoutSec: number }
const LIMIT_KEYS = {
  queryLimit: "evidence_query_limit", sourceLimit: "evidence_source_limit",
  attempts: "evidence_fetch_attempts", timeoutSec: "evidence_timeout_sec",
} as const;

// 호출부가 readEvidenceLimits(intSetting)을 주입한다. 수집기는 DB를 열지 않는다.
// getter 미지정은 순수 도구·테스트에서도 쓸 수 있도록 레지스트리 기본값만 읽는다.
export function readEvidenceLimits(get?: (key: string) => number): EvidenceLimits {
  return Object.fromEntries(Object.entries(LIMIT_KEYS).map(([name, key]) => {
    const def = settingDef(key);
    if (!def) throw new Error(`원문 근거 설정 누락: ${key}`);
    const value = get ? get(key) : def.default;
    if (!validateSettingInput(def, value).ok) throw new Error(`원문 근거 설정 범위 오류: ${key}`);
    return [name, value];
  })) as unknown as EvidenceLimits;
}

export interface EvidenceInput {
  title: string;
  keyword: string | null;
  category?: string;
  brief?: EditorialBrief | null;
  today?: Date;
  signal?: AbortSignal;
  sourceUrls?: string[];
  /** 이전에 실패한 주소 등 보조 단서. 명시 주소·시드·새 검색 결과 뒤에서 재시도한다. */
  discoveryUrls?: string[];
  /** attempt는 복구 호출 번호(1부터), missingRequirements는 현 요청의 요구사항 ID 또는 원문이다. */
  recovery?: { attempt: number; missingRequirements: string[]; previous?: DraftEvidence };
}
export interface EvidenceDependencies {
  fetch?: typeof fetch;
  limits?: EvidenceLimits;
  credentials?: { id: string; secret: string } | null;
  pdf?: PdfExtractorDependencies;
  selector?: EvidenceSelector;
}

export interface EvidenceSelectionCandidate {
  id: string;
  sourceId: string;
  sourceTitle: string;
  sourceUrl: string;
  text: string;
  passage: NonNullable<EvidenceSource["excerpts"][number]["passage"]>;
}
export interface EvidenceSelectionTarget {
  requirementId: string;
  requirementText: string;
  facetId?: string;
  facetText?: string;
  candidateIds: string[];
}
export interface EvidenceSelectionRequest {
  question: string;
  subjects: string[];
  targets: EvidenceSelectionTarget[];
  candidates: EvidenceSelectionCandidate[];
}
export interface EvidenceSelectionResult {
  selections: { requirementId: string; facetId?: string; candidateId: string }[];
}
export type EvidenceSelector = (request: EvidenceSelectionRequest, options: { signal?: AbortSignal }) => Promise<EvidenceSelectionResult>;

// 운영량이 아닌 파서·통신 안전 경계. 압축 해제된 본문도 이 크기를 넘기지 않는다.
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const MAX_EXCERPT_CHARS = 6000;
const MAX_ATTACHMENT_CANDIDATES = 6;
const MAX_SEMANTIC_CANDIDATES_PER_TARGET = 12;
const MAX_SEMANTIC_REQUEST_CHARS = 48_000;
const unknownDate = (): EvidenceDate => ({ value: null, raw: null });

class RetrievalError extends Error {
  finalUrl?: string;
  constructor(message: string, readonly status: "unavailable" | "unsupported", readonly retry = false,
    readonly code: EvidenceFailureCode = status === "unsupported" ? "unsupported" : "invalid_response") { super(message); }
}

type FetchedDocument = { text: string; bytes: Uint8Array; url: string; format: "html" | "pdf" };

function decode(text: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (raw, key: string) => {
    if (!key.startsWith("#")) return entities[key.toLowerCase()];
    const n = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : raw;
  });
}
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
const plain = (html: string) => normalize(decode(html.replace(/<[^>]*>/g, " ")));

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4]);
  return out;
}

function parsedDate(raw: string | null): EvidenceDate {
  if (!raw) return unknownDate();
  const m = raw.match(/((?:19|20)\d{2})\s*[년./-]\s*(\d{1,2})\s*[월./-]\s*(\d{1,2})(?:\s*일)?/);
  if (!m) return { value: null, raw };
  const value = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  const date = new Date(`${value}T00:00:00Z`);
  return { value: Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? value : null, raw };
}

function period(text: string): EvidenceDate {
  const matches = [...text.matchAll(/(?:19|20)\d{2}\s*년?\s*(?:귀속|적용연도|적용)|(?:귀속\s*연도|귀속|적용\s*연도)\s*[:：]?\s*(?:19|20)\d{2}\s*년?|(?:19|20)\d{2}\s*(?:[년./-]\s*\d{1,2}\s*[월./-]\s*\d{1,2}\s*일?|년)\s*(?:이후|이전|부터|까지)?\s*(?:신규\s*)?계약/g)];
  if (!matches.length) return unknownDate();
  const value = (raw: string) => parsedDate(raw).value ?? raw.match(/(?:19|20)\d{2}/)![0];
  const first = matches[0];
  // 비교표에 여러 귀속연도가 있으면 첫 연도를 문서 전체의 적용연도로 인증하지 않는다.
  if (new Set(matches.map((m) => `${value(m[0])}:${/귀속/.test(m[0])}:${/계약/.test(m[0])}:${m[0].match(/이후|이전|부터|까지/)?.[0] ?? ""}`)).size > 1) {
    const last = matches[matches.length - 1];
    return { value: null, raw: text.slice(first.index, last.index! + last[0].length) };
  }
  return { value: value(first[0]), raw: first[0] };
}

// 목록·표의 부모를 보존하는 작은 트리다. 스크립트 실행·첨부 변환은 하지 않는다.
function extractHtml(html: string): {
  title: string; documentTitle: string; paragraphs: string[]; publishedOn: EvidenceDate; effectiveOn: EvidenceDate;
  applicablePeriod: EvidenceDate; documentStatus: EvidenceSource["documentStatus"]; links: { url: string; text: string; title: string }[];
  passages: Map<string, NonNullable<EvidenceSource["excerpts"][number]["passage"]>>;
} {
  const meta = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => attributes(m[0]));
  const fallbackTitle = plain(meta.find((m) => m.property === "og:title")?.content ?? html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  type Node = { tag: string; attrs: Record<string, string>; skip: boolean; priority: number; heading: number; pageTitle: boolean; children: (Node | string)[] };
  const root: Node = { tag: "root", attrs: {}, skip: false, priority: 0, heading: 0, pageTitle: false, children: [] };
  const stack = [root];
  for (const m of cleaned.matchAll(/<[^>]*>|[^<]+/g)) {
    const token = m[0];
    if (!token.startsWith("<")) {
      stack.at(-1)!.children.push(decode(token).replace(/\s+/g, " "));
      continue;
    }
    const tag = token.match(/^<\/?\s*([\w-]+)/)?.[1].toLowerCase();
    if (!tag) continue;
    if (token.startsWith("</")) {
      const index = stack.map((s) => s.tag).lastIndexOf(tag);
      if (index > 0) stack.splice(index);
      continue;
    }
    const attrs = attributes(token);
    if (tag === "input" && attrs.type?.toLowerCase() === "password") throw new RetrievalError("로그인 입력이 필요한 페이지", "unsupported");
    const identity = `${attrs.id ?? ""} ${attrs.class ?? ""}`;
    const identityWords = identity.replace(/([a-z])([A-Z])/g, "$1 $2");
    const skip = /^(head|nav|header|footer|button|aside|input|select|textarea|option)$/.test(tag) || attrs["aria-hidden"] === "true" || attrs.role === "button" ||
      /\bhidden(?:\s|=|>)/i.test(token) || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style ?? "") ||
      /(?:^|\s)(?:header|footer|siteHeader|siteFooter)(?:$|\s)/i.test(identity) ||
      /(?:^|[\s_-])(cookie|breadcrumb|navigation|nav|gnb|lnb|snb|menu|share|sns|copyright)(?:$|[\s_-])/i.test(identityWords);
    const isPageTitle = /(?:^|[\s_-])(?:page|view|board|article)[_-]?(?:title|tit)(?:$|[\s_-])/i.test(identity);
    const rank = tag === "article" ? 3 : /(?:view[_-]?(?:con|content|cont|txt)|bbs[_-]?(?:con|content|cont)|board[_-]?(?:con|content|cont)|article[_-]?body)/i.test(identity) ? 3 : tag === "main" || attrs.role === "main" ? 2 : /content|contents|cntnts/i.test(identity) ? 1 : 0;
    const node: Node = { tag, attrs, skip, priority: Math.max(stack.at(-1)!.priority, rank),
      heading: /^h[1-6]$/.test(tag) ? Number(tag[1]) : isPageTitle ? 1 : 0, pageTitle: isPageTitle, children: [] };
    stack.at(-1)!.children.push(node);
    if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(tag) && !token.endsWith("/>")) {
      if (stack.length >= 128) throw new RetrievalError("HTML 중첩 안전 경계 초과", "unsupported");
      stack.push(node);
    }
  }
  const blockTag = /^(p|div|section|article|main|li|tr|h[1-6]|dt|dd|table|ul|ol|dl|body|form)$/;
  const render = (node: Node | string): string => {
    if (typeof node === "string") return node;
    if (node.skip || node.tag === "caption") return "";
    if (node.tag === "br") return "\n";
    const value = node.children.map(render).join("");
    return blockTag.test(node.tag) || /^(td|th)$/.test(node.tag) ? ` ${value} ` : value;
  };
  const nodes = (node: Node): Node[] => node.children.filter((child): child is Node => typeof child !== "string" && !child.skip);
  const has = (node: Node, test: (n: Node) => boolean): boolean => !node.skip && (test(node) || nodes(node).some((child) => has(child, test)));
  type Heading = { level: number; text: string; node: Node };
  const blocks: { text: string; priority: number; heading: boolean; pageTitle: boolean;
    headingPath: Heading[];
    passage: NonNullable<EvidenceSource["excerpts"][number]["passage"]> }[] = [];
  const walk = (node: Node, inherited: Heading[], context: string[]) => {
    if (node.skip) return;
    let headings = [...inherited];
    // 안내 전체의 한정 문구만 같은 컨테이너의 자식들에게 연결한다. 다른 절로 올려 보내지 않는다.
    const notices = nodes(node).filter((child) => child.tag === "p" && /^(?:본|이)\s*(?:안내|자료|문서)|^※?\s*실제 위 요건/.test(normalize(render(child))))
      .map((child) => normalize(render(child)));
    const requiredContext = [...new Set([...context, ...notices])];
    const consumed = new Set<Node>();
    let inline = "";
    const emit = (text: string, owner: Node, kind: "paragraph" | "list" | "table", whole: boolean) => {
      text = normalize(text);
      if (!text) return;
      const links = nodes(owner).filter((child) => child.tag === "a").reduce((n, child) => n + normalize(render(child)).length, 0);
      if (links >= text.length / 2) return;
      blocks.push({ text, priority: owner.priority, heading: !!owner.heading, pageTitle: owner.pageTitle, headingPath: [...headings],
        passage: { kind, headings: [...new Set(headings.map((h) => h.text))],
          requiredContext: requiredContext.filter((note) => note !== text), whole } });
    };
    const flush = () => { emit(inline, node, "paragraph", /다만|제외|이때|단,/.test(inline)); inline = ""; };
    const siblings = nodes(node);
    const withNotes = (owner: Node, value: string): string => {
      for (const sibling of siblings.slice(siblings.indexOf(owner) + 1)) {
        if (sibling.tag !== "p" || !/^(?:\*|※|다만[ ,]|단[ ,])/.test(normalize(render(sibling)))) break;
        value += ` ${render(sibling)}`;
        consumed.add(sibling);
      }
      return value;
    };
    for (const child of node.children) {
      if (typeof child === "string") { inline += child; continue; }
      if (child.skip || consumed.has(child)) continue;
      if (child.heading) {
        flush();
        const text = normalize(render(child));
        headings = [...headings.filter((h) => h.level < child.heading), { level: child.heading, text, node: child }];
        emit(text, child, "paragraph", false);
      } else if (child.tag === "table") {
        flush();
        // caption·머리글만 있는 표는 값이 아니다. 병합 셀도 재배열하지 않고 표 전체를 남긴다.
        if (has(child, (n) => n.tag === "td" && !!normalize(render(n)))) emit(withNotes(child, render(child)), child, "table", true);
      } else if (/^(ul|ol|dl)$/.test(child.tag)) {
        if (/다음|아래|각\s*(?:호|항목)/.test(inline)) {
          emit(withNotes(child, `${inline} ${render(child)}`), child, "list", true);
          inline = "";
          continue;
        }
        flush();
        const items = nodes(child);
        if (items.some((item) => has(item, (n) => /^(ul|ol|dl)$/.test(n.tag)))) {
          for (const item of items) emit(render(item), item, "list", true);
        } else emit(withNotes(child, render(child)), child, "list", true);
      } else if (child.tag === "p" || (blockTag.test(child.tag) && !has(child, (n) => n !== child && (blockTag.test(n.tag) || !!n.heading)))) {
        flush();
        const next = siblings[siblings.indexOf(child) + 1];
        if (child.tag === "p" && next && /^(ul|ol|dl)$/.test(next.tag) && /다음|아래|각\s*(?:호|항목)/.test(render(child))) {
          emit(withNotes(next, `${render(child)} ${render(next)}`), child, "list", true);
          consumed.add(next);
          continue;
        }
        const raw = render(child);
        // 빈 줄 둘은 기존 문단 경계다. 한 줄의 br는 조건·제외 문구를 끊지 않는다.
        for (const part of child.tag === "p" ? [withNotes(child, raw)] : raw.split(/\n\s*\n/)) emit(part, child, "paragraph", /\n|다만|제외|이때|단,/.test(part));
      } else if (blockTag.test(child.tag) || has(child, (n) => !!n.heading || blockTag.test(n.tag))) {
        flush(); walk(child, headings, requiredContext);
      } else inline += render(child);
    }
    flush();
  };
  walk(root, [], []);
  const best = Math.max(0, ...blocks.filter((b) => !b.heading).map((b) => b.priority));
  const selected = blocks.filter((b) => b.priority === best);
  // 같은 실제 부모 제목 아래 인접한 자격 절만 공동 조건이다. 동명 제목·다른 주제·무관한 절은 경계다.
  const sectionRole = (block: (typeof blocks)[number]) => {
    const label = block.headingPath.at(-1)?.text ?? "";
    if (/^(?:(?:공제|지원|신청|가입|수급|지급|감면|적용)\s*)?(?:대상|자격|요건|조건)/.test(label)) return "eligibility";
    if (/^(?:(?:세액|소득)?공제|지원|지급|감면|보조|수령)?\s*(?:혜택|금액|한도|비율|율|내용)$/.test(label)) return "benefit";
    return null;
  };
  let joint: typeof blocks = [];
  const connectEligibility = () => {
    const conditions = joint.filter((block) => sectionRole(block) === "eligibility" && block.passage.kind === "list");
    if (new Set(conditions.map((block) => block.headingPath.at(-1)!.node)).size > 1) {
      const required = conditions.flatMap((block) => [block.text, ...block.passage.requiredContext]);
      for (const block of joint) block.passage.requiredContext = [...new Set([
        ...block.passage.requiredContext, ...required,
      ])].filter((text) => text !== block.text);
    }
    joint = [];
  };
  for (const block of selected) {
    const parent = block.headingPath.at(-2)?.node;
    if (!parent || !sectionRole(block) || (joint.length && parent !== joint[0].headingPath.at(-2)?.node)) connectEligibility();
    if (!block.heading && parent && sectionRole(block)) joint.push(block);
  }
  connectEligibility();
  // pageTit은 contents의 형제일 수 있다. 본문 우선순위로 제목까지 고르면 메뉴 h2가 남는다.
  const title = blocks.find((b) => b.pageTitle)?.text ?? selected.find((b) => b.heading)?.text ??
    blocks.filter((b) => b.heading).sort((a, b) => b.priority - a.priority)[0]?.text ?? fallbackTitle;
  const paragraphs = [...new Set(selected.filter((b) => !b.heading).map((b) => b.text))];
  const passages = new Map(selected.filter((b) => !b.heading).map((b) => [b.text, b.passage]));
  const content = paragraphs.join("\n");
  const pubMeta = meta.find((m) => /^(article:published_time|datepublished|date|dc.date.issued|dcterms.issued)$/i.test(m.property ?? m.name ?? ""))?.content;
  const publishedOn = parsedDate(pubMeta ?? blocks.map((b) => b.text).join("\n").match(/(?:등록일|작성일|게시일|발표일|발행일)(?:자)?\s*[:：]?\s*((?:19|20)\d{2}\s*[년./-]\s*\d{1,2}\s*[월./-]\s*\d{1,2}\s*일?)/)?.[0] ?? null);
  const datePattern = "(?:19|20)\\d{2}\\s*[년./-]\\s*\\d{1,2}\\s*[월./-]\\s*\\d{1,2}\\s*일?";
  const dateList = `${datePattern}(?:\\s*(?:,|·|및|와|과)\\s*${datePattern})*`;
  const effectiveMatches = [...content.matchAll(new RegExp(`시행(?:일|\\s*일자)?\\s*[:：]?\\s*${dateList}|${dateList}\\s*(?:부터\\s*)?시행`, "g"))];
  const effectiveDates = effectiveMatches.flatMap((m) => [...m[0].matchAll(new RegExp(datePattern, "g"))].map((date) => parsedDate(date[0]).value));
  const firstEffective = effectiveMatches[0];
  const lastEffective = effectiveMatches[effectiveMatches.length - 1];
  // 서로 다른 시행일을 첫 날짜 하나로 대표시키지 않는다. 원문의 날짜 사이 문맥도 보존한다.
  const effectiveOn: EvidenceDate = firstEffective ? {
    value: new Set(effectiveDates).size === 1 ? effectiveDates[0] : null,
    raw: content.slice(firstEffective.index, lastEffective.index! + lastEffective[0].length),
  } : unknownDate();
  // 확정기여형·해산결의 같은 상품명·조건은 문서의 확정 상태를 말하지 않는다.
  const documentStatus = /입법예고|행정예고|개정안|법률안|추진안|개편안|의견\s*수렴|(?:시행|도입|개정|추진|적용)(?:할)?\s*예정|검토\s*중|입법\s*추진/.test(`${title}\n${content}`) ? "proposal" : /시행일|시행\s*(?:중|합니다|한다|됩니다|된다|되었|했다)|(?:확정|의결)(?:됐|되었|했|하였|한다|합니다)|결정하였다|결정했다|적용됩니다|적용한다/.test(content) ? "final" : "unknown";
  return { title, documentTitle: fallbackTitle, paragraphs, passages, publishedOn, effectiveOn, applicablePeriod: period(content), documentStatus,
    links: [...cleaned.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map((m) => {
      const attrs = attributes(m[1]);
      return { url: attrs.href, text: plain(m[2]), title: plain(attrs.title ?? "") };
    }).filter((v) => !!v.url) };
}

function attachmentCandidates(pageUrl: string, links: ReturnType<typeof extractHtml>["links"], relevantTerms: string[]): string[] {
  const pagePublisher = officialEvidencePublisher(new URL(pageUrl).hostname);
  const candidates: string[] = [];
  for (const link of links) {
    let resolved: string;
    try { resolved = new URL(link.url, pageUrl).href; } catch { continue; }
    const canonical = canonicalEvidenceUrl(resolved);
    if (!canonical) continue;
    const url = new URL(canonical);
    if (officialEvidencePublisher(url.hostname) !== pagePublisher) continue;
    let decodedUrl = `${url.pathname} ${url.search}`;
    try { decodedUrl = decodeURIComponent(decodedUrl); } catch { /* 손상된 이스케이프는 원문 URL 그대로 검사한다. */ }
    const label = `${link.text} ${link.title}`;
    if (/(?:\.|\b)(?:hwp|hwpx|doc|docx|zip|7z|rar|exe|com|bat|cmd|msi|scr|app|dmg|pkg)(?:\b|$)/i.test(`${decodedUrl} ${label}`)) continue;
    if (!/(?:\.pdf(?:\b|$)|\bpdf\b|첨부(?:파일|문서|자료)?|붙임|다운로드|download|filedown|filedownload|attach)/i.test(`${decodedUrl} ${label}`)) continue;
    const reference = `${label} ${decodedUrl}`.normalize("NFKC").toLowerCase().replace(/\s/g, "");
    if (!relevantTerms.some((term) => reference.includes(term.replace(/\s/g, "")))) continue;
    if (!candidates.includes(canonical)) candidates.push(canonical);
    if (candidates.length === MAX_ATTACHMENT_CANDIDATES) break;
  }
  return candidates;
}

async function extractPdf(bytes: Uint8Array, dependencies: PdfExtractorDependencies | undefined, signal?: AbortSignal): Promise<{
  title: string; documentTitle: string; paragraphs: string[]; publishedOn: EvidenceDate; effectiveOn: EvidenceDate;
  applicablePeriod: EvidenceDate; documentStatus: EvidenceSource["documentStatus"];
  passages: Map<string, NonNullable<EvidenceSource["excerpts"][number]["passage"]>>;
}> {
  let extracted: Awaited<ReturnType<typeof extractPdfEvidence>>;
  try { extracted = await extractPdfEvidence(bytes, dependencies, signal); }
  catch (error) {
    if (error instanceof PdfEvidenceError) throw new RetrievalError(error.message, "unsupported");
    throw error;
  }
  const paragraphs: string[] = [];
  const passages = new Map<string, NonNullable<EvidenceSource["excerpts"][number]["passage"]>>();
  for (const page of extracted.pages) for (const text of page.paragraphs) {
    if (paragraphs.includes(text)) continue;
    paragraphs.push(text);
    passages.set(text, { kind: "pdf", headings: [`PDF ${page.pageNumber}쪽`], page: page.pageNumber,
      requiredContext: [], whole: true });
  }
  const content = paragraphs.join("\n");
  const title = paragraphs[0]?.slice(0, 300) ?? "";
  const publishedOn = parsedDate(content.match(/(?:등록일|작성일|게시일|발표일|발행일)(?:자)?\s*[:：]?\s*((?:19|20)\d{2}\s*[년./-]\s*\d{1,2}\s*[월./-]\s*\d{1,2}\s*일?)/)?.[0] ?? null);
  const datePattern = "(?:19|20)\\d{2}\\s*[년./-]\\s*\\d{1,2}\\s*[월./-]\\s*\\d{1,2}\\s*일?";
  const dateList = `${datePattern}(?:\\s*(?:,|·|및|와|과)\\s*${datePattern})*`;
  const effectiveMatches = [...content.matchAll(new RegExp(`시행(?:일|\\s*일자)?\\s*[:：]?\\s*${dateList}|${dateList}\\s*(?:부터\\s*)?시행`, "g"))];
  const effectiveDates = effectiveMatches.flatMap((match) => [...match[0].matchAll(new RegExp(datePattern, "g"))].map((date) => parsedDate(date[0]).value));
  const firstEffective = effectiveMatches[0];
  const lastEffective = effectiveMatches.at(-1);
  const effectiveOn: EvidenceDate = firstEffective && lastEffective ? {
    value: new Set(effectiveDates).size === 1 ? effectiveDates[0] : null,
    raw: content.slice(firstEffective.index, lastEffective.index! + lastEffective[0].length),
  } : unknownDate();
  const documentStatus = /입법예고|행정예고|개정안|법률안|추진안|개편안|의견\s*수렴|(?:시행|도입|개정|추진|적용)(?:할)?\s*예정|검토\s*중|입법\s*추진/.test(`${title}\n${content}`) ? "proposal" :
    /시행일|시행\s*(?:중|합니다|한다|됩니다|된다|되었|했다)|(?:확정|의결)(?:됐|되었|했|하였|한다|합니다)|결정하였다|결정했다|적용됩니다|적용한다/.test(content) ? "final" : "unknown";
  return { title, documentTitle: title, paragraphs, passages, publishedOn, effectiveOn,
    applicablePeriod: period(content), documentStatus };
}

export function buildEvidenceQueries(title: string, keyword: string | null): string[] {
  return [...new Set([keyword?.trim(), terms(title).slice(0, 5).join(" "), terms(title).slice(0, 3).join(" ")].filter((v): v is string => !!v))];
}

// docs/content-upgrade-plan.md의 확인된 안내 주소만 출발점으로 쓴다. 목록은 근거가 아니다.
function seedUrls(subject: string): string[] {
  const seeds: [RegExp, string][] = [
    [/예금보호|보호한도|예금자보호/, "https://www.kdic.or.kr/sp/dpstrprot/ProtSystProtLmts/selectScrn.do"],
    [/중도상환수수료/, "https://www.fsc.go.kr/no010101/83833"],
    [/연금소득|연금외수령|IRP|irp/, "https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?mi=6449&cntntsId=7885"],
    [/월세.*(?:공제|연말정산)/, "https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?mi=40613&cntntsId=239025"],
    [/금통위|기준금리|통화정책/, "https://www.bok.or.kr/portal/singl/crncyPolicyDrcMtg/listYear.do?mtgSe=A&menuNo=200755"],
  ];
  return seeds.filter(([pattern]) => pattern.test(subject)).map(([, url]) => url);
}

function isDiscoveryListing(url: string): boolean {
  return /\/(?:list|listYear|index|main)\.(?:do|html?)$/i.test(new URL(url).pathname);
}

const EVIDENCE_INSTITUTION_DOMAINS: readonly [RegExp, string][] = [
  [/한국은행/, "bok.or.kr"], [/금융감독원/, "fss.or.kr"], [/금융위원회/, "fsc.go.kr"],
  [/국세청/, "nts.go.kr"], [/국가법령정보센터/, "law.go.kr"], [/예금보험공사/, "kdic.or.kr"],
  [/(?:대한민국\s*)?정책브리핑/, "korea.kr"], [/국토교통부/, "molit.go.kr"], [/K-Startup/i, "k-startup.go.kr"],
  [/한국거래소/, "krx.co.kr"], [/은행연합회/, "kfb.or.kr"], [/(?:한국)?주택금융공사/, "hf.go.kr"],
  [/주택도시보증공사/, "khug.or.kr"], [/청약홈/, "applyhome.co.kr"], [/기획재정부/, "moef.go.kr"],
  [/통계청/, "kostat.go.kr"], [/고용노동부/, "moel.go.kr"], [/고용24/, "work24.go.kr"],
  [/농림축산식품부/, "mafra.go.kr"], [/한국부동산원/, "reb.or.kr"], [/금융투자협회/, "kofia.or.kr"],
  [/일본거래소그룹|JPX/i, "jpx.co.jp"], [/닛케이지수|Nikkei\s*Indexes/i, "indexes.nikkei.co.jp"],
];

function evidenceNeededDomains(brief: EditorialBrief | null | undefined): string[] {
  if (!brief) return [];
  return [...new Set(brief.evidenceNeeded.flatMap((needed) =>
    EVIDENCE_INSTITUTION_DOMAINS.filter(([name]) => name.test(needed)).map(([, domain]) => domain)))];
}

function roundRobinQueries(stems: string[], domains: string[], limit: number): string[] {
  const queries: string[] = [];
  for (let round = 0; queries.length < limit && round < stems.length; round++) {
    for (const domain of domains) {
      const query = `${stems[round]} site:${domain}`;
      if (!queries.includes(query)) queries.push(query);
      if (queries.length === limit) break;
    }
  }
  return queries;
}

async function fetchText(url: string, options: {
  fetch: typeof fetch; limits: EvidenceLimits; signal?: AbortSignal; headers?: Record<string, string>; search?: boolean;
  requestAttempts: EvidenceRequestAttempt[];
}): Promise<FetchedDocument> {
  let failure: RetrievalError = new RetrievalError("원문 조회 실패", "unavailable");
  for (let attempt = 0; attempt < options.limits.attempts; attempt++) {
    options.signal?.throwIfAborted();
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.limits.timeoutSec * 1000)]);
    // 주입된 fetch가 취소 신호를 무시해도 대기·본문 수신을 끝낸다.
    const bounded = async <T>(task: Promise<T>): Promise<T> => {
      signal.throwIfAborted();
      let abort: () => void = () => {};
      try {
        return await Promise.race([task, new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        })]);
      } finally { signal.removeEventListener("abort", abort); }
    };
    let current = url;
    let requestAttempt: EvidenceRequestAttempt | undefined;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!options.search && !canonicalEvidenceUrl(current)) throw new RetrievalError("허용하지 않는 원문 주소", "unavailable");
        signal.throwIfAborted();
        requestAttempt = { kind: options.search ? "search" : "source", url: current, attempt: attempt + 1, hop,
          outcome: "failure", code: "network" };
        options.requestAttempts.push(requestAttempt);
        const response = await bounded(options.fetch(current, {
          redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", signal,
          headers: options.search ? options.headers : { Accept: "text/html,application/xhtml+xml,application/pdf,application/octet-stream;q=0.5" },
        }));
        requestAttempt.status = response.status;
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          const location = response.headers.get("location");
          if (options.search || !location || hop === MAX_REDIRECTS) throw new RetrievalError("주소 이동을 허용하지 않거나 상한 초과", "unavailable");
          const next = canonicalEvidenceUrl(new URL(location, current).href);
          if (!next) throw new RetrievalError("공식 도메인 밖 또는 안전하지 않은 주소 이동 차단", "unavailable");
          requestAttempt.outcome = "redirect";
          delete requestAttempt.code;
          current = next;
          continue;
        }
        // manual 계약을 무시하는 구현도 신뢰하지 않는다.
        if (response.redirected || (response.url && response.url !== current)) {
          void response.body?.cancel().catch(() => {});
          throw new RetrievalError("검증하지 않은 자동 주소 이동 차단", "unavailable");
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new RetrievalError(`HTTP ${response.status}`, "unavailable", response.status === 429 || response.status >= 500,
            response.status === 429 ? "rate_limit" : "http");
        }
        const type = response.headers.get("content-type") ?? "";
        const disposition = response.headers.get("content-disposition") ?? "";
        if (!options.search && /filename\*?\s*=\s*(?:UTF-8''|["'])?[^;"']+\.(?:exe|com|bat|cmd|msi|scr|app|dmg|pkg)(?:["';]|$)/i.test(disposition)) {
          void response.body?.cancel().catch(() => {});
          throw new RetrievalError("실행 파일로 표시된 첨부 응답", "unsupported");
        }
        const htmlType = /^(text\/html|application\/xhtml\+xml)\b/i.test(type);
        const pdfType = /^application\/pdf\b/i.test(type);
        const benignBinaryType = /^(?:application\/(?:octet-stream|x-download)|binary\/octet-stream)\b/i.test(type);
        if (!options.search && !htmlType && !pdfType && !benignBinaryType) {
          void response.body?.cancel().catch(() => {});
          throw new RetrievalError("지원하지 않는 원문 응답 형식", "unsupported");
        }
        if (!options.search && htmlType && /attachment/i.test(disposition)) {
          void response.body?.cancel().catch(() => {});
          throw new RetrievalError("HTML 첨부 응답은 원문으로 읽지 않습니다.", "unsupported");
        }
        const byteLimit = !options.search && (pdfType || benignBinaryType) ? PDF_EVIDENCE_LIMITS.maxCompressedBytes : MAX_BYTES;
        if (Number(response.headers.get("content-length")) > byteLimit) {
          void response.body?.cancel().catch(() => {});
          throw new RetrievalError("원문 크기 상한 초과", "unsupported");
        }
        if (!response.body) throw new RetrievalError("빈 원문 응답", "unsupported");
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          for (;;) {
            const chunk = await bounded(reader.read());
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > byteLimit) throw new RetrievalError("원문 크기 상한 초과", "unsupported");
            chunks.push(chunk.value);
          }
        } finally { void reader.cancel().catch(() => {}); }
        const all = new Uint8Array(bytes);
        let offset = 0;
        for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
        requestAttempt.outcome = "success";
        delete requestAttempt.code;
        if (!options.search && (pdfType || benignBinaryType)) {
          if (!hasPdfMagic(all)) throw new RetrievalError("PDF 식별자가 없는 첨부 응답", "unsupported");
          return { text: "", bytes: all, url: current, format: "pdf" };
        }
        const charset = type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
          new TextDecoder().decode(all.subarray(0, 4096)).match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
        let text: string;
        try { text = new TextDecoder(charset, { fatal: true }).decode(all); }
        catch { throw new RetrievalError("지원하지 않거나 손상된 문자 인코딩", "unsupported"); }
        if (!text.trim()) throw new RetrievalError("빈 원문 응답", "unsupported");
        return { text, bytes: all, url: current, format: "html" };
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      // 외부 예외에는 URL·인증 헤더가 섞일 수 있어 그대로 저장하지 않는다.
      failure = error instanceof RetrievalError ? error : new RetrievalError(signal.aborted ? "원문 조회 시간 초과" : "원문 통신 실패", "unavailable", true,
        signal.aborted ? "timeout" : "network");
      if (requestAttempt && requestAttempt.outcome !== "success") { requestAttempt.outcome = "failure"; requestAttempt.code = failure.code; }
      if (!options.search) failure.finalUrl = current;
      if (!failure.retry) break;
    }
  }
  throw failure;
}

export async function collectDraftEvidence(input: EvidenceInput, dependencies: EvidenceDependencies = {}): Promise<DraftEvidence> {
  input.signal?.throwIfAborted();
  if (input.recovery && (!Number.isSafeInteger(input.recovery.attempt) || input.recovery.attempt < 1)) throw new Error("원문 복구 시도 번호 오류");
  const limits = dependencies.limits ?? readEvidenceLimits();
  readEvidenceLimits((key) => limits[(Object.keys(LIMIT_KEYS) as (keyof EvidenceLimits)[]).find((name) => LIMIT_KEYS[name] === key)!]);
  const fetcher = dependencies.fetch ?? fetch;
  const today = input.today ?? new Date();
  const collectedAt = today.toISOString();
  const brief = input.brief;
  const question = brief?.question ?? input.title;
  // 확인할 문서는 탐색 지시다. 실제 답변 사실은 answerScope만 빠짐없이 충족해야 한다.
  const texts = [...new Set((brief ? brief.answerScope : [`기존 주제 질문: ${input.title}${input.keyword ? ` (키워드: ${input.keyword})` : ""}`]).map(normalize).filter(Boolean))];
  const requested = period([input.title, question, ...texts].join("\n"));
  const evidence: DraftEvidence = {
    schemaVersion: 2, collectedAt, collectedOn: kstDateKey(today),
    request: { title: input.title, keyword: input.keyword?.trim() || null, category: input.category ?? "", question,
      requirements: texts, kind: brief?.kind ?? "search", requestedPeriod: requested.raw },
    requirements: texts.map((text) => {
      const facetTexts = evidenceRequirementFacets(text);
      return { id: evidenceId("requirement", text), text, status: "missing" as const, sourceIds: [], excerptIds: [],
        ...(facetTexts.length > 1 ? { facets: facetTexts.map((facet, index) => ({
          id: evidenceFacetId(text, facet, index), text: facet, status: "missing" as const, sourceIds: [], excerptIds: [],
        })) } : {}) };
    }),
    sources: [], status: "insufficient", failures: [], requestAttempts: [], remainingUrls: [],
    timeSensitive: brief?.kind === "news" || requested.raw !== null || input.category?.split("::").at(-1) === "경제뉴스 해설" ||
      /현재|최신|오늘|올해|개정|시행|금리|환율|공제|세액|한도|계약|발표|결정|자격|요건|급등|급락|동결|인하|인상|공시|분양|\d{4}년|\d{1,2}월/.test([input.title, question, ...texts].join(" ")),
  };
  const semanticCandidates: EvidenceSelectionCandidate[] = [];
  const queue: { url: string; kind: "explicit" | "seed" | "search" | "detail" }[] = [];
  const seenUrls = new Set<string>();
  const documentKey = (value: string) => {
    const url = new URL(value);
    // 국세청 콘텐츠 ID가 같으면 mi는 메뉴 경로다. 저장 URL·근거 ID는 바꾸지 않고 조회만 중복 제거한다.
    if ((url.hostname === "nts.go.kr" || url.hostname.endsWith(".nts.go.kr")) &&
        url.pathname === "/nts/cm/cntnts/cntntsView.do" && /^\d+$/.test(url.searchParams.get("cntntsId") ?? "")) {
      url.searchParams.delete("mi");
    }
    return url.href;
  };
  const prior = input.recovery?.previous;
  // 요청이 바뀌면 옛 제외 사유·질의를 새 요청에 적용하지 않는다. 자동 복구의 명시 URL만으로는 해제하지 않는다.
  const previous = prior && (Object.keys(evidence.request) as (keyof DraftEvidence["request"])[])
    .every((key) => JSON.stringify(prior.request[key]) === JSON.stringify(evidence.request[key])) ? prior : undefined;
  const unsuitableUrls = new Set(previous?.discoveryTrace?.rejectedUrls ?? []);
  const attemptedQueries = new Set(previous?.discoveryTrace?.attemptedQueries ?? []);
  for (const attempt of previous?.requestAttempts ?? []) {
    const query = attempt.kind === "search" ? new URL(attempt.url).searchParams.get("query") : null;
    if (query) attemptedQueries.add(query);
  }
  const previousUrls = new Set<string>();
  for (const source of previous?.sources ?? []) {
    for (const raw of [source.url, source.requestedUrl]) {
      const url = canonicalEvidenceUrl(raw);
      if (!url) continue;
      previousUrls.add(url);
      // 구버전의 실패 코드를 추정하지 않는다. 실제 상태·구절만으로 부적합 재조회를 피한다.
      if (source.status === "unsupported" || (source.status === "retrieved" && !source.excerpts.length) ||
          previous?.failures.some((f) => f.source === source.id &&
            ["unsupported", "proposal", "period_mismatch", "future_date", "source_gap"].includes(f.code ?? ""))) unsuitableUrls.add(url);
    }
  }
  const addUrl = (raw: string, kind: (typeof queue)[number]["kind"]) => {
    const url = canonicalEvidenceUrl(raw);
    if (!url) { evidence.failures.push({ source: "source-url", code: "invalid_response", message: "공식 HTTPS 원문 주소가 아니어서 제외했습니다." }); return; }
    const identity = documentKey(url);
    if ([...unsuitableUrls].some((known) => documentKey(known) === identity)) return;
    const pending = queue.find((candidate) => documentKey(candidate.url) === identity);
    if (pending && kind === "detail") pending.kind = kind;
    if (!seenUrls.has(identity)) { seenUrls.add(identity); queue.push({ url, kind }); }
  };
  const addNextUrls = (urls: string[]) => {
    const next: (typeof queue)[number][] = [];
    for (const raw of urls) {
      addUrl(raw, "detail");
      const url = canonicalEvidenceUrl(raw);
      if (!url) continue;
      const index = queue.findIndex((candidate) => documentKey(candidate.url) === documentKey(url));
      if (index >= 0) next.push(...queue.splice(index, 1));
    }
    queue.unshift(...next);
  };
  for (const url of previous?.remainingUrls ?? []) addUrl(url, "search");
  const explicitUrls = [...(input.sourceUrls ?? []), ...(brief?.followUp?.sourceUrl ? [brief.followUp.sourceUrl] : [])];
  // 연속 복구는 원래 명시 주소도 리셋하지 않는다. 미방문분은 큐, 재시도분은 이전 결과에서 온다.
  if (!previous) for (const url of explicitUrls) addUrl(url, "explicit");
  const subject = `${input.keyword ?? ""} ${question}`;
  const seeds = seedUrls(subject);
  // 이전 수집이 없으면 복구 진입점에서도 첫 수집이다. 연속 복구의 미방문 시드는 큐에서 이어받는다.
  if (!previous) for (const url of seeds) addUrl(url, "seed");
  // 시드 없는 금융 소재는 감독원부터 탐색한다. 검색 힌트일 뿐 기관명 자체를 근거로 쓰지 않는다.
  const searchDomain = seeds[0] ? new URL(seeds[0]).hostname.replace(/^www\./, "") :
    /코픽스|cofix/i.test(subject) ? "kfb.or.kr" : /세액|세금|연말정산|공제|연금소득/.test(subject) ? "nts.go.kr" :
    /청약/.test(subject) ? "applyhome.co.kr" : /부동산|주택|분양/.test(subject) ? "molit.go.kr" :
    /주식|코스피|상장|배당/.test(subject) ? "krx.co.kr" : "fss.or.kr";
  const credentials = dependencies.credentials === undefined
    ? process.env.NAVER_CLIENT_ID && process.env.NAVER_CLIENT_SECRET ? { id: process.env.NAVER_CLIENT_ID, secret: process.env.NAVER_CLIENT_SECRET } : null
    : dependencies.credentials;
  const queryStems = [...new Set([
    ...(brief ? [`${input.keyword ?? ""} ${terms(brief.evidenceNeeded.join(" ")).slice(0, 5).join(" ")}`.trim(), terms(question).slice(0, 5).join(" ")] : []),
    ...(input.keyword?.trim() ? [input.keyword.trim()] : []),
    ...buildEvidenceQueries(input.title, input.keyword),
  ].filter(Boolean))];
  // 명시된 기관을 먼저 고르게 탐색하고, 이름을 인식하지 못한 소재는 기존 주제 기반 기관을 유지한다.
  const searchDomains = [...new Set([...evidenceNeededDomains(brief), searchDomain])];
  let queries = roundRobinQueries(queryStems, searchDomains, limits.queryLimit);
  if (previous && input.recovery) {
    const missing = evidence.requirements.filter((r) => input.recovery!.missingRequirements.some((m) => m === r.id || normalize(m) === r.text));
    const plans = missing.map((requirement) => {
      // 누락 메타데이터는 고정된 기관·자료 종류만 고른다. 검색 결과나 모델이 질의를 지시하지 않는다.
      const metadata = `${requirement.text} ${subject}`;
      const domains = /귀속|소득|공제|세액|세금|연말정산/.test(metadata) ? ["nts.go.kr", "moef.go.kr", "law.go.kr", "korea.kr"] :
        /예금보호|보호한도|예금자보호/.test(metadata) ? ["kdic.or.kr", "fsc.go.kr", "fss.or.kr", "korea.kr"] :
        /청약|주택|부동산|분양/.test(metadata) ? ["molit.go.kr", "applyhome.co.kr", "khug.or.kr", "hf.go.kr", "korea.kr"] :
        /기준금리|통화정책|금통위|환율/.test(metadata) ? ["bok.or.kr", "moef.go.kr", "korea.kr"] :
        /주식|코스피|상장|배당/.test(metadata) ? ["krx.co.kr", "fss.or.kr", "fsc.go.kr", "korea.kr"] :
        /코픽스|cofix/i.test(metadata) ? ["kfb.or.kr", "fsc.go.kr", "fss.or.kr"] : ["fss.or.kr", "fsc.go.kr", "korea.kr"];
      const alternatives = [...new Set([...evidenceNeededDomains(brief), ...domains.filter((domain) => domain !== searchDomain), searchDomain])];
      const cause = requested.raw ? `${requested.raw} 적용 안내` : /시행|개정|법령/.test(requirement.text) ||
        previous?.failures.some((f) => f.code === "proposal" || f.code === "future_date") ? "시행 확정 안내" :
        /발표|결정|공시/.test(requirement.text) ? "발표 원문" : "공식 안내 본문";
      return alternatives.map((_, index) => {
        const domain = alternatives[(index + (input.recovery!.attempt - 1) % alternatives.length) % alternatives.length];
        return `${input.keyword?.trim() || terms(input.title).slice(0, 3).join(" ")} ${terms(requirement.text).join(" ")} ${cause} site:${domain}`;
      });
    });
    // 한 요구사항의 기관 후보가 질의 상한을 독점하지 않도록 누락 요구사항을 먼저 순회한다.
    queries = [...new Set(Array.from({ length: Math.max(0, ...plans.map((plan) => plan.length)) }, (_, index) =>
      plans.flatMap((plan) => plan[index] ? [plan[index]] : [])).flat())]
      .filter((query) => !attemptedQueries.has(query));
  }
  queries = queries.slice(0, limits.queryLimit);
  if (!credentials && queue.length < limits.sourceLimit) evidence.failures.push({ source: "web-search", code: "search_config", message: "공식 원문 탐색용 검색 API 자격증명이 없습니다." });
  if (credentials) for (const query of queries) {
    try {
      const result = await fetchText(`https://openapi.naver.com/v1/search/webkr.json?query=${encodeURIComponent(query)}&display=${limits.sourceLimit}`, {
        fetch: fetcher, limits, signal: input.signal, search: true, requestAttempts: evidence.requestAttempts!,
        headers: { "X-Naver-Client-Id": credentials.id, "X-Naver-Client-Secret": credentials.secret },
      });
      const data: unknown = JSON.parse(result.text);
      if (!data || typeof data !== "object" || !Array.isArray((data as { items?: unknown }).items)) throw new RetrievalError("검색 응답 형식 오류", "unavailable");
      for (const item of (data as { items: unknown[] }).items) {
        if (item && typeof item === "object" && "link" in item && typeof item.link === "string" && canonicalEvidenceUrl(item.link)) addUrl(item.link, "search");
      }
    } catch (error) {
      input.signal?.throwIfAborted();
      evidence.failures.push({ source: "web-search", code: error instanceof RetrievalError ? error.code : "invalid_response", message: error instanceof RetrievalError ? error.message : "검색 응답을 읽지 못했습니다." });
    }
  }
  for (const url of input.discoveryUrls ?? []) addUrl(url, "search");
  // 일시 통신 실패는 대체 후보 뒤에서 읽되 확보했던 근거는 아래에서 재확인 자리를 배정한다.
  for (const url of explicitUrls.filter((url) => previousUrls.has(canonicalEvidenceUrl(url) ?? ""))) addUrl(url, "explicit");
  for (const source of previous?.sources ?? []) addUrl(source.requestedUrl, "search");
  if (previous) {
    const useful = previous.sources.filter((source) => source.status === "retrieved" && source.excerpts.length &&
      queue.some((candidate) => documentKey(candidate.url) === documentKey(source.url)));
    const covered = new Set<string>();
    const priority: string[] = [];
    const needsDiscovery = previous.requirements.some((requirement) => requirement.status === "missing") &&
      queue.some((candidate) => !useful.some((source) => documentKey(source.url) === documentKey(candidate.url)));
    const recheckLimit = Math.max(0, limits.sourceLimit - (needsDiscovery ? 1 : 0));
    while (useful.length && priority.length < recheckLimit) {
      const coverage = (source: EvidenceSource) => new Set(source.excerpts.flatMap((excerpt) => excerpt.requirementIds)
        .filter((id) => !covered.has(id))).size;
      useful.sort((left, right) => coverage(right) - coverage(left));
      const source = useful.shift()!;
      if (!coverage(source)) continue;
      priority.push(documentKey(source.url));
      source.excerpts.forEach((excerpt) => excerpt.requirementIds.forEach((id) => covered.add(id)));
    }
    // 실제로 다시 읽어 재판정한다. 이전 available·조회 시각을 새 수집 결과로 복사하지 않는다.
    const rank = (url: string) => {
      const index = priority.indexOf(documentKey(url));
      return index < 0 ? priority.length : index;
    };
    queue.sort((left, right) => rank(left.url) - rank(right.url));
  }
  const subjects = terms(input.keyword ?? "").length ? terms(input.keyword!) : terms(input.title);
  const subjectMatches = (text: string) => subjects.some((term) => text.toLowerCase().replace(/\s/g, "").includes(term));
  const attachmentTerms = [...new Set(terms(`${subject} ${brief?.evidenceNeeded.join(" ") ?? ""}`))];
  const scopeTerms = terms(brief?.answerScope.join(" ") ?? input.title).filter((t) => !subjects.includes(t));
  // 정책 시점에 직접 붙은 연·월·일만 연결한다. 여러 범위가 모순되면 하나를 골라 승인하지 않는다.
  const effectivePeriods: string[][] = [];
  const addEffectivePeriod = (year: string, month?: string, day?: string) => {
    const start = parsedDate(`${year}-${month ?? "1"}-${day ?? "1"}`).value;
    effectivePeriods.push(start ? [start.slice(0, day ? 10 : month ? 7 : 4)] : []);
  };
  for (const m of question.matchAll(/((?:19|20)\d{2})(?:\s*년(?:\s*(\d{1,2})\s*월(?:\s*(\d{1,2})\s*일)?)?|-(\d{2})(?:-(\d{2}))?)\s*(?:부터|에)?\s*(?:시행|적용|도입|바뀌|변경)/g)) {
    addEffectivePeriod(m[1], m[2] ?? m[4], m[3] ?? m[5]);
  }
  const [year, month] = evidence.collectedOn.split("-").map(Number);
  for (const m of question.matchAll(/(내년|다음\s*해)(?:\s*(\d{1,2})\s*월(?:\s*(\d{1,2})\s*일)?)?\s*(?:부터|에)?\s*(?:시행|적용|도입|바뀌|변경)/g)) {
    addEffectivePeriod(String(year + 1), m[2], m[3]);
  }
  for (const m of question.matchAll(/다음\s*(달|분기)\s*(?:부터|에)?\s*(?:시행|적용|도입|바뀌|변경)/g)) {
    const startMonth = m[1] === "달" ? month : Math.floor((month - 1) / 3) * 3 + 3;
    effectivePeriods.push(Array.from({ length: m[1] === "달" ? 1 : 3 }, (_, i) => {
      const offset = startMonth + i;
      return parsedDate(`${year + Math.floor(offset / 12)}-${offset % 12 + 1}-1`).value!.slice(0, 7);
    }));
  }
  const openFutureScope = /향후|개정안|입법예고|행정예고|(?:시행|도입|적용|개정|변경)(?:할|될)?\s*예정/.test(question);
  // 후보 목록은 수집 예산과 다르다. 목록 한 장을 읽었다고 그 안의 상세 주소를 버리지 않는다.
  for (let fetched = 0; fetched < limits.sourceLimit && queue.length; fetched++) {
    input.signal?.throwIfAborted();
    const detailIndex = isDiscoveryListing(queue[0].url)
      ? queue.findIndex((candidate) => candidate.kind === "detail" && !isDiscoveryListing(candidate.url)) : -1;
    const { url: requestedUrl } = queue.splice(detailIndex >= 0 ? detailIndex : 0, 1)[0];
    const source: EvidenceSource = { id: evidenceId("source", requestedUrl), url: requestedUrl, requestedUrl,
      publisher: officialEvidencePublisher(new URL(requestedUrl).hostname)!, title: "", retrievedAt: collectedAt,
      status: "unavailable", documentStatus: "unknown", publishedOn: unknownDate(), effectiveOn: unknownDate(), applicablePeriod: unknownDate(), excerpts: [] };
    try {
      const result = await fetchText(requestedUrl, { fetch: fetcher, limits, signal: input.signal, requestAttempts: evidence.requestAttempts! });
      source.url = result.url; source.id = evidenceId("source", result.url);
      source.publisher = officialEvidencePublisher(new URL(result.url).hostname)!;
      source.format = result.format;
      const parsed = result.format === "pdf"
        ? await extractPdf(result.bytes, dependencies.pdf, input.signal)
        : extractHtml(result.text);
      const { paragraphs, passages, documentTitle, ...fields } = parsed;
      const links: ReturnType<typeof extractHtml>["links"] = result.format === "html"
        ? (parsed as ReturnType<typeof extractHtml>).links : [];
      Object.assign(source, fields);
      const content = paragraphs.join("\n");
      if (/로그인|접근\s*(?:거부|제한)|오류|페이지를\s*찾을\s*수|access denied|not found/i.test(source.title) ||
          /(?:로그인|자바스크립트|javascript).{0,25}(?:필요|활성화|enable|required)/i.test(content) ||
          (result.format === "html" && /<input\b[^>]*type=["']password/i.test(result.text))) throw new RetrievalError("로그인·오류·스크립트 의존 페이지", "unsupported");
      const listing = result.format === "html" && isDiscoveryListing(result.url);
      if (listing) {
        for (const link of links) {
          if (!subjectMatches(link.text)) continue;
          try { addUrl(new URL(link.url, result.url).href, "detail"); } catch { /* 문서 목록의 잘못된 링크는 조회하지 않는다. */ }
        }
        throw new RetrievalError("목록·탐색 페이지는 원문 근거가 아닙니다.", "unsupported");
      }
      const attachments = result.format === "html" ? attachmentCandidates(result.url, links, attachmentTerms) : [];
      const queueAttachments = () => addNextUrls(attachments);
      if (!paragraphs.some((p) => p.length >= 35 && p.length <= MAX_EXCERPT_CHARS)) {
        queueAttachments();
        throw new RetrievalError("실질적인 원문 본문 없음", "unsupported");
      }
      source.status = "retrieved";
      const proposalAllowed = evidence.request.kind === "news" && /개정안|입법예고|행정예고|제안|법률안|추진|예정|검토/.test(question);
      const periodMatch = !requested.raw || (requested.value !== null && source.applicablePeriod.value === requested.value &&
        (/계약/.test(requested.raw) === /계약/.test(source.applicablePeriod.raw ?? "")) &&
        (/귀속/.test(requested.raw) === /귀속/.test(source.applicablePeriod.raw ?? "")) &&
        (requested.raw.match(/이후|이전|부터|까지/)?.[0] ?? "") === (source.applicablePeriod.raw?.match(/이후|이전|부터|까지/)?.[0] ?? ""));
      const effectivePeriodMatch = effectivePeriods.every((prefixes) => prefixes.some((prefix) => source.effectiveOn.value?.startsWith(prefix)));
      // '무엇부터/어디부터'는 순서 질문이다. 열린 미래 질문도 명시된 기간 불일치를 면제하지 않는다.
      const futureCurrentRule = evidence.timeSensitive && source.effectiveOn.value && source.effectiveOn.value > evidence.collectedOn &&
        !openFutureScope && !effectivePeriods.length;
      const ambiguousDates = evidence.timeSensitive && [source.effectiveOn, source.applicablePeriod].some((date) => date.raw !== null && date.value === null);
      const futurePublication = evidence.timeSensitive && source.publishedOn.value && source.publishedOn.value > evidence.collectedOn;
      if (source.documentStatus === "proposal" && !proposalAllowed) evidence.failures.push({ source: source.id, code: "proposal", message: "제안·개정안은 현행 규칙의 근거로 쓰지 않습니다." });
      else if (!periodMatch) evidence.failures.push({ source: source.id, code: "period_mismatch", message: "요청한 귀속·적용기간·계약시점의 일치 원문이 없습니다." });
      else if (ambiguousDates) evidence.failures.push({ source: source.id, code: "period_mismatch", message: "시행일·적용기간의 범위를 하나로 확정할 수 없어 시점 의존 근거로 쓰지 않습니다." });
      else if (futurePublication) evidence.failures.push({ source: source.id, code: "future_date", message: "미래 발표일 자료를 현재 시점의 근거로 쓰지 않습니다." });
      else if (!effectivePeriodMatch) evidence.failures.push({ source: source.id, code: "period_mismatch", message: "원문 시행일이 질문에서 요청한 정책 시행 기간과 일치하지 않습니다." });
      else if (futureCurrentRule) evidence.failures.push({ source: source.id, code: "future_date", message: "미래 시행 원문을 현재 규칙에 적용할 수 없습니다." });
      else {
        // 실제 문서 제목의 경로만 주제 문맥으로 쓴다. 메뉴·본문 전체의 우연한 언급은 쓰지 않는다.
        const titleContext = source.title && documentTitle.includes(source.title) ? documentTitle : source.title;
        let pdfExcerptChars = 0;
        for (const text of paragraphs) {
          const passage = passages.get(text)!;
          if (titleContext !== source.title && passage.headings.length <= 1 &&
              (!passage.headings.length || passage.headings[0] === source.title)) passage.headings = [titleContext];
          const excerptChars = text.length + passage.requiredContext.join(" ").length;
          if (text.length < 35 || excerptChars > MAX_EXCERPT_CHARS ||
               (source.format === "pdf" && pdfExcerptChars + excerptChars > MAX_EXCERPT_CHARS)) continue;
          const candidate: EvidenceSelectionCandidate = { id: `${source.id}:${evidenceId("excerpt", text)}`, sourceId: source.id,
            sourceTitle: titleContext, sourceUrl: source.url, text, passage };
          semanticCandidates.push(candidate);
          const matched = evidence.requirements.map((requirement) => ({ requirement,
            facetIds: requirement.facets?.filter((facet) => matchesEvidenceRequirement(text, facet.text, {
              subjects, scopeTerms, source: { ...source, title: titleContext }, passage, documentRequirement: false, facet: true,
            })).map((facet) => facet.id) ?? [],
            whole: !requirement.facets && matchesEvidenceRequirement(text, requirement.text, {
              subjects, scopeTerms, source: { ...source, title: titleContext }, passage, documentRequirement: false,
            }),
          })).filter((match) => match.whole || match.facetIds.length);
          if (matched.length) {
            const facetIds = matched.flatMap((match) => match.facetIds);
            source.excerpts.push({ id: evidenceId("excerpt", text), text, requirementIds: matched.map((match) => match.requirement.id),
              ...(facetIds.length ? { facetIds } : {}),
              ...(passage.kind !== "paragraph" || passage.whole || passage.headings.length || passage.requiredContext.length ? { passage } : {}) });
            if (source.format === "pdf") pdfExcerptChars += excerptChars;
          }
        }
        if (!source.excerpts.length) evidence.failures.push({ source: source.id, code: "source_gap", message: "구체 소재와 답변 요구사항을 함께 뒷받침하는 원문 구절이 없습니다." });
      }
      const coversAll = evidence.requirements.every((requirement) => requirement.facets
        ? requirement.facets.every((facet) => source.excerpts.some((excerpt) => excerpt.facetIds?.includes(facet.id)))
        : source.excerpts.some((excerpt) => excerpt.requirementIds.includes(requirement.id)));
      if (!coversAll) queueAttachments();
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof RetrievalError && error.finalUrl) {
        source.url = error.finalUrl;
        source.id = evidenceId("source", source.url);
        source.publisher = officialEvidencePublisher(new URL(source.url).hostname)!;
      }
      source.status = error instanceof RetrievalError ? error.status : "unsupported";
      source.excerpts = [];
      evidence.failures.push({ source: source.id, code: error instanceof RetrievalError ? error.code : "invalid_response", message: error instanceof RetrievalError ? error.message : "원문을 해석하지 못했습니다." });
    }
    // 서로 다른 탐색 주소가 같은 최종 문서를 가리키면 한 번만 기록한다.
    if (!evidence.sources.some((s) => s.id === source.id)) evidence.sources.push(source);
    if (source.status === "unsupported" || (source.status === "retrieved" && !source.excerpts.length)) {
      unsuitableUrls.add(source.url);
      unsuitableUrls.add(source.requestedUrl);
    }
  }
  for (const attempt of evidence.requestAttempts!) {
    const query = attempt.kind === "search" ? new URL(attempt.url).searchParams.get("query") : null;
    if (query) attemptedQueries.add(query);
  }
  evidence.discoveryTrace = { rejectedUrls: [...unsuitableUrls], attemptedQueries: [...attemptedQueries] };
  const visitedUrls = new Set(evidence.requestAttempts!.filter((attempt) => attempt.kind === "source").map((attempt) => attempt.url));
  evidence.remainingUrls = queue.map((candidate) => candidate.url).filter((url) => !visitedUrls.has(url) && !unsuitableUrls.has(url));
  if (evidence.remainingUrls.length) evidence.failures.push({ source: "source-budget", code: "budget", message: `원문 조회 상한 ${limits.sourceLimit}개에 도달해 후보 주소 ${evidence.remainingUrls.length}개를 조회하지 못했습니다.` });
  if (!evidence.sources.length && !evidence.failures.length) evidence.failures.push({ source: "source-discovery", code: "source_gap", message: "조회할 수 있는 공식 대체 원문을 찾지 못했습니다." });
  const refreshCoverage = () => { for (const r of evidence.requirements) {
    for (const facet of r.facets ?? []) {
      const sources = evidence.sources.filter((source) => source.excerpts.some((excerpt) => excerpt.facetIds?.includes(facet.id)));
      facet.sourceIds = sources.map((source) => source.id);
      facet.excerptIds = [...new Set(sources.flatMap((source) => source.excerpts.filter((excerpt) => excerpt.facetIds?.includes(facet.id)).map((excerpt) => excerpt.id)))];
      facet.status = facet.excerptIds.length ? "available" : "missing";
    }
    const sources = evidence.sources.filter((s) => s.excerpts.some((e) => e.requirementIds.includes(r.id) &&
      (!r.facets || e.facetIds?.some((id) => r.facets!.some((facet) => facet.id === id)))));
    r.sourceIds = sources.map((s) => s.id);
    r.excerptIds = [...new Set(sources.flatMap((s) => s.excerpts.filter((e) => e.requirementIds.includes(r.id) &&
      (!r.facets || e.facetIds?.some((id) => r.facets!.some((facet) => facet.id === id)))).map((e) => e.id)))];
    r.status = r.facets ? r.facets.every((facet) => facet.status === "available") ? "available" : "missing" :
      r.excerptIds.length ? "available" : "missing";
  } };
  refreshCoverage();
  if (dependencies.selector && evidence.requirements.some((requirement) => requirement.status === "missing")) {
    const normalizedWords = (value: string) => value.normalize("NFKC").toLowerCase().match(/[가-힣a-z\d]+/g) ?? [];
    const termMatches = (text: string, term: string) => normalizedWords(text).some((word) => word.startsWith(term) || term.startsWith(word));
    const strongSubjects = subjects.filter((term) => !/^(?:경제|금융|정책|제도|자료|안내)$/.test(term));
    const targetDefinitions = evidence.requirements.flatMap((requirement) => requirement.facets
      ? requirement.facets.filter((facet) => facet.status === "missing").map((facet) => ({ requirement, facet }))
      : requirement.status === "missing" ? [{ requirement, facet: undefined }] : []);
    const ranked = new Map<string, EvidenceSelectionCandidate>();
    const targets: EvidenceSelectionTarget[] = [];
    let requestChars = 0;
    for (const { requirement, facet } of targetDefinitions) {
      const targetText = facet?.text ?? requirement.text;
      const requirementTerms = terms(targetText);
      const numericRequirement = /수치|금액|한도|비율|증가|감소|상승|하락|성장률|증감률|퍼센트|%/.test(targetText);
      const candidates = semanticCandidates.map((candidate, index) => {
        const headingText = `${candidate.sourceTitle} ${candidate.passage.headings.join(" ")}`;
        const passageText = `${candidate.text} ${candidate.passage.requiredContext.join(" ")}`;
        const subjectAnchor = strongSubjects.some((term) => termMatches(headingText, term));
        const overlap = requirementTerms.filter((term) => termMatches(passageText, term)).length;
        const numericRelation = numericRequirement && /\d[\d,.]*\s*(?:%|퍼센트|원|명|가구|포인트|배|조|억|만)?|증가|감소|상승|하락|성장/.test(passageText);
        const titleOnly = normalize(candidate.text) === normalize(candidate.sourceTitle) ||
          candidate.passage.headings.some((heading) => normalize(candidate.text) === normalize(heading));
        const attachmentOnly = !withoutAttachmentGuidance(candidate.text).trim();
        const eligible = subjectAnchor && (overlap > 0 || numericRelation) && !titleOnly && !attachmentOnly;
        const headingOverlap = requirementTerms.filter((term) => termMatches(headingText, term)).length;
        const subjectOverlap = strongSubjects.filter((term) => termMatches(headingText, term)).length;
        return { candidate, index, eligible, score: overlap * 8 + headingOverlap * 5 + subjectOverlap * 3 + Number(numericRelation) * 2 };
      }).filter((item) => item.eligible).sort((left, right) => right.score - left.score || left.index - right.index)
        .slice(0, MAX_SEMANTIC_CANDIDATES_PER_TARGET);
      const candidateIds: string[] = [];
      for (const item of candidates) {
        const additional = ranked.has(item.candidate.id) ? 0 : JSON.stringify(item.candidate).length;
        if (requestChars + additional > MAX_SEMANTIC_REQUEST_CHARS) continue;
        ranked.set(item.candidate.id, item.candidate); requestChars += additional; candidateIds.push(item.candidate.id);
      }
      if (candidateIds.length) targets.push({ requirementId: requirement.id, requirementText: requirement.text,
        ...(facet ? { facetId: facet.id, facetText: facet.text } : {}), candidateIds });
    }
    if (targets.length) {
      try {
        const request: EvidenceSelectionRequest = { question, subjects: strongSubjects, targets, candidates: [...ranked.values()] };
        const selected = await dependencies.selector(request, { signal: input.signal });
        input.signal?.throwIfAborted();
        if (!selected || !Array.isArray(selected.selections)) throw new Error("의미 근거 선택 응답 오류");
        const candidateMap = new Map(request.candidates.map((candidate) => [candidate.id, candidate]));
        for (const choice of selected.selections) {
          const target = request.targets.find((item) => item.requirementId === choice.requirementId &&
            item.facetId === choice.facetId && item.candidateIds.includes(choice.candidateId));
          const candidate = candidateMap.get(choice.candidateId);
          const source = candidate && evidence.sources.find((item) => item.id === candidate.sourceId && item.url === candidate.sourceUrl &&
            item.status === "retrieved" && item.documentStatus === "final");
          if (!target || !candidate || !source || !semanticCandidates.some((item) => item.id === candidate.id &&
              item.text === candidate.text && JSON.stringify(item.passage) === JSON.stringify(candidate.passage))) continue;
          const requirement = evidence.requirements.find((item) => item.id === target.requirementId)!;
          const excerptId = evidenceId("excerpt", candidate.text);
          let excerpt = source.excerpts.find((item) => item.id === excerptId);
          if (!excerpt) {
            if (source.format === "pdf" && source.excerpts.reduce((sum, item) => sum + item.text.length + (item.passage?.requiredContext.join(" ").length ?? 0), 0) +
                candidate.text.length + candidate.passage.requiredContext.join(" ").length > MAX_EXCERPT_CHARS) continue;
            excerpt = { id: excerptId, text: candidate.text, requirementIds: [], passage: candidate.passage };
            source.excerpts.push(excerpt);
          }
          if (!excerpt.requirementIds.includes(requirement.id)) excerpt.requirementIds.push(requirement.id);
          if (target.facetId) excerpt.facetIds = [...new Set([...(excerpt.facetIds ?? []), target.facetId])];
        }
        refreshCoverage();
      } catch (error) {
        input.signal?.throwIfAborted();
        // 의미 선택은 회수 경로일 뿐이다. 실패하면 원래 어휘 판정과 보류 상태를 그대로 유지한다.
        evidence.failures.push({ source: "semantic-selection", code: "invalid_response", message: "의미 근거 선택을 확인하지 못해 어휘 기준 결과를 유지했습니다." });
      }
    }
  }
  evidence.status = evidence.requirements.length > 0 && evidence.requirements.every((r) => r.status === "available") ? "ready" : "insufficient";
  return evidence;
}
