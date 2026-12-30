import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  errorText,
  type GitFileDiff,
  type GitStatusInfo,
  type WorkbenchExecResult,
  type WorkbenchFileEntry,
} from '../api';
import { useI18n } from '../i18n';
import { acquireAutoUpdateBlocker, useBlockAutoUpdate } from '../update';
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

export interface OpenEditorDocument {
  workdir: string;
  relPath: string;
  content: string;
  truncated: boolean;
  editRev: number;
  savedRev: number;
}

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function parentRelDir(dir: string): string | null {
  const clean = normalizeRelPath(dir).replace(/\/+$/, '');
  if (!clean) return null;
  const parts = clean.split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}

export function InspectorDrawer({
  workdir,
  worktreePending = false,
  agentBusy = false,
  tab,
  focusDiffFile,
  focusOpenFile,
  onTabChange,
  onClose,
  onSendReviewToAgent,
  onMentionFile,
  onGitCountChange,
  onToast,
  refreshTrigger,
}: {
  workdir: string | null;
  worktreePending?: boolean;
  agentBusy?: boolean;
  tab: InspectorTab;
  focusDiffFile?: { seq: number; path: string } | null;
  focusOpenFile?: { seq: number; path: string } | null;
  onTabChange: (t: InspectorTab) => void;
  onClose: () => void;
  onSendReviewToAgent: (formattedPrompt: string) => Promise<boolean> | boolean;
  onMentionFile: (relPath: string) => void;
  onGitCountChange?: (forWorkdir: string | null, count: number) => void;
  onToast: (msg: string) => void;
  refreshTrigger?: number;
}) {
  const { t } = useI18n();

  const workdirRef = useRef(workdir);
  workdirRef.current = workdir;
  const gitReqRef = useRef(0);
  const dirReqRef = useRef(0);
  const fileReadReqRef = useRef(0);
  const pendingFocusPathRef = useRef<string | null>(null);
  const consumedFocusSeqRef = useRef(0);
  const consumedOpenFileSeqRef = useRef(0);
  const onGitCountChangeRef = useRef(onGitCountChange);
  onGitCountChangeRef.current = onGitCountChange;
  // Preserves unsaved file drafts and diff review comments per workdir so mid-turn workspace switches never discard them (M06).
  const draftsByWorkdirRef = useRef<Record<string, Record<string, OpenEditorDocument>>>({});
  const draftsByPathRef = useRef<Record<string, OpenEditorDocument>>({});
  const reviewCommentsByWorkdirRef = useRef<Record<string, DiffLineComment[]>>({});
  const openDocByWorkdirRef = useRef<Record<string, OpenEditorDocument | null>>({});
  const commentingByWorkdirRef = useRef<
    Record<string, { line: { file: string; idx: number; code: string } | null; draft: string }>
  >({});
  const prevWorkdirRef = useRef<string | null>(workdir);

  // ---- Git Diff State ----
  const [gitInfo, setGitInfo] = useState<GitStatusInfo | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [activeDiffFile, setActiveDiffFile] = useState<string | null>(null);
  const [commentingLine, setCommentingLine] = useState<{ file: string; idx: number; code: string } | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [reviewComments, setReviewComments] = useState<DiffLineComment[]>([]);
  const [reviewSending, setReviewSending] = useState(false);

  // ---- File Explorer & Spot-Edit State ----
  const [currentDir, setCurrentDir] = useState<string>('');
  const [entries, setEntries] = useState<WorkbenchFileEntry[]>([]);
  const [openDoc, setOpenDoc] = useState<OpenEditorDocument | null>(null);
  const [hasCachedUnsaved, setHasCachedUnsaved] = useState(false);
  const [filesBusy, setFilesBusy] = useState(false);

  // ---- Integrated Terminal State ----
  const [termCmd, setTermCmd] = useState('');
  const [termBusy, setTermBusy] = useState(false);
  const [termHistory, setTermHistory] = useState<TermHistoryEntry[]>([]);

  const fileDirty = openDoc !== null && openDoc.editRev !== openDoc.savedRev;
  const syncCachedUnsaved = useCallback(() => {
    const activeDir = workdirRef.current;
    const dirtyInCurrent = Object.values(draftsByPathRef.current).some(
      (doc) => doc.editRev !== doc.savedRev,
    );
    const dirtyInAnyOther = Object.entries(draftsByWorkdirRef.current).some(
      ([dir, map]) => dir !== activeDir && Object.values(map).some((doc) => doc.editRev !== doc.savedRev),
    );
    const commentsInAnyOther = Object.entries(reviewCommentsByWorkdirRef.current).some(
      ([dir, list]) => dir !== activeDir && list.length > 0,
    );
    const pendingCommentInAnyOther = Object.entries(commentingByWorkdirRef.current).some(
      ([dir, entry]) => dir !== activeDir && entry.line !== null && entry.draft.trim() !== '',
    );
    setHasCachedUnsaved(dirtyInCurrent || dirtyInAnyOther || commentsInAnyOther || pendingCommentInAnyOther);
  }, []);

  const inspectorBusy =
    fileDirty ||
    hasCachedUnsaved ||
    filesBusy ||
    reviewComments.length > 0 ||
    (commentingLine !== null && commentDraft.trim() !== '') ||
    reviewSending ||
    termBusy ||
    termCmd.trim() !== '';
  useBlockAutoUpdate(inspectorBusy);

  const matchDiffPath = useCallback((files: GitFileDiff[], rawTarget: string | null): string | null => {
    if (!rawTarget) return null;
    const norm = normalizeRelPath(rawTarget).replace(/^\.\//, '');
    const exact = files.find((f) => normalizeRelPath(f.path) === norm);
    if (exact) return exact.path;
    const suffix = files.find((f) => norm.endsWith(`/${normalizeRelPath(f.path)}`) || normalizeRelPath(f.path).endsWith(`/${norm}`));
    return suffix?.path ?? null;
  }, []);

  const loadGit = useCallback(async () => {
    const targetWorkdir = workdir;
    const reqId = ++gitReqRef.current;
    if (!targetWorkdir) {
      setGitInfo(null);
      onGitCountChangeRef.current?.(null, 0);
      return;
    }
    setGitBusy(true);
    try {
      const info = await api.workbenchGitStatus(targetWorkdir);
      if (reqId !== gitReqRef.current || workdirRef.current !== targetWorkdir) return;
      setGitInfo(info);
      onGitCountChangeRef.current?.(targetWorkdir, info.is_git ? info.files.length : 0);
      const wanted = pendingFocusPathRef.current;
      pendingFocusPathRef.current = null;
      setActiveDiffFile((cur) => {
        const focused = matchDiffPath(info.files, wanted);
        if (focused) return focused;
        if (cur && info.files.some((f) => f.path === cur)) return cur;
        return info.files[0]?.path ?? null;
      });
    } catch {
      if (reqId === gitReqRef.current && workdirRef.current === targetWorkdir) {
        setGitInfo(null);
        onGitCountChangeRef.current?.(targetWorkdir, 0);
      }
    } finally {
      if (reqId === gitReqRef.current) setGitBusy(false);
    }
  }, [workdir, matchDiffPath]);

  const loadDir = useCallback(
    async (rel: string) => {
      const targetWorkdir = workdir;
      const normalizedRel = normalizeRelPath(rel);
      const reqId = ++dirReqRef.current;
      if (!targetWorkdir) {
        setEntries([]);
        return;
      }
      setFilesBusy(true);
      try {
        const list = await api.workbenchListFiles(targetWorkdir, normalizedRel || null);
        if (reqId !== dirReqRef.current || workdirRef.current !== targetWorkdir) return;
        setEntries(list.map((item) => ({ ...item, rel_path: normalizeRelPath(item.rel_path) })));
        setCurrentDir(normalizedRel);
      } catch (e) {
        if (reqId === dirReqRef.current && workdirRef.current === targetWorkdir) {
          onToast(errorText(e, t('common.genericError')));
        }
      } finally {
        if (reqId === dirReqRef.current) setFilesBusy(false);
      }
    },
    [workdir, onToast, t],
  );

  const loadDirRef = useRef(loadDir);
  loadDirRef.current = loadDir;
  const reviewCommentsRef = useRef(reviewComments);
  reviewCommentsRef.current = reviewComments;
  const openDocRef = useRef(openDoc);
  openDocRef.current = openDoc;
  const commentingLineRef = useRef(commentingLine);
  commentingLineRef.current = commentingLine;
  const commentDraftRef = useRef(commentDraft);
  commentDraftRef.current = commentDraft;

  // Effect 1: Snapshot & restore unsaved per-workdir drafts only when `workdir` actually changes (M06-R1).
  // Kept separate from directory loading so React StrictMode double-invoke & language switches never wipe drafts or drop initial load.
  useEffect(() => {
    const prevDir = prevWorkdirRef.current;
    if (prevDir === workdir) return;

    if (prevDir) {
      const dirtyDrafts: Record<string, OpenEditorDocument> = {};
      for (const [path, doc] of Object.entries(draftsByPathRef.current)) {
        if (doc.editRev !== doc.savedRev) dirtyDrafts[path] = doc;
      }
      if (Object.keys(dirtyDrafts).length > 0) draftsByWorkdirRef.current[prevDir] = dirtyDrafts;
      else delete draftsByWorkdirRef.current[prevDir];

      if (reviewCommentsRef.current.length > 0) reviewCommentsByWorkdirRef.current[prevDir] = reviewCommentsRef.current;
      else delete reviewCommentsByWorkdirRef.current[prevDir];

      // Only cache an open document if it has unsaved edits; clean files reload fresh from disk on return (M06-R1).
      const prevOpen = openDocRef.current;
      if (prevOpen && prevOpen.editRev !== prevOpen.savedRev) openDocByWorkdirRef.current[prevDir] = prevOpen;
      else delete openDocByWorkdirRef.current[prevDir];

      if (commentingLineRef.current !== null && commentDraftRef.current.trim() !== '') {
        commentingByWorkdirRef.current[prevDir] = {
          line: commentingLineRef.current,
          draft: commentDraftRef.current,
        };
      } else {
        delete commentingByWorkdirRef.current[prevDir];
      }
    }
    prevWorkdirRef.current = workdir;

    if (workdir) {
      draftsByPathRef.current = draftsByWorkdirRef.current[workdir] ?? {};
      delete draftsByWorkdirRef.current[workdir];
      setReviewComments(reviewCommentsByWorkdirRef.current[workdir] ?? []);
      delete reviewCommentsByWorkdirRef.current[workdir];
      setOpenDoc(openDocByWorkdirRef.current[workdir] ?? null);
      delete openDocByWorkdirRef.current[workdir];
      const savedComment = commentingByWorkdirRef.current[workdir];
      delete commentingByWorkdirRef.current[workdir];
      setCommentingLine(savedComment?.line ?? null);
      setCommentDraft(savedComment?.draft ?? '');
    } else {
      draftsByPathRef.current = {};
      setReviewComments([]);
      setOpenDoc(null);
      setCommentingLine(null);
      setCommentDraft('');
    }
    syncCachedUnsaved();
    pendingFocusPathRef.current = null;
    setTermHistory([]);
  }, [workdir, syncCachedUnsaved]);

  // Effect 2: Load directory listing for the active workdir (StrictMode-safe).
  useEffect(() => {
    gitReqRef.current += 1;
    dirReqRef.current += 1;
    fileReadReqRef.current += 1;
    setEntries([]);
    setCurrentDir('');
    if (workdir) {
      void loadDirRef.current('');
    } else {
      setFilesBusy(false);
      setGitInfo(null);
    }
    return () => {
      gitReqRef.current += 1;
      dirReqRef.current += 1;
      fileReadReqRef.current += 1;
      setFilesBusy(false);
    };
  }, [workdir]);

  useEffect(() => {
    if (!focusDiffFile || focusDiffFile.seq <= consumedFocusSeqRef.current) return;
    consumedFocusSeqRef.current = focusDiffFile.seq;
    if (gitInfo?.files.length && !gitBusy) {
      const hit = matchDiffPath(gitInfo.files, focusDiffFile.path);
      if (hit) {
        setActiveDiffFile(hit);
        return;
      }
    }
    pendingFocusPathRef.current = focusDiffFile.path;
  }, [focusDiffFile, gitInfo, gitBusy, matchDiffPath]);

  const handleOpenFileRef = useRef<(entry: WorkbenchFileEntry) => Promise<void>>(async () => {});

  useEffect(() => {
    if (!focusOpenFile || focusOpenFile.seq <= consumedOpenFileSeqRef.current) return;
    if (!workdir || worktreePending) return;
    consumedOpenFileSeqRef.current = focusOpenFile.seq;
    const normalized = normalizeRelPath(focusOpenFile.path).replace(/^\.\//, '');
    if (!normalized) return;
    void handleOpenFileRef.current({
      name: normalized.split('/').pop() || normalized,
      rel_path: normalized,
      is_dir: false,
      size: 0,
    });
  }, [focusOpenFile, workdir, worktreePending]);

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

  async function submitReviewToAgent() {
    if (reviewComments.length === 0 || reviewSending) return;
    if (agentBusy || worktreePending) {
      onToast(t('wb.diffAgentBusy'));
      return;
    }
    const lines = [t('wb.diffReviewPromptHead'), ''];
    for (const c of reviewComments) {
      lines.push(`- **\`${c.file}\` (diff line ${c.lineNo})**:`);
      lines.push(`  \`${c.code.trim() || '(blank)'}\``);
      lines.push(`  > ${c.comment}`);
    }
    setReviewSending(true);
    try {
      const accepted = await onSendReviewToAgent(lines.join('\n'));
      if (accepted) {
        setReviewComments([]);
      } else {
        onToast(t('wb.diffAgentBusy'));
      }
    } finally {
      setReviewSending(false);
    }
  }

  async function handleOpenFile(entry: WorkbenchFileEntry) {
    const targetWorkdir = workdir;
    if (!targetWorkdir || worktreePending) return;
    const normalizedPath = normalizeRelPath(entry.rel_path);
    if (entry.is_dir) {
      await loadDir(normalizedPath);
      return;
    }
    const unsaved = draftsByPathRef.current[normalizedPath];
    if (unsaved && unsaved.workdir === targetWorkdir && unsaved.editRev !== unsaved.savedRev) {
      fileReadReqRef.current += 1;
      setOpenDoc(unsaved);
      return;
    }
    const reqId = ++fileReadReqRef.current;
    setFilesBusy(true);
    try {
      const res = await api.workbenchReadFile(targetWorkdir, normalizedPath);
      if (reqId !== fileReadReqRef.current || workdirRef.current !== targetWorkdir) return;
      const doc: OpenEditorDocument = {
        workdir: targetWorkdir,
        relPath: normalizeRelPath(res.rel_path),
        content: res.content,
        truncated: res.truncated,
        editRev: 0,
        savedRev: 0,
      };
      draftsByPathRef.current[doc.relPath] = doc;
      setOpenDoc(doc);
    } catch (e) {
      if (reqId === fileReadReqRef.current && workdirRef.current === targetWorkdir) {
        onToast(errorText(e, t('common.genericError')));
      }
    } finally {
      if (reqId === fileReadReqRef.current) setFilesBusy(false);
    }
  }
  handleOpenFileRef.current = handleOpenFile;

  function handleEditContent(nextContent: string) {
    setOpenDoc((cur) => {
      if (!cur || cur.workdir !== workdirRef.current) return cur;
      const updated: OpenEditorDocument = {
        ...cur,
        content: nextContent,
        editRev: cur.editRev + 1,
      };
      draftsByPathRef.current[updated.relPath] = updated;
      setHasCachedUnsaved(true);
      return updated;
    });
  }

  function handleCloseOpenFile() {
    if (openDoc && openDoc.workdir === workdirRef.current) {
      if (openDoc.editRev !== openDoc.savedRev) {
        draftsByPathRef.current[openDoc.relPath] = openDoc;
      } else {
        delete draftsByPathRef.current[openDoc.relPath];
      }
      syncCachedUnsaved();
    }
    fileReadReqRef.current += 1;
    setOpenDoc(null);
  }

  async function handleSaveFile() {
    if (!workdir || worktreePending || !openDoc || openDoc.workdir !== workdir || openDoc.truncated) return;
    if (openDoc.editRev === openDoc.savedRev) return;
    const snap = openDoc;
    const releaseBlocker = acquireAutoUpdateBlocker();
    setFilesBusy(true);
    try {
      await api.workbenchWriteFile(snap.workdir, snap.relPath, snap.content);
      if (workdirRef.current !== snap.workdir) return;
      setOpenDoc((cur) => {
        if (!cur || cur.workdir !== snap.workdir || cur.relPath !== snap.relPath) return cur;
        const updated: OpenEditorDocument = {
          ...cur,
          savedRev: snap.editRev,
        };
        if (updated.editRev === updated.savedRev) {
          delete draftsByPathRef.current[updated.relPath];
        } else {
          draftsByPathRef.current[updated.relPath] = updated;
        }
        return updated;
      });
      syncCachedUnsaved();
      onToast(t('wb.fileSaved', { path: snap.relPath }));
      void loadGit();
    } catch (e) {
      if (workdirRef.current === snap.workdir) {
        onToast(errorText(e, t('common.genericError')));
      }
    } finally {
      releaseBlocker();
      setFilesBusy(false);
    }
  }

  async function handleRunCommand() {
    const cmd = termCmd.trim();
    const targetWorkdir = workdir;
    if (!targetWorkdir || worktreePending || !cmd || termBusy) return;
    const id = crypto.randomUUID();
    const releaseBlocker = acquireAutoUpdateBlocker();
    setTermCmd('');
    setTermBusy(true);
    setTermHistory((h) => [...h, { id, command: cmd, result: null }]);
    try {
      const res = await api.workbenchExec(targetWorkdir, cmd);
      if (workdirRef.current !== targetWorkdir) return;
      setTermHistory((h) => h.map((item) => (item.id === id ? { ...item, result: res } : item)));
      void loadGit();
    } catch (e) {
      if (workdirRef.current !== targetWorkdir) return;
      const msg = errorText(e, t('common.genericError'));
      setTermHistory((h) => h.map((item) => (item.id === id ? { ...item, error: msg } : item)));
    } finally {
      releaseBlocker();
      setTermBusy(false);
    }
  }

  const parentDir = useMemo(() => parentRelDir(currentDir), [currentDir]);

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
          {worktreePending ? (
            <p className="cb-inspector-empty">{t('wb.worktreePreparing')}</p>
          ) : !workdir || (gitInfo && !gitInfo.is_git) ? (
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
                        {c.file.split(/[\\/]/).pop()}:{c.lineNo}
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
                    disabled={agentBusy || worktreePending || reviewSending}
                    title={agentBusy ? t('wb.diffAgentBusy') : undefined}
                    onClick={() => void submitReviewToAgent()}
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
                                    setCommentDraft('');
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
          {worktreePending ? (
            <p className="cb-inspector-empty">{t('wb.worktreePreparing')}</p>
          ) : !workdir ? (
            <p className="cb-inspector-empty">{t('wb.filesEmpty')}</p>
          ) : openDoc && openDoc.workdir === workdir ? (
            <div className="flex h-full flex-col">
              <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
                <button
                  type="button"
                  className="inline-flex min-w-0 items-center gap-1 text-xs text-ink-2 hover:text-ink"
                  onClick={handleCloseOpenFile}
                >
                  <Icon name="chevronLeft" className="size-3.5 shrink-0" />
                  <span className="truncate font-mono">
                    {openDoc.relPath}
                    {fileDirty ? ' *' : ''}
                  </span>
                </button>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    className="btn btn-quiet h-7 px-2 text-xs"
                    onClick={() => onMentionFile(openDoc.relPath)}
                  >
                    @ {t('wb.fileMention')}
                  </button>
                  {!openDoc.truncated && (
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
                value={openDoc.content}
                readOnly={openDoc.truncated}
                spellCheck={false}
                onChange={(e) => handleEditContent(e.target.value)}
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
              {entries.map((entry) => {
                const hasDraft =
                  draftsByPathRef.current[entry.rel_path]?.workdir === workdir &&
                  draftsByPathRef.current[entry.rel_path]?.editRev !==
                    draftsByPathRef.current[entry.rel_path]?.savedRev;
                return (
                  <div key={entry.rel_path} className="cb-file-row-wrap">
                    <button
                      type="button"
                      className="cb-file-row"
                      onClick={() => void handleOpenFile(entry)}
                    >
                      <Icon name={entry.is_dir ? 'folder' : 'file'} className="size-3.5 text-ink-2" />
                      <span className="truncate">
                        {entry.name}
                        {hasDraft ? ' *' : ''}
                      </span>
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
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: INTEGRATED WORKSPACE TERMINAL */}
      {tab === 'terminal' && (
        <div className="cb-inspector-body flex flex-col">
          {worktreePending ? (
            <p className="cb-inspector-empty">{t('wb.worktreePreparing')}</p>
          ) : !workdir ? (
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
                  disabled={termBusy || worktreePending}
                  placeholder={t('wb.termPlaceholder')}
                  onChange={(e) => setTermCmd(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary h-8 px-3 text-xs"
                  disabled={!termCmd.trim() || termBusy || worktreePending}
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
