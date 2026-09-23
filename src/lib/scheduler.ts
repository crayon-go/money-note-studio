// review_done 초안을 가용 슬롯에 분배해 publish_schedules에 INSERT.
//
// 설계:
//   - 매일 capacity N = daily_publish_count (설정)
//   - 발행 가능 시간대(기본 07:00~21:00, 설정)를 N등분하고 각 구간에서 시각 하나를 고른다.
//     예: 2건이면 07:00~14:00에서 1건 + 14:00~21:00에서 1건.
//     시각은 **날짜·구간 기반 결정적 해시**로 고른다 — Math.random()이면 스케줄을
//     재계산할 때마다 시각이 바뀌어 이월 계산이 흔들린다(isRestDay와 같은 이유).
//   - 주 1일 휴무: 주차 해시로 정해지는 요일은 발행을 건너뛴다(매일 정속 발행의
//     기계 패턴 완화 — 네이버 AI 양산 탐지 대응). 결정적이라 재실행에도 같은 날이 쉰다.
//   - 예약은 항상 다음날부터 잡는다. 오늘 슬롯은 사용하지 않는다.
//   - "마지막 업로드 이후부터" 채운다: 그날 이미 잡힌 슬롯이 k개면 앞 k개 구간은 건너뛰고
//     k+1번째 구간부터 사용.
//   - 그날 capacity를 다 채우면 나머지는 다음날 capacity로 이월
//
// 분배 흐름:
//   1) review_done 초안 조회 (오래된 순)
//   2) 내일부터 미래로 가며 가용 슬롯 생성. 이미 publish_schedules에 잡힌 슬롯이 있는 날은
//      capacity에서 차감하고, 그만큼 앞 구간을 건너뛴다. 휴무일은 통째로 건너뛴다.
//   3) 슬롯 ↔ 초안 1:1 매칭 → publish_schedules INSERT + topic.status='scheduled'
//
// scheduled_at은 **KST 문자열**(`YYYY-MM-DD HH:MM:SS`, `kstStamp()`)로 넣는다. 예전에는
// `toISOString()`으로 ISO-Z를 넣어서, 같은 컬럼을 문자열로 자르는 쪽(`substr(scheduled_at,1,10)`)이
// UTC 날짜를 읽었다 — KST 00:00~09:00 슬롯이 하루 전으로 세어졌다. 미리보기가 내려보내는
// scheduled_at도 같은 형태다(화면이 두 포맷을 구분할 이유가 없다). 반면 `startedFrom`은
// DB 컬럼이 아니라 응답 전용 필드라 ISO-Z를 유지한다.

import { db, type PublishSlotKind } from "./db";
import { kstDateKey, kstStamp, parseKstStamp, SQL_NOW } from "./kst";
import { boolSetting, intSetting } from "./settings";

interface AvailableSlot {
  scheduledAt: Date;
  slotKind: PublishSlotKind;
}

// 스케줄 계산에 필요한 설정 묶음. planAndPersist / preview가 같은 값을 보도록 한 번 읽어 넘긴다.
interface ScheduleSettings {
  dailyPublishCount: number;
  dayStartMin: number;
  dayEndMin: number;
  restDayEnabled: boolean;
  lookaheadDays: number;
}

function readScheduleSettings(): ScheduleSettings {
  const startHour = intSetting("publish_day_start_hour");
  const endHour = intSetting("publish_day_end_hour");
  return {
    dailyPublishCount: intSetting("daily_publish_count"),
    dayStartMin: startHour * 60,
    // 종료 ≤ 시작이면 구간 길이가 0 이하가 되어 그 날은 슬롯이 하나도 안 나온다.
    // 설정 화면에서 막지만, 두 값을 따로 저장하는 API 경로가 있어 여기서도 방어한다.
    // 최소 한 시간은 확보한다 — 조용히 발행이 멈추는 것보다 낫다.
    dayEndMin: Math.max(endHour, startHour + 1) * 60,
    restDayEnabled: boolSetting("publish_rest_day_enabled"),
    lookaheadDays: intSetting("publish_lookahead_days"),
  };
}

interface DraftToSchedule {
  draft_id: number;
  topic_id: number;
  category: string;
}

interface DraftToPreview extends DraftToSchedule {
  title: string;
}

export interface ScheduleResult {
  scheduled: number;
  remaining: number;
  startedFrom: string; // ISO
}

