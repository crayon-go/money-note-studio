import { NextResponse } from "next/server";
import { resolveAzureImageConfig } from "@/lib/azure-image-config";
import { HEALTH_TIMEOUT_MS, ServiceHealth, timed } from "../_lib/types";

export const maxDuration = 30;

async function check(): Promise<ServiceHealth> {
  const config = resolveAzureImageConfig();
  if (!config) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "off",
      detail: "환경변수 미설정",
    };
  }
  const { endpoint, key, isV1, primaryDeployment } = config;
  const url = isV1
    ? `${endpoint}/models`
    : `${endpoint}/openai/models?api-version=2024-10-21`;
  const result = await timed(async () => {
    return await fetch(url, {
      headers: { "api-key": key },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  });
  if (!result.ok) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "down",
      detail: result.err.slice(0, 100),
      latencyMs: result.ms,
    };
  }
  if (result.value.status === 401 || result.value.status === 403) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "down",
      detail: `인증 실패 (${result.value.status}) — API 키 확인 필요`,
      latencyMs: result.ms,
    };
  }
  if (!result.value.ok) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "warn",
      detail: `HTTP ${result.value.status}`,
      latencyMs: result.ms,
    };
  }
  // 모델 목록 응답은 연결만 확인한다. 배포명 일치도 실제 이미지 생성 지원을 증명하지 못한다.
  return {
    id: "azure-openai",
    label: "Azure OpenAI",
    status: "ok",
    detail: `모델 목록 연결 확인 (${result.ms}ms), 설정된 주 모델: ${primaryDeployment}. 이미지 생성·모델 지원은 미검증`,
    latencyMs: result.ms,
  };
}

export async function GET() {
  return NextResponse.json(await check(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
