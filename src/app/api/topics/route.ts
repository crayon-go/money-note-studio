import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { listTopics } from "@/lib/topics-query";

export async function GET() {
  return NextResponse.json(listTopics());
}

export async function POST(req: Request) {
  const { title, keyword, category, difficulty } = await req.json();
  const result = db()
    .prepare(
      "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, ?, ?, 'queued')"
    )
    // 카테고리 미지정 시 기본값 — CATEGORY_OPTIONS의 첫 항목과 같아야 한다.
    // (여기서 anthropic.ts를 import하면 라우트가 Bedrock SDK를 끌어온다)
    .run(title, keyword ?? null, category ?? "경제이슈::경제뉴스 해설", difficulty ?? 1);
  return NextResponse.json({ id: result.lastInsertRowid });
}
