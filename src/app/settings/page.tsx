import { allSettings } from "@/lib/settings";
import SettingsClient from "./settings-client";

export const dynamic = "force-dynamic";

// 설정 화면. 항목 목록은 레지스트리에서 자동으로 나오므로, 새 설정을 추가할 때
// 이 파일이나 클라이언트를 손댈 필요가 없다.
//
// 값을 서버에서 미리 읽어 내려보낸다 — 클라이언트가 마운트 후 GET하면 첫 화면에
// 레지스트리 기본값이 잠깐 보이고, 그 순간 저장 버튼을 누르면 실제로 저장된 값과
// 다른 숫자가 쓰인다.
export default function SettingsPage() {
  return <SettingsClient initialValues={allSettings()} />;
}
