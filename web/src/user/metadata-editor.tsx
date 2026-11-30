import { useEffect, useId, useRef, useState } from "react";
import * as api from "../api";
import { FileVisual, baseName, getFileKind } from "../files";
import { decodeText, readPreviewText } from "../preview-data";
import { Button, ConfirmDialog, Field, Icon, IconButton, Menu, Modal, Notice, Tabs, formatBytes, toast, useUnsavedChanges } from "../ui";
import { ThumbnailEditor } from "./thumbnail-editor";
import { AUDIO_FIELD_LABELS, MediaInfoLookupDialog, MediaLookupDialog, VIDEO_FIELD_LABELS } from "./media-lookup";

export type MetadataTab = "info" | "lyrics" | "subtitle" | "cover";
type FieldName = api.MediaInfoField;
const EMPTY: api.AudioEditFields = { title: "", artist: "", album: "", album_artist: "", track: "", year: "", genre: "", composer: "", director: "", actors: "", description: "", lyrics: "", subtitle: "" };
/** 信息页字段顺序（两列，WIDE 占整行）；名称与「查找信息」共用。 */
const AUDIO_BASIC: FieldName[] = ["title", "artist", "album"];
const AUDIO_MORE: FieldName[] = ["album_artist", "composer", "genre", "year", "track", "description"];
const VIDEO_BASIC: FieldName[] = ["title", "year", "genre"];
const VIDEO_MORE: FieldName[] = ["artist", "director", "actors", "description"];
const PLACEHOLDERS: Partial<Record<FieldName, string>> = { year: "如 2003", track: "如 3 或 3/12", actors: "多位演员用顿号或逗号分隔" };
const WIDE: FieldName[] = ["title", "actors", "description"];
const LANGUAGES = [["zh-CN", "简体中文"], ["zh-TW", "繁体中文"], ["zh", "中文"], ["en", "英语"], ["ja", "日语"], ["ko", "韩语"], ["fr", "法语"], ["de", "德语"], ["es", "西班牙语"], ["ru", "俄语"]];
const ALIASES: Record<string, string> = { chi: "中文", zho: "中文", chs: "简体中文", cht: "繁体中文", eng: "英语", jpn: "日语", kor: "韩语", fre: "法语", fra: "法语", ger: "德语", deu: "德语", spa: "西班牙语", rus: "俄语" };
const languageName = (code: string) => LANGUAGES.find(([value]) => value.toLowerCase() === code.toLowerCase())?.[1] ?? ALIASES[code.toLowerCase()] ?? code;
/** 轨道名称就是语言代码（内置字幕常见）时显示语言名称。 */
const trackName = (title: string, language: string) => !title ? "字幕" : language && title.toLowerCase() === language.toLowerCase() ? languageName(language) : title;
const TEXT_LIMIT = 2 * 1024 * 1024;
type Track = { key: string; id?: string; title: string; language: string; default: boolean; text?: string; changed?: boolean; textChanged?: boolean; embedded?: boolean };
const clock = (seconds: number | null | undefined) => {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60;
  return [hours ? String(hours) : "", hours ? String(minutes).padStart(2, "0") : String(minutes), String(total % 60).padStart(2, "0")].filter(Boolean).join(":");
};

