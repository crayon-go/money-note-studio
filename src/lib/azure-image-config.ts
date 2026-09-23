// 생성과 연결 확인이 같은 설정을 읽는다. 이미지 처리·DB 의존성은 두지 않는다.
export function resolveAzureImageConfig() {
  const endpointRaw = process.env.AZURE_OPENAI_ENDPOINT?.trim();
  const key = process.env.AZURE_OPENAI_API_KEY?.trim();
  if (!endpointRaw || !key) return null;

  // v1 기본 주소와 사용자가 복사한 생성 요청 주소를 같은 기본 주소로 맞춘다.
  const endpoint = endpointRaw.replace(/\/+$/, "").replace(/(\/openai\/v1)\/images\/generations$/, "$1");
  return {
    endpoint,
    key,
    isV1: /\/openai\/v1$/.test(endpoint),
    apiVersion: process.env.AZURE_OPENAI_API_VERSION?.trim() || "2025-04-01-preview",
    // 기존 배포명 설정은 유지하며, 공백뿐인 값은 미설정으로 취급한다.
    primaryDeployment: process.env.AZURE_OPENAI_DEPLOYMENT_2?.trim() || "gpt-image-2.5-sunburst",
    fallbackDeployment: process.env.AZURE_OPENAI_DEPLOYMENT_15?.trim()
      || process.env.AZURE_OPENAI_DEPLOYMENT?.trim() || "gpt-image-1.5",
  };
}
