import { type ReactNode, useCallback, useEffect, useId, useState } from "react";

import * as api from "../api";
import { type CacheCheck, type CacheDirectoryInfo, type CacheStats, browserName, cacheDirectoryInfo, cacheStats, cacheSupported, checkCache, chooseCacheDirectory, cleanStaleCache, clearCache, directoryAvailable, isStandalone, loadSettings, regrantCacheDirectory, requestPersistentStorage, resetAllDevices, saveCacheConcurrency, saveSettings, stopCacheDirectory, storageEstimate } from "../cache-client";
import { type DeviceSettings, type Kind, DEFAULT_MANUAL_FILES, MANUAL_FILE_CHOICES, effectiveMiB, sizeChoices, webkitOnly } from "../cache-store";
import { Notice, Badge, Button, ConfirmDialog, Disclosure, EmptyState, Field, Icon, Switch, formatBytes, formatDateTime, toast, type IconName } from "../ui";

const KIND_LABEL: Record<Kind, string> = { image: "图片", video: "视频", audio: "音频", thumb: "封面", other: "其他" };
const KIND_ORDER: Kind[] = ["image", "video", "audio", "thumb", "other"];
const sizeLabel = (mib: number) => mib >= 1024 ? `${Number((mib / 1024).toFixed(1))} GB` : `${Math.round(mib)} MB`;

