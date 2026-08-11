import { db } from "./db";
import { inferTopicCluster } from "./topic-strategy";
import { CREATOR_ADVISOR_CATEGORY } from "./creator-advisor-category";

export interface InflowKeywordOpportunity {
  query: string;
  rank: number | null;
  rankChange: number | null;
  ratio: number | null;
  score: number;
  cluster: string;
  existingTopics: number;
  publishedTopics: number;
  scheduledTopics: number;
  reason: string;
  suggestedAngles: string[];
}

interface KeywordRow {
  query: string;
  rank: number | null;
  rankChange: number | null;
  ratio: number | null;
}

interface TopicRow {
  title: string;
  keyword: string | null;
  status: string;
  topicCluster: string | null;
}

function normalize(s: string): string {
  return s.replace(/\s+/g, "").toLowerCase();
}

// 유입 검색어에서 바로 쓸 수 있는 글 각도 3개를 만든다.
//
// ⚠️ **분기 순서가 결과를 바꾼다**(첫 매칭 승). 좁은 의도(신청·세금·전망)를 먼저 보고
// 넓은 소재어(금리·상품명)를 뒤에 둔다. 순서를 뒤집으면 "청약 신청방법"이 금리 분기에
// 먼저 걸려 엉뚱한 각도가 나온다 — 오류가 아니라 "추천이 이상하다"로만 나타난다.
//
// 각도 문구에 수익·추천 표현을 넣지 않는다. 이 문자열이 그대로 주제 후보 제목의 씨앗이
// 되므로, 여기서 "○○ 추천 종목" 같은 각도를 만들면 유사투자자문 소지 글의 출발점이 된다.
function suggestedAngles(query: string): string[] {
  const base = query.trim();
  if (!base) return [];
  // 신청·가입 의도 — 절차와 서류가 궁금해서 검색한 경우
  if (/(신청|접수|가입|개설|발급|해지|중도|이체)/.test(base)) {
    return [
      `${base} 조건과 필요한 서류`,
      `${base} 순서와 놓치기 쉬운 단계`,
      `${base} 직접 해보고 확인한 점`,
    ];
  }
  // 자격·요건 의도 — "나는 해당될까"
  if (/(자격|요건|대상|기준|한도|소득|무주택|가점)/.test(base)) {
    return [
      `${base} 어디까지 해당되는지 정리`,
      `${base} 헷갈리는 기준 짚어보기`,
      `${base} 확인해보고 알게 된 점`,
    ];
  }
  // 세금·정산 의도 — 시행 시점과 개정 가능성을 반드시 함께 다뤄야 하는 소재
  if (/(세금|세율|공제|절세|정산|과세|취득세|양도|종부세|증여|상속)/.test(base)) {
    return [
      `${base} 올해 기준으로 정리`,
      `${base} 빠뜨리기 쉬운 항목`,
      `${base} 직접 계산해보고 확인한 점`,
    ];
  }
  // 전망·시나리오 의도 — 단정을 피하고 "볼 지표"로 되돌린다
  if (/(전망|추이|인하|인상|하락|상승|흐름|시황|시세)/.test(base)) {
    return [
      `${base} 지금 상황 정리`,
      `${base} 왜 움직였는지 배경`,
      `${base} 앞으로 볼 지표`,
    ];
  }
  // 비교·선택 의도
  if (/(비교|차이|어디가|추천|순위|장단점|갈아타)/.test(base)) {
    return [
      `${base} 조건별로 나눠 보기`,
      `${base} 나에게 맞는 기준 정하기`,
      `${base} 직접 비교해보고 남은 판단`,
    ];
  }
  // 금리·수익 소재 — 조회 시점 표기가 필요한 소재
  if (/(금리|이자|수익률|배당|이율|우대)/.test(base)) {
    return [
      `${base} 지금 어디까지 왔나`,
      `${base} 조건 따라 달라지는 부분`,
      `${base} 확인해보고 정리한 기준`,
    ];
  }
  return [
    `${base} 기본부터 정리`,
    `${base} 확인할 조건과 주의할 점`,
    `${base} 직접 알아보고 남은 기록`,
  ];
}

