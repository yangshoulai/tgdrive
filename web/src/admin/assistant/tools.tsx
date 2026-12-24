/** 系统管理 · 文件助手 · 工具：逐个启停与参数。（docs/assistant-design.md §12.1） */
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { SITE } from "../../brand";
import * as api from "../../api";
import * as ai from "../../assistant-api";
import { Notice, Badge, Button, ByteSizeInput, Checkbox, ConfirmDialog, EmptyState, Field, Icon, IconButton, KeyValue, Menu, Modal, PageHeader, Panel, PasswordField, SetupGuide, SearchInput, Segmented,
  SkeletonRows, Switch, Tabs, Disclosure, formatBytes, formatDateTime, toast, confirmLeave, useDocumentTitle, useUnsavedChanges, type IconName, type Tone } from "../../ui";
import { Stat } from "../overview";
import { CurveChart } from "../../curve-chart";

import { LEVELS, byteSetting, settingLabel, settingNumber, settingRange } from "./shared";

/** 工具能否作用于私密空间（§24.5.1、§37.3），说明来自服务端。 */
export const PRIVATE_LABELS: Record<ai.PrivateMode, string> = { allow: "私密空间可用", limited: "私密空间有限制", only: "仅私密空间", never: "私密空间不提供", na: "私密空间不适用" };

/** 工具按终端分类（§19.7）：通用工具三个终端都有，网页端与桌面端各有自己的工具，两端共用的在两边都列出（同一个开关）。 */
type Terminal = "common" | "web" | "desktop";
const TERMINALS: { value: Terminal; label: string; note: string }[] = [
  { value: "common", label: "通用", note: "网页、桌面应用和 Telegram 机器人都会提供这些工具；Telegram 机器人只使用通用工具。" },
  { value: "web", label: "网页端", note: "网页可用的工具，包括与桌面端共用的 AI 绘图和生成封面。" },
  { value: "desktop", label: "桌面端", note: "只在 Tessera 桌面应用里提供，并且应用上报了对应能力：本机存储、传输队列、本机应用打开、音乐播放与上传本机文件。" },
];
const inTerminal = (tool: ai.AdminTool, terminal: Terminal) => tool.terminal === terminal || (tool.terminal === "shared" && terminal !== "common");

