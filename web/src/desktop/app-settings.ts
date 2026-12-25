/** 应用设置的读取与订阅，主窗口与设置窗口共用。 */
import { useEffect, useLayoutEffect, useState } from "react";
import { toast } from "../ui";
import { appSettings, type AppSettings } from "./native";


/** 读取并订阅应用设置；任一窗口修改后全部窗口收到最新值。 */
export function useAppSettings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  useEffect(() => {
    if (!appSettings) return;
    void appSettings.get().then(setSettings).catch(() => undefined);
    return appSettings.subscribe(setSettings);
  }, []);
  const update = async (patch: Parameters<NonNullable<typeof appSettings>["update"]>[0]) => {
    try { setSettings(await appSettings!.update(patch)); } catch (reason) { toast.error(reason instanceof Error ? reason.message : "设置失败"); }
  };
  return { settings, update };
}

/** 列表密度跟随设置（主窗口与设置窗口都应用）。 */
export function useDensityValue(density?: AppSettings["density"]) {
  useLayoutEffect(() => {
    if (density) document.documentElement.dataset.density = density;
  }, [density]);
}

export function useDensity() {
  const { settings } = useAppSettings();
  useDensityValue(settings?.density);
  return settings?.externalFolder;
}