/** 设置 →「本机缓存」：浏览器本地缓存的统计、设置与清理（docs/client-cache-design.md §5）。设置只属于这台设备的这个浏览器。 */
export function LocalCacheSettings() {
  const concurrencyId = useId();
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [settings, setSettings] = useState<DeviceSettings | null>(null);
  const [estimate, setEstimate] = useState<Awaited<ReturnType<typeof storageEstimate>>>(null);
  const [directory, setDirectory] = useState<CacheDirectoryInfo | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"private" | "reset" | "all" | "browser" | "auto" | "browser-data" | null>(null);
  const supported = cacheSupported();

  const refresh = useCallback(async () => {
    try {
      const [value, current, storage, folder] = await Promise.all([cacheStats(), loadSettings(), storageEstimate(), cacheDirectoryInfo().catch(() => null)]);
      setStats(value); setSettings(current); setEstimate(storage); setDirectory(folder); setError("");
    } catch (reason) {
      setSettings(await loadSettings().catch(() => null));
      setError(api.errorMessage(reason, "本机缓存状态读取失败，请刷新页面后重试"));
    }
  }, []);
  useEffect(() => { if (supported) void refresh(); }, [supported, refresh]);
  // 服务器给本机缓存开放的下载通道数（管理员「同时读取数」的三分之二），用于说明「同时缓存的文件数」与下载速度的关系。
  const [channels, setChannels] = useState<number | null>(null);
  useEffect(() => { void api.uploadConfig().then(config => setChannels(config.cache_concurrency ?? null), () => undefined); }, []);
  useEffect(() => {
    if (!supported) return;
    let alive = true;
    const read = () => void loadSettings().then(value => { if (alive) setSettings(value); }).catch(() => undefined);
    window.addEventListener("tessera:cache-settings-changed", read);
    return () => { alive = false; window.removeEventListener("tessera:cache-settings-changed", read); };
  }, [supported]);

  if (!supported) return <EmptyState icon="monitor" title="这个浏览器不能使用本机缓存"
    description="需要通过 https:// 地址访问，并使用较新的 Chrome、Edge、Firefox 或 Safari；隐私（无痕）模式下无法使用。不影响正常浏览和下载文件。" />;

  async function update(patch: Partial<DeviceSettings>, message?: string) {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setBusy(true);
    try {
      await saveSettings(next);
      // 关闭某一层时同时清除它的数据，不留下用户以为已经关掉的副本。
      if (patch.enabled === false) await clearCache("normal");
      if (patch.private === false) await clearCache("private");
      setSettings(next);
      if (message) toast.success(message);
      await refresh();
    } catch (reason) { toast.error(api.errorMessage(reason, "保存失败，请稍后重试")); }
    finally { setBusy(false); }
  }

  async function wipe(scope: "normal" | "private" | "all" | "auto" | "browser", message: string) {
    setBusy(true);
    try { await clearCache(scope); toast.success(message); await refresh(); }
    catch (reason) { toast.error(api.errorMessage(reason, "清除失败，请稍后重试")); }
    finally { setBusy(false); }
  }

  async function changeConcurrency(value: number) {
    setBusy(true);
    try {
      await saveCacheConcurrency(value);
      setSettings(current => current && { ...current, manualFiles: value });
    } catch (reason) { toast.error(api.errorMessage(reason, "无法保存缓存并发，请重试")); }
    finally { setBusy(false); }
  }

  // 数据块写在已授权的本地文件夹时不受浏览器配额限制，容量只按用户设置。
  const quota = directory?.permission === "granted" ? undefined : estimate?.quota;
  async function pickDirectory() {
    setBusy(true);
    try {
      const folder = await chooseCacheDirectory();
      if (folder) { toast.success(`新的缓存将保存到「${folder.name}」`); await refresh(); }
    } catch (reason) { toast.error(api.errorMessage(reason, "没有选择文件夹，请重试")); }
    finally { setBusy(false); }
  }
  async function regrant() {
    setBusy(true);
    try {
      const result = await regrantCacheDirectory();
      if (result === "granted") toast.success("已重新授权，本机缓存继续使用这个文件夹"); else toast.error("没有获得文件夹的读写权限");
      await refresh();
    } catch (reason) { toast.error(api.errorMessage(reason, "授权失败，请重试")); }
    finally { setBusy(false); }
  }
  const normalLimit = settings?.maxMiB ?? 0, privateLimit = settings?.privateMaxMiB ?? 0;
  const kinds = KIND_ORDER.map(kind => ({ kind, bytes: stats?.normal.kinds[kind] ?? 0 })).filter(item => item.bytes > 0);
  const privateOn = Boolean(settings?.private);
  const total = (stats?.normal.count ?? 0) + (stats?.private.count ?? 0) + (stats?.others.count ?? 0);
  const totalBytes = (stats?.normal.bytes ?? 0) + (stats?.private.bytes ?? 0) + (stats?.others.bytes ?? 0);
  // 普通／私密 × 手动／自动 四项占比（不含其他账号留下的缓存）。
  const parts = stats ? [
    { key: "normal-manual", label: "普通 · 手动缓存", ...stats.normal.manual, tone: 1 },
    { key: "normal-auto", label: "普通 · 自动缓存", ...stats.normal.auto, tone: 2 },
    { key: "private-manual", label: "私密 · 手动缓存", ...stats.private.manual, tone: 3 },
    { key: "private-auto", label: "私密 · 自动缓存", ...stats.private.auto, tone: 4 },
  ] : [];
  const partsTotal = parts.reduce((sum, item) => sum + item.bytes, 0);
  const autoUsage = stats ? { bytes: stats.normal.auto.bytes + stats.private.auto.bytes, count: stats.normal.auto.count + stats.private.auto.count } : null;

  return <>
    <Section icon="monitor" title="本机缓存" description="看过的文件加密保存在这个浏览器里，再次打开更快，只有登录你的账号才能打开。">
      {error && <Notice tone="danger">{error}</Notice>}
      {settings && <Switch checked={settings.enabled} disabled={busy} onChange={value => void update({ enabled: value }, value ? "已开启本机缓存" : "已关闭本机缓存并清除数据")}
          label="在这台设备上缓存文件" description="自动保存预览过的内容，包括图片、音视频、文档和封面；任意文件都可以通过「缓存到本机」完整保存。文件列表中绿色硬盘图标表示手动缓存、灰色表示自动缓存。" />}
      {stats && <div className="local-cache-figures folder-stats-figures">
        <div><span>普通文件</span><strong>{formatBytes(stats.normal.bytes)}</strong><small>上限 {sizeLabel(effectiveMiB(normalLimit, quota))} · {stats.normal.count.toLocaleString("zh-CN")} 项</small></div>
        <div><span>私密文件</span><strong>{formatBytes(stats.private.bytes)}</strong><small>{privateOn ? `上限 ${sizeLabel(effectiveMiB(privateLimit, quota))} · ${stats.private.count} 项` : "未开启"}</small></div>
        <div><span>浏览器占用</span><strong>{estimate ? formatBytes(estimate.usage) : "—"}</strong><small>{estimate ? estimate.persisted ? "已持久保存" : <>空间不足时可能被浏览器清除 <button type="button" className="link-button" onClick={() => void requestPersistentStorage().then(granted => {
          toast[granted ? "success" : "info"](granted ? "浏览器已同意持久保存缓存" : "浏览器暂未同意持久保存；常用本站或安装为应用后通常会自动同意");
          void storageEstimate().then(setEstimate);
        })}>申请持久保存</button></> : "浏览器未提供"}</small></div>
      </div>}
      {partsTotal > 0 && <div className="local-cache-breakdown">
        <div className="local-cache-breakdown-head"><strong>占用明细</strong><span>共 {formatBytes(partsTotal)}</span></div>
        <div className="folder-stats-bar" role="img" aria-label={parts.map(item => `${item.label} ${formatBytes(item.bytes)}`).join("，")}>
          {parts.filter(item => item.bytes > 0).map(item => <span key={item.key} className={`series-${item.tone}`} style={{ flexGrow: item.bytes }} title={`${item.label} ${formatBytes(item.bytes)}`} />)}
        </div>
        <ul className="local-cache-breakdown-list">{parts.map(item => <li key={item.key}>
          <i className={`folder-stats-swatch series-${item.tone}`} aria-hidden="true" />
          <span>{item.label}</span>
          <strong>{formatBytes(item.bytes)}</strong>
          <small>{partsTotal ? Math.round(item.bytes / partsTotal * 100) : 0}% · {item.count.toLocaleString("zh-CN")} 项</small>
        </li>)}</ul>
      </div>}
      {kinds.length > 0 && <div className="local-cache-kinds">
        <div className="folder-stats-bar" role="img" aria-label={kinds.map(item => `${KIND_LABEL[item.kind]} ${formatBytes(item.bytes)}`).join("，")}>
          {kinds.map(item => <span key={item.kind} className={`kind-${item.kind}`} style={{ flexGrow: item.bytes }} title={`${KIND_LABEL[item.kind]} ${formatBytes(item.bytes)}`} />)}
        </div>
        <ul className="local-cache-legend">{kinds.map(item => <li key={item.kind}><i className={`folder-stats-swatch kind-${item.kind}`} aria-hidden="true" />{KIND_LABEL[item.kind]} {formatBytes(item.bytes)}</li>)}</ul>
      </div>}
      {settings && settings.enabled && <div className="local-cache-options">
      <CacheSizeSelect label="最多占用" value={settings.maxMiB} disabled={busy || !settings.enabled} quota={quota}
        hint="超出后先移除最久没有打开的自动缓存，手动缓存的文件会保留；自动缓存的单个文件最多占一半。" onChange={value => void update({ maxMiB: value }, "已保存")} />
      <Field label="同时缓存的文件数" htmlFor={concurrencyId} hint={`这台设备同时进行的「缓存到本机」任务数。几个文件共用服务器给本机缓存开放的下载通道${channels ? `（目前 ${channels} 路，其余留给播放与预览）` : ""}，文件多不会更快，只是平分这些通道。`}>
        <select id={concurrencyId} className="input local-cache-select" value={settings.manualFiles} disabled={busy} onChange={event => void changeConcurrency(Number(event.target.value))}>
          {MANUAL_FILE_CHOICES.map(count => <option key={count} value={count}>{count} 个{count === DEFAULT_MANUAL_FILES ? "（默认）" : ""}</option>)}
        </select>
      </Field>
      <Switch checked={settings.auto} disabled={busy || !settings.enabled} onChange={value => void update({ auto: value }, value ? "已开启预览时自动缓存" : "已关闭预览时自动缓存，已缓存的内容保留")} label="预览时自动缓存"
        description="打开、播放文件时把看过的内容保存在这台设备上。关闭后不再自动缓存新的内容，已自动缓存的文件保留并照常使用；「缓存到本机」不受影响。" />
      <Switch checked={settings.video} disabled={busy || !settings.enabled || !settings.auto} onChange={value => void update({ video: value }, "已保存")} label="自动缓存视频片段"
        description={webkitOnly(navigator.userAgent) ? "Safari 对缓存视频的支持还不稳定，如果开启后播放异常，请关闭此项。" : "按看过的片段保存，拖回已看过的位置时不必重新下载。"} />
      </div>}
      {settings && webkitOnly(navigator.userAgent) && !isStandalone() && <Notice>
        Safari 会清除 7 天内没有访问过的网站数据。把 Tessera 添加到主屏幕后打开，缓存可以保留得更久。</Notice>}
    </Section>


    {settings && settings.enabled && <CacheLocation directory={directory} quota={estimate?.quota} busy={busy} leftover={directory ? stats?.stores.browser : undefined}
      onPick={() => void pickDirectory()} onRegrant={() => void regrant()} onBrowser={() => setConfirm("browser")} onClearBrowser={() => setConfirm("browser-data")} />}

    {settings && <Section icon="shield" title="私密文件" description="私密空间锁定后，已加入的缓存任务继续，副本仍需解锁才能打开；文件被移出私密空间后也不再使用。">
      <div className="account-setting-summary"><div>
        <strong>{settings.private ? "这台设备会缓存私密文件" : "不缓存私密文件"}</strong>
        <p>只在你信任的个人设备上开启。副本以密文保存，私密空间锁定后无法打开；关闭后立即清除这台设备上的私密副本。</p>
      </div><Badge tone={settings.private ? "success" : "neutral"}>{settings.private ? "已开启" : "未开启"}</Badge></div>
      <div className="account-private-actions">
        {settings.private
          ? <Button size="sm" disabled={busy} onClick={() => void update({ private: false }, "已关闭并清除私密缓存")}>关闭并清除</Button>
          : <Button size="sm" icon="shield" disabled={busy || !settings.enabled} onClick={() => setConfirm("private")}>信任这台设备</Button>}
      </div>
      {settings.private && <CacheSizeSelect label="私密文件最多占用" value={settings.privateMaxMiB} disabled={busy} quota={quota}
        onChange={value => void update({ privateMaxMiB: value }, "已保存")} />}
    </Section>}

    {settings && <StaleCacheCheck busy={busy} empty={!total} onCleaned={refresh} />}

    <Section icon="trash" title="清理" description="清理只删除这台设备上的副本，云端文件不受影响。">
      <div className="account-private-actions">
        <Button size="sm" disabled={busy || !total} onClick={() => setConfirm("all")}>全部清理{total ? `（${formatBytes(totalBytes)}）` : ""}</Button>
        <Button size="sm" disabled={busy || !stats?.normal.count} onClick={() => void wipe("normal", "已清理普通缓存")}>清理普通缓存</Button>
        <Button size="sm" disabled={busy || !stats?.private.count} onClick={() => void wipe("private", "已清理私密缓存")}>清理私密缓存</Button>
        <Button size="sm" disabled={busy || !autoUsage?.count} onClick={() => setConfirm("auto")}>清除自动缓存{autoUsage?.count ? `（${formatBytes(autoUsage.bytes)}）` : ""}</Button>
        {directory && (stats?.stores.browser.count ?? 0) > 0 && <Button size="sm" disabled={busy} onClick={() => setConfirm("browser-data")}>清理浏览器存储（{formatBytes(stats!.stores.browser.bytes)}）</Button>}
      </div>
      {(stats?.others.count ?? 0) > 0 && <p className="muted local-cache-note">这台设备上还有其他账号留下的缓存（{formatBytes(stats!.others.bytes)}），「全部清理」会一并清除。</p>}
      <Disclosure title="重置所有设备的缓存" description="设备丢失时使用：让你在所有设备上的本机缓存都无法再解开。">
        <div className="account-setting-summary local-cache-reset"><div>
          <p>之后在任何设备上打开文件都需要重新下载。修改登录密码也会有同样效果。</p>
        </div><Button size="sm" variant="danger" disabled={busy} onClick={() => setConfirm("reset")}>重置</Button></div>
      </Disclosure>
    </Section>

    {confirm === "private" && <ConfirmDialog danger={false} title="信任这台设备？" confirmLabel="开启"
      description="打开过的私密文件会加密保存在这个浏览器里。私密空间锁定后无法解开，但请不要在公用或他人的设备上开启。"
      onClose={() => setConfirm(null)} onConfirm={async () => { await update({ private: true }, "已开启私密文件缓存"); setConfirm(null); }} />}
    {confirm === "browser" && directory && <ConfirmDialog title="改回浏览器存储？" confirmLabel="改回浏览器存储"
      description={`保存在「${directory.name}」中的本机缓存会被删除（文件夹仍有授权时一并删除其中的 tessera-cache 子文件夹），之后新的缓存保存在浏览器内部，受浏览器空间限制。云端文件不受影响。`}
      onClose={() => setConfirm(null)} onConfirm={async () => {
        try { const removed = await stopCacheDirectory(); toast.success(removed ? `已改回浏览器存储，删除了 ${removed} 个缓存文件` : "已改回浏览器存储"); setConfirm(null); await refresh(); }
        catch (reason) { toast.error(api.errorMessage(reason, "操作失败，请稍后重试")); }
      }} />}
    {confirm === "all" && <ConfirmDialog title="全部清理？" confirmLabel="全部清理"
      description="将清除这台设备上的全部本机缓存，包括普通文件、私密文件、封面和其他账号留下的缓存。之后打开文件需要重新下载，云端文件不受影响。"
      onClose={() => setConfirm(null)} onConfirm={async () => { await wipe("all", "已清理这台设备上的全部缓存"); setConfirm(null); }} />}
    {confirm === "browser-data" && <ConfirmDialog title="清理浏览器存储中的缓存？" confirmLabel="清理浏览器存储"
      description={`改用本地文件夹之前保存在浏览器里的 ${stats?.stores.browser.count.toLocaleString("zh-CN") ?? 0} 项缓存（${formatBytes(stats?.stores.browser.bytes ?? 0)}，含其他账号留下的）会被删除，释放浏览器空间。本地文件夹「${directory?.name ?? ""}」中的缓存不受影响，云端文件也不受影响。`}
      onClose={() => setConfirm(null)} onConfirm={async () => { await wipe("browser", "已清理浏览器存储中的缓存"); setConfirm(null); }} />}
    {confirm === "auto" && <ConfirmDialog title="清除自动缓存？" confirmLabel="清除自动缓存"
      description={`将清除预览时自动保存的 ${autoUsage?.count.toLocaleString("zh-CN") ?? 0} 项内容（${formatBytes(autoUsage?.bytes ?? 0)}，含封面与私密文件的自动缓存）。手动缓存的文件会保留，云端文件不受影响。`}
      onClose={() => setConfirm(null)} onConfirm={async () => { await wipe("auto", "已清除自动缓存"); setConfirm(null); }} />}
    {confirm === "reset" && <ConfirmDialog title="重置所有设备的缓存？" confirmLabel="重置"
      description="所有设备上已有的本机缓存都将失效，之后打开文件需要重新下载。这台设备上的缓存会立即清除。"
      onClose={() => setConfirm(null)} onConfirm={async () => {
        try { await resetAllDevices(); toast.success("已重置，其他设备的缓存会在下次使用时清除"); setConfirm(null); await refresh(); }
        catch (reason) { toast.error(api.errorMessage(reason, "重置失败，请稍后重试")); }
      }} />}
  </>;
}