export interface SchedulePreviewItem {
  draft_id: number;
  topic_id: number;
  title: string;
  scheduled_at: string;
  slot_kind: PublishSlotKind;
}

export interface SchedulePreviewResult {
  scheduled: SchedulePreviewItem[];
  remaining: number;
  startedFrom: string;
}

export interface NextPublishDayOpening {
  day: string | null; // YYYY-MM-DD. 조회 범위 안에 발행일이 없으면 null.
  capacity: number; // 그날 상한 = daily_publish_count
  taken: number; // 그날 이미 예약된 건수
  open: number; // 더 채울 수 있는 건수 = capacity - taken
}

// 네이버 예약 UI가 10분 단위만 받는다 — 코드 제약이 아니라 외부 UI 제약이라 설정으로
// 노출하지 않는다. 발행 가능 시간대와 하루 개수는 설정 레지스트리에 있다.
const MINUTE_GRID = 10;

// 주 1일 휴무 — ISO 주차 기반 해시로 월~일 중 하루를 결정적으로 고른다.
// 랜덤이 아니라 결정적이어야 스케줄 재계산(재실행) 때 같은 날이 쉬어 이월이 안정적이다.
function isRestDay(day: Date): boolean {
  const oneJan = new Date(day.getFullYear(), 0, 1);
  const week = Math.floor(((day.getTime() - oneJan.getTime()) / 86_400_000 + oneJan.getDay()) / 7);
  // 주차·연도 해시 → 0~6. 주말(토=6,일=0)로 몰리지 않게 단순 mod로 분산.
  const restDow = (week * 31 + day.getFullYear()) % 7;
  return day.getDay() === restDow;
}

export function planAndPersistSchedules(now: Date = new Date(), readyDraftIds?: readonly number[]): ScheduleResult {
  const conn = db();
  const settings = readScheduleSettings();

  // 1) review_done 초안 (오래된 순으로)
  const drafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, t.category
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
        WHERE t.status = 'review_done'
          AND d.id = (SELECT MAX(current.id) FROM drafts current WHERE current.topic_id = t.id)
          AND NOT EXISTS (
            SELECT 1 FROM publish_schedules ps JOIN drafts registered ON registered.id = ps.draft_id
            WHERE registered.topic_id = t.id AND ps.status IN ('pending', 'processing', 'submitted', 'submitted_unverified')
          )
       ORDER BY d.id ASC`
    )
    .all() as DraftToSchedule[];
  if (readyDraftIds !== undefined) {
    const allowed = new Set(readyDraftIds);
    drafts.splice(0, drafts.length, ...drafts.filter((draft) => allowed.has(draft.draft_id)));
  }

  if (drafts.length === 0) {
    return { scheduled: 0, remaining: 0, startedFrom: now.toISOString() };
  }

  // 2) 가용 슬롯 생성 (내일부터 미래로)
  const slots = collectAvailableSlots(conn, settings, now, drafts.length);

  // 3) 슬롯 < 초안: 일부만 배치. 슬롯 >= 초안: 정확히 초안 수 만큼.
  const usable = slots.slice(0, drafts.length);
  const orderedDrafts = orderDraftsForCategoryDiversity(
    drafts,
    usable,
    existingCategoriesByDay(conn, now)
  );

  // 4) transaction으로 INSERT + UPDATE
  // draft_id에 UNIQUE 제약이 있으므로 재시도 가능한 기존 row를 먼저 정리한다.
  // submitted는 네이버 등록 완료 기록이므로 보존한다.
  const deleteOldPending = conn.prepare(
    `DELETE FROM publish_schedules
     WHERE draft_id = ?
        AND status = 'failed'`
  );
  const insertSchedule = conn.prepare(
    // `created_at`을 명시한다 — 생략하면 예약 행만 UTC가 되어 "언제 잡힌 예약인가"가
    // 다른 표와 9시간 어긋난다(표의 DEFAULT는 아직 `CURRENT_TIMESTAMP`다).
    `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, created_at)
     VALUES (?, ?, ?, 'pending', ${SQL_NOW})`
  );
  const updateTopic = conn.prepare(
    `UPDATE topics SET status = 'scheduled' WHERE id = ?`
  );

  const tx = conn.transaction((pairs: { draft: DraftToSchedule; slot: AvailableSlot }[]) => {
    for (const { draft, slot } of pairs) {
      deleteOldPending.run(draft.draft_id);
      insertSchedule.run(
        draft.draft_id,
        kstStamp(slot.scheduledAt),
        slot.slotKind
      );
      updateTopic.run(draft.topic_id);
    }
  });

  const pairs = orderedDrafts.slice(0, usable.length).map((d, i) => ({
    draft: d,
    slot: usable[i],
  }));
  tx(pairs);

  return {
    scheduled: pairs.length,
    remaining: drafts.length - pairs.length,
    startedFrom: now.toISOString(),
  };
}

export function previewSchedules(now: Date = new Date(), readyDraftIds?: readonly number[]): SchedulePreviewResult {
  const conn = db();
  const settings = readScheduleSettings();
  const drafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, d.title, t.category
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
        WHERE t.status = 'review_done'
          AND d.id = (SELECT MAX(current.id) FROM drafts current WHERE current.topic_id = t.id)
          AND NOT EXISTS (
            SELECT 1 FROM publish_schedules ps JOIN drafts registered ON registered.id = ps.draft_id
            WHERE registered.topic_id = t.id AND ps.status IN ('pending', 'processing', 'submitted', 'submitted_unverified')
          )
       ORDER BY d.id ASC`
    )
    .all() as DraftToPreview[];
  if (readyDraftIds !== undefined) {
    const allowed = new Set(readyDraftIds);
    drafts.splice(0, drafts.length, ...drafts.filter((draft) => allowed.has(draft.draft_id)));
  }

  if (drafts.length === 0) {
    return { scheduled: [], remaining: 0, startedFrom: now.toISOString() };
  }

  const slots = collectAvailableSlots(conn, settings, now, drafts.length);
  const usable = slots.slice(0, drafts.length);
  const orderedDrafts = orderDraftsForCategoryDiversity(
    drafts,
    usable,
    existingCategoriesByDay(conn, now)
  );
  return {
    scheduled: orderedDrafts.slice(0, usable.length).map((draft, i) => ({
      draft_id: draft.draft_id,
      topic_id: draft.topic_id,
      title: draft.title,
      scheduled_at: kstStamp(usable[i].scheduledAt),
      slot_kind: usable[i].slotKind,
    })),
    remaining: drafts.length - usable.length,
    startedFrom: now.toISOString(),
  };
}

