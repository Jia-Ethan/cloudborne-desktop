import { useEffect, useState, type CSSProperties } from 'react';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import type { Agent } from '../useAgent';
import { Composer } from './Composer';
import { Conversation } from './Conversation';
import { Icon, type IconName } from './Icon';
import { InspectorDrawer, type InspectorTab } from './InspectorDrawer';
import { Logo } from './Logo';
import { TotpStepUpDialog } from './TotpStepUpDialog';

const CODING_CASES: { icon: IconName; titleKey: MessageKey; promptKey: MessageKey }[] = [
  { icon: 'layers', titleKey: 'wb.case1Title', promptKey: 'wb.case1' },
  { icon: 'code', titleKey: 'wb.case2Title', promptKey: 'wb.case2' },
  { icon: 'bolt', titleKey: 'wb.case3Title', promptKey: 'wb.case3' },
];

function basenameOf(p: string | null | undefined): string {
  if (!p) return '';
  const clean = p.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function WorkbenchView({
  agent,
  isCnStation,
  onSignIn,
  onToast,
}: {
  agent: Agent;
  isCnStation: boolean;
  onSignIn: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useI18n();
  const session = agent.current;
  const splitSession = agent.splitSession;

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('diff');

  // Preserve null workdir on legacy v1 Codex sessions instead of falling back to global picker.
  const effectiveWorkdir = session ? (session.workdir ?? null) : agent.workdir;
  const primaryRunning = agent.isRunning(agent.currentId);
  const worktreePending = agent.isWorktreePending(agent.currentId);
  const [refreshTick, setRefreshTick] = useState(0);

  // Refresh Git diff automatically whenever a turn finishes or worktree resolves.
  useEffect(() => {
    if (!primaryRunning) setRefreshTick((n) => n + 1);
  }, [primaryRunning, session?.turns.length, effectiveWorkdir]);

  async function pickFolder() {
    if (primaryRunning) return;
    const chosen = await api.workbenchPickFolder().catch(() => null);
    if (!chosen) return;
    agent.setWorkdir(chosen);
    if (session) {
      if (session.turns.length === 0) {
        agent.setSessionWorkdir(session.id, chosen);
      } else if (session.workdir !== chosen) {
        // Start a clean task in the newly selected project folder while keeping the prior session intact.
        void agent.select(null);
      }
    }
  }

  function openInspector(tab: InspectorTab) {
    if (inspectorOpen && inspectorTab === tab) {
      setInspectorOpen(false);
    } else {
      setInspectorTab(tab);
      setInspectorOpen(true);
    }
  }

  const stepUpModal = agent.pendingStepUp && (
    <TotpStepUpDialog onClose={agent.cancelStepUp} onVerified={agent.retryStepUp} />
  );

  return (
    <div className="cb-workbench">
      {/* Top Coding Workbench Toolbar */}
      <header className="cb-wb-toolbar">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            className="cb-wb-folder-btn min-w-0"
            disabled={primaryRunning}
            title={effectiveWorkdir ?? t('wb.noFolder')}
            onClick={() => void pickFolder()}
          >
            <Icon name="folder" className="size-3.5 shrink-0 text-ink-2" />
            <span className="max-w-[180px] truncate font-medium">
              {effectiveWorkdir ? basenameOf(effectiveWorkdir) : t('wb.pickFolder')}
            </span>
          </button>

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
            effectiveWorkdir &&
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

        {/* Right Toolbar Controls: Parallel Split + Diff / Files / Terminal Inspector */}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className={`cb-wb-tool-btn ${agent.splitOpen ? 'is-on' : ''}`}
            title={agent.splitOpen ? t('wb.splitClose') : t('wb.splitToggle')}
            onClick={() => agent.setSplitOpen(!agent.splitOpen)}
          >
            <Icon name="split" className="size-3.5" />
            <span className="cb-wb-toolbar-label">{agent.splitOpen ? t('wb.splitClose') : t('wb.splitToggle')}</span>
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
          {!session || session.turns.length === 0 ? (
            <div className="task-empty">
              <div className="task-empty-column">
                <div className="cb-wb-hero rise" style={{ '--i': 0 } as CSSProperties}>
                  <span className="cb-wb-hero-mark" aria-hidden>
                    <Logo id="cloudborne" className="size-6" />
                  </span>
                  <h1>{t('wb.heroTitle')}</h1>
                  <p className="cb-wb-hero-sub">
                    {isCnStation ? t('wb.heroSubCn') : t('wb.heroSubGlobal')}
                  </p>
                </div>

                <div className="rise mt-5 min-w-0" style={{ '--i': 1 } as CSSProperties}>
                  {agent.modelsError || agent.models?.models.length === 0 ? (
                    <div className="card p-5 text-center">
                      <p className="text-[13px] text-ink-3">{agent.modelsError || t('agent.noModels')}</p>
                      <button
                        type="button"
                        className="btn btn-quiet mt-3 h-8 px-3 text-xs"
                        onClick={agent.reloadModels}
                      >
                        <Icon name="refresh" className="size-3.5" />
                        {t('home.refresh')}
                      </button>
                    </div>
                  ) : (
                    <Composer agent={agent} continuing={false} slot="primary" />
                  )}
                </div>

                <div className="cb-wb-starters">
                  {CODING_CASES.map((item, i) => (
                    <button
                      key={item.promptKey}
                      type="button"
                      className="cb-wb-starter rise"
                      style={{ '--i': i + 2 } as CSSProperties}
                      onClick={() => agent.setDraft((d) => ({ ...d, text: t(item.promptKey) }))}
                    >
                      <div className="cb-wb-starter-head">
                        <span className="cb-wb-starter-icon">
                          <Icon name={item.icon} className="size-3.5" />
                        </span>
                        <b>{t(item.titleKey)}</b>
                        <Icon name="arrowUp" className="cb-wb-starter-arrow ml-auto size-3 rotate-45" />
                      </div>
                      <p>{t(item.promptKey)}</p>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="task-session">
              <Conversation session={session} onSignIn={onSignIn} onAnswer={(req, ans) => agent.answer(req, ans, session.id)} />
              <div className="composer-dock">
                <Composer agent={agent} continuing slot="primary" />
              </div>
            </div>
          )}
        </div>

        {/* PARALLEL SPLIT PANE (Mira / Orca style side-by-side multi-agent) */}
        {agent.splitOpen && (
          <div className="cb-wb-pane cb-wb-split-pane">
            {!splitSession || splitSession.turns.length === 0 ? (
              <div className="task-empty">
                <div className="task-empty-column">
                  <div className="cb-wb-split-intro">
                    <span className="cb-wb-split-badge">
                      <Icon name="split" className="size-3.5" />
                    </span>
                    <p>{t('wb.splitEmpty')}</p>
                  </div>
                  <Composer agent={agent} continuing={false} slot="split" sessionId={null} />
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
              <div className="task-session">
                <div className="flex items-center justify-between border-b border-line px-4 py-1.5 text-xs text-ink-2">
                  <span className="truncate font-medium">{splitSession.title}</span>
                  <button
                    type="button"
                    className="text-ink-3 hover:text-ink"
                    onClick={() => void agent.selectSplit(null)}
                  >
                    + {t('wb.splitNew')}
                  </button>
                </div>
                <Conversation
                  session={splitSession}
                  onSignIn={onSignIn}
                  onAnswer={(req, ans) => agent.answer(req, ans, splitSession.id)}
                />
                <div className="composer-dock">
                  <Composer agent={agent} continuing slot="split" sessionId={splitSession.id} />
                </div>
              </div>
            )}
          </div>
        )}

        {/* COLLAPSIBLE RIGHT INSPECTOR DRAWER (Diff + Files + Terminal) */}
        {inspectorOpen && (
          <InspectorDrawer
            workdir={worktreePending ? null : effectiveWorkdir}
            worktreePending={worktreePending}
            agentBusy={primaryRunning}
            tab={inspectorTab}
            onTabChange={setInspectorTab}
            onClose={() => setInspectorOpen(false)}
            onSendReviewToAgent={(reviewPrompt) => agent.send(reviewPrompt, [], { slot: 'primary' })}
            onMentionFile={(relPath) => {
              agent.setDraft((d) => ({
                ...d,
                text: d.text ? `${d.text} @${relPath} ` : `@${relPath} `,
              }));
              onToast(`@${relPath}`);
            }}
            onToast={onToast}
            refreshTrigger={refreshTick}
          />
        )}
      </div>

      {stepUpModal}
    </div>
  );
}