function Section({ icon, title, description, children }: { icon: IconName; title: string; description: string; children: ReactNode }) {
  const id = useId();
  return <section className="account-section" aria-labelledby={`${id}-title`}>
    <header className="account-section-heading"><Icon name={icon} size={20} /><div><h2 id={`${id}-title`}>{title}</h2><p>{description}</p></div></header>
    <div className="account-section-content local-cache-section">{children}</div>
  </section>;
}

/** 缓存位置：支持目录选择的浏览器（桌面 Chrome／Edge）可以把数据块放到用户选择的本地文件夹，不受浏览器配额限制；
 * 不选也可以继续使用浏览器存储。其他浏览器只说明限制，并建议在电脑上用 Chrome 或 Edge 打开。 */
function CacheLocation({ directory, quota, busy, leftover, onPick, onRegrant, onBrowser, onClearBrowser }: { directory: CacheDirectoryInfo | null; quota?: number; busy: boolean;
  /** 改用本地文件夹后浏览器存储里还留着的缓存。 */ leftover?: { bytes: number; count: number }; onPick: () => void; onRegrant: () => void; onBrowser: () => void; onClearBrowser: () => void }) {
  const browser = browserName();
  const limit = quota ? `约 ${formatBytes(quota)}` : "由浏览器决定";
  if (!directoryAvailable()) return <Section icon="hardDrive" title="缓存位置" description="本机缓存保存在浏览器内部。">
    <Notice icon="info">{browser.name}{browser.mobile ? "（移动端）" : ""}的本机缓存受浏览器限制：最多可用{limit}，空间紧张时浏览器还可能自动清除。
      在电脑上使用 Chrome 或 Edge 打开 Tessera，可以把缓存放到你选择的本地文件夹，容量只受硬盘大小限制。</Notice>
  </Section>;
  if (!directory) return <Section icon="hardDrive" title="缓存位置" description="可以把缓存放到电脑上的一个文件夹，不再受浏览器空间限制。">
    <div className="account-setting-summary"><div>
      <strong>保存在浏览器中</strong>
      <p>当前最多可用{limit}，空间紧张时浏览器可能自动清除。选择一个本地文件夹后，新的缓存加密保存到其中的 tessera-cache 子文件夹，容量只受硬盘和下方上限限制。也可以不选择，继续使用浏览器存储。</p>
    </div><Badge tone="neutral">浏览器存储</Badge></div>
    <div className="account-private-actions"><Button size="sm" icon="folder" disabled={busy} onClick={onPick}>选择本地文件夹</Button></div>
  </Section>;
  const granted = directory.permission === "granted";
  return <Section icon="hardDrive" title="缓存位置" description="缓存保存在你选择的本地文件夹中，不受浏览器空间限制。">
    <div className="account-setting-summary"><div>
      <strong className="cache-location-name"><Icon name="folder" size={15} />{directory.name}<span className="muted"> / tessera-cache</span></strong>
      <p>{granted ? `自 ${formatDateTime(directory.since / 1000)} 起使用。文件已加密，只能在 Tessera 中打开；请不要手动修改其中的文件。之前保存在浏览器中的缓存仍可使用，空间不够时会被逐步移除；更换文件夹会删除原文件夹中的缓存。`
        : "浏览器需要你重新允许访问这个文件夹。授权前不会自动缓存新文件，已缓存在文件夹里的内容暂时无法使用。在 Chrome 中选择「每次访问时都允许」后不必重复授权。"}</p>
    </div><Badge tone={granted ? "success" : "warning"}>{granted ? "已授权" : "需要授权"}</Badge></div>
    <div className="account-private-actions">
      {!granted && <Button size="sm" variant="primary" icon="unlock" disabled={busy} onClick={onRegrant}>重新授权</Button>}
      <Button size="sm" icon="folder" disabled={busy} onClick={onPick}>更换文件夹</Button>
      <Button size="sm" disabled={busy} onClick={onBrowser}>改回浏览器存储</Button>
    </div>
    {leftover && leftover.count > 0 && <div className="account-setting-summary cache-location-leftover"><div>
      <strong>浏览器存储中还有 {formatBytes(leftover.bytes)}</strong>
      <p>这是改用本地文件夹之前缓存在浏览器里的 {leftover.count.toLocaleString("zh-CN")} 项内容，仍可使用，空间不够时会被逐步移除。不再需要时可以清理，释放浏览器空间；本地文件夹里的缓存不受影响。</p>
    </div><Button size="sm" disabled={busy} onClick={onClearBrowser}>清理</Button></div>}
  </Section>;
}