export function scoreInflowKeyword(input: {
  rank: number | null;
  rankChange: number | null;
  ratio: number | null;
  existingTopics: number;
  publishedTopics: number;
}): number {
  let score = 50;
  if (input.rank != null) score += Math.max(0, 22 - input.rank);
  if (input.rankChange == null) score += 6; // new 키워드
  else if (input.rankChange > 0) score += Math.min(18, input.rankChange);
  else if (input.rankChange < 0) score -= Math.min(10, Math.abs(input.rankChange));
  if (input.ratio != null) score += Math.min(14, Math.round(input.ratio * 5000));
  if (input.existingTopics === 0) score += 12;
  else if (input.publishedTopics === 0) score += 6;
  else score -= Math.min(12, input.existingTopics * 2);
  return Math.max(1, Math.min(100, Math.round(score)));
}

export function getInflowKeywordOpportunities(limit = 12): InflowKeywordOpportunity[] {
  // 카테고리 라벨은 리터럴로 박지 않고 바인딩한다 — 수집(creator-advisor.ts)과 조회가
  // 같은 상수를 봐야 한다. 어긋나면 예외 없이 빈 배열이 나온다.
  const latest = db()
    .prepare("SELECT MAX(measured_date) AS measuredDate FROM creator_advisor_trend_keywords WHERE category = ?")
    .get(CREATOR_ADVISOR_CATEGORY) as { measuredDate: string | null };
  if (!latest.measuredDate) return [];
  const keywords = db()
    .prepare(
      `SELECT query, rank, rank_change AS rankChange, ratio
       FROM creator_advisor_trend_keywords
       WHERE measured_date = ? AND category = ?
       ORDER BY rank ASC
       LIMIT 30`
    )
    .all(latest.measuredDate, CREATOR_ADVISOR_CATEGORY) as KeywordRow[];
  const topics = db()
    .prepare("SELECT title, keyword, status, topic_cluster AS topicCluster FROM topics WHERE status != 'archived'")
    .all() as TopicRow[];

  return keywords
    .map((keyword) => {
      const cluster = inferTopicCluster(keyword.query, keyword.query);
      const q = normalize(keyword.query);
      const related = topics.filter((topic) => {
        const topicCluster = topic.topicCluster?.trim() || inferTopicCluster(topic.title, topic.keyword);
        return topicCluster === cluster || normalize(topic.title).includes(q) || (topic.keyword ? normalize(topic.keyword).includes(q) : false);
      });
      const publishedTopics = related.filter((topic) => topic.status === "published").length;
      const scheduledTopics = related.filter((topic) => topic.status === "scheduled").length;
      const score = scoreInflowKeyword({
        rank: keyword.rank,
        rankChange: keyword.rankChange,
        ratio: keyword.ratio,
        existingTopics: related.length,
        publishedTopics,
      });
      const reason = [
        keyword.rank != null ? `${keyword.rank}위` : null,
        keyword.rankChange == null ? "신규" : keyword.rankChange > 0 ? `+${keyword.rankChange}` : keyword.rankChange < 0 ? `${keyword.rankChange}` : "변동없음",
        related.length === 0 ? "미작성 소재" : `관련 글 ${related.length}개`,
      ].filter(Boolean).join(" · ");
      return {
        query: keyword.query,
        rank: keyword.rank,
        rankChange: keyword.rankChange,
        ratio: keyword.ratio,
        score,
        cluster,
        existingTopics: related.length,
        publishedTopics,
        scheduledTopics,
        reason,
        suggestedAngles: suggestedAngles(keyword.query),
      };
    })
    .sort((a, b) => b.score - a.score || (a.rank ?? 999) - (b.rank ?? 999))
    .slice(0, limit);
}
