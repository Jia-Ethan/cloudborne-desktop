import { createContext, isValidElement, memo, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { openUrl } from '@tauri-apps/plugin-opener';
import { parseInlineFilePath } from '../agent';
import { highlightCode } from '../codeHighlight';
import { useI18n } from '../i18n';
import { repairStreamingMarkdown, splitMarkdownBlocks } from '../streamingMarkdown';
import { Icon } from './Icon';

interface MarkdownContextValue {
  onInspectFile?: (path: string) => void;
  streaming?: boolean;
}

const MarkdownContext = createContext<MarkdownContextValue>({});
const REMARK_PLUGINS = [remarkGfm];
const LONG_CODE_LINES = 40;

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return '';
}

function CodeBlock({ code, rawLang }: { code: string; rawLang?: string }) {
  const { t } = useI18n();
  const { streaming } = useContext(MarkdownContext);
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const startedStreamingRef = useRef(Boolean(streaming));
  const [expanded, setExpanded] = useState(() => startedStreamingRef.current);

  const normalized = code.endsWith('\n') ? code.slice(0, -1) : code;
  const lineCount = useMemo(() => (normalized ? normalized.split('\n').length : 1), [normalized]);
  const { html, language, label } = useMemo(
    () => highlightCode(normalized, rawLang),
    [normalized, rawLang],
  );
  const isLong = lineCount > LONG_CODE_LINES;
  const collapsed = isLong && !expanded && !streaming;

  return (
    <div className={`cb-code-block ${collapsed ? 'is-collapsed' : ''}`}>
      <div className="cb-code-head">
        <div className="cb-code-meta">
          <span className="cb-code-lang">{label || 'Code'}</span>
          {lineCount >= 4 && (
            <span className="cb-code-lines">{t('code.lines', { n: lineCount })}</span>
          )}
        </div>
        <div className="cb-code-actions">
          <button
            type="button"
            className={`cb-code-btn ${wrapped ? 'is-on' : ''}`}
            aria-label={t(wrapped ? 'code.wrapOn' : 'code.wrapOff')}
            title={t(wrapped ? 'code.wrapOn' : 'code.wrapOff')}
            onClick={() => setWrapped((w) => !w)}
          >
            <Icon name="wrapText" className="size-3.5" />
          </button>
          {isLong && (
            <button
              type="button"
              className="cb-code-btn"
              aria-label={t(expanded ? 'code.collapse' : 'code.expand', { n: lineCount })}
              title={t(expanded ? 'code.collapse' : 'code.expand', { n: lineCount })}
              onClick={() => setExpanded((v) => !v)}
            >
              <Icon name={expanded ? 'collapse' : 'expand'} className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            className={`cb-code-btn cb-code-copy ${copied ? 'is-copied' : ''}`}
            aria-label={t('agent.copyCode')}
            title={t('agent.copyCode')}
            onClick={async () => {
              await navigator.clipboard.writeText(normalized).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            }}
          >
            <Icon name={copied ? 'check' : 'copy'} className="size-3.5" />
            <span>{t(copied ? 'stream.copied' : 'code.copy')}</span>
          </button>
        </div>
      </div>
      <div className="cb-code-body">
        <pre className={wrapped ? 'is-wrapped' : ''}>
          <code
            className={language ? `hljs language-${language}` : 'hljs'}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </pre>
        {collapsed && (
          <div className="cb-code-fade">
            <button type="button" className="cb-code-expand-pill" onClick={() => setExpanded(true)}>
              <Icon name="chevronDown" className="size-3.5" />
              <span>{t('code.expand', { n: lineCount })}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function MarkdownPre({ children }: { children?: ReactNode }) {
  let rawLang: string | undefined;
  let code = '';

  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const cls = typeof children.props.className === 'string' ? children.props.className : '';
    const langMatch = cls.match(/language-([^\s]+)/);
    rawLang = langMatch?.[1];
    code = extractText(children.props.children);
  } else {
    code = extractText(children);
  }

  return <CodeBlock code={code} rawLang={rawLang} />;
}

function MarkdownCode({ className, children }: { className?: string; children?: ReactNode }) {
  const { onInspectFile } = useContext(MarkdownContext);
  const { t } = useI18n();
  const raw = extractText(children);
  const filePath = !className && onInspectFile ? parseInlineFilePath(raw) : null;

  if (filePath && onInspectFile) {
    return (
      <button
        type="button"
        className="md-file-ref"
        title={t('code.openInInspector', { path: filePath })}
        onClick={() => onInspectFile(filePath)}
      >
        <code>{raw}</code>
      </button>
    );
  }
  return <code className={className}>{children}</code>;
}

function MarkdownImg({ src, alt }: { src?: string; alt?: string }) {
  return (
    <img
      src={typeof src === 'string' ? src : undefined}
      alt={alt ?? ''}
      draggable={false}
      onError={(e) => {
        e.currentTarget.hidden = true;
      }}
    />
  );
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const { onInspectFile } = useContext(MarkdownContext);
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        if (!href) return;
        if (/^https?:/.test(href)) {
          openUrl(href).catch(() => {});
          return;
        }
        if (onInspectFile) {
          const path = parseInlineFilePath(href);
          if (path) onInspectFile(path);
        }
      }}
    >
      {children}
    </a>
  );
}

function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  );
}

// Module-level components map keeps component identities stable across streaming re-renders
// so React never unmounts/remounts CodeBlock, img, or table DOM subtrees per token.
const MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownPre,
  code: MarkdownCode,
  img: MarkdownImg,
  a: MarkdownLink,
  table: MarkdownTable,
};

const MarkdownBlock = memo(function MarkdownBlock({
  content,
  streaming,
}: {
  content: string;
  streaming?: boolean;
}) {
  return (
    <div className={`md-block ${streaming ? 'is-streaming' : ''}`}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {content}
      </ReactMarkdown>
    </div>
  );
});

export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  onInspectFile,
  className,
}: {
  text: string;
  streaming?: boolean;
  onInspectFile?: (path: string) => void;
  className?: string;
}) {
  const { completed, active } = useMemo(
    () => splitMarkdownBlocks(text, streaming),
    [text, streaming],
  );
  const repairedActive = useMemo(
    () => (active ? repairStreamingMarkdown(active) : ''),
    [active],
  );
  const ctx = useMemo(
    () => ({ onInspectFile, streaming }),
    [onInspectFile, streaming],
  );

  return (
    <MarkdownContext.Provider value={ctx}>
      <div className={className ? `md ${className}` : 'md'}>
        {completed.map((block, i) => (
          <MarkdownBlock key={`c-${i}`} content={block} />
        ))}
        {repairedActive && <MarkdownBlock key="active" content={repairedActive} streaming />}
      </div>
    </MarkdownContext.Provider>
  );
});