/** 容量由用户按设备决定，但不能超过浏览器配额：下拉框只列出配额以内的选项；
 * 已保存的值超出配额（换了设备环境、硬盘变满）时仍显示并标注，实际按配额生效。 */
function CacheSizeSelect({ label, value, hint, quota, disabled, onChange }: { label: string; value: number; hint?: string; quota?: number; disabled?: boolean; onChange: (value: number) => void }) {
  const id = useId();
  const fit = sizeChoices(quota);
  const over = Boolean(quota && value * 1048576 > quota);
  const choices = fit.includes(value) ? fit : [...fit, value].sort((a, b) => a - b);
  const note = quota ? over ? `当前设置超出这个浏览器的可用空间（约 ${formatBytes(quota)}），实际按 ${sizeLabel(effectiveMiB(value, quota))} 生效，建议改小。` : `这个浏览器最多可用约 ${formatBytes(quota)}。` : "";
  return <Field label={label} htmlFor={id} hint={[hint, note].filter(Boolean).join("")}>
    <select id={id} className="input local-cache-select" value={value} disabled={disabled} onChange={event => onChange(Number(event.target.value))}>
      {choices.map(choice => <option key={choice} value={choice}>{sizeLabel(choice)}{quota && choice * 1048576 > quota ? "（超出浏览器可用空间）" : ""}</option>)}
    </select>
  </Field>;
}

