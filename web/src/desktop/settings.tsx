/**
 * 设置窗口（docs/desktop-client-design.md §5.5、§6）：独立窗口，同一个桌面页面加 ?window=settings，左侧分区导航。
 * 应用自己的设置经 preload 读写（主进程保存并通知全部窗口）；本机存储、下载与传输复用对应页面里的设置部分；
 * 账号和访问密钥使用同一套服务器端设置，在窗口中分开显示。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as api from "../api";
import { FullPageLoading } from "../shell";
import { Icon, Notice, useDocumentTitle } from "../ui";
import { PrivateSessionProvider } from "../user/private-session";
import { QuickUnlockContext } from "../user/private-quick-unlock";
import { touchIdUnlock } from "./biometric";
import { IndexSettings } from "./index-settings";
import { SyncSettings } from "./sync-settings";
import { PerformanceSection } from "./performance";
import { announceAccountChange, appSettings, onAccountChange, onNativeCommand } from "./native";
import { useAppSettings, useDensityValue } from "./app-settings";
import { AccessKeysSection, AccountSection, PrivateSection } from "./settings-account";
import { Advanced, Appearance, DiagnosticsButton, General, Notifications } from "./settings-app";
import { SECTIONS, SETTINGS_GROUPS, searchSettings } from "./settings-catalog";
import { SignedOut } from "./settings-fields";
import { AssistantSection } from "./settings-assistant";
import { ImageHostSection } from "./settings-image-host";
import { Network, PlatformsSection, ProxySection } from "./settings-network";
import { StorageSection, TransfersSection } from "./settings-storage";
import { ServerLocked } from "./transfers";

export function SettingsApp() {
  const [session, setSession] = useState<api.Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [serverLocked, setServerLocked] = useState(false);
  const [section, setSection] = useState(() => SECTIONS.some(item => item.key === window.location.hash.slice(1)) ? window.location.hash.slice(1) : "general");
  const body = useRef<HTMLDivElement>(null);
  const { settings, update } = useAppSettings();
  useDensityValue(settings?.density);
  const nav = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<{ label: string } | null>(null);
  useLayoutEffect(() => {
    if (query && nav.current) nav.current.scrollTop = 0;
  }, [query]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" || document.querySelector(".modal-backdrop")) return;
      event.preventDefault(); search.current?.focus(); search.current?.select();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  useLayoutEffect(() => {
    const root = body.current?.parentElement;
    if (!root || !target) return;
    let row: HTMLElement | null = null;
    const locate = () => {
      const labels = root.querySelectorAll<HTMLElement>("h1,h2,legend,summary,.switch-label,.dk-setting strong,.dk-setting label,.dk-disk-head strong,.dk-settings-head button");
      const label = Array.from(labels).find(el => el.textContent?.trim() === target.label);
      if (!label) return;
      observer.disconnect();
      row = label.closest<HTMLElement>(".switch-row,.dk-setting,.dk-theme-options,.dk-disk-head,.dk-perf-top") ?? label;
      if (label.tagName === "SUMMARY" && label.parentElement instanceof HTMLDetailsElement) {
        label.parentElement.open = true;
      }
      row.classList.add("is-search-hit");
      row.scrollIntoView({ block: "nearest" });
    };
    const observer = new MutationObserver(locate);
    observer.observe(root, { childList: true, subtree: true });
    locate();
    const timer = window.setTimeout(() => setTarget(null), 3000);
    return () => { observer.disconnect(); window.clearTimeout(timer); row?.classList.remove("is-search-hit"); };
  }, [target]);
  useDocumentTitle("设置");
  // 窗口常驻：每次打开（settings:shown）重新挂载当前分区以读取最新数据，并回到顶部。
  const [shown, setShown] = useState(0);
  useEffect(() => onNativeCommand(command => {
    if (command.startsWith("settings:")) { setQuery(""); setTarget(null); }
    if (command === "settings:shown") { setShown(value => value + 1); body.current?.scrollTo({ top: 0 }); return; }
    if (command.startsWith("settings:") && SECTIONS.some(item => item.key === command.slice(9))) setSection(command.slice(9));
  }), []);
  useEffect(() => {
    let request: AbortController | undefined;
    const clear = () => {
      request?.abort();
      api.setCsrf("");
      setSession(null); setChecking(false); setServerLocked(false);
    };
    const refresh = () => {
      request?.abort();
      const { signal } = request = new AbortController();
      void api.restoreSession(signal).then(value => {
        if (!signal.aborted) { setSession(value); setServerLocked(value.unlocked === false); }
      }, reason => {
        if (!signal.aborted) setServerLocked(reason instanceof api.ApiError && reason.code === "locked");
      }).finally(() => { if (!signal.aborted) setChecking(false); });
    };
    const unsubscribe = onAccountChange(event => {
      if (event === "signed-out") clear();
      else refresh();
    });
    window.addEventListener("tgdrive:session-expired", clear);
    refresh();
    return () => { request?.abort(); unsubscribe(); window.removeEventListener("tgdrive:session-expired", clear); };
  }, []);
  useLayoutEffect(() => {
    if (!target && body.current) body.current.scrollTop = 0;
    // 从主窗口直接打开分区时，定位左侧当前项，不移动右侧表单的输入焦点。
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [section, shown, settings?.density]);
  if (!appSettings) return <div className="dk-blank"><Notice>请在 Tessera 桌面应用中打开设置。</Notice></div>;
  if (!settings) return <FullPageLoading label="正在读取设置" />;
  const results = query.trim() ? searchSettings(query, settings) : null;
  const choose = (result: NonNullable<typeof results>[number]) => {
    setQuery(""); setSection(result.section.key); setTarget({ label: result.label });
    search.current?.focus();
  };
  const current = SECTIONS.find(item => item.key === section)!;
  const locked = session?.unlocked === false || serverLocked;
  const updateProfile = (patch: Partial<api.Session>) => {
    setSession(current => current && { ...current, ...patch });
    announceAccountChange("profile-changed");
  };
  return <div className="dk-settings">
    {/* 侧栏通高，搜索在侧栏顶部；整条顶部可以拖动窗口。 */}
    <div className="dk-settings-top dk-drag" />
    <nav className="dk-settings-nav" aria-label="设置分区">
      <label className="dk-settings-search"><Icon name="search" size={14} />
        <input ref={search} type="search" aria-label="搜索设置" placeholder="搜索设置" value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") { event.preventDefault(); setQuery(""); }
            if (event.key === "Enter" && results?.length) { event.preventDefault(); choose(results[0]); }
            if (event.key === "ArrowDown" && results?.length) { event.preventDefault(); nav.current?.querySelector("button")?.focus(); }
          }} />
      </label>
      <div className="dk-settings-nav-scroll" ref={nav}>
        {results ? <div className="dk-setting-results" onKeyDown={event => {
          if (event.key === "Escape") { setQuery(""); search.current?.focus(); return; }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
          const next = buttons.indexOf(event.target as HTMLButtonElement) + (event.key === "ArrowUp" ? -1 : 1);
          if (next < 0) search.current?.focus(); else buttons[next]?.focus();
        }}>
          <p role="status">{results.length ? `${results.length} 项匹配` : "没有匹配的设置"}</p>
          {results.map(result => <button key={result.section.key + result.label} type="button" onClick={() => choose(result)}>
            <span>{result.label}</span>{result.label !== result.section.label && <small>{result.section.label}</small>}
          </button>)}
        </div> : SETTINGS_GROUPS.map(group => <section className="dk-settings-nav-group" key={group.label} aria-label={group.label}>
          <h2>{group.label}</h2>
          {group.items.map(item => <button key={item.key} type="button" className={`dk-nav-item${item.key === section ? " is-active" : ""}`}
            aria-current={item.key === section ? "page" : undefined} onClick={() => { setTarget(null); setSection(item.key); }}><Icon name={item.icon} size={16} /><span>{item.label}</span></button>)}
        </section>)}
      </div>
    </nav>
    <main className="dk-settings-main" aria-labelledby="dk-settings-title">
      <header className="dk-settings-head">
        <h1 id="dk-settings-title">{current.label}</h1>
        {(section === ("performance")) && <DiagnosticsButton />}
      </header>
      <div className="dk-settings-body" ref={body}>
        <div className="dk-settings-content" key={`${section}:${shown}`}>
          {section === "index" && (session?.unlocked ? <IndexSettings session={session} /> : <SignedOut />)}
          {section === "assistant" && (checking ? <FullPageLoading label="正在读取设置" /> : session?.unlocked ? <AssistantSection key={session.bucket_id} session={session} /> : <SignedOut />)}
          {section === "sync" && <SyncSettings />}
          {section === "performance" && <PerformanceSection />}
          {section === "general" && <General settings={settings} update={update} />}
          {section === "appearance" && <Appearance settings={settings} update={update} />}
          {section === "notifications" && <Notifications settings={settings} update={update} />}
          {section === "storage" && (checking ? <FullPageLoading label="正在读取本机存储设置" /> : session ? <StorageSection key={session.bucket_id} onIndex={() => setSection("index")} /> : <SignedOut />)}
          {section === "transfers" && <ServerLocked.Provider value={locked ? session?.role ?? "user" : null}><TransfersSection key={String(locked)} /></ServerLocked.Provider>}
          {section === "network" && <Network />}
          {section === "image-host" && <ImageHostSection key={session?.bucket_id} signedIn={!!session && !locked} settings={settings} update={update} />}
          {section === "proxy" && <ProxySection settings={settings} update={update} />}
          {section === "platforms" && <PlatformsSection />}
          {section === "private" && <PrivateSection settings={settings} update={update} signedIn={Boolean(session)} />}
          {section === "account" && (checking ? <FullPageLoading label="正在读取账号" />
            : session ? <QuickUnlockContext.Provider value={touchIdUnlock}><PrivateSessionProvider enabled={!locked}>
              <AccountSection session={session} onSessionChange={updateProfile} />
            </PrivateSessionProvider></QuickUnlockContext.Provider> : <SignedOut />)}
          {section === "keys" && (checking ? <FullPageLoading label="正在读取访问密钥" />
            : locked ? <Notice>服务器正在等待管理员解锁，解锁后可管理访问密钥。</Notice>
              : session ? <AccessKeysSection /> : <SignedOut />)}
          {section === "advanced" && <Advanced settings={settings} update={update} />}
        </div>
      </div>
    </main>
  </div>;
}
