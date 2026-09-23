"use client";

import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { AutoRunBoard, useAutoRunStatus } from "../auto-run-board";

// 홈의 자동실행 현황판. 다른 화면을 열지 않고도 "무엇이 켜져 있고, 지금 무엇이 돌고 있고,
// 마지막에 몇 개를 했는지"를 확인하는 자리다. 이웃 자동화 다섯 개와 글 발행(자동 운전)을 한
// 목록에 세운다 — 하루의 자동실행을 한눈에 보는 것이 이 패널의 목적이다.
//
// 설정은 여기서 바꾸지 않는다 — 스위치가 두 화면에 흩어지면 어느 쪽이 최신인지 모르게 된다.
// 이웃 값은 이웃 관리에서, 발행 시각·건수는 자동 운전 패널에서 고친다.
export function AutoRunPanel() {
  const { status, error } = useAutoRunStatus();
  const runningLabel = status?.runs.find((run) => run.state === "running")?.label ?? null;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>자동실행 현황</CardTitle>
          <CardDescription>
            글 예약 등록과 이웃 자동화(하트·댓글·서로이웃 신청) 여섯 개의 켜짐 여부와 최근 실행 결과입니다. 등록 완료는 공개 완료가 아닙니다. 이웃 쪽
            시각·개수는{" "}
            <Link href="/neighbors" className="font-semibold text-info-fg underline">
              이웃 관리
            </Link>
            에서, 발행 시각·건수는 위쪽 자동 운전·발행 설정에서 바꿉니다.
          </CardDescription>
        </div>
        <Badge tone={runningLabel ? "info" : "neutral"}>{runningLabel ? `${runningLabel} 진행 중` : "대기"}</Badge>
      </CardHeader>
      <CardContent>
        <AutoRunBoard status={status} error={error} />
      </CardContent>
    </Card>
  );
}