function orderDraftsForCategoryDiversity<T extends DraftToSchedule>(
  drafts: T[],
  slots: AvailableSlot[],
  initialByDay: Map<string, Set<string>>
): T[] {
  const remaining = [...drafts];
  const ordered: T[] = [];
  const usedByDay = new Map<string, Set<string>>(
    [...initialByDay.entries()].map(([day, categories]) => [day, new Set(categories)])
  );

  for (const slot of slots) {
    if (remaining.length === 0) break;
    const day = kstDateKey(slot.scheduledAt);
    const used = usedByDay.get(day) ?? new Set<string>();
    let idx = remaining.findIndex((draft) => !used.has(draft.category));
    if (idx < 0) idx = 0;
    const [draft] = remaining.splice(idx, 1);
    ordered.push(draft);
    used.add(draft.category);
    usedByDay.set(day, used);
  }

  return ordered;
}

// 다음 발행일에 몇 건을 더 채울 수 있는지. 자동 운전이 "오늘 몇 개를 만들까"의 기준으로 쓴다 —
// 하루 발행 건수(daily_publish_count)에서 그날 이미 예약된 만큼을 뺀 수다.
//
// 다음 발행일이 이미 꽉 찼으면 그 다음 날로 넘어가지 않고 open=0을 돌려준다. 기준은 "하루 N건"
// 하나이고, 모레 분량은 내일 자동 운전이 같은 계산으로 만든다 — 여기서 이월을 시작하면 며칠치를
// 하루에 몰아 만들게 되고, 그건 사용자가 정한 하루 건수와 다른 숫자가 된다.
//
// 슬롯 시각은 보지 않고 개수만 센다. 구간이 좁아 10분 그리드 후보가 없는 경우까지 반영하려면
// 슬롯을 뽑아야 하지만, 그건 실제 분배(planAndPersistSchedules) 시점의 문제고 여기서는
// "몇 개를 만들 것인가"만 정한다.
export function nextPublishDayOpening(now: Date = new Date()): NextPublishDayOpening {
  const settings = readScheduleSettings();
  const takenByDay = scheduledCountByDay(db(), now);
  for (let dayOffset = 1; dayOffset <= settings.lookaheadDays; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    if (settings.restDayEnabled && isRestDay(day)) continue; // 주 1일 휴무는 발행일이 아니다
    const taken = takenByDay.get(kstDateKey(day)) ?? 0;
    return {
      day: kstDateKey(day),
      capacity: settings.dailyPublishCount,
      taken,
      open: Math.max(0, settings.dailyPublishCount - taken),
    };
  }
  return { day: null, capacity: settings.dailyPublishCount, taken: 0, open: 0 };
}