/** 元数据与原文件独立保存；同目录歌词、字幕只在用户明确选择时导入，文件内置的歌词与字幕在没有保存时作为回退。 */
export function MetadataEditor({ file, onClose, initialTab }: { file: api.FileItem; onClose: () => void; initialTab?: MetadataTab }) {
  const id = useId(), kind = getFileKind(file.content_type, file.key);
  const audio = kind === "audio", video = kind === "video", media = audio || video;
  const textKey = video ? "subtitle" : "lyrics", textLabel = video ? "字幕" : "歌词";
  const labels = video ? VIDEO_FIELD_LABELS : AUDIO_FIELD_LABELS;
  const basicFields = video ? VIDEO_BASIC : AUDIO_BASIC, moreFields = video ? VIDEO_MORE : AUDIO_MORE;
  const [tab, setTab] = useState<MetadataTab>(initialTab && (media || initialTab === "cover") ? initialTab : media ? "info" : "cover");
  const [coverOpened, setCoverOpened] = useState(tab === "cover"), [moreOpen, setMoreOpen] = useState(false);
  const [info, setInfo] = useState<api.AudioEditInfo | null>(null), [fields, setFields] = useState(EMPTY);
  const [loadAttempt, setLoadAttempt] = useState(0), [loadError, setLoadError] = useState("");
  const [resets, setResets] = useState<Set<keyof api.AudioEditFields>>(new Set());
  const [tracks, setTracks] = useState<Track[]>([]), [selected, setSelected] = useState(""), [removed, setRemoved] = useState<string[]>([]);
  const [excluded, setExcluded] = useState<number[]>([]), [extracting, setExtracting] = useState<Record<number, number | null>>({});
  const [error, setError] = useState(""), [saving, setSaving] = useState(false), [reading, setReading] = useState(false);
  const [progress, setProgress] = useState<api.AudioEditJob | null>(null), [discard, setDiscard] = useState(false);
  const [lookup, setLookup] = useState<"text" | "info" | null>(null);
  const [sidecars, setSidecars] = useState<api.PreviewAsset[]>([]), [coverFooter, setCoverFooter] = useState<HTMLDivElement | null>(null);
  const [coverDirty, setCoverDirty] = useState(false), [coverSaving, setCoverSaving] = useState(false);
  const [coverFile, setCoverFile] = useState<api.FileItem | null>(null);
  const operation = useRef<AbortController | null>(null), textRead = useRef<AbortController | null>(null), extraction = useRef(new Map<number, AbortController>());
  const input = useRef<HTMLInputElement>(null);
  const original = info ? { ...EMPTY, ...info.fields, lyrics: info.lyrics } : EMPTY;
  const changedFields = info ? (Object.keys(EMPTY) as (keyof api.AudioEditFields)[]).filter(key => fields[key] !== original[key]) : [];
  const fieldChanges = new Set([...changedFields, ...resets]);
  const infoChanges = [...basicFields, ...moreFields].filter(name => fieldChanges.has(name)).length;
  const textChanges = video ? removed.length + excluded.length + tracks.filter(item => item.changed).length : Number(fieldChanges.has("lyrics"));
  const dirty = infoChanges + textChanges > 0;
  const busy = saving || coverSaving;
  const showCover = tab === "cover";
  const track = tracks.find(item => item.key === selected);
  const embedded = (info?.embedded_subtitles ?? []).filter(stream => !tracks.some(item => item.embedded && item.key === `embedded-${stream.index}`));
  useUnsavedChanges(dirty || coverDirty || busy);

  async function load(signal: AbortSignal, keep = false) {
    const value = await api.audioEditInfo(file.key, signal);
    if (signal.aborted) return;
    setInfo(value);
    const rows = value.assets.map(asset => ({ key: asset.id!, id: asset.id, title: asset.name, language: asset.language || "", default: !!asset.default }));
    if (!keep) {
      setFields({ ...EMPTY, ...value.fields, lyrics: value.lyrics }); setResets(new Set());
      setTracks(rows); setSelected(rows[0]?.key || ""); setRemoved([]); setExcluded([]);
      return;
    }
    // 提取内置字幕后只补上新保存的轨道，不打断正在编辑的内容。
    setTracks(items => [...items, ...rows.filter(row => !items.some(item => item.id === row.id) && !removed.includes(row.id!))]);
    setSelected(current => current || rows.find(row => !removed.includes(row.id!))?.key || "");
  }
  useEffect(() => {
    if (!media) return;
    const controller = new AbortController();
    void load(controller.signal).catch(reason => { if (!controller.signal.aborted) setLoadError(api.errorMessage(reason, "无法读取元数据")); });
    return () => controller.abort();
  }, [file.key, loadAttempt]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const controller = new AbortController();
    if (media) {
      void api.mediaImportFiles(file.key, controller.signal).then(items => {
        if (!controller.signal.aborted) setSidecars(items.filter(item => item.kind === textKey));
      }).catch(() => undefined);
    }
    const lock = () => { if (api.isPrivatePath(file.key)) { operation.current?.abort(); onClose(); } };
    window.addEventListener("tessera:private-locked", lock);
    return () => {
      controller.abort(); operation.current?.abort(); textRead.current?.abort();
      for (const item of extraction.current.values()) item.abort();
      window.removeEventListener("tessera:private-locked", lock);
    };
  }, [file.key]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    textRead.current?.abort();
    if (!track?.id || track.text !== undefined || tab !== "subtitle") { setReading(false); return; }
    const controller = new AbortController(); textRead.current = controller; setReading(true);
    void api.mediaAssetText(file.key, track.id, controller.signal).then(text => {
      if (!controller.signal.aborted) setTracks(items => items.map(item => item.key === track.key ? { ...item, text } : item));
    }).catch(reason => { if (!controller.signal.aborted) setError(api.errorMessage(reason, "无法读取字幕")); })
      .finally(() => { if (!controller.signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [selected, tab, info]);  // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => { if (busy) return; if (dirty || coverDirty) setDiscard(true); else onClose(); };
  function applyFields(values: Partial<api.AudioEditFields>) {
    setFields(current => ({ ...current, ...values }));
    setResets(current => new Set([...current].filter(name => !Object.hasOwn(values, name))));
  }
  const set = (name: keyof api.AudioEditFields, value: string) => applyFields({ [name]: value });
  /** 恢复为文件自带的值：显示自动解析的内容，保存时去掉这个字段的手动覆盖。 */
  const reset = (name: keyof api.AudioEditFields) => {
    setFields(current => ({ ...current, [name]: info?.auto_fields?.[name] ?? "" }));
    setResets(current => new Set(current).add(name));
  };
  function addTrack(text = "", language = "", title = "字幕") {
    const key = `new-${Date.now()}-${Math.random()}`;
    setTracks(items => [...items, { key, title, language, default: !items.length, text, changed: true, textChanged: true }]);
    setSelected(key);
  }
  function editTrack(changes: Partial<Track>) {
    setTracks(items => items.map(item => item.key === selected ? { ...item, ...changes, changed: true, textChanged: item.textChanged || changes.text !== undefined }
      : changes.default ? { ...item, default: false, changed: item.default || item.changed } : item));
  }
  function removeTrack() {
    if (!track) return;
    if (track.id) setRemoved(items => [...items, track.id!]);
    const rest = tracks.filter(item => item.key !== selected);
    setTracks(rest); setSelected(rest[0]?.key || "");
  }
  function useText(text: string, language?: string | null, title?: string) {
    if (!video) { set("lyrics", text); return; }
    if (track) editTrack({ text, ...(language ? { language } : {}), ...(title ? { title } : {}) });
    else addTrack(text, language || "", title || "字幕");
  }
  async function save() {
    if (!info || busy) return;
    const controller = new AbortController(); operation.current = controller; setSaving(true); setError("");
    try {
      const values: Partial<Record<keyof api.AudioEditFields, string | null>> = Object.fromEntries(changedFields.map(name => [name, fields[name]]));
      for (const name of resets) values[name] = null;
      await api.saveAudioMetadata({ ...file, etag: info.etag }, values, "keep", controller.signal, setProgress, { revision: info.revision,
        subtitles: { upsert: tracks.filter(item => item.changed).map(item => ({ id: item.id, title: item.title, language: item.language || null, default: item.default, ...(item.textChanged ? { text: item.text } : {}) })),
          remove: removed, exclude: excluded } });
      if (coverDirty) {
        toast.success("元数据已保存，封面尚未保存");
        setInfo(null); setTracks([]); setRemoved([]); setExcluded([]); setResets(new Set());
        retryLoad();
      } else { toast.success("元数据已保存，原文件未改动"); onClose(); }
    } catch (reason) { setError(api.errorMessage(reason, "保存失败，请重试")); }
    finally { operation.current = null; setSaving(false); setProgress(null); }
  }
  async function importLocal(blob: File) {
    if (blob.size > TEXT_LIMIT) throw new Error(`${textLabel}最多 2 MB`);
    const value = decodeText(new Uint8Array(await blob.arrayBuffer()));
    if (!value.exact) throw new Error("无法完整解码，请使用 UTF-8、UTF-16 或 GB18030 文本");
    useText(value.text, null, video ? blob.name.replace(/\.[^.]+$/, "") : undefined);
  }
  async function importSidecar(asset: api.PreviewAsset) {
    textRead.current?.abort(); const controller = new AbortController(); textRead.current = controller; setReading(true); setError("");
    try {
      const value = await readPreviewText(api.contentUrl(asset.path), TEXT_LIMIT, controller.signal);
      if (value.truncated) throw new Error(`${textLabel}最多 2 MB`);
      if (!value.exact) throw new Error("无法完整解码，请使用 UTF-8、UTF-16 或 GB18030 文本");
      if (!controller.signal.aborted) useText(value.text, asset.language, asset.name);
    } catch (reason) { if (!controller.signal.aborted) setError(api.errorMessage(reason, "读取失败")); }
    finally { if (textRead.current === controller) setReading(false); }
  }
  /** 提取内置字幕轨：服务器一次读取提取全部未保存的文字轨并保存为元数据，然后把新轨道加入列表。 */
  async function extract(stream: api.MediaSubtitleStream) {
    if (!info) return;
    const controller = new AbortController(); extraction.current.set(stream.index, controller);
    setExtracting(current => ({ ...current, [stream.index]: null })); setError("");
    try {
      await api.embeddedSubtitle(file.key, info.etag, stream.index, controller.signal,
        fraction => setExtracting(current => ({ ...current, [stream.index]: fraction })));
      await load(controller.signal, true);
      toast.success("内置字幕已保存为元数据");
    } catch (reason) { if (!controller.signal.aborted) setError(api.errorMessage(reason, "内置字幕提取失败")); }
    finally {
      extraction.current.delete(stream.index);
      setExtracting(current => { const next = { ...current }; delete next[stream.index]; return next; });
    }
  }
  function retryLoad() {
    setLoadError(""); setLoadAttempt(attempt => attempt + 1);
  }
  function applyLookup(values: Partial<api.AudioEditFields>) {
    applyFields(values); setLookup(null);
    const count = Object.keys(values).length;
    const changed = (Object.keys(values) as (keyof api.AudioEditFields)[]).some(name => values[name] !== original[name]);
    toast.success(changed ? `已填入 ${count} 项，保存后生效` : `已填入 ${count} 项，与已保存的值一致`);
  }
  function coverSaved() {
    setCoverDirty(false);
    void api.fileInfo(file.key).then(value => {
      if (value.etag !== file.etag) return;
      setCoverFile(value); api.announceFileUpdated(value);
    }).catch(() => toast.info("封面已保存，刷新文件列表可查看"));
    toast.success(dirty ? "封面已更新，其他元数据尚未保存" : "封面已更新");
    if (showCover && !dirty && !saving) onClose();
  }

  const tabs: { value: MetadataTab; label: string; icon: "info" | "music" | "fileText" | "image"; count?: number }[] = media
    ? [{ value: "info", label: "信息", icon: "info" }, { value: textKey, label: textLabel, icon: video ? "fileText" : "music", count: video ? tracks.length : undefined }, { value: "cover", label: "封面", icon: "image" }]
    : [{ value: "cover", label: "封面", icon: "image" }];
  const fileName = baseName(file.key), mediaName = info?.fields.title || file.media?.title;
  const facts = [mediaName && mediaName !== fileName ? fileName : "", formatBytes(file.size), clock(info?.duration ?? file.media?.duration)].filter(Boolean).join(" · ");
  const pending = [infoChanges ? `信息 ${infoChanges} 项` : "", textChanges ? `${textLabel} ${textChanges} 项` : "", coverDirty ? "封面" : ""].filter(Boolean);
  const pendingText = pending.length ? `待保存：${pending.join("、")}` : "";
  const status = saving ? progress?.detail || "正在保存…" : pendingText || "只保存元数据，原文件不会改动";
  const sidecarMenu = sidecars.length > 0 && <Menu label={`导入同目录${textLabel}`} align="start" className="metadata-menu-button"
    items={sidecars.map(asset => ({ label: asset.name, icon: "fileText" as const, onSelect: () => void importSidecar(asset) }))}>
    <Icon name="folder" size={14} /><span>同目录导入</span><Icon name="chevronDown" size={14} />
  </Menu>;
  const textTools = <div className="metadata-text-tools">
    <Button size="sm" icon="search" onClick={() => setLookup("text")}>在线查找</Button>
    <Button size="sm" icon="upload" onClick={() => input.current?.click()}>导入{textLabel}</Button>
    {sidecarMenu}
    {(!video || track) && <Button size="sm" variant="ghost" disabled={video ? !track?.text : !fields.lyrics} onClick={() => useText("")}>清空</Button>}
    <input ref={input} type="file" accept={video ? ".srt,.vtt,.ass,.ssa,.txt" : ".lrc,.txt,text/plain"} hidden onChange={event => {
      const picked = event.target.files?.[0]; event.target.value = "";
      if (picked) void importLocal(picked).catch(reason => setError(api.errorMessage(reason, "读取失败")));
    }} />
  </div>;

  const renderField = (name: FieldName) => <div key={name} className={`metadata-cell${WIDE.includes(name) ? " is-wide" : ""}${fieldChanges.has(name) ? " is-changed" : ""}`}>
    <Field label={labels[name] ?? name} hint={info?.overridden?.includes(name) && !resets.has(name) ? <Button size="sm" variant="ghost" icon="rotate" className="metadata-field-reset" onClick={() => reset(name)}
      aria-label={`${labels[name] ?? name}：恢复为文件自带值`} title={info.auto_fields?.[name] ? `文件自带：${info.auto_fields[name]}` : "文件中没有这一项"}>恢复为文件自带值</Button> : resets.has(name) ? "保存后恢复为文件自带值" : undefined}>
      {name === "description" ? <textarea id={`${id}-${name}`} className="input" rows={4} value={fields[name]} maxLength={16000} onChange={event => set(name, event.target.value)} />
        : <input id={`${id}-${name}`} className="input" value={fields[name]} placeholder={PLACEHOLDERS[name]} maxLength={name === "actors" ? 4000 : 512}
          inputMode={name === "year" ? "numeric" : undefined} onChange={event => set(name, event.target.value)} />}
    </Field>
  </div>;

  return <Modal title="编辑元数据" description={<>
    <span className="metadata-identity-name" title={mediaName || fileName}>{mediaName || fileName}</span>
    <span className="metadata-identity-facts">{facts}</span>
  </>} leading={<FileVisual kind={kind} src={api.fileThumbnail(coverFile ?? file, "thumb")} size="xl" />} size="lg"
    className={`audio-editor metadata-editor${api.isPrivatePath(file.key) ? " private-dialog" : ""}`}
    onClose={close} dismissible={!busy} footer={<>
      <div className="metadata-cover-footer" ref={setCoverFooter} hidden={!showCover} />
      {!showCover && <>
        <span className={`muted audio-editor-status${pendingText && !busy ? " is-dirty" : ""}`} role="status">{status}</span>
        <Button variant="ghost" disabled={busy && (!progress || !!progress.result)} onClick={() => saving ? operation.current?.abort() : close()}>{saving ? "取消保存" : "取消"}</Button>
        <Button variant="primary" icon="check" loading={saving} disabled={busy || !info?.editable || !dirty || reading} onClick={() => void save()}>保存元数据</Button>
      </>}
    </>}>
    {tabs.length > 1 && <Tabs label="编辑内容" className="metadata-tabs" value={tab} options={tabs}
      onChange={next => { if (busy || next === tab) return; if (next === "cover") setCoverOpened(true); setTab(next); }} />}
    {error && <Notice tone="danger">{error}</Notice>}
    {coverOpened && <div hidden={!showCover}>
      <ThumbnailEditor file={coverFile ?? file} inline footerTarget={coverFooter} onClose={close} onSaved={coverSaved}
        onBusyChange={setCoverSaving} onDirtyChange={setCoverDirty}
        saveHint={pendingText || "封面单独保存，计入用户空间"} />
    </div>}
    {!showCover && (!info ? <div className="metadata-loading">
      {loadError ? <><Notice tone="danger">{loadError}</Notice><Button size="sm" icon="refresh" onClick={retryLoad}>重新读取</Button></>
        : <span role="status"><span className="spinner" aria-hidden="true" />正在读取元数据…</span>}
    </div>
      : <fieldset disabled={busy} className="audio-editor-fields">
        {info.initialization.state !== "ready" && info.initialization.detail && <Notice tone="info">{info.initialization.detail}</Notice>}
        {tab === "info" ? <>
          <div className="metadata-toolbar metadata-info-heading">
            <h3>基本信息</h3>
            <Button size="sm" icon="search" onClick={() => setLookup("info")}>在线查找</Button>
          </div>
          <div className="metadata-grid">{basicFields.map(renderField)}</div>
          <details className="metadata-info-more" open={moreOpen} onToggle={event => setMoreOpen(event.currentTarget.open)}>
            <summary tabIndex={0}><Icon name="chevronRight" size={15} /><span>更多信息</span>
              {!moreOpen && moreFields.some(name => fieldChanges.has(name)) && <small>有修改</small>}
            </summary>
            <div className="metadata-grid">{moreFields.map(renderField)}</div>
          </details>
        </> : audio ? <>
          <div className="metadata-toolbar">{textTools}<TextState source={fields.lyrics !== original.lyrics ? "changed" : info.lyrics_source} /></div>
          <textarea aria-label="歌词" className="input metadata-text-area" value={fields.lyrics} onChange={event => set("lyrics", event.target.value)}
            placeholder="输入普通歌词或带 [00:12.34] 时间标记的 LRC 歌词" />
          <TextStats text={fields.lyrics} kind="lyrics" />
        </> : <div className="metadata-subtitles">
          <nav className="metadata-tracks" aria-label="字幕轨道">
            <div className="metadata-tracks-head"><span>字幕</span>
              <IconButton size="sm" icon="plus" label="添加字幕" disabled={tracks.length >= 32} onClick={() => addTrack()} /></div>
            <div role="listbox" aria-label="已保存的字幕">
              {tracks.map(item => <button key={item.key} type="button" role="option" aria-selected={item.key === selected}
                className={`metadata-track${item.key === selected ? " is-selected" : ""}`} onClick={() => setSelected(item.key)}>
                <span>{trackName(item.title, item.language)}{item.default && <small className="metadata-track-default">默认</small>}</span>
                <small>{item.language ? languageName(item.language) : "未标注语言"}{!item.id ? " · 新增" : item.changed ? " · 已修改" : ""}</small>
              </button>)}
              {!tracks.length && <p className="metadata-tracks-empty">还没有保存的字幕</p>}
            </div>
            {(embedded.length > 0 || excluded.length > 0) && <>
              <div className="metadata-tracks-head"><span title="未保存时播放器直接使用；提取后保存为元数据，以后播放不再读取原文件">文件内置</span></div>
              {embedded.map(stream => {
                const off = excluded.includes(stream.index), fraction = extracting[stream.index];
                const name = trackName(stream.title || stream.language || `字幕 ${stream.index + 1}`, stream.language ?? "");
                return <div key={stream.index} className={`metadata-embedded${off ? " is-off" : ""}`}>
                  <span title={`${name}${stream.codec ? ` · ${stream.codec}` : ""}`}>{name}</span>
                  {off ? <button type="button" className="link-button" onClick={() => setExcluded(items => items.filter(item => item !== stream.index))}>恢复</button> : <>
                    <button type="button" className="link-button" disabled={fraction !== undefined || tracks.length >= 32} onClick={() => void extract(stream)}>
                      {fraction === undefined ? "提取" : fraction === null ? "提取中…" : `${Math.round(fraction * 100)}%`}</button>
                    <IconButton size="sm" icon="x" label="不再使用这条内置字幕" disabled={fraction !== undefined} onClick={() => setExcluded(items => [...items, stream.index])} />
                  </>}
                </div>;
              })}
            </>}
          </nav>
          <div className="metadata-track-detail">
            {!track ? <div className="metadata-track-empty">
              <p>{tracks.length ? "选择一条字幕进行编辑。" : "支持 SRT、WebVTT 和 ASS 文件。"}</p>
              {!tracks.length && <div className="metadata-track-empty-actions">{textTools}
                <Button size="sm" variant="ghost" icon="plus" onClick={() => addTrack()}>手动添加</Button>
              </div>}
            </div> : <>
              <div className="metadata-track-form">
                <Field label="名称"><input id={`${id}-track-name`} className="input" value={track.title} maxLength={200} onChange={event => editTrack({ title: event.target.value })} /></Field>
                <Field label="语言"><input id={`${id}-track-lang`} className="input" list={`${id}-languages`} value={track.language} placeholder="如 zh-CN、en" onChange={event => editTrack({ language: event.target.value })} /></Field>
                <datalist id={`${id}-languages`}>{LANGUAGES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</datalist>
              </div>
              <div className="metadata-track-options">
                <label className="check"><input type="checkbox" checked={track.default} onChange={event => editTrack({ default: event.target.checked })} />默认字幕</label>
                <Button size="sm" variant="ghost" icon="trash" onClick={removeTrack}>移除这条字幕</Button>
              </div>
              <div className="metadata-toolbar">{textTools}<TextState source={!track.id ? "new" : track.textChanged ? "changed" : "metadata"} /></div>
              <textarea aria-label="字幕内容" className="input metadata-text-area" disabled={reading} value={reading ? "正在读取…" : track.text ?? ""} onChange={event => useText(event.target.value)}
                placeholder="输入或粘贴 SRT、WebVTT、ASS 字幕" />
              <TextStats text={track.text ?? ""} kind="subtitle" />
            </>}
          </div>
        </div>}
      </fieldset>)}
    {lookup === "text" && <MediaLookupDialog file={file} want={textKey} onClose={() => setLookup(null)} onPickText={(text, details) => { useText(text, details?.language, details?.title); setLookup(null); }} />}
    {lookup === "info" && <MediaInfoLookupDialog file={file} current={fields} onClose={() => setLookup(null)} onApply={applyLookup} />}
    {discard && <ConfirmDialog title="放弃未保存的修改？" description={pendingText} confirmLabel="放弃修改" onClose={() => setDiscard(false)} onConfirm={onClose} />}
  </Modal>;
}

/** 歌词或字幕的来源：已保存的元数据、文件内置（未另存）、新增或已修改。 */
function TextState({ source }: { source: string }) {
  const label = source === "changed" ? "已修改" : source === "new" ? "新增" : source === "metadata" ? "已保存" : source === "embedded" ? "来自文件内置，未另存" : "";
  return label ? <span className={`metadata-text-state${source === "changed" || source === "new" ? " is-changed" : ""}`}>{label}</span> : null;
}

function TextStats({ text, kind }: { text: string; kind: "lyrics" | "subtitle" }) {
  const bytes = new TextEncoder().encode(text).length;
  const lines = text ? text.split("\n").filter(line => line.trim()).length : 0;
  const detail = kind === "lyrics" ? (/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/.test(text) ? "同步歌词（LRC）" : text.trim() ? "纯文本歌词" : "")
    : `${(text.match(/-->/g) ?? []).length} 条字幕`;
  return <p className={`metadata-text-stats${bytes > TEXT_LIMIT ? " is-over" : ""}`}>
    {[lines ? `${lines} 行` : "", detail, `${formatBytes(bytes)} / 2 MB`].filter(Boolean).join(" · ")}
  </p>;
}
