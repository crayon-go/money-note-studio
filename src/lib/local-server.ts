// 서버가 자기 자신을 호출할 때 쓰는 포트.
//
// 복제 전 프로젝트는 이 숫자를 두 곳에 각자 박아뒀고(`?? "3200"`), 이 프로젝트는 3300에서
// 돌기 때문에 그대로 두면 오토파일럿의 자기호출이 **다른 프로젝트의 서버**로 간다.
// 조용히 남의 블로그에 발행 요청을 넣는 종류의 사고라 한 곳으로 모은다.
//
// 값은 package.json의 `--port`와 같아야 한다. 스크립트가 PORT를 넘기면 그쪽을 따른다.
export const DEFAULT_LOCAL_PORT = 3300;

export function localServerPort(): number {
  const raw = Number(process.env.PORT ?? "");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_LOCAL_PORT;
}

export function localServerBaseUrl(): string {
  return `http://127.0.0.1:${localServerPort()}`;
}
