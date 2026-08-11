"use client";

import { settingDef, type SettingDef } from "@/lib/settings-registry";
import type { ServerSettings } from "../use-server-settings";
import { CheckboxField, NumberField } from "./components";

// 서버 설정 하나를 그리는 입력 필드. 라벨·단위·경계를 레지스트리에서 가져오므로
// 이웃 자동화 패널과 설정 화면이 같은 이름·같은 상한을 보여준다.
//
// 이게 필요한 이유: 이전에는 패널이 `min={1}`을, 라우트가 `?? 20`을, 루틴이 `?? 5`를
// 각자 들고 있어서 어느 숫자가 실제로 도는 값인지 화면만 봐서는 알 수 없었다.

function intDef(key: string): SettingDef {
  const def = settingDef(key);
  if (!def) throw new Error(`설정 레지스트리에 없는 키입니다: ${key}`);
  if (def.type !== "int") throw new Error(`${key}는 int 설정이 아닙니다(${def.type}).`);
  return def;
}

export function SettingNumberField({
  settings,
  settingKey,
}: {
  settings: ServerSettings;
  settingKey: string;
}) {
  const def = intDef(settingKey);
  return (
    <NumberField
      label={def.label}
      value={settings.int(settingKey)}
      min={def.min ?? 0}
      max={def.max}
      suffix={def.unit ?? ""}
      onChange={(next) => {
        void settings.set({ [settingKey]: next });
      }}
    />
  );
}

// `accent` prop이 사라졌다. 전에는 호출부가 `accent-pink-600`·`accent-blue-600`처럼
// 체크박스 칠 색을 자동화별로 지정했는데, 이 팔레트에서 파랑은 시장 하락을 뜻하고
// (globals.css 시장 색) 분홍은 아무 의미도 없었다. 체크 상태는 이제 `CheckboxField`가
// **테두리와 배경**으로 표시하므로 색을 나눌 이유가 없다.
export function SettingCheckboxField({
  settings,
  settingKey,
  title,
  description,
}: {
  settings: ServerSettings;
  settingKey: string;
  title?: string;
  description?: string;
}) {
  const def = settingDef(settingKey);
  if (!def) throw new Error(`설정 레지스트리에 없는 키입니다: ${settingKey}`);
  if (def.type !== "bool") throw new Error(`${settingKey}는 bool 설정이 아닙니다(${def.type}).`);
  return (
    <CheckboxField
      checked={settings.bool(settingKey)}
      onChange={(next) => {
        void settings.set({ [settingKey]: next });
      }}
      title={title ?? def.label}
      description={description ?? def.help ?? ""}
    />
  );
}

/** 설정 저장 상태 한 줄. 저장 실패를 조용히 넘기지 않기 위해 화면에 남긴다. */
export function SettingsSaveNotice({ settings }: { settings: ServerSettings }) {
  if (settings.error) {
    return (
      <p className="text-[11px] font-semibold text-fail-fg" role="alert">
        {settings.error}
      </p>
    );
  }
  if (settings.saving) {
    return (
      <p className="text-[11px] text-ink-mid" role="status" aria-live="polite">
        설정 저장 중…
      </p>
    );
  }
  return null;
}
