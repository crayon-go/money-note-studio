import { anthropic, CONTENT_STUDIO_MODEL_ID } from "./anthropic";
import {
  createContentStudioSelection,
  formulaSignature,
  parseContentStudioXml,
  normalizeIntroForCompare,
  LEAD_SENTENCE_MAX,
  LEAD_SENTENCE_MIN,
  TITLE_PREFERRED_MAX,
  TITLE_PREFERRED_MIN,
  type ContentStudioContext,
  type ContentStudioSelection,
} from "./content-studio";
import { INTRO_ARCHETYPES, TITLE_ARCHETYPES } from "./topic-universe";

export const CONTENT_STUDIO_CANDIDATE_SYSTEM_PROMPT = `당신은 블로그 본문을 쓰는 작가가 아니라 제목과 도입 후보만 만드는 편집자입니다.
주어진 계약에 맞는 후보를 다양하게 만들고, 설명 없이 지정된 XML만 출력하세요.`;

interface CandidateGenerationRequest {
  system: string;
  prompt: string;
  model: string;
  maxTokens: number;
  signal?: AbortSignal;
}

export type ContentStudioCandidateGenerator = (request: CandidateGenerationRequest) => Promise<string>;

function entityName(context: ContentStudioContext): string {
  return typeof context.entity === "string" ? context.entity : context.entity.canonicalName;
}

function list(values: readonly string[] | undefined): string {
  return values?.length ? values.join(", ") : "없음";
}

/**
 * 후보 생성 프롬프트.
 *
 * `evidencePrompt`는 `draft-evidence.ts`의 근거 블록 문자열이다. **본문 작가만 근거를 받으면
 * 안 된다** — 도입 hook은 "날짜·주체·무슨 일"을 요구하는 자리라 근거 없이 만들면 정확히
 * 거기서 숫자를 지어낸다(실측: `한국은행이 발표한 신규 코픽스가 지난달보다 0.12%p 올랐다`
 * — 0.12%p는 어느 기사에도 없고, 코픽스 공시 주체도 은행연합회다). 그 한 줄이 글 맨 앞
 * 첫 문장으로 발행되므로 본문 어디의 오류보다 눈에 잘 띈다.
 *
 * 문자열로 받는다. `draft-evidence.ts`를 여기서 import하지 않는 이유는 모듈 경계다 —
 * 이 파일은 `content-studio.ts`를 지나 클라이언트 번들(`edit/[id]/page.tsx`)과 타입을
 * 공유하므로, 서버 전용 모듈(fetch·DB 캐시)을 끌어들이지 않는다.
 */
export function buildContentStudioCandidatePrompt(
  context: ContentStudioContext,
  evidencePrompt?: string | null
): string {
  const narrative = context.narrativeProfile;
  const recent = context.recentSnapshots.slice(0, 12).map((snapshot, index) => {
    const introStart = normalizeIntroForCompare(snapshot.intro).split("\n").find((line) => line.trim())?.trim() ?? "";
    return `${index + 1}. title=${snapshot.title} | formula=${formulaSignature(snapshot.title)} | introStart=${introStart}`;
  });
  // 근거 블록은 생성 계약 **뒤**에 붙인다. hook에 "날짜·주체·무슨 일"을 요구하는 줄보다
  // 나중에 읽혀야 수치 금지가 이긴다.
  const evidence = evidencePrompt?.trim() ? `\n\n${evidencePrompt.trim()}` : "";
  return `[현재 콘텐츠]
primary query: ${context.primaryQuery}
entity: ${entityName(context)}
intent: ${context.intent}
angle: ${context.angle}
assigned title archetype: ${context.assignedTitleArchetype}
assigned intro archetype: ${context.assignedIntroArchetype}

[서술 각도]
id: ${narrative?.id ?? context.narrativeArchetype ?? "없음"}
태도: ${narrative?.stance ?? "없음"}
표지: ${list(narrative?.signals)}
근거 축: ${list(narrative?.sourceAxes)}
도입 방향: ${narrative?.introDirection ?? "없음"}
쓰지 않을 표현: ${list(narrative?.avoidPhrases)}

[최근 사용 기록, 최대 12개]
${recent.length ? recent.join("\n") : "없음"}

[허용 archetype]
title ${TITLE_ARCHETYPES.length}개: ${TITLE_ARCHETYPES.join(", ")}
intro ${INTRO_ARCHETYPES.length}개: ${INTRO_ARCHETYPES.join(", ")}

[생성 계약]
- title 후보는 8~12개, intro 후보는 3~5개를 만드세요.
- 배정 archetype 후보를 반드시 포함하되 후보마다 표현과 공식을 분산하세요.
- title은 ${TITLE_PREFERRED_MIN}~${TITLE_PREFERRED_MAX}자를 목표로 합니다. \`총정리\`·\`알아보기\`·\`~하는 법\`·\`추천\`은 쓰지 마세요.
- intro의 hook은 한 줄입니다. **날짜·주체·무슨 일**을 담은 사건 제시로 쓰고, 독자에게 던지는 질문으로 시작하지 마세요.
- lead는 **한 문단**입니다. ${LEAD_SENTENCE_MIN}~${LEAD_SENTENCE_MAX}개의 문장을 **줄바꿈 없이 한 줄로 이어** 쓰세요. 문장마다 줄을 바꾸면 후보가 탈락합니다.
- lead의 각 문장은 50자 안팎으로 끊고, 한 문장을 쉼표로 길게 잇지 마세요. 문단 전체는 110~140자입니다.
- **화자는 관찰자·해설자입니다.** \`저는\`·\`제가\`·\`직접 해보니\`·\`가입해봤습니다\` 같은 1인칭 경험 서술을 쓰지 마세요. 겪지 않은 일을 겪은 것처럼 쓰면 후보가 전부 탈락합니다.
- hook과 lead의 어미는 \`~다.\`로 씁니다. 경어체(\`~습니다\`)는 면책 문단에서만 쓰므로 후보에는 넣지 마세요.
- **인사말을 쓰지 않습니다.** \`안녕하세요\`·\`반갑습니다\`·자기소개·블로그 이름으로 시작하는 후보는 탈락합니다. 글은 hook의 첫 문장부터 사건입니다.
- intro 후보에는 H2, fence, 이미지 문법을 넣지 마세요.
- XML 선언, 주석, CDATA, 코드펜스, 숫자 entity를 쓰지 말고 root와 attribute는 아래 예시 그대로 작성하세요.

[정확한 출력 schema]
<candidates version="1">
<title id="t1" archetype="허용 title archetype">제목</title>
... title 총 8~12개
<intro id="i1" archetype="허용 intro archetype"><hook>한 줄 hook</hook><lead>첫 문장. 둘째 문장. 셋째 문장.</lead></intro>
... intro 총 3~5개(lead는 줄바꿈 없는 한 문단, 문장 ${LEAD_SENTENCE_MIN}~${LEAD_SENTENCE_MAX}개)
</candidates>${evidence}`;
}

