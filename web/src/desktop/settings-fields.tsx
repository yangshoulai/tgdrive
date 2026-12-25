/** 各设置分区共用的部件。 */
import { useId, type ReactNode } from "react";
import { Notice } from "../ui";
import { type AppSettings } from "./native";
import { useAppSettings } from "./app-settings";

export type SectionProps = { settings: AppSettings; update: ReturnType<typeof useAppSettings>["update"] };

export function Choice<T extends string>({ label, description, value, options, onChange }: { label: string; description?: ReactNode; value: T; options: [T, string][]; onChange: (value: T) => void }) {
  const id = useId();
  return <div className="dk-setting">
    <span><label htmlFor={id}>{label}</label>{description && <small id={`${id}-hint`}>{description}</small>}</span>
    <select id={id} aria-describedby={description ? `${id}-hint` : undefined} value={value} onChange={event => onChange(event.target.value as T)}>{options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select>
  </div>;
}

export function SignedOut() {
  return <Notice>请先登录。</Notice>;
}
