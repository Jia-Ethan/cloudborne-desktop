import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { isScratchWorkdir } from '../agent';
import { api, errorText } from '../api';
import { useI18n } from '../i18n';
import { formatMentionToken } from '../mention';
import { buildPriceTable, type ModelPricePerMillion } from '../turnUsage';
import type { Updater } from '../update';
import type { Agent } from '../useAgent';
import type { DreamController } from '../useDreamMode';
import { CloudborneCodeHero } from './CloudborneCodeHero';
import { Composer } from './Composer';
import { Conversation } from './Conversation';
import { FloatingMenu } from './FloatingMenu';
import { Icon } from './Icon';
import { InspectorDrawer, type InspectorTab } from './InspectorDrawer';
import { LiveStepsBar } from './LiveStepsBar';
import { MemoryModal } from './MemoryModal';
import { SessionUsageBar } from './SessionUsageBar';
import { TotpStepUpDialog } from './TotpStepUpDialog';
import { UpdateButton } from './UpdateButton';

function basenameOf(p: string | null | undefined): string {
  if (!p) return '';
  const clean = p.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function WorkbenchView({
  agent,
  userName,
  updater,
  dream,
  onMemoryOpenChange,
  onSignIn,
  onToast,
}: {
  agent: Agent;
  userName?: string | null;
  updater?: Updater;
  dream?: DreamController;
  isCnStation?: boolean;
  onMemoryOpenChange?: (open: boolean) => void;
  onSignIn: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const session = agent.current;
  const splitSession = agent.splitSession;

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('diff');
  const [focusDiffFile, setFocusDiffFile] = useState<{ seq: number; path: string } | null>(null);
  const [focusOpenFile, setFocusOpenFile] = useState<{ seq: number; path: string } | null>(null);
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);

  useEffect(() => {
    onMemoryOpenChange?.(memoryOpen);
    return () => onMemoryOpenChange?.(false);
  }, [memoryOpen, onMemoryOpenChange]);
  const [compactingId, setCompactingId] = useState<string | null>(null);
  const [gitChangedCount, setGitChangedCount] = useState(0);
  const [priceTable, setPriceTable] = useState<Map<string, ModelPricePerMillion> | null>(null);
  const toolbarRef = useRef<HTMLElement>(null);
  const folderBtnRef = useRef<HTMLButtonElement>(null);

  // Silently fetch Relay model pricing once per mount for accurate cost estimates in SessionUsageBar.
  useEffect(() => {
    let cancelled = false;
    api
      .modelPlaza()
      .then((res) => {
        if (!cancelled) setPriceTable(buildPriceTable(res));
      })
      .catch(() => {
        // Fallback reference prices apply automatically when plaza is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Preserve null workdir on legacy v1 Codex sessions instead of falling back to global picker.
  // For new tasks, toolbar, Inspector, @mentions, and send all share the same effective draft workdir (H01).
  const globalRealWorkdir = agent.workdir ?? null;
  const primaryNewWorkdir =
    !session && agent.draft.workdir !== undefined ? agent.draft.workdir : globalRealWorkdir;
  const splitNewDraft = agent.getDraftFor(null);
  const effectiveWorkdir = session ? (session.workdir ?? null) : primaryNewWorkdir;
  const sessionIsScratch = session ? isScratchWorkdir(session) : false;
  const isLegacyHome = Boolean(session && !session.workdir && !sessionIsScratch);
  const realWorkdir = session
    ? (effectiveWorkdir && !sessionIsScratch ? effectiveWorkdir : null)
    : primaryNewWorkdir;
  const splitWorkdir = splitSession
    ? (splitSession.workdir && !isScratchWorkdir(splitSession) ? splitSession.workdir : null)
    : splitNewDraft.workdir !== undefined
      ? splitNewDraft.workdir
      : globalRealWorkdir;
  const primaryRunning = agent.isRunning(agent.currentId);
  const primaryBinding = agent.isBindingWorkdir(agent.currentId);
  const primaryBusy = primaryRunning || primaryBinding;
  const splitRunning = agent.isRunning(agent.splitId);
  const splitBinding = agent.isBindingWorkdir(agent.splitId);
  const splitBusy = splitRunning || splitBinding;
  const primaryAwaiting = agent.isAwaitingInput(agent.currentId);
  const splitAwaiting = agent.isAwaitingInput(agent.splitId);
  const worktreePending = agent.isWorktreePending(agent.currentId);
  const [refreshTick, setRefreshTick] = useState(0);
  const mountedRef = useRef(false);

  const recentFolders = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const dir of [
      ...agent.recentWorkdirs,
      ...agent.summaries.map((s) => (isScratchWorkdir(s) ? '' : s.base_workdir || (s.worktree_branch ? '' : s.workdir || ''))),
    ]) {
      if (dir && !seen.has(dir)) {
        seen.add(dir);
        list.push(dir);
      }
      if (list.length >= 6) break;
    }
    return list;
  }, [agent.recentWorkdirs, agent.summaries]);

  // Refresh Git diff count automatically whenever a turn finishes (skip initial mount duplicate).
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    if (!primaryRunning) setRefreshTick((n) => n + 1);
  }, [primaryRunning, session?.turns.length]);

  useEffect(() => {
    setFocusDiffFile(null);
    setFocusOpenFile(null);
  }, [effectiveWorkdir]);

  useEffect(() => {
    if (!effectiveWorkdir || worktreePending) {
      setGitChangedCount(0);
      return;
    }
    // When InspectorDrawer is open on Diff, it already fetches Git status and syncs count via onGitCountChange.
    if (inspectorOpen && inspectorTab === 'diff') return;
    let cancelled = false;
    api
      .workbenchGitStatus(effectiveWorkdir)
      .then((info) => {
        if (!cancelled) setGitChangedCount(info.is_git ? info.files.length : 0);
      })
      .catch(() => {
        if (!cancelled) setGitChangedCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveWorkdir, worktreePending, refreshTick, inspectorOpen, inspectorTab]);

  function inspectChangedFile(path: string) {
    setFocusDiffFile((prev) => ({ seq: (prev?.seq ?? 0) + 1, path }));
    setInspectorTab('diff');
    setInspectorOpen(true);
  }

  function openReferencedFile(path: string) {
    if (!effectiveWorkdir || worktreePending) return;
    setFocusOpenFile((prev) => ({ seq: (prev?.seq ?? 0) + 1, path }));
    setInspectorTab('files');
    setInspectorOpen(true);
  }

  const applyChosenFolder = useCallback(
    async (chosen: string, opts?: { trustNonScratch?: boolean }) => {
      setFolderMenuOpen(false);
      if (!session) {
        agent.setWorkdir(chosen, opts);
        agent.clearPinnedPrimaryNewDraft(chosen);
        return;
      }
      if (agent.isRunning(session.id) || agent.isBindingWorkdir(session.id)) return;
      if (session.turns.length === 0) {
        agent.setWorkdir(chosen, opts);
        agent.setSessionWorkdir(session.id, chosen);
        return;
      }
      if (isScratchWorkdir(session)) {
        try {
          const bound = await agent.bindSessionWorkdir(session.id, chosen);
          if (bound?.workdir) {
            onToast(t('wb.boundToast', { name: basenameOf(bound.workdir) }));
          }
        } catch (e) {
          onToast(errorText(e, t('common.genericError')));
        }
        return;
      }
      agent.setWorkdir(chosen, opts);
      if (session.workdir !== chosen) {
        agent.clearPinnedPrimaryNewDraft(chosen);
        void agent.select(null);
      }
    },
    [agent, session, onToast, t],
  );

  async function pickFolder() {
    if (primaryBusy) return;
    setFolderMenuOpen(false);
    const chosen = await api.workbenchPickFolder().catch(() => null);
    if (!chosen) return;
    await applyChosenFolder(chosen);
  }

  function openInspector(tab: InspectorTab) {
    if (inspectorOpen && inspectorTab === tab) {
      setInspectorOpen(false);
    } else {
      setInspectorTab(tab);
      setInspectorOpen(true);
    }
  }

  const handleRetryTurn = useCallback(
    async (sessionId: string, slot: 'primary' | 'split', turnIndex: number, prompt?: string) => {
      try {
        await agent.retryTurn(sessionId, turnIndex, { prompt, slot });
      } catch (e) {
        onToast(errorText(e, t('common.genericError')));
      }
    },
    [agent, onToast, t],
  );

  const handleForkTurn = useCallback(
    async (
      source: NonNullable<typeof session>,
      slot: 'primary' | 'split',
      turnIndex: number,
    ) => {
      try {
        const baseTitle = (source.title || t('agent.untitled')).trim();
        const title = `${baseTitle} (${t('turn.forkSuffix')})`;
        const forked = await agent.forkSession(source.id, turnIndex, { title, slot });
        if (forked) {
          onToast(t('turn.forkedToast', { title: forked.title }));
        }
      } catch (e) {
        onToast(errorText(e, t('common.genericError')));
      }
    },
    [agent, onToast, t],
  );

  const handleMergeWorktree = useCallback(
    async (deleteAfter: boolean) => {
      if (!session?.id) return;
      try {
        const res = await agent.mergeWorktree(session.id, deleteAfter);
        if (res) {
          onToast(
            t('git.worktreeMergedToast', {
              branch: res.merged_branch,
              target: res.target_branch || 'HEAD',
            }),
          );
          setRefreshTick((n) => n + 1);
        }
      } catch (e) {
        onToast(errorText(e, t('common.genericError')));
      }
    },
    [agent, session?.id, onToast, t],
  );

  const handleRemoveWorktree = useCallback(async () => {
    if (!session?.id) return;
    try {
      const summary = await agent.removeWorktree(session.id);
      if (summary) {
        onToast(t('git.worktreeRemovedToast'));
        setRefreshTick((n) => n + 1);
      }
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    }
  }, [agent, session?.id, onToast, t]);

  const handleCompactSession = useCallback(
    async (targetId: string | null | undefined) => {
      if (!targetId || compactingId) return;
      setCompactingId(targetId);
      try {
        const res = await agent.compactSession(targetId);
        if (res && res.compacted_turns > 0) {
          onToast(t('compact.doneToast', { n: res.compacted_turns }));
        } else {
          onToast(t('compact.nothingToCompact'));
        }
      } catch (e) {
        onToast(errorText(e, t('common.genericError')));
      } finally {
        setCompactingId((cur) => (cur === targetId ? null : cur));
      }
    },
    [agent, compactingId, onToast, t],
  );

  const stepUpModal = agent.pendingStepUp && (
    <TotpStepUpDialog onClose={agent.cancelStepUp} onVerified={agent.retryStepUp} />
  );

  return (
    <div className="cb-workbench">
      {/* Top Coding Workbench Toolbar */}
      <header ref={toolbarRef} className="cb-wb-toolbar">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="relative min-w-0">
            <button
              ref={folderBtnRef}
              type="button"
              className={`cb-wb-folder-btn min-w-0 ${sessionIsScratch ? 'is-scratch' : ''}`}
              disabled={primaryBusy}
              title={
                sessionIsScratch
                  ? t('wb.scratchPickHint')
                  : isLegacyHome
                    ? t('wb.legacyHomeFolder')
                    : (realWorkdir ?? t('wb.noFolder'))
              }
              onClick={() => {
                if (recentFolders.length > 0) setFolderMenuOpen((o) => !o);
                else void pickFolder();
              }}
            >
              <Icon name="folder" className="size-3.5 shrink-0 text-ink-2" />
              <span className="max-w-[180px] truncate font-medium">
                {sessionIsScratch
                  ? t('wb.scratchWorkspace')
                  : isLegacyHome
                    ? t('wb.legacyHomeFolder')
                    : realWorkdir
                      ? basenameOf(realWorkdir)
                      : t('wb.pickFolder')}
              </span>
              {recentFolders.length > 0 && <Icon name="chevronDown" className="size-3 shrink-0 text-ink-3" />}
            </button>

            <FloatingMenu
              open={folderMenuOpen}
              anchorRef={folderBtnRef}
              boundaryTopRef={toolbarRef}
              boundaryTopGap={6}
              onClose={() => setFolderMenuOpen(false)}
              preferredPlacement="bottom-start"
              topSafe={8}
              maxHeight={320}
              defaultWidth={256}
              className="w-64"
              ariaLabel={t('wb.recentProjects')}
            >
              <div className="menu-label">{t('wb.recentProjects')}</div>
              {recentFolders.map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className="menu-item"
                  title={dir}
                  onClick={() => void applyChosenFolder(dir, { trustNonScratch: true })}
                >
                  <Icon name="folder" className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{basenameOf(dir)}</span>
                  {dir === realWorkdir && <Icon name="check" className="size-3.5 shrink-0" />}
                </button>
              ))}
              <div className="menu-sep" />
              <button type="button" className="menu-item" onClick={() => void pickFolder()}>
                <Icon name="plus" className="size-3.5 shrink-0" />
                <span>{t('wb.chooseOtherFolder')}</span>
              </button>
            </FloatingMenu>
          </div>

          {/* Worktree Isolation Toggle (new session) or Active/Preparing Worktree Badge */}
          {worktreePending ? (
            <span className="cb-wb-chip is-active min-w-0">
              <Icon name="gitBranch" className="size-3 shrink-0 animate-pulse" />
              <span className="truncate">{t('wb.worktreePreparing')}</span>
            </span>
          ) : session?.worktree_branch ? (
            <span className="cb-wb-chip is-active min-w-0" title={session.workdir ?? undefined}>
              <Icon name="gitBranch" className="size-3 shrink-0" />
              <span className="max-w-[140px] truncate">{t('wb.worktreeActive', { branch: session.worktree_branch })}</span>
            </span>
          ) : (
            realWorkdir &&
            (!session || session.turns.length === 0) && (
              <button
                type="button"
                className={`cb-wb-chip shrink-0 ${agent.useWorktree ? 'is-active' : ''}`}
                title={t('wb.worktreeHint')}
                onClick={() => agent.setUseWorktree(!agent.useWorktree)}
              >
                <Icon name="gitBranch" className="size-3 shrink-0" />
                <span className="cb-wb-toolbar-label">{t('wb.worktreeToggle')}</span>
              </button>
            )
          )}
        </div>

        {/* Right Toolbar Controls: Deferred Update Prompt + Parallel Split + Diff / Files / Terminal Inspector */}
        <div className="flex shrink-0 items-center gap-1.5">
          {updater && (updater.state.kind === 'ready' || updater.state.kind === 'installing') && (
            <UpdateButton updater={updater} />
          )}
          <button
            type="button"
            className={`cb-wb-tool-btn ${memoryOpen ? 'is-on' : ''} ${dream?.dreamRunning ? 'is-dreaming' : ''}`}
            title={dream?.dreamRunning ? t('memory.dreamRunningTooltip') : t('memory.title')}
            onClick={() => setMemoryOpen(true)}
          >
            <Icon name="brain" className="size-3.5" />
            <span className="cb-wb-toolbar-label">{t('memory.btn')}</span>
            {dream?.dreamRunning && <span className="cb-wb-dream-dot" aria-hidden />}
          </button>

          <button
            type="button"
            className={`cb-wb-tool-btn ${agent.splitOpen ? 'is-on' : ''}`}
            title={agent.splitOpen ? t('wb.splitClose') : t('wb.splitToggle')}
            onClick={() => agent.setSplitOpen(!agent.splitOpen)}
          >
            <Icon name="split" className="size-3.5" />
            <span className="cb-wb-toolbar-label">{agent.splitOpen ? t('wb.splitClose') : t('wb.splitToggle')}</span>
            {splitAwaiting && !agent.splitOpen && (
              <span className="cb-awaiting-pill">{t('status.awaitingBadge')}</span>
            )}
          </button>

          <span className="mx-0.5 h-3.5 w-px bg-line" aria-hidden />

          <div className="cb-wb-inspector-group">
            <button
              type="button"
              className={`cb-wb-tool-btn ${inspectorOpen && inspectorTab === 'diff' ? 'is-on' : ''}`}
              title={t('wb.inspectorDiff')}
              onClick={() => openInspector('diff')}
            >
              <Icon name="gitBranch" className="size-3.5" />
              <span className="cb-wb-toolbar-label">{t('wb.inspectorDiff')}</span>
              {gitChangedCount > 0 && <span className="cb-wb-tool-badge">{gitChangedCount}</span>}
            </button>
            <button
              type="button"
              className={`cb-wb-tool-btn ${inspectorOpen && inspectorTab === 'files' ? 'is-on' : ''}`}
              title={t('wb.inspectorFiles')}
              onClick={() => openInspector('files')}
            >
              <Icon name="file" className="size-3.5" />
              <span className="cb-wb-toolbar-label">{t('wb.inspectorFiles')}</span>
            </button>
            <button
              type="button"
              className={`cb-wb-tool-btn ${inspectorOpen && inspectorTab === 'terminal' ? 'is-on' : ''}`}
              title={t('wb.inspectorTerminal')}
              onClick={() => openInspector('terminal')}
            >
              <Icon name="terminal" className="size-3.5" />
              <span className="cb-wb-toolbar-label">{t('wb.inspectorTerminal')}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Split Grid: Primary Session + Optional Parallel Split Session + Optional Inspector Drawer */}
      <div
        className={`cb-wb-body ${agent.splitOpen ? 'has-split' : ''} ${inspectorOpen ? 'has-inspector' : ''}`}
      >
        {/* PRIMARY PANE */}
        <div className="cb-wb-pane">
          <div className="task-session">
            {!session || session.turns.length === 0 ? (
              <div className="task-empty">
                <div className="task-empty-column">
                  <CloudborneCodeHero
                    userName={userName}
                    projectName={realWorkdir ? basenameOf(realWorkdir) : null}
                    style={{ '--i': 0 } as CSSProperties}
                  />
                </div>
              </div>
            ) : (
              <>
                {primaryAwaiting && agent.splitOpen && (
                  <div className="flex items-center justify-between border-b border-line px-4 py-1.5 text-xs text-ink-2">
                    <span className="truncate font-medium">{session.title}</span>
                    <span className="cb-awaiting-pill">{t('status.awaitingBadge')}</span>
                  </div>
                )}
                <Conversation
                  session={session}
                  sessionBusy={primaryBusy}
                  onSignIn={onSignIn}
                  onAnswer={(req, ans) => agent.answer(req, ans, session.id)}
                  onInspectFile={inspectChangedFile}
                  onOpenFile={openReferencedFile}
                  onStop={() => agent.stop(session.id)}
                  onRetryTurn={(idx, prompt) => void handleRetryTurn(session.id, 'primary', idx, prompt)}
                  onForkTurn={(idx) => void handleForkTurn(session, 'primary', idx)}
                  isPrimary
                />
              </>
            )}

            <div className="composer-dock">
              {session && session.turns.length > 0 ? (
                <>
                  <LiveStepsBar session={session} running={primaryRunning} />
                  <SessionUsageBar
                    session={session}
                    activeModel={agent.model}
                    priceTable={priceTable}
                    compacting={compactingId === session.id}
                    canCompact={!primaryBusy}
                    onCompact={() => void handleCompactSession(session.id)}
                  />
                </>
              ) : (
                agent.modelsError && (
                  <div className="mb-2 flex items-center justify-center gap-2 text-[12px] text-ink-3">
                    <span className="truncate">{agent.modelsError}</span>
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1 font-medium text-ink-2 hover:text-ink"
                      onClick={() => agent.reloadModels({ slot: 'primary', force: true })}
                    >
                      <Icon name="refresh" className="size-3" />
                      {t('home.refresh')}
                    </button>
                  </div>
                )
              )}
              <Composer
                agent={agent}
                continuing={Boolean(session && session.turns.length > 0)}
                slot="primary"
                workdir={realWorkdir}
                onOpenMemory={() => setMemoryOpen(true)}
                onCompact={
                  session && session.turns.length > 0
                    ? () => void handleCompactSession(session.id)
                    : undefined
                }
                onNewTask={() => void agent.select(null)}
                onToast={onToast}
              />
            </div>
          </div>
        </div>

        {/* PARALLEL SPLIT PANE (Mira / Orca style side-by-side multi-agent) */}
        {agent.splitOpen && (
          <div className="cb-wb-pane cb-wb-split-pane">
            <div className="task-session">
              {!splitSession || splitSession.turns.length === 0 ? (
                <div className="task-empty">
                  <div className="task-empty-column">
                    <div className="cb-wb-split-intro">
                      <span className="cb-wb-split-badge">
                        <Icon name="split" className="size-3.5" />
                      </span>
                      <p>{t('wb.splitEmpty')}</p>
                    </div>
                    {agent.summaries.filter((s) => !s.archived && s.id !== agent.currentId).length > 0 && (
                      <div className="mt-3.5 flex flex-wrap justify-center gap-1.5">
                        {agent.summaries
                          .filter((s) => !s.archived && s.id !== agent.currentId)
                          .slice(0, 4)
                          .map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              className="cb-wb-chip max-w-full"
                              onClick={() => void agent.selectSplit(s.id)}
                            >
                              <span className="max-w-[160px] truncate">{s.title || t('agent.untitled')}</span>
                            </button>
                          ))}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-1.5 text-xs text-ink-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium">{splitSession.title}</span>
                      {splitAwaiting && <span className="cb-awaiting-pill">{t('status.awaitingBadge')}</span>}
                    </div>
                    <button
                      type="button"
                      className="shrink-0 text-ink-3 hover:text-ink"
                      onClick={() => void agent.selectSplit(null)}
                    >
                      + {t('wb.splitNew')}
                    </button>
                  </div>
                  <Conversation
                    session={splitSession}
                    sessionBusy={splitBusy}
                    onSignIn={onSignIn}
                    onAnswer={(req, ans) => agent.answer(req, ans, splitSession.id)}
                    onInspectFile={
                      splitSession.workdir && splitSession.workdir === effectiveWorkdir ? inspectChangedFile : undefined
                    }
                    onOpenFile={
                      splitSession.workdir && splitSession.workdir === effectiveWorkdir ? openReferencedFile : undefined
                    }
                    onStop={() => agent.stop(splitSession.id)}
                    onRetryTurn={(idx, prompt) => void handleRetryTurn(splitSession.id, 'split', idx, prompt)}
                    onForkTurn={(idx) => void handleForkTurn(splitSession, 'split', idx)}
                    isPrimary={false}
                  />
                </>
              )}

              <div className="composer-dock">
                {splitSession && splitSession.turns.length > 0 && (
                  <>
                    <LiveStepsBar session={splitSession} running={splitRunning} />
                    <SessionUsageBar
                      session={splitSession}
                      activeModel={agent.splitModel}
                      priceTable={priceTable}
                      compacting={compactingId === splitSession.id}
                      canCompact={!splitBusy}
                      onCompact={() => void handleCompactSession(splitSession.id)}
                    />
                  </>
                )}
                <Composer
                  agent={agent}
                  continuing={Boolean(splitSession && splitSession.turns.length > 0)}
                  slot="split"
                  sessionId={splitSession && splitSession.turns.length > 0 ? splitSession.id : null}
                  workdir={splitWorkdir}
                  onOpenMemory={() => setMemoryOpen(true)}
                  onCompact={
                    splitSession && splitSession.turns.length > 0
                      ? () => void handleCompactSession(splitSession.id)
                      : undefined
                  }
                  onNewTask={() => void agent.selectSplit(null)}
                  onToast={onToast}
                />
              </div>
            </div>
          </div>
        )}

        {/* COLLAPSIBLE RIGHT INSPECTOR DRAWER (Diff + Files + Terminal) */}
        {inspectorOpen && (
          <InspectorDrawer
            workdir={worktreePending ? null : effectiveWorkdir}
            worktreeBranch={session?.worktree_branch ?? null}
            worktreePending={worktreePending}
            agentBusy={primaryBusy}
            tab={inspectorTab}
            focusDiffFile={focusDiffFile}
            focusOpenFile={focusOpenFile}
            onTabChange={setInspectorTab}
            onClose={() => setInspectorOpen(false)}
            onSendReviewToAgent={(reviewPrompt) =>
              agent.send(reviewPrompt, [], {
                slot: 'primary',
                ...(!session ? { workdir: effectiveWorkdir } : {}),
              })
            }
            onMentionFile={(relPath) => {
              const token = formatMentionToken(relPath);
              agent.setDraft((d) => ({
                ...d,
                text: d.text ? `${d.text} ${token} ` : `${token} `,
                ...(!session ? { workdir: effectiveWorkdir } : {}),
              }));
              onToast(token);
            }}
            onGitCountChange={(forDir, count) => {
              if (forDir === effectiveWorkdir) setGitChangedCount(count);
            }}
            onMergeWorktree={session?.worktree_branch ? handleMergeWorktree : undefined}
            onRemoveWorktree={session?.worktree_branch ? handleRemoveWorktree : undefined}
            onToast={onToast}
            refreshTrigger={refreshTick}
          />
        )}
      </div>

      {stepUpModal}

      <MemoryModal
        open={memoryOpen}
        workdir={realWorkdir}
        model={agent.model}
        dream={dream}
        onClose={() => setMemoryOpen(false)}
        onToast={onToast}
      />
    </div>
  );
}