// 앞으로 발행 예정인 예약을 날짜별 개수로. capacity 차감의 근거다.
function scheduledCountByDay(conn: ReturnType<typeof db>, now: Date): Map<string, number> {
  const rows = conn
    .prepare(
      `SELECT scheduled_at FROM publish_schedules
       WHERE status IN ('pending','processing','submitted','submitted_unverified')
         AND scheduled_at >= ?`
    )
    .all(kstStamp(now)) as { scheduled_at: string }[];
  const map = new Map<string, number>();
  for (const row of rows) {
    const key = kstDateKey(parseKstStamp(row.scheduled_at));
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

function existingCategoriesByDay(conn: ReturnType<typeof db>, now: Date): Map<string, Set<string>> {
  const rows = conn
    .prepare(
      `SELECT ps.scheduled_at, t.category
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE ps.status IN ('pending','processing','submitted','submitted_unverified')
         AND ps.scheduled_at >= ?`
    )
    .all(kstStamp(now)) as { scheduled_at: string; category: string }[];

  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    const day = kstDateKey(parseKstStamp(row.scheduled_at));
    const set = map.get(day) ?? new Set<string>();
    set.add(row.category);
    map.set(day, set);
  }
  return map;
}

// 내일부터 미래로 가며 가용 슬롯을 시간순으로 반환.
function collectAvailableSlots(
  conn: ReturnType<typeof db>,
  settings: ScheduleSettings,
  now: Date,
  needed: number
): AvailableSlot[] {
  const out: AvailableSlot[] = [];

  // 이미 잡힌 슬롯 (앞으로 발행 예정) — 날짜별 개수 (capacity 차감용).
  const existingByDay = scheduledCountByDay(conn, now);

  for (let dayOffset = 1; dayOffset <= settings.lookaheadDays && out.length < needed; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    if (settings.restDayEnabled && isRestDay(day)) continue; // 주 1일 휴무 — 정속 발행 패턴 완화
    const key = kstDateKey(day);
    const existing = existingByDay.get(key) ?? 0;

    // 이 날의 capacity (설정). 이미 차있는 만큼 차감.
    const cap = settings.dailyPublishCount;
    const remaining = Math.max(0, cap - existing);
    if (remaining === 0) continue;

    // capacity N에 맞춰 발행 시간대를 N등분한 구간 내에서 시각을 뽑는다.
    // 이미 existing개가 잡혀 있으면 앞 existing개 구간은 건너뛰고 그 뒤부터(=마지막 업로드 이후) 채운다.
    const slots = pickSlotsForDay(day, now, cap, existing, remaining, settings);
    for (const s of slots) {
      out.push(s);
      if (out.length >= needed) break;
    }
  }
  return out;
}

// 한 날(day)에 capacity=N개 구간을 만들고, 각 구간에서 시각 1개를 뽑는다.
// existing: 이 날 이미 잡힌(=마지막 업로드까지의) 슬롯 수 → 앞 existing개 구간은 건너뛴다.
// 오늘이면 현재 시각이 이미 지난 구간도 추가로 건너뛴다.
// remaining: 이 날 새로 채울 수 있는 최대 개수(= capacity - existing).
function pickSlotsForDay(
  day: Date,
  now: Date,
  capacity: number,
  existing: number,
  remaining: number,
  settings: ScheduleSettings
): AvailableSlot[] {
  if (capacity <= 0 || remaining <= 0) return [];

  // 발행 시간대를 capacity로 균등 분할한다(사용자 지정 방식).
  // 골든타임 3창 + capacity별 특수 분기는 삭제했다 — 창을 사용자 설정으로 노출하면
  // "capacity가 창 수를 넘으면 N등분" 같은 조건부 동작이 설명 불가능해진다.
  const span = (settings.dayEndMin - settings.dayStartMin) / capacity; // 분, 소수점 가능
  const intervals: { startMin: number; endMin: number; index: number }[] = [];
  for (let i = 0; i < capacity; i++) {
    intervals.push({
      startMin: settings.dayStartMin + i * span,
      endMin: settings.dayStartMin + (i + 1) * span,
      index: i,
    });
  }

  // 마지막 업로드 이후부터: 이미 잡힌 existing개 구간은 건너뛴다.
  let candidates = intervals.slice(existing);

  // 오늘이면 현재 시각이 이미 지난(=구간 시작이 now 이전인) 구간도 건너뛴다.
  const isToday = kstDateKey(day) === kstDateKey(now);
  if (isToday) {
    const nowMin = now.getHours() * 60 + now.getMinutes();
    candidates = candidates.filter((iv) => nowMin < iv.startMin);
  }

  // 앞에서부터 remaining개만 채택
  const picked = candidates.slice(0, remaining);

  const out: AvailableSlot[] = [];
  for (const iv of picked) {
    const t = pickTimeInInterval(day, iv.startMin, iv.endMin, iv.index);
    if (!t) continue; // 구간이 너무 좁아 10분 그리드 후보가 없을 때
    out.push({
      scheduledAt: t,
      slotKind: slotKindForMinute(t.getHours() * 60 + t.getMinutes()),
    });
  }
  return out;
}

// 실제로 떨어진 시각에서 라벨을 파생한다. 복제 전 프로젝트는 `hours < 12 ? morning : evening`
// 이었는데 DB의 PublishSlotKind는 afternoon까지 3종이라, 점심 슬롯이 evening으로
// 잘못 기록돼 있었다. 발행 시간대를 설정으로 노출하면 이 어긋남이 더 커진다.
function slotKindForMinute(minuteOfDay: number): PublishSlotKind {
  if (minuteOfDay < 12 * 60) return "morning";
  if (minuteOfDay < 17 * 60) return "afternoon";
  return "evening";
}

export function __testPickSlotsForDay(
  day: Date,
  now: Date,
  capacity: number,
  existing: number,
  remaining: number,
  settings?: Partial<ScheduleSettings>
): AvailableSlot[] {
  // 테스트는 DB 없이 슬롯 계산만 보고 싶은 경우가 있어 설정을 주입할 수 있게 한다.
  // 주입하지 않으면 실제 설정을 읽는다(운영과 같은 경로).
  const base = settings?.dayStartMin !== undefined && settings?.dayEndMin !== undefined
    ? {
        dailyPublishCount: capacity,
        dayStartMin: settings.dayStartMin,
        dayEndMin: settings.dayEndMin,
        restDayEnabled: settings.restDayEnabled ?? true,
        lookaheadDays: settings.lookaheadDays ?? 30,
      }
    : readScheduleSettings();
  return pickSlotsForDay(day, now, capacity, existing, remaining, base);
}

// [startMin, endMin) 구간에서 10분 그리드의 시각 후보를 만들어 하나를 고른다.
// startMin은 ceil로 그리드에 맞추고, endMin은 미포함.
//
// **Math.random()을 쓰지 않는다.** 스케줄은 재계산(preview → plan, 이월 재분배)마다
// 같은 결과가 나와야 한다. 랜덤이면 미리보기에서 본 시각과 실제 등록 시각이 달라지고
// 이월 계산도 흔들린다. 날짜 + 구간 인덱스 해시로 구간 안에서 시각을 고정한다.
function pickTimeInInterval(
  day: Date,
  startMin: number,
  endMin: number,
  intervalIndex: number
): Date | null {
  // 그리드 후보 수집
  const firstGrid = Math.ceil(startMin / MINUTE_GRID) * MINUTE_GRID;
  const candidates: number[] = [];
  for (let m = firstGrid; m < endMin; m += MINUTE_GRID) {
    candidates.push(m);
  }
  if (candidates.length === 0) return null;
  const chosen = candidates[dayIntervalHash(day, intervalIndex) % candidates.length];
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Math.floor(chosen / 60),
    chosen % 60,
    0,
    0
  );
}

// 날짜·구간별로 흩어진 비음수 정수. 같은 날 같은 구간이면 항상 같은 값.
// 소수 가중을 섞어 인접한 날·구간이 같은 오프셋으로 몰리지 않게 한다.
function dayIntervalHash(day: Date, intervalIndex: number): number {
  const ordinal = Math.floor(
    Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) / 86_400_000
  );
  return Math.abs(ordinal * 2_654_435_761 + intervalIndex * 40_503) % 100_003;
}