export function ToolsTab() {
  const [tools, setTools] = useState<ai.AdminTool[] | null>(null);
  const [terminal, setTerminal] = useState<Terminal>("common");
  const [draft, setDraft] = useState<Record<string, { enabled?: boolean; private_enabled?: boolean; [param: string]: boolean | number | undefined }>>({});
  const [paramsFor, setParamsFor] = useState<{ tool: ai.AdminTool; enable?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => { void ai.adminTools().then(value => { setTools(value); setDraft({}); }).catch(reason => setError(api.errorMessage(reason, "工具加载失败"))); }, []);
  useEffect(load, [load]);
  const effective = useMemo(() => {
    if (!tools) return [];
    const enabled = (tool: ai.AdminTool) => tool.fixed || (draft[tool.name]?.enabled ?? tool.enabled) as boolean;
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    return tools.map(tool => ({ ...tool, on: enabled(tool) && tool.depends.every(dep => enabled(byName.get(dep)!)),
      blocked: tool.depends.some(dep => !enabled(byName.get(dep)!)) }));
  }, [tools, draft]);
  const groups = useMemo(() => {
    const result = new Map<string, typeof effective>();
    for (const tool of effective) if (inTerminal(tool, terminal)) result.set(tool.group_label, [...(result.get(tool.group_label) ?? []), tool]);
    return [...result.entries()];
  }, [effective, terminal]);
  const current = TERMINALS.find(item => item.value === terminal)!;
  const dirty = Object.keys(draft).length > 0;
  useUnsavedChanges(dirty);
  function toggle(name: string, value: boolean) {
    const tool = tools?.find(item => item.name === name);
    if (value && tool?.image_models && !(draft[name]?.model_id ?? tool.params.find(param => param.name === "model_id")?.value)) {
      setParamsFor({ tool, enable: true });
      return;
    }
    setDraft(current => ({ ...current, [name]: { ...current[name], enabled: value } }));
  }
  function togglePrivate(name: string, value: boolean) { setDraft(current => ({ ...current, [name]: { ...current[name], private_enabled: value } })); }
  async function save() {
    setBusy(true); setError("");
    try {
      const payload: Record<string, Record<string, boolean | number>> = {};
      for (const [name, value] of Object.entries(draft)) payload[name] = Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Record<string, boolean | number>;
      setTools(await ai.updateAdminTools(payload)); setDraft({}); toast.success("工具配置已保存，下一次模型调用时生效");
    } catch (reason) { setError(api.errorMessage(reason, "保存失败")); }
    finally { setBusy(false); }
  }
  if (!tools) return error ? <Panel><EmptyState icon="alert" title="工具加载失败" description={error} action={<Button onClick={load}>重试</Button>} /></Panel> : <Panel><SkeletonRows rows={6} /></Panel>;
  return (
    <>
      <Notice className="banner">停用的工具不会发送给模型，模型不知道它存在。操作按对话选择的审批或完全访问模式执行；彻底删除、公开分享、跨私密空间移动和 HTTP DELETE 始终确认。改动在下一次模型调用时生效。
        锁形开关只控制私密空间：关闭后这个工具不能用于私密文件，普通文件不受影响。</Notice>
      <div className="assistant-subnav assistant-tool-terminals">
        <Segmented label="终端" value={terminal} onChange={setTerminal}
          options={TERMINALS.map(item => ({ value: item.value, label: item.label, count: effective.filter(tool => inTerminal(tool, item.value)).length }))} />
        <p className="muted">{current.note}</p>
      </div>
      {groups.map(([group, items]) => (
        <Panel key={group} title={group} flush className="assistant-tool-group"
          actions={items.some(tool => !tool.fixed && !tool.image_models) && <Button size="sm" variant="ghost" onClick={() => {
            const allOn = items.filter(tool => !tool.fixed).every(tool => tool.on);
            setDraft(current => { const next = { ...current }; for (const tool of items) if (!tool.fixed) next[tool.name] = { ...next[tool.name], enabled: !allOn }; return next; });
          }}>{items.filter(tool => !tool.fixed).every(tool => tool.on) ? "全部停用" : "全部启用"}</Button>}>
          <ul className="assistant-tool-list">
            {items.map(tool => (
              <li key={tool.name} className={tool.on ? "" : "is-off"}>
                <span className="assistant-tool-copy">
                  <span className="assistant-tool-head"><strong>{tool.label}</strong><code className="mono">{tool.name}</code><Badge tone={LEVELS[tool.level].tone}>{LEVELS[tool.level].label}</Badge>
                    {tool.terminal === "shared" && <Badge>网页端与桌面端共用</Badge>}
                    {tool.warning && <span className="tone-warning assistant-tool-warning"><Icon name="alert" size={13} />{tool.warning}</span>}</span>
                  <small>{tool.description}</small>
                  {tool.image_models && <small>{(() => {
                    const id = draft[tool.name]?.model_id ?? tool.params.find(param => param.name === "model_id")?.value;
                    const model = tool.image_models.find(item => item.id === id);
                    return model ? `默认模型 · ${model.channel_name} / ${model.display_name || model.model}` : "请在参数中选择支持 OpenAI Images API 的模型";
                  })()}</small>}
                  {tool.blocked && <small className="tone-warning">依赖 {tool.depends.join("、")}，已随之停用</small>}
                  <small className={`assistant-tool-private is-${tool.private}`}><Icon name="lock" size={12} />{PRIVATE_LABELS[tool.private]}{tool.private_note ? `：${tool.private_note}` : ""}</small>
                </span>
                <span className="assistant-tool-actions">
                  <span className="assistant-tool-params">{tool.params.length > 0 && <IconButton icon="settings" size="sm" label={`配置${tool.label}参数`} onClick={() => setParamsFor({ tool })} />}</span>
                  <span className="assistant-tool-private-toggle">{!tool.fixed && ["allow", "limited", "only"].includes(tool.private) && <><Icon name="lock" size={13} />
                    <Switch compact label={`对私密空间提供 ${tool.label}`} disabled={!tool.on} checked={(draft[tool.name]?.private_enabled ?? tool.private_enabled) as boolean} onChange={value => togglePrivate(tool.name, value)} /></>}</span>
                  <span className="assistant-tool-enable">{tool.fixed ? <span className="muted">固定启用</span>
                    : <Switch compact label={`启用 ${tool.label}`} checked={(draft[tool.name]?.enabled ?? tool.enabled) as boolean} onChange={value => toggle(tool.name, value)} />}</span>
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ))}
      {error && <Notice tone="danger">{error}</Notice>}
      {(dirty || busy) && <div className="settings-actions assistant-sticky-actions"><span className="settings-actions-note">有未保存的修改</span><Button variant="ghost" disabled={busy} onClick={() => setDraft({})}>放弃修改</Button><Button variant="primary" loading={busy} onClick={() => void save()}>保存工具配置</Button></div>}
      {paramsFor && <ToolParamsDialog tool={paramsFor.tool} values={draft[paramsFor.tool.name] ?? {}} onClose={() => setParamsFor(null)}
        onApply={values => {
          const name = paramsFor.tool.name;
          setDraft(current => ({ ...current, [name]: { ...current[name], ...values, ...(paramsFor.enable ? { enabled: true } : {}) } }));
          setParamsFor(null);
        }} />}
    </>
  );
}

/** 绘图模型下拉的分组：型号能识别、手动设置过或目录标明输出图片的排在最前，目录标明不输出图片的排在最后。 */
const drawingGroup = (model: NonNullable<ai.AdminTool["image_models"]>[number]) => model.image.source !== "unknown" || model.modalities.output.includes("image")
  ? "drawing" : model.modalities.output.length ? "other" : "unknown";

export function ToolParamsDialog({ tool, values, onClose, onApply }: { tool: ai.AdminTool; values: Record<string, unknown>; onClose: () => void; onApply: (values: Record<string, number>) => void }) {
  const [form, setForm] = useState(() => Object.fromEntries(tool.params.map(param => [param.name, String(values[param.name] ?? param.value)])));
  const [error, setError] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    const result: Record<string, number> = {};
    for (const param of tool.params) {
      const raw = form[param.name].trim(), value = Number(raw);
      if (!raw || !Number.isInteger(value) || value < param.min || value > param.max) { setError(`${settingLabel(param.name, param.label)}必须在 ${settingRange(param.name, param)} 之间`); return; }
      result[param.name] = value;
    }
    if (tool.image_models && !tool.image_models.some(model => model.id === result.model_id)) {
      setError("请先选择一个可用的默认绘图模型");
      return;
    }
    if (tool.image_models && result.edit_model_id && !tool.image_models.some(model => model.id === result.edit_model_id)) {
      setError("请重新选择图片编辑模型，或沿用默认绘图模型");
      return;
    }
    if (tool.image_models) {
      const chosen = (id: number) => tool.image_models!.find(model => model.id === id);
      if (!chosen(result.model_id)?.image.generate) { setError("默认绘图模型需要支持生成图片"); return; }
      if (result.edit_model_id && !chosen(result.edit_model_id)?.image.edit) { setError("图片编辑模型需要支持图片编辑"); return; }
    }
    onApply(result);
  }
  const drawing = tool.image_models?.find(model => String(model.id) === form.model_id);
  return (
    <Modal title={`${tool.label} · 参数`} size="sm" onClose={onClose}
      footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" type="submit" form="tool-params-form">应用</Button></>}>
      <form id="tool-params-form" className="form" onSubmit={submit} noValidate>
        {tool.image_models && <Notice>请选用支持 OpenAI Images API 的模型。绘图和聊天可使用不同模型，编辑时会把原图发送给所选渠道。{!tool.image_models.length && "请先在「渠道与模型」中添加并启用绘图模型。"}</Notice>}
        {tool.params.map(param => tool.image_models && ["model_id", "edit_model_id"].includes(param.name) ?
          <Field key={param.name} label={param.label} hint={param.name === "edit_model_id"
            ? form[param.name] === "0" && drawing && !drawing.image.edit ? "默认绘图模型不支持编辑。不另选模型时，助手不提供图片编辑。" : "只列出支持图片编辑的模型。"
            : "只列出支持生成图片的模型，能力和尺寸在「渠道与模型」中设置。"}>
            <select className="input" value={form[param.name]} onChange={event => setForm({ ...form, [param.name]: event.target.value })}>
              <option value="0">{param.name === "edit_model_id" ? "沿用默认绘图模型" : "请选择绘图模型"}</option>
              {Number(form[param.name]) > 0 && !tool.image_models.some(model => String(model.id) === form[param.name]) &&
                <option disabled value={form[param.name]}>原模型已不可用</option>}
              {([["drawing", "绘图模型"], ["unknown", "未识别的模型"], ["other", "目录标明不输出图片"]] as const).map(([group, label]) => {
                const models = tool.image_models!.filter(model => drawingGroup(model) === group
                  && (model.image[param.name === "edit_model_id" ? "edit" : "generate"] || String(model.id) === form[param.name]));
                return models.length > 0 && <optgroup key={group} label={label}>{models.map(model => <option key={model.id} value={model.id}>{model.channel_name} / {model.display_name || model.model}{model.display_name && model.display_name !== model.model ? ` (${model.model})` : ""}</option>)}</optgroup>;
              })}
            </select>
          </Field> : <Field key={param.name} label={settingLabel(param.name, param.label)} hint={`默认 ${settingNumber(param.name, param.default)}，范围 ${settingRange(param.name, param)}（硬上限）`}>
          {byteSetting(param.name) ? <ByteSizeInput label={settingLabel(param.name, param.label)} min={param.min} max={param.max} value={form[param.name]} onChange={value => setForm({ ...form, [param.name]: value })} />
            : <input className="input" type="number" min={param.min} max={param.max} value={form[param.name]} onChange={event => setForm({ ...form, [param.name]: event.target.value })} />}
        </Field>)}
        {error && <Notice tone="danger">{error}</Notice>}
        <p className="muted">应用后点击页面底部的“保存工具配置”才会生效。</p>
      </form>
    </Modal>
  );
}

/* ---------- 限制与额度 ---------- */