const STALE_KIND: Record<string, string> = { ...KIND_LABEL, broken: "无法解开" };
/** 手动检查：找出云端已删除、覆盖或移出的文件仍占着的本机缓存（以及换过密码后解不开的条目），确认后再清理。
 *  Worker 也会定期自动核对；这里给用户一个立即检查、看清楚再删的入口。 */
function StaleCacheCheck({ busy, empty, onCleaned }: { busy: boolean; empty: boolean; onCleaned: () => Promise<void> }) {
  const [result, setResult] = useState<CacheCheck | null>(null);
  const [state, setState] = useState<"idle" | "checking" | "cleaning">("idle");
  const [confirm, setConfirm] = useState(false);
  async function run() {
    setState("checking");
    try { setResult(await checkCache()); }
    catch (reason) { toast.error(api.errorMessage(reason, "检查失败，请稍后重试")); }
    finally { setState("idle"); }
  }
  async function clean() {
    setState("cleaning");
    try {
      const done = await cleanStaleCache("all");
      toast.success(`已清理 ${done.removed.toLocaleString("zh-CN")} 项，释放 ${formatBytes(done.bytes)}${done.orphans ? `，并删除 ${done.orphans} 个残留文件` : ""}`);
      setResult(null); setConfirm(false); await onCleaned();
    } catch (reason) { toast.error(api.errorMessage(reason, "清理失败，请重新检查")); }
    finally { setState("idle"); }
  }
  const shown = result?.stale.slice(0, 50) ?? [];
  return <Section icon="refresh" title="检查本机缓存" description="找出云端已删除、覆盖或移出的文件仍占用的缓存，确认后清理；只检查这台设备，不会改动云端文件。">
    <div className="account-setting-summary"><div>
      <strong>{!result ? "还没有检查" : result.staleCount ? `发现 ${result.staleCount.toLocaleString("zh-CN")} 项失效缓存，共 ${formatBytes(result.staleBytes)}` : "没有发现失效的缓存"}</strong>
      <p>{!result ? "会逐项核对这台设备上缓存的文件是否仍在你的空间里。私密文件只在私密空间已解锁时核对。"
        : `检查了 ${result.checked.toLocaleString("zh-CN")} 项缓存。${result.privateSkipped ? `私密空间未解锁，跳过了 ${result.privateSkipped.toLocaleString("zh-CN")} 项私密缓存，解锁后可再检查。` : ""}`}</p>
    </div>
      <Button size="sm" icon="refresh" loading={state === "checking"} disabled={busy || empty || state !== "idle"} onClick={() => void run()}>{result ? "重新检查" : "开始检查"}</Button>
    </div>
    {result && result.staleCount > 0 && <>
      <ul className="stale-cache-list" aria-label="失效的缓存">
        {shown.map(item => <li key={item.key}>
          <Icon name={item.private ? "lock" : item.kind === "broken" ? "alert" : "file"} size={15} />
          <span className="stale-cache-path" title={item.path || undefined}>{item.path ? item.path.replace(/^\.tgdrive\/private\//, "私密空间/") : "无法解开的缓存（密码或缓存已重置）"}</span>
          <span className="stale-cache-tags">{item.manual && <Badge tone="success">手动</Badge>}<Badge>{STALE_KIND[item.kind] ?? "其他"}</Badge></span>
          <strong>{formatBytes(item.bytes)}</strong>
        </li>)}
      </ul>
      {result.staleCount > shown.length && <p className="muted local-cache-note">另有 {(result.staleCount - shown.length).toLocaleString("zh-CN")} 项未列出，清理时一并处理。</p>}
      <div className="account-private-actions">
        <Button size="sm" variant="danger" icon="trash" disabled={busy || state !== "idle"} loading={state === "cleaning"} onClick={() => setConfirm(true)}>清理 {result.staleCount.toLocaleString("zh-CN")} 项（{formatBytes(result.staleBytes)}）</Button>
      </div>
    </>}
    {confirm && result && <ConfirmDialog title="清理失效的缓存？" confirmLabel="清理"
      description={`将删除这台设备上 ${result.staleCount.toLocaleString("zh-CN")} 项已不在云端的缓存（${formatBytes(result.staleBytes)}），包括其中手动缓存的文件。云端文件不受影响。`}
      onClose={() => setConfirm(false)} onConfirm={clean} />}
  </Section>;
}
