import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { listTopicsAsync } from "@/lib/topics-query";
import { SQL_NOW } from "@/lib/kst";

export async function GET() {
  return NextResponse.json(await listTopicsAsync());
}

export async function POST(req: Request) {
  const { title, keyword, category, difficulty } = await req.json();
  const result = db()
    .prepare(
      // `created_at`을 명시한다 — 표의 DEFAULT가 `CURRENT_TIMESTAMP`(UTC)라 생략하면
      // 사람이 직접 추가한 주제만 9시간 어긋나 목록 정렬이 뒤집힌다.
      `INSERT INTO topics (title, keyword, category, difficulty, status, created_at)
       VALUES (?, ?, ?, ?, 'queued', ${SQL_NOW})`
    )
    // 카테고리 미지정 시 기본값 — CATEGORY_OPTIONS의 첫 항목과 같아야 한다.
    // (여기서 anthropic.ts를 import하면 라우트가 Bedrock SDK를 끌어온다)
    .run(title, keyword ?? null, category ?? "경제이슈::경제뉴스 해설", difficulty ?? 1);
  return NextResponse.json({ id: result.lastInsertRowid });
}
