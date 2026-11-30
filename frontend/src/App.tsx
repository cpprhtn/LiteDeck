import { Suspense, lazy, useCallback, useEffect, useState, type ReactNode } from 'react'
import Bench from './Bench'
import { CommandLogPanel } from './CommandLogPanel'
import { DigestStrip } from './DigestStrip'
import { ErrorBoundary } from './ErrorBoundary'
import { HostKeyDialog, McpWriteDialog, SecretDialog } from './Dialogs'
import { ContainerView } from './ContainerView'
import { FileExplorer } from './FileExplorer'
import { HostEditor, emptyHost } from './HostEditor'
import { Rail, type SectionGroup } from './Rail'
import { SecurityView } from './SecurityView'
import { getPref, setPref, usePref } from './prefs'
import { ShellControls } from './ShellControls'
import { MetricsBar } from './MetricsBar'
import { NetworkView } from './NetworkView'
import { ProcessView } from './ProcessView'
import { SessionView } from './SessionView'
import { MonitorView } from './MonitorView'
import { forgetMetrics } from './metricsStore'
import { ServiceView } from './ServiceView'

// xterm.js is ~340KB — more than the rest of the app combined. The terminal is
// the secondary surface (§1.6) and most sessions never open it, so it loads on
// demand rather than being paid for at every cold start (a first-class metric).
const TerminalView = lazy(() =>
  import('./TerminalView').then((m) => ({ default: m.TerminalView })),
)
// The AI work graph, with the diff view behind it. Opened from the rail, by
// people who use MCP — everyone else never pays for it.
const AIWorkView = lazy(() => import('./AIWorkView').then((m) => ({ default: m.AIWorkView })))
import {
  BenchMode,
  ApplyLanguage,
  Bootstrap,
  ConnectHost,
  DetectHost,
  DisconnectHost,
  ImportSSHConfig,
  ListHosts,
  on,
  SetTheme,
  type BootstrapData,
  type ConnectionState,
  type Host,
  type HostKeyPrompt,
  type HostView,
  type SecretPrompt,
  type ServerInfo,
  type MCPWritePrompt,
  type AIRecord,
} from './ipc'
import { getLanguage, initLanguage, k, t, useT } from './i18n'
import { initTheme } from './theme'
import { isWebMode } from './webTransport'
import { McpPanel } from './McpPanel'
import { SyncPanel } from './SyncPanel'
import { CommandPalette, isPaletteKey, type PaletteItem } from './CommandPalette'
import { runTermAction, type TermAction } from './termCommands'
import { TERM_THEMES } from './termThemes'
import { setTheme as applyTheme } from './theme'
import { McpHostBadge } from './McpHostBadge'
import { closeHost } from './openFiles'
import { initPlatform, matches } from './platform'

// The application shell (§8): the rail on the left — hosts and sections in
// one column — and the selected host's
// tabs in the middle, the Command Log along the bottom.
//
// Scoped to what §1.6 fixed — a handful of servers, opened when something needs
// doing, GUI first. No tray, no alerting, no fleet view.

type Tab =
  | 'services'
  | 'files'
  | 'processes'
  | 'containers'
  | 'network'
  | 'sessions'
  | 'security'
  | 'monitor'
  | 'terminal'

// files and terminal have no capability because they need nothing but SSH
// itself — SFTP and a PTY. That is what keeps them working on a host no adapter
// can drive, such as a Windows box running OpenSSH.
const TABS: { id: Tab; label: string; capability?: string }[] = [
  { id: 'files', label: k('파일') },
  { id: 'services', label: k('서비스'), capability: 'services' },
  { id: 'processes', label: k('프로세스'), capability: 'processes' },
  { id: 'containers', label: k('컨테이너'), capability: 'containers' },
  { id: 'network', label: k('네트워크'), capability: 'network' },
  { id: 'sessions', label: k('세션'), capability: 'sessions' },
  { id: 'security', label: k('보안'), capability: 'firewall' },
  { id: 'monitor', label: k('모니터링'), capability: 'metrics' },
  { id: 'terminal', label: k('터미널') },
]

// How the sections are grouped in the rail.
//
// Three groups, by what you came to do rather than by which subsystem answers:
// 작업 is where you change something, 시스템 is what the box is running right
// now, 관측 is what it has been doing. Nine flat buttons made every view look
// equally likely, which none of them are — 파일 and 터미널 carry most sessions.
const SECTION_GROUPS: { label: string; items: Tab[] }[] = [
  { label: k('작업'), items: ['files', 'terminal'] },
  { label: k('시스템'), items: ['services', 'processes', 'containers', 'network', 'sessions'] },
  { label: k('관측'), items: ['security', 'monitor'] },
]

