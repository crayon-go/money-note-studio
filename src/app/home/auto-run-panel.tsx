"use client";

import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { AutoRunBoard, useAutoRunStatus } from "../auto-run-status";

// 홈의 이웃 자동실행 현황판. 이웃 페이지를 열지 않고도 "다섯 개 중 무엇이 켜져 있고, 지금
// 무엇이 돌고 있고, 마지막에 몇 개를 했는지"를 확인하는 자리다. 설정은 여기서 바꾸지 않는다 —
// 스위치가 두 화면에 흩어지면 어느 쪽이 최신인지 모르게 된다. 값은 이웃 페이지에서 고친다.
export function AutoRunPanel() {
  const { status, error } = useAutoRunStatus();
  const runningLabel = status?.runs.find((run) => run.state === "running")?.label ?? null;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>이웃 자동실행 현황</CardTitle>
          <CardDescription>
            하트·댓글·서로이웃 신청 자동화 다섯 개의 켜짐 여부와 오늘 실행 결과입니다. 시각·개수 설정은{" "}
            <Link href="/neighbors" className="font-semibold text-info-fg underline">
              이웃 관리
            </Link>
            에서 바꿉니다.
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