async function defaultGenerate(request: CandidateGenerationRequest): Promise<string> {
  // **`messages.stream`을 쓴다(`create`가 아니다).** `max_tokens`를 32,000으로 올린 뒤
  // non-streaming `create`가 SDK 단계에서 사전 거부됐다 —
  // `Streaming is required for operations that may take longer than 10 minutes`.
  // SDK가 max_tokens로 소요 시간을 추정해 던지는 것이라 응답을 기다리지도 않는다.
  // 그 예외는 다시 폴백으로 흘러서, 상한을 올린 조치가 **폴백률을 100%로 만들었다**.
  // 본문 작가(`draft-generation.ts`)가 이미 stream을 쓰는 것과 같은 이유다.
  const stream = anthropic().messages.stream({
    model: request.model,
    max_tokens: request.maxTokens,
    system: request.system,
    messages: [{ role: "user", content: request.prompt }],
  }, { signal: request.signal });
  const response = await stream.finalMessage();
  // **`max_tokens`에 걸려 잘린 응답을 XML 파서에게 넘기지 않는다.** 잘리면 파서는
  // `root는 version="1"인 candidates여야 합니다`로 실패하는데(앵커가 `$`라
  // `</candidates>`가 없으면 매칭이 안 된다), 그 메시지는 **XML 형식이 틀렸다는 뜻으로
  // 읽힌다.** 실제 원인은 형식이 아니라 길이이므로 다음 사람이 프롬프트의 schema 예시를
  // 들여다보게 되고, 거기엔 고칠 것이 없다.
  //
  // 실측(2026-08-16): 같은 프롬프트로 6회 호출했을 때 XML 본문은 1,586~3,124자로 거의
  // 일정한데 출력 토큰이 3,864~10,658로 3배 요동쳤다. 차이는 전부 thinking이고,
  // `max_tokens`는 thinking+텍스트 **합계** 상한이라 thinking이 길게 도는 회차만 잘린다.
  // 즉 **간헐적으로만** 폴백하고, 폴백한 초안은 형태 검사를 다 통과하므로 눈에 띄지 않는다.
  // draft 8이 그렇게 나왔다 — 제목과 도입 두 문단이 통째로 폴백 템플릿이었다.
  if (response.stop_reason === "max_tokens") {
    throw new Error(
      `후보 응답이 max_tokens(${request.maxTokens})에 걸려 잘렸습니다 — 출력 ${response.usage.output_tokens}토큰.`
    );
  }
  return response.content
    .filter((block) => block.type === "text")
    .map((block) => (block as { text: string }).text)
    .join("")
    .trim();
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function generateContentStudioSelection({
  context,
  signal,
  generate = defaultGenerate,
  evidencePrompt,
}: {
  context: ContentStudioContext;
  signal?: AbortSignal;
  generate?: ContentStudioCandidateGenerator;
  /** `draft-evidence.ts`가 만든 근거 블록. 없으면 수치 금지 규칙만 붙는다. */
  evidencePrompt?: string | null;
}): Promise<ContentStudioSelection> {
  try {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    const raw = await generate({
      system: CONTENT_STUDIO_CANDIDATE_SYSTEM_PROMPT,
      prompt: buildContentStudioCandidatePrompt(context, evidencePrompt),
      model: CONTENT_STUDIO_MODEL_ID,
      // Sonnet 5는 thinking이 기본 on이고 max_tokens가 thinking+텍스트 합계 상한이다.
      // 후보 XML 자체는 ~2000토큰인데 thinking 몫이 회차마다 크게 흔들린다 —
      // 같은 프롬프트 6회에서 출력 총량이 3,864~10,658토큰이었다(2026-08-16 실측).
      // 12,000은 그 최댓값과 12%밖에 안 떨어져 있어서 **간헐적으로 잘렸다**.
      // 여유를 3배로 둔다(상한이라 미사용분 과금 ❌).
      maxTokens: 32000,
      signal,
    });
    return createContentStudioSelection(
      parseContentStudioXml(raw),
      context,
      CONTENT_STUDIO_MODEL_ID
    );
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return createContentStudioSelection(null, context, CONTENT_STUDIO_MODEL_ID, reason);
  }
}