const PLATFORM_LABEL: Record<string, string> = {
  windows: 'Windows',
  darwin: 'macOS',
  bsd: 'BSD',
  unknown: k('알 수 없는 OS'),
}

export default function App() {
  // Subscribing here re-renders every view on a language change; nothing else
  // needs to know about it.
  const t = useT() // shadows the module import; subscribing is the point
  const [benchMode, setBenchMode] = useState<boolean | null>(null)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [syncOpen, setSyncOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  // The AI work screen replaces the host view while it is open. The host's tabs
  // stay mounted underneath — hidden, and not polling — so going back finds
  // them as they were.
  const [aiView, setAiView] = useState(false)
  const [aiLive, setAiLive] = useState(false)
  // The pending count, for the badge on the rail button. Kept here rather than in
  // the panel because the badge has to be visible while the panel is shut — that
  // is the only thing that makes a withheld change discoverable.
  const [mcpWrites, setMcpWrites] = useState<MCPWritePrompt[]>([])
  const mcpWrite = mcpWrites[0] ?? null
  const [boot, setBoot] = useState<BootstrapData | null>(null)
  const [hosts, setHosts] = useState<HostView[]>([])
  const [activeID, setActiveID] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('services')
  /** Which host the remembered tabs belong to; a different one starts over. */
  const [opened, setOpened] = useState<{ host: string | null; tabs: Tab[] }>({
    host: null,
    tabs: [],
  })
  const [info, setInfo] = useState<Record<string, ServerInfo>>({})
  // Queues for the same reason the MCP one is: Go can be waiting on two at
  // once. A background reconnect asking for host B's password used to replace
  // host A's dialog while somebody was typing into it, and A's connect then sat
  // there until the prompt timed out.
  const [hostKeyPrompts, setHostKeyPrompts] = useState<HostKeyPrompt[]>([])
  const hostKeyPrompt = hostKeyPrompts[0] ?? null
  const [secretPrompts, setSecretPrompts] = useState<SecretPrompt[]>([])
  const secretPrompt = secretPrompts[0] ?? null
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Collapsed by default: the work happens in the view above it, and the log is
  // there to be consulted rather than watched. The collapsed bar still carries
  // the entry count and the failure badge, so nothing goes unnoticed for being
  // shut — which is the only reason this is a safe default.
  const [logOpen, setLogOpen] = useState(false)
  const [editing, setEditing] = useState<Host | null>(null)

  const reloadHosts = useCallback(async () => {
    try {
      setHosts(await ListHosts())
    } catch (e) {
      setError(String(e))
    }
  }, [])

  useEffect(() => {
    ;(async () => {
      try {
        // BenchMode is a dev-only spike (report.go); the server binary does not
        // expose it, so its absence means "not in bench mode", not a boot
        // failure. Catching keeps a missing dev endpoint from aborting boot.
        //
        // Not asked at all in server mode. The binding is not registered there,
        // so every boot left a 404 in the browser console — harmless, and the
        // kind of harmless noise that trains people to ignore the console.
        if (!isWebMode() && (await BenchMode().catch(() => false))) {
          setBenchMode(true)
          return
        }
        setBenchMode(false)
        await initPlatform()
        const b = await Bootstrap()
        // An explicit choice wins; otherwise follow the OS. Go is told the
        // resolved answer either way, so an English UI does not raise Korean
        // error banners.
        initLanguage(b.language, b.systemLanguage)
        void ApplyLanguage(getLanguage()).catch(() => {})
        // The window is already painted in some theme — the inline script in
        // index.html saw to that. This is the settled answer catching up with
        // it, and correcting it where the two disagree.
        initTheme(b.theme)
        setBoot(b)
        setHosts(b.hosts)
        if (b.startupError) setError(b.startupError)
        // Prefer a host that is already connected — in server "this server" mode
        // the box auto-connects itself, so opening the UI should land inside it
        // rather than on whatever happens to be first.
        const connected = b.hosts.find((h) => h.state === 'connected')
        if (connected) setActiveID(connected.id)
        else if (b.hosts.length > 0) setActiveID(b.hosts[0].id)
      } catch (e) {
        setBenchMode(false)
        setError(String(e))
      }
    })()
  }, [])

  // Detect a host that is already connected when the app loads — the server's
  // "this server" auto-connect, or a host still connected from before. The
  // click path (connect) is what normally runs DetectHost, and it never runs
  // for these, so info stays empty and every tab hangs on "checking the
  // server…". Keyed on booleans, not the whole host list, so a poll does not
  // re-trigger it and a completed detection ends it.
  const activeHost = hosts.find((h) => h.id === activeID)
  const activeConnected = activeHost?.state === 'connected'
  const activeDetected = !!(activeID && info[activeID])
  useEffect(() => {
    if (!activeID || !activeConnected || activeDetected) return
    let cancelled = false
    ;(async () => {
      try {
        const detected = await DetectHost(activeID)
        if (!cancelled) setInfo((prev) => ({ ...prev, [activeID]: detected }))
      } catch (e) {
        if (!cancelled) setError(String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeID, activeConnected, activeDetected])

  // Prompts arrive mid-handshake: sshcore is parked on a channel waiting for
  // the answer these dialogs send back.
  useEffect(() => {
    const offKey = on<HostKeyPrompt>('prompt:hostkey', (p) =>
      setHostKeyPrompts((q) => (q.some((x) => x.id === p.id) ? q : [...q, p])),
    )
    const offSecret = on<SecretPrompt>('prompt:secret', (p) =>
      setSecretPrompts((q) => (q.some((x) => x.id === p.id) ? q : [...q, p])),
    )
    const offWrite = on<MCPWritePrompt>('prompt:mcpwrite', (p) =>
      // Keyed on id so a re-delivered event cannot queue the same prompt twice.
      setMcpWrites((q) => (q.some((x) => x.id === p.id) ? q : [...q, p])),
    )
    // Go emits this from five places — a rollback copy it could not write, a
    // token it could not make, a credential it could not save — and until this
    // line existed nothing was listening, so all five were dropped by the
    // runtime. None of them stop the app, which is why they go to the banner
    // the user can dismiss rather than anywhere louder.
    const offWarn = on<string>('log:warning', setError)
    const offState = on<ConnectionState>('conn:state', (s) => {
      setHosts((prev) =>
        prev.map((h) => (h.id === s.hostId ? { ...h, state: s.state } : h)),
      )
      // A dropped connection is where the readings stop meaning anything: the
      // counters behind them reset on a reboot, and Go clears its own baseline
      // at the same moment. Switching hosts is not that — the history stays.
      if (s.state === 'disconnected') forgetMetrics(s.hostId)
      if (s.error) setError(s.error)
    })
    // Hosts added from outside the editor — an AI client registering the
    // machines on this computer's tailnet (tailscale.go). Without this they
    // exist in hosts.json and nowhere on screen until something else reloads.
    const offHosts = on('hosts:changed', () => void reloadHosts())
    return () => {
      offKey()
      offWarn()
      offSecret()
      offWrite()
      offState()
      offHosts()
    }
  }, [reloadHosts])

  // A dot on the rail while an AI client is at work, so somebody on another
  // screen knows there is something to watch. Two quiet minutes and it goes.
  useEffect(() => {
    let timer = 0
    const off = on<AIRecord>('ai:record', (r) => {
      if (r.kind === 'restore') return
      setAiLive(true)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setAiLive(false), 120_000)
    })
    return () => {
      off()
      window.clearTimeout(timer)
    }
  }, [])

  const connect = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await ConnectHost(id)
      setActiveID(id)
      const detected = await DetectHost(id)
      setInfo((prev) => ({ ...prev, [id]: detected }))
      // Always the file tab. Landing on services was a guess at what somebody
      // wants first; files is what they actually reach for, it works on every
      // host including one no adapter can drive, and it is the one tab that
      // never lands dead because SFTP comes from SSH itself.
      setTab('files')
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
      void reloadHosts()
    }
  }

  const disconnect = async (id: string) => {
    setBusy(true)
    try {
      await DisconnectHost(id)
      // Editor tabs go with the connection: there is no longer anywhere to save
      // them, and leaving them open invites edits that cannot land.
      closeHost(id)
      setInfo((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
      void reloadHosts()
    }
  }

  const doImport = async () => {
    setBusy(true)
    try {
      const res = await ImportSSHConfig()
      await reloadHosts()
      setError(
        res.imported === 0 && res.skipped === 0
          ? t('{path} 에서 가져올 호스트를 찾지 못했습니다.', { path: res.path })
          : null,
      )
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  // Above the bench short-circuits: everything below them is unreachable on a
  // bench render, and a hook that only sometimes runs is a hook React counts
  // wrong on the next pass.
  // Stored under its old name: it used to fold the whole sidebar and now folds
  // only the host list inside the rail. Renaming the key would silently reset
  // the preference for everybody who had already set it.
  const sidebarOpen = usePref('sidebarOpen')
  // Folding the rail away is the whole point of the control the user asked for:
  // the reason to collapse the left column was never to hide hosts, it was to
  // give the editor the window. So this takes the sections with it, and ⌘B/Ctrl+B
  // brings it back — the binding every editor already uses for exactly this.
  const railOpen = usePref('railOpen')

  // Above the bench-mode early returns, with the other hooks. Putting it below
  // them meant the hook count changed between renders — the same trap T-34 hit.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!matches(e, 'toggleRail')) return
      e.preventDefault()
      setPref('railOpen', !getPref('railOpen'))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // The command palette: one key from anywhere, including a terminal.
  //
  // Above the early returns below, like every hook here: a hook that runs on
  // some renders and not others is React losing count of its state.
  //
  // Caught on the window in the capture phase, before xterm's own textarea sees
  // the key — otherwise a focused terminal would take it as input.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isPaletteKey(e)) return
      e.preventDefault()
      e.stopPropagation()
      setPaletteOpen((v) => !v)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  if (benchMode === null) return <div className="boot">{t('시작 중…')}</div>
  if (benchMode) return <Bench />

  const active = hosts.find((h) => h.id === activeID) ?? null
  const activeInfo = activeID ? info[activeID] : undefined
  const connected = active?.state === 'connected'
  // A reachable host with no adapter. Not an error — the connection is fine and
  // files and terminals work — but none of the polling views can run.
  //
  // The answer comes from Go. Deriving it here as `platform !== 'linux'` is what
  // made the Windows adapter invisible: the backend supported the host and this
  // side went on rendering "not supported" on top of it.
  const unsupported = !!activeInfo && !activeInfo.supported

  // Tabs the user has opened on this host, in the order they first opened them.
  // All of them stay mounted; only the active one is shown.
  //
  // Rebuilding a view on every visit is not a cost of the work, it is a cost of
  // the tab strip — and it was being charged twice over. The container tab
  // re-ran a listing that takes tens of seconds on a busy daemon, and the
  // terminal threw away the session someone was in the middle of typing into.
  //
  // Opened lazily rather than all at once: mounting eight views the moment a
  // host connects would fire eight first loads into a connection that has three
  // Exec channels.
  //
  // Adjusted during render rather than in an effect, so the pane exists in the
  // same commit that selects it — an effect would paint one empty frame first.
  if (connected && activeID) {
    if (opened.host !== activeID) setOpened({ host: activeID, tabs: [tab] })
    else if (!opened.tabs.includes(tab)) setOpened({ host: activeID, tabs: [...opened.tabs, tab] })
  }
  const openedTabs = opened.host === activeID ? opened.tabs : []

  const selfMode = boot?.selfMode


  // Empty until there is a connected host: the rail has nowhere to send anyone
  // before that, and a nav full of dead buttons is worse than no nav.
  const navGroups: SectionGroup[] =
    active && connected
      ? SECTION_GROUPS.map((g) => ({
          label: g.label,
          items: g.items.map((id) => {
            const entry = TABS.find((x) => x.id === id)!
            return {
              id,
              label: entry.label,
              unsupported: !!(
                entry.capability && activeInfo?.capabilities?.[entry.capability] === false
              ),
            }
          }),
        }))
      : []

  // Built only while the palette is open, and not memoised: it is a few dozen
  // entries, and a hook here would sit below the early returns above.
  const paletteItems = (): PaletteItem[] => {
    const items: PaletteItem[] = []
    for (const h of hosts) {
      items.push({
        id: `host:${h.id}`,
        group: k('호스트'),
        label: '',
        raw: h.name || h.hostname,
        hint: `${h.user}@${h.hostname}`,
        run: () => {
          setActiveID(h.id)
          if (h.state === 'disconnected') void connect(h.id)
        },
      })
    }
    for (const g of navGroups) {
      for (const it of g.items) {
        if (it.unsupported) continue
        items.push({ id: `tab:${it.id}`, group: k('화면'), label: it.label,
          run: () => {
            setTab(it.id as Tab)
            setAiView(false)
          },
        })
      }
    }
    if (active && connected) {
      // Terminal actions take the user to the terminal first: a split asked for
      // from the services tab means "give me a terminal, split".
      const term = (label: string, a: TermAction) =>
        items.push({
          id: `term:${a}`,
          group: k('터미널'),
          label,
          run: () => {
            setTab('terminal')
            // The view may be mounting for the first time; give it a frame to
            // register before asking.
            requestAnimationFrame(() => requestAnimationFrame(() => runTermAction(a)))
          },
        })
      term(k('새 터미널'), 'new-tab')
      term(k('좌우로 나누기'), 'split-right')
      term(k('위아래로 나누기'), 'split-down')
      term(k('이 칸 닫기'), 'close-pane')
      term(k('글자 크게'), 'font-bigger')
      term(k('글자 작게'), 'font-smaller')
      term(k('글자 크기 기본'), 'font-reset')
    }
    for (const th of TERM_THEMES) {
      items.push({
        id: `termtheme:${th.id}`,
        group: k('터미널 색 테마'),
        label: th.label,
        run: () => setPref('termTheme', th.id),
      })
    }
    for (const th of ['light', 'dark'] as const) {
      items.push({
        id: `theme:${th}`,
        group: k('앱 테마'),
        label: th === 'light' ? k('라이트') : k('다크'),
        run: () => {
          applyTheme(th)
          void SetTheme(th).catch(() => {})
        },
      })
    }
    if (!selfMode) {
      items.push({ id: 'open:ai', group: k('화면'), label: k('AI 작업'), run: () => setAiView(true) })
    }
    items.push({ id: 'open:mcp', group: k('설정'), label: k('MCP 연동 설정'), run: () => setMcpOpen(true) })
    if (!selfMode) {
      items.push({ id: 'open:sync', group: k('설정'), label: k('설정 동기화'), run: () => setSyncOpen(true) })
    }
    return items
  }

  return (
    <div
      className="app"
      data-self={selfMode || undefined}
      data-rail={railOpen ? undefined : 'off'}
    >
      <Rail
        hosts={hosts}
        activeID={activeID}
        onSelect={(id) => {
          setActiveID(id)
          setAiView(false)
        }}
        onConnect={(id) => void connect(id)}
        onDisconnect={(id) => void disconnect(id)}
        onImport={() => void doImport()}
        onAdd={() => setEditing(emptyHost())}
        onEdit={(h) => setEditing(h)}
        busy={busy}
        version={boot?.version}
        onOpenMCP={() => setMcpOpen(true)}
        onOpenSync={selfMode ? undefined : () => setSyncOpen(true)}
        listOpen={sidebarOpen}
        onToggleList={() => setPref('sidebarOpen', !sidebarOpen)}
        groups={navGroups}
        current={aiView ? null : tab}
        onNavigate={(id) => {
          setTab(id as Tab)
          setAiView(false)
        }}
        onOpenAI={selfMode ? undefined : () => setAiView(true)}
        aiActive={aiView}
        aiLive={aiLive}
        selfMode={selfMode}
        onHide={() => setPref('railOpen', false)}
        onShow={() => setPref('railOpen', true)}
        collapsed={!railOpen}
      />

      {mcpOpen && (
        <McpPanel hosts={hosts} onClose={() => setMcpOpen(false)} onError={setError} />
      )}

      {paletteOpen && (
        <CommandPalette items={paletteItems()} onClose={() => setPaletteOpen(false)} />
      )}

      {syncOpen && (
        <SyncPanel onClose={() => setSyncOpen(false)} onError={setError} />
      )}

      <main className="main" data-ai={aiView || undefined}>
        {aiView && (
          <>
            <header className="main-head">
              <div className="host-id">
                <span className="host-title">{t('AI 작업')}</span>
                <span className="muted small">{t('모든 호스트 · 최근 30일')}</span>
              </div>
            </header>
            <Suspense fallback={<div className="placeholder">{t('불러오는 중…')}</div>}>
              <ErrorBoundary label={t('AI 작업')}>
                <AIWorkView hosts={hosts} onError={setError} onOpenMCP={() => setMcpOpen(true)} />
              </ErrorBoundary>
            </Suspense>
          </>
        )}
        <header className="main-head" hidden={aiView}>
          {active ? (
            <>
              <div className="host-id">
                <span className="host-title">{active.name || active.hostname}</span>
                <span className="muted small ellipsis">
                  {active.user}@{active.hostname}
                  {activeInfo && ` · ${activeInfo.prettyName}`}
                  {/* Only when the server named itself and WMI did not give a
                      friendlier name. Printing both put "Windows 10 Pro ·
                      Windows (stderr가 UTF-8이 아님)" in the subtitle — the same
                      fact twice, the second time as an implementation note. */}
                  {unsupported &&
                    !activeInfo?.prettyName &&
                    ` · ${activeInfo?.kernel || PLATFORM_LABEL[activeInfo!.platform]}`}
                  {unsupported && activeInfo?.prettyName && activeInfo.kernel && (
                    <span title={activeInfo.kernel}> · {activeInfo.kernel}</span>
                  )}
                  {activeInfo?.hasSystemd && ` · systemd ${activeInfo.systemdVersion}`}
                  {activeInfo && !activeInfo.systemdJson && activeInfo.hasSystemd && (
                    <span title={t('systemd 246 미만 — 표 파싱으로 폴백')}> {t('(표 폴백)')}</span>
                  )}
                </span>
              </div>
              <McpHostBadge hostID={active.id} />
              {unsupported && (
                <span
                  className="badge warn"
                  title={t('LiteDeck은 systemd 기반 Linux만 다룹니다. 파일과 터미널은 그대로 쓸 수 있습니다')}
                >
                  {t(PLATFORM_LABEL[activeInfo!.platform] ?? k('미지원 OS'))} — {t('일부 기능만')}
                </span>
              )}
              {boot && !boot.keychainOk && (
                <span className="badge warn" title={t('OS 키체인을 사용할 수 없어 비밀번호를 저장하지 않습니다')}>
                  {t('키체인 없음')}
                </span>
              )}
              {/* On the same row as the host it describes. It used to sit in a
                  band of its own under the header, which meant two full-width
                  strips — 106px of window — saying things about the same
                  machine before any view got a pixel. Omitted on a host with no
                  adapter: it reads /proc, so leaving it mounted meant a failing
                  command every two seconds for as long as the app was open. */}
              {connected && !unsupported && (
                <ErrorBoundary key={`metrics:${active.id}`} label={t('상태 표시줄')}>
                  <MetricsBar hostID={active.id} />
                </ErrorBoundary>
              )}
              {selfMode && (
                <div className="self-controls">
                  <ShellControls version={boot?.version} onOpenMCP={() => setMcpOpen(true)} />
                </div>
              )}
            </>
          ) : (
            <div className="muted">{t('좌측에서 호스트를 선택하세요.')}</div>
          )}
        </header>

                {error && (
          <div className="error">
            <span>{error}</span>
            <button className="ghost small-btn" onClick={() => setError(null)}>
              {t('닫기')}
            </button>
          </div>
        )}

        {active && connected && (
          <>
            {/* Above the tabs because it is about the host rather than about
                any one view of it, and because it is the one thing here worth
                seeing before choosing where to look. It renders nothing most of
                the time. */}
            {!unsupported && !aiView && (
              <ErrorBoundary key={`digest:${active.id}`} label={t('변경 요약')}>
                <DigestStrip hostID={active.id} />
              </ErrorBoundary>
            )}

            {/* Hidden rather than unmounted, so coming back to a tab finds it
                as it was left. Every polling view stops the moment `visible`
                goes false, so a remembered tab holds its state without holding
                the connection.

                Keyed by host as well as tab: a crash in one view leaves the
                others usable, and switching hosts starts every view clean. */}
            {openedTabs.map((id) => (
              <div className="tab-pane" key={`${active.id}:${id}`} hidden={id !== tab || aiView}>
                <ErrorBoundary label={TABS.find((x) => x.id === id)?.label ?? id}>
                  {renderTab(id, active.id, activeInfo, setError, () => setTab('files'), id === tab && !aiView)}
                </ErrorBoundary>
              </div>
            ))}
          </>
        )}

        {active && !connected && !aiView && (
          <div className="placeholder">
            {active.state === 'connecting'
              ? t('연결하는 중…')
              : t('연결되어 있지 않습니다. 좌측에서 접속을 누르세요.')}
          </div>
        )}
      </main>

      <CommandLogPanel open={logOpen} onToggle={() => setLogOpen((v) => !v)} />

      {editing && (
        <HostEditor
          host={editing}
          others={hosts}
          onClose={() => setEditing(null)}
          onSaved={() => void reloadHosts()}
          onError={setError}
        />
      )}

      {hostKeyPrompt && (
        <HostKeyDialog
          prompt={hostKeyPrompt}
          onDone={() => setHostKeyPrompts((q) => q.slice(1))}
        />
      )}
      <McpWriteDialog
        prompt={mcpWrite}
        onDone={() => setMcpWrites((q) => q.slice(1))}
      />
      {secretPrompt && (
        <SecretDialog prompt={secretPrompt} onDone={() => setSecretPrompts((q) => q.slice(1))} />
      )}
    </div>
  )
}

/**
 * Explains why a tab has nothing to show.
 *
 * Every path through renderTab returns *something*. A branch that renders
 * nothing produces a blank panel with no explanation, which is indistinguishable
 * from a crash — the user cannot tell "your server has no Docker" from "the app
 * is broken", and will reasonably assume the latter.
 */
function Unavailable({
  title,
  detail,
  hint,
  children,
}: {
  title: string
  detail: string
  hint?: string
  children?: ReactNode
}) {
  return (
    <div className="unavailable">
      <h3>{title}</h3>
      <p className="muted">{detail}</p>
      {hint && <p className="muted small">{hint}</p>}
      {children}
    </div>
  )
}

function renderTab(
  tab: Tab,
  hostID: string,
  info: ServerInfo | undefined,
  onError: (msg: string) => void,
  /** A `code`/`vi` caught in the terminal wants the file tab (§4.6a). */
  onReveal: () => void,
  /** This tab is the one on screen. Hidden tabs stay mounted and stop polling. */
  visible: boolean,
) {
  if (!info) {
    return <div className="placeholder">{t('서버를 확인하는 중…')}</div>
  }

  // No adapter for this platform. Checked before the per-tab logic because the
  // reason is the same for all four views, and because the alternative — letting
  // them mount and fail — is what produced a wall of console-codepage errors on
  // a Windows host while never saying the server was Windows.
  //
  // files and terminal fall through deliberately: SFTP and a PTY are provided by
  // SSH itself, so they work here.
  if (!info.supported && tab !== 'files' && tab !== 'terminal') {
    const name = info.prettyName || t(PLATFORM_LABEL[info.platform] ?? '') || t('이 OS')
    // prettyName first: once detection has an answer, saying "the server did not
    // respond" over the top of "Windows 10 Pro" in the header is a contradiction
    // the user has to resolve, and they cannot.
    const detail = info.prettyName
      ? t('서버가 {os} 로 확인됐습니다. 이 OS를 다루는 어댑터가 아직 없습니다.', { os: info.prettyName })
      : info.kernel
        ? t('서버가 {kernel} 로 응답했습니다.', { kernel: info.kernel })
        : t('서버가 어떤 OS인지 확인할 수 없었습니다 — 아래 감지 과정을 참고하세요.')
    return (
      <Unavailable
        title={t('{os} 서버는 아직 지원하지 않습니다', { os: name })}
        detail={detail}
        hint={t('파일 탭과 터미널 탭은 그대로 쓸 수 있습니다 — SFTP와 PTY는 SSH가 직접 제공하기 때문입니다. 어댑터 기여는 환영합니다 (CONTRIBUTING.md).')}
      >
        {/* The probe transcript, shown only when detection gave up. Without it
            "알 수 없는 OS" is a dead end: nobody can tell which probe misbehaved
            without rebuilding the app with print statements in it. */}
        {!!info.warnings?.length && (
          <details className="diag">
            <summary className="muted small">{t('감지 과정 보기')}</summary>
            <pre className="mono small">{info.warnings.join('\n')}</pre>
          </details>
        )}
      </Unavailable>
    )
  }

  switch (tab) {
    case 'files':
      return <FileExplorer hostID={hostID} visible={visible} onError={onError} />

    case 'processes':
      return <ProcessView hostID={hostID} visible={visible} onError={onError} />

    case 'security':
      // Its own capability, not the service one. Windows reports services for
      // Win32_Service and has none of ufw, fail2ban or nftables, so riding on
      // that one put this screen on a host it could not read at all.
      if (!info.capabilities?.firewall) {
        return (
          <Unavailable
            title={t('이 서버의 보안 상태를 읽을 수 없습니다')}
            detail={t('방화벽과 fail2ban 상태는 systemd에게 묻습니다.')}
          />
        )
      }
      return <SecurityView hostID={hostID} visible={visible} onError={onError} />

    case 'services':
      // Keyed on the capability, not on hasSystemd. Asking about systemd directly
      // meant a Windows host — which has a service adapter and no systemd — was
      // told it had no init system, over the top of a working service list.
      // The capability map is the one place that knows what each platform can do.
      if (!info.capabilities?.services) {
        return (
          <Unavailable
            title={t('이 서버의 서비스 목록을 읽을 수 없습니다')}
            detail={t('{os} — systemctl을 찾지 못했습니다.', { os: info.prettyName || t('알 수 없는 배포판') })}
            hint={t('OpenRC(Alpine)·SysVinit 어댑터는 아직 없습니다. 프로세스 탭은 그대로 쓸 수 있습니다.')}
          />
        )
      }
      return <ServiceView hostID={hostID} visible={visible} onError={onError} />

    case 'containers':
      if (!info.hasDocker && !info.hasPodman) {
        return (
          <Unavailable
            title={t('이 서버에는 컨테이너 런타임이 없습니다')}
            detail={t('docker와 podman 둘 다 PATH에서 찾지 못했습니다.')}
            hint={
              info.platform === 'windows'
                ? t('설치되어 있는데도 이렇게 나온다면, 로그인 셸의 PATH에 없을 수 있습니다 — 터미널 탭에서 `where docker`로 확인해보세요.')
                : t('설치되어 있는데도 이렇게 나온다면, 로그인 셸의 PATH에 없을 수 있습니다 — 터미널 탭에서 `command -v docker`로 확인해보세요.')
            }
          />
        )
      }
      return <ContainerView hostID={hostID} visible={visible} onError={onError} />

    case 'network':
      // The one view that had no check at all. Tabs stay clickable by design, so
      // every branch has to answer for itself — without this, opening the tab on
      // Windows ran `ip -j addr` and `ss -tulnp` against cmd.exe every few
      // seconds and filled the Command Log with console-codepage errors.
      if (!info.capabilities?.network) {
        return (
          <Unavailable
            title={t('이 서버의 네트워크 정보를 읽을 수 없습니다')}
            detail={
              info.platform === 'windows'
                ? t('Windows 어댑터에 네트워크 뷰가 아직 없습니다.')
                : t('{os} — iproute2(ip, ss)를 찾지 못했습니다.', { os: info.prettyName || t('이 서버') })
            }
            hint={
              info.platform === 'windows'
                ? t('Get-NetIPAddress와 Get-NetTCPConnection으로 만들 수 있습니다 — 아직 구현하지 않았습니다.')
                : t('배포판에 따라 iproute2 패키지를 설치하면 됩니다. 다른 탭은 그대로 쓸 수 있습니다.')
            }
          />
        )
      }
      return <NetworkView hostID={hostID} visible={visible} onError={onError} />

    case 'sessions':
      if (!info.capabilities?.sessions) {
        return (
          <Unavailable
            title={t('이 서버의 SSH 접속 목록을 읽을 수 없습니다')}
            detail={
              info.platform === 'windows'
                ? t('Windows sshd는 세션을 "sshd: user@pts" 프로세스로 만들지 않아, 지금 파서가 읽을 것이 없습니다.')
                : t('{os} — ps를 실행하지 못했습니다.', { os: info.prettyName || t('이 서버') })
            }
            hint={t('다른 탭은 그대로 쓸 수 있습니다.')}
          />
        )
      }
      return <SessionView hostID={hostID} visible={visible} onError={onError} />

    case 'monitor':
      if (!info.capabilities?.metrics) {
        return (
          <Unavailable
            title={t('이 서버의 상태를 읽을 수 없습니다')}
            detail={t('{os} — /proc을 읽지 못했습니다.', { os: info.prettyName || t('이 서버') })}
            hint={t('다른 탭은 그대로 쓸 수 있습니다.')}
          />
        )
      }
      // The event pane needs a journal; the resource pane does not. So the tab
      // is gated on metrics and the pane hides itself, rather than the whole
      // tab disappearing on a host that simply has no systemd.
      return (
        <MonitorView
          hostID={hostID}
          visible={visible}
          hasEvents={!!info.capabilities?.events}
          facts={{
            prettyName: info.prettyName,
            kernel: info.kernelRelease || info.kernel,
            hostname: info.hostname,
            cpuModel: info.cpuModel,
            timezone: info.timezone,
          }}
          onError={onError}
        />
      )

    case 'terminal':
      return (
        <Suspense fallback={<div className="placeholder">{t('터미널을 불러오는 중…')}</div>}>
          <TerminalView
            hostID={hostID}
            visible={visible}
            onError={onError}
            onReveal={onReveal}
            windows={info.platform === 'windows'}
          />
        </Suspense>
      )
  }
}
