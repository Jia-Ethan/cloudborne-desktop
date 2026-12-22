import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  errorText,
  type GitFileDiff,
  type GitStatusInfo,
  type WorkbenchExecResult,
  type WorkbenchFileEntry,
} from '../api';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

export type InspectorTab = 'diff' | 'files' | 'terminal';

interface DiffLineComment {
  id: string;
  file: string;
  lineNo: number;
  code: string;
  comment: string;
}

interface TermHistoryEntry {
  id: string;
  command: string;
  result: WorkbenchExecResult | null;
  error?: string;
}

export function InspectorDrawer({
  workdir,
  tab,
  onTabChange,
  onClose,
  onSendReviewToAgent,
  onMentionFile,
  onToast,
  refreshTrigger,
}: {
  workdir: string | null;
  tab: InspectorTab;
  onTabChange: (t: InspectorTab) => void;
  onClose: () => void;
  onSendReviewToAgent: (formattedPrompt: string) => void;
  onMentionFile: (relPath: string) => void;
  onToast: (msg: string) => void;
  refreshTrigger?: number;
}) {
  const { t } = useI18n();

  // ---- Git Diff State ----
  const [gitInfo, setGitInfo] = useState<GitStatusInfo | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [activeDiffFile, setActiveDiffFile] = useState<string | null>(null);
  const [commentingLine, setCommentingLine] = useState<{ file: string; idx: number; code: string } | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [reviewComments, setReviewComments] = useState<DiffLineComment[]>([]);

  // ---- File Explorer & Spot-Edit State ----
  const [currentDir, setCurrentDir] = useState<string>('');
  const [entries, setEntries] = useState<WorkbenchFileEntry[]>([]);
  const [openFilePath, setOpenFilePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState('');
  const [fileDirty, setFileDirty] = useState(false);
  const [fileTruncated, setFileTruncated] = useState(false);
  const [filesBusy, setFilesBusy] = useState(false);

  // ---- Integrated Terminal State ----
  const [termCmd, setTermCmd] = useState('');
  const [termBusy, setTermBusy] = useState(false);
  const [termHistory, setTermHistory] = useState<TermHistoryEntry[]>([]);

  const loadGit = useCallback(async () => {
    if (!workdir) {
      setGitInfo(null);
      return;
    }
    setGitBusy(true);
    try {
      const info = await api.workbenchGitStatus(workdir);
      setGitInfo(info);
      setActiveDiffFile((cur) => {
        if (cur && info.files.some((f) => f.path === cur)) return cur;
        return info.files[0]?.path ?? null;
      });
    } catch {
      setGitInfo(null);
    } finally {
      setGitBusy(false);
    }
  }, [workdir]);

  const loadDir = useCallback(
    async (rel: string) => {
      if (!workdir) {
        setEntries([]);
        return;
      }
      setFilesBusy(true);
      try {
        const list = await api.workbenchListFiles(workdir, rel || null);
        setEntries(list);
        setCurrentDir(rel);
      } catch (e) {
        onToast(errorText(e, t('common.genericError')));
      } finally {
        setFilesBusy(false);
      }
    },
    [workdir, onToast, t],
  );

  useEffect(() => {
    setReviewComments([]);
    setCommentingLine(null);
    setOpenFilePath(null);
    setFileDirty(false);
    setCurrentDir('');
    setTermHistory([]);
    if (workdir) {
      void loadGit();
      void loadDir('');
    }
  }, [workdir, loadGit, loadDir]);

  useEffect(() => {
    if (workdir && tab === 'diff') void loadGit();
  }, [refreshTrigger, tab, workdir, loadGit]);

  const selectedDiff: GitFileDiff | null = useMemo(
    () => gitInfo?.files.find((f) => f.path === activeDiffFile) ?? gitInfo?.files[0] ?? null,
    [gitInfo, activeDiffFile],
  );

  function addInlineComment() {
    if (!commentingLine || !commentDraft.trim()) return;
    setReviewComments((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        file: commentingLine.file,
        lineNo: commentingLine.idx + 1,
        code: commentingLine.code,
        comment: commentDraft.trim(),
      },
    ]);
    setCommentDraft('');
    setCommentingLine(null);
  }

  function submitReviewToAgent() {
    if (reviewComments.length === 0) return;
    const lines = [t('wb.diffReviewPromptHead'), ''];
    for (const c of reviewComments) {
      lines.push(`- **\`${c.file}\` (diff line ${c.lineNo})**:`);
      lines.push(`  \`${c.code.trim() || '(blank)'}\``);
      lines.push(`  > ${c.comment}`);
    }
    onSendReviewToAgent(lines.join('\n'));
    setReviewComments([]);
  }

  async function handleOpenFile(entry: WorkbenchFileEntry) {
    if (!workdir) return;
    if (entry.is_dir) {
      await loadDir(entry.rel_path);
      return;
    }
    setFilesBusy(true);
    try {
      const res = await api.workbenchReadFile(workdir, entry.rel_path);
      setOpenFilePath(res.rel_path);
      setFileContent(res.content);
      setFileTruncated(res.truncated);
      setFileDirty(false);
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setFilesBusy(false);
    }
  }

  async function handleSaveFile() {
    if (!workdir || !openFilePath || fileTruncated) return;
    setFilesBusy(true);
    try {
      await api.workbenchWriteFile(workdir, openFilePath, fileContent);
      setFileDirty(false);
      onToast(t('wb.fileSaved', { path: openFilePath }));
      void loadGit();
    } catch (e) {
      onToast(errorText(e, t('common.genericError')));
    } finally {
      setFilesBusy(false);
    }
  }

  async function handleRunCommand() {
    const cmd = termCmd.trim();
    if (!workdir || !cmd || termBusy) return;
    const id = crypto.randomUUID();
    setTermCmd('');
    setTermBusy(true);
    setTermHistory((h) => [...h, { id, command: cmd, result: null }]);
    try {
      const res = await api.workbenchExec(workdir, cmd);
      setTermHistory((h) => h.map((item) => (item.id === id ? { ...item, result: res } : item)));
      void loadGit();
    } catch (e) {
      const msg = errorText(e, t('common.genericError'));
      setTermHistory((h) => h.map((item) => (item.id === id ? { ...item, error: msg } : item)));
    } finally {
      setTermBusy(false);
    }
  }

  const parentDir = useMemo(() => {
    if (!currentDir) return null;
    const parts = currentDir.split('/').filter(Boolean);
    parts.pop();
    return parts.join('/');
  }, [currentDir]);

  return (
    <aside className="cb-inspector">
      <div className="cb-inspector-head">
        <div className="seg seg-sm">
          <button type="button" className={tab === 'diff' ? 'on' : ''} onClick={() => onTabChange('diff')}>
            <Icon name="gitBranch" className="mr-1 size-3.5" />
            {t('wb.inspectorDiff')}
            {!!gitInfo?.files.length && <span className="cb-inspector-count">{gitInfo.files.length}</span>}
          </button>
          <button type="button" className={tab === 'files' ? 'on' : ''} onClick={() => onTabChange('files')}>
            <Icon name="file" className="mr-1 size-3.5" />
            {t('wb.inspectorFiles')}
          </button>
          <button type="button" className={tab === 'terminal' ? 'on' : ''} onClick={() => onTabChange('terminal')}>
            <Icon name="terminal" className="mr-1 size-3.5" />
            {t('wb.inspectorTerminal')}
          </button>
        </div>

        <div className="flex items-center gap-1">
          {tab === 'diff' && workdir && (
            <button
              type="button"
              className="icon-button size-7"
              title={t('home.refresh')}
              disabled={gitBusy}
              onClick={() => void loadGit()}
            >
              <Icon name="refresh" className={`size-3.5 ${gitBusy ? 'animate-spin' : ''}`} />
            </button>
          )}
          <button type="button" className="icon-button size-7" title={t('common.close')} onClick={onClose}>
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      </div>

      {/* TAB 1: GIT DIFF VIEWER + ORCA-STYLE LINE COMMENTS */}
      {tab === 'diff' && (
        <div className="cb-inspector-body">
          {!workdir || (gitInfo && !gitInfo.is_git) ? (
            <p className="cb-inspector-empty">{t('wb.diffNotGit')}</p>
          ) : !gitInfo || gitInfo.files.length === 0 ? (
            <p className="cb-inspector-empty">{t('wb.diffClean')}</p>
          ) : (
            <>
              <div className="cb-diff-files">
                {gitInfo.files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    className={`cb-diff-file-tab ${selectedDiff?.path === f.path ? 'on' : ''}`}
                    onClick={() => setActiveDiffFile(f.path)}
                  >
                    <span className={`cb-diff-status status-${f.status.toLowerCase()}`}>{f.status}</span>
                    <span className="truncate">{f.path}</span>
                    <span className="ml-auto shrink-0 font-mono text-[11px]">
                      {f.additions > 0 && <em className="not-italic text-ok">+{f.additions}</em>}
                      {f.deletions > 0 && <em className="ml-1 not-italic text-[#dc2626]">-{f.deletions}</em>}
                    </span>
                  </button>
                ))}
              </div>

              {reviewComments.length > 0 && (
                <div className="cb-diff-review-bar">
                  <div className="flex flex-wrap gap-1">
                    {reviewComments.map((c) => (
                      <span key={c.id} className="cb-review-chip">
                        {c.file.split('/').pop()}:{c.lineNo}
                        <button
                          type="button"
                          onClick={() => setReviewComments((l) => l.filter((x) => x.id !== c.id))}
                        >
                          <Icon name="close" className="size-2.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary h-7 w-full text-xs"
                    onClick={submitReviewToAgent}
                  >
                    <Icon name="comment" className="size-3.5" />
                    {t('wb.diffSendReview', { n: reviewComments.length })}
                  </button>
                </div>
              )}

              {selectedDiff && (
                <div className="cb-diff-scroll">
                  <div className="px-3 py-1.5 text-[11px] text-ink-3">{t('wb.diffCommentLine')}</div>
                  <div className="cb-diff-code">
                    {selectedDiff.diff.split('\n').map((line, idx) => {
                      const isAdd = line.startsWith('+') && !line.startsWith('+++');
                      const isDel = line.startsWith('-') && !line.startsWith('---');
                      const isHunk = line.startsWith('@@');
                      const isCommenting =
                        commentingLine?.file === selectedDiff.path && commentingLine.idx === idx;
                      const existingNotes = reviewComments.filter(
                        (c) => c.file === selectedDiff.path && c.lineNo === idx + 1,
                      );
                      return (
                        <div key={idx}>
                          <div
                            className={`cb-diff-line ${isAdd ? 'is-add' : isDel ? 'is-del' : isHunk ? 'is-hunk' : ''}`}
                            onClick={() => {
                              setCommentingLine({ file: selectedDiff.path, idx, code: line });
                              setCommentDraft('');
                            }}
                          >
                            <span className="cb-diff-ln">{idx + 1}</span>
                            <pre className="cb-diff-text">{line || ' '}</pre>
                          </div>
                          {existingNotes.map((n) => (
                            <div key={n.id} className="cb-diff-note">
                              <Icon name="comment" className="mt-0.5 size-3 shrink-0 text-amber-500" />
                              <span className="flex-1">{n.comment}</span>
                            </div>
                          ))}
                          {isCommenting && (
                            <div className="cb-diff-comment-box">
                              <input
                                type="text"
                                className="field h-8 flex-1 text-xs"
                                autoFocus
                                value={commentDraft}
                                placeholder={t('wb.diffCommentPlaceholder', { line: idx + 1 })}
                                onChange={(e) => setCommentDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    addInlineComment();
                                  } else if (e.key === 'Escape') {
                                    setCommentingLine(null);
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="btn btn-primary h-8 px-2.5 text-xs"
                                disabled={!commentDraft.trim()}
                                onClick={addInlineComment}
                              >
                                {t('wb.diffAddComment')}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 2: PROJECT FILE TREE & SPOT EDITOR */}
      {tab === 'files' && (
        <div className="cb-inspector-body">
          {!workdir ? (
            <p className="cb-inspector-empty">{t('wb.filesEmpty')}</p>
          ) : openFilePath ? (
            <div className="flex h-full flex-col">
              <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
                <button
                  type="button"
                  className="inline-flex min-w-0 items-center gap-1 text-xs text-ink-2 hover:text-ink"
                  onClick={() => setOpenFilePath(null)}
                >
                  <Icon name="chevronLeft" className="size-3.5 shrink-0" />
                  <span className="truncate font-mono">{openFilePath}</span>
                </button>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    className="btn btn-quiet h-7 px-2 text-xs"
                    onClick={() => onMentionFile(openFilePath)}
                  >
                    @ {t('wb.fileMention')}
                  </button>
                  {!fileTruncated && (
                    <button
                      type="button"
                      className="btn btn-primary h-7 px-2.5 text-xs"
                      disabled={!fileDirty || filesBusy}
                      onClick={() => void handleSaveFile()}
                    >
                      {t('wb.fileSave')}
                    </button>
                  )}
                </div>
              </div>
              <textarea
                className="cb-spot-editor"
                value={fileContent}
                readOnly={fileTruncated}
                spellCheck={false}
                onChange={(e) => {
                  setFileContent(e.target.value);
                  setFileDirty(true);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    void handleSaveFile();
                  }
                }}
              />
            </div>
          ) : (
            <div className="cb-file-tree">
              {currentDir && (
                <button
                  type="button"
                  className="cb-file-row text-ink-2"
                  onClick={() => void loadDir(parentDir ?? '')}
                >
                  <Icon name="chevronLeft" className="size-3.5" />
                  <span>.. ({currentDir})</span>
                </button>
              )}
              {entries.map((entry) => (
                <div key={entry.rel_path} className="cb-file-row-wrap">
                  <button
                    type="button"
                    className="cb-file-row"
                    onClick={() => void handleOpenFile(entry)}
                  >
                    <Icon name={entry.is_dir ? 'folder' : 'file'} className="size-3.5 text-ink-2" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                  {!entry.is_dir && (
                    <button
                      type="button"
                      className="cb-file-mention"
                      title={t('wb.fileMention')}
                      onClick={() => onMentionFile(entry.rel_path)}
                    >
                      @
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: INTEGRATED WORKSPACE TERMINAL */}
      {tab === 'terminal' && (
        <div className="cb-inspector-body flex flex-col">
          {!workdir ? (
            <p className="cb-inspector-empty">{t('wb.filesEmpty')}</p>
          ) : (
            <>
              <div className="cb-term-log flex-1 overflow-y-auto p-3">
                {termHistory.length === 0 ? (
                  <p className="text-xs text-ink-3">{t('wb.termEmpty')}</p>
                ) : (
                  termHistory.map((item) => (
                    <div key={item.id} className="cb-term-entry">
                      <div className="cb-term-cmd">$ {item.command}</div>
                      {item.error ? (
                        <pre className="cb-term-err">{item.error}</pre>
                      ) : !item.result ? (
                        <div className="text-xs text-ink-3">{t('wb.termRunning')}</div>
                      ) : (
                        <>
                          {item.result.stdout && <pre className="cb-term-out">{item.result.stdout}</pre>}
                          {item.result.stderr && <pre className="cb-term-err">{item.result.stderr}</pre>}
                          <div className="cb-term-meta">
                            exit {item.result.exit_code} · {item.result.duration_ms}ms
                          </div>
                        </>
                      )}
                    </div>
                  ))
                )}
              </div>
              <form
                className="flex items-center gap-1.5 border-t border-line p-2.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleRunCommand();
                }}
              >
                <span className="pl-1 font-mono text-xs text-ink-3">$</span>
                <input
                  type="text"
                  className="field h-8 flex-1 font-mono text-xs"
                  value={termCmd}
                  disabled={termBusy}
                  placeholder={t('wb.termPlaceholder')}
                  onChange={(e) => setTermCmd(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary h-8 px-3 text-xs"
                  disabled={!termCmd.trim() || termBusy}
                >
                  {termBusy ? t('wb.termRunning') : t('wb.termRun')}
                </button>
              </form>
            </>
          )}
        </div>
      )}
    </aside>
  );
}
