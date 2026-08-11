import { anthropic, CONTENT_STUDIO_MODEL_ID } from "./anthropic";
import {
  createContentStudioSelection,
  formulaSignature,
  parseContentStudioXml,
  stripCanonicalGreeting,
  LEAD_LINE_MAX,
  LEAD_LINE_MIN,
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

export function buildContentStudioCandidatePrompt(context: ContentStudioContext): string {
  const narrative = context.narrativeProfile;
  const recent = context.recentSnapshots.slice(0, 12).map((snapshot, index) => {
    const introStart = stripCanonicalGreeting(snapshot.intro).split("\n").find((line) => line.trim())?.trim() ?? "";
    return `${index + 1}. title=${snapshot.title} | formula=${formulaSignature(snapshot.title)} | introStart=${introStart}`;
  });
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
- lead는 ${LEAD_LINE_MIN}~${LEAD_LINE_MAX}개의 문장을 각각 별도의 줄로 씁니다. 문장마다 실제 줄바꿈(\n)을 넣어 ${LEAD_LINE_MIN}~${LEAD_LINE_MAX}줄이 되게 하고, 한 문단으로 이어 붙이지 마세요.
- lead의 각 줄은 한 문장(50자 안팎)으로 끊고, 한 줄에 여러 문장을 쉼표로 길게 잇지 마세요.
- **화자는 관찰자·해설자입니다.** \`저는\`·\`제가\`·\`직접 해보니\`·\`가입해봤습니다\` 같은 1인칭 경험 서술을 쓰지 마세요. 겪지 않은 일을 겪은 것처럼 쓰면 후보가 전부 탈락합니다.
- hook과 lead의 어미는 \`~다.\`로 씁니다. 경어체(\`~습니다\`)는 인사말과 면책에서만 쓰므로 후보에는 넣지 마세요.
- intro 후보에는 인사말, H2, fence, 이미지 문법을 넣지 마세요.
- 최종 조립 시 코드가 **인사말을 글 맨 앞에** 붙이고 그 뒤에 hook과 lead를 놓습니다. 인사말을 직접 생성하지 마세요.
- XML 선언, 주석, CDATA, 코드펜스, 숫자 entity를 쓰지 말고 root와 attribute는 아래 예시 그대로 작성하세요.

[정확한 출력 schema]
<candidates version="1">
<title id="t1" archetype="허용 title archetype">제목</title>
... title 총 8~12개
<intro id="i1" archetype="허용 intro archetype"><hook>한 줄 hook</hook><lead>첫 문장.
둘째 문장.
셋째 문장.</lead></intro>
... intro 총 3~5개(lead는 문장마다 줄바꿈, ${LEAD_LINE_MIN}~${LEAD_LINE_MAX}줄)
</candidates>`;
}

async function defaultGenerate(request: CandidateGenerationRequest): Promise<string> {
  const response = await anthropic().messages.create({
    model: request.model,
    max_tokens: request.maxTokens,
    system: request.system,
    messages: [{ role: "user", content: request.prompt }],
  }, { signal: request.signal });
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
}: {
  context: ContentStudioContext;
  signal?: AbortSignal;
  generate?: ContentStudioCandidateGenerator;
}): Promise<ContentStudioSelection> {
  try {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    const raw = await generate({
      system: CONTENT_STUDIO_CANDIDATE_SYSTEM_PROMPT,
      prompt: buildContentStudioCandidatePrompt(context),
      model: CONTENT_STUDIO_MODEL_ID,
      // Sonnet 5는 thinking이 기본 on이고 max_tokens가 thinking+텍스트 합계 상한이다.
      // 후보 XML 자체는 ~2000토큰인데 thinking까지 합치면 4000을 거의 다 쓴다(실측 3499).
      // 잘리면 XML 파싱 실패 → fallback으로 새므로 여유를 크게 둔다(상한이라 미사용분 과금 ❌).
      maxTokens: 12000,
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
