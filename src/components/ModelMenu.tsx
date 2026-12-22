import type { AgentModels } from '../agent';
import { EFFORTS } from '../agent';
import { vendorOf } from '../brands';
import { useI18n } from '../i18n';
import type { Agent } from '../useAgent';
import { Icon } from './Icon';
import { Logo } from './Logo';
import { useEffect, useRef, useState } from 'react';

/** Human-friendly display label for any relay model id (DeepSeek, Claude, GPT, Gemini, Grok, etc.). */
export function modelName(id: string): string {
  if (!id) return '—';
  return id
    .split('-')
    .map((part, i) => {
      if (i === 0 && /^gpt$/i.test(part)) return 'GPT';
      if (i === 0 && /^deepseek$/i.test(part)) return 'DeepSeek';
      if (i === 0 && /^glm$/i.test(part)) return 'GLM';
      if (/^v\d/i.test(part)) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

export function ModelMenu({
  agent,
  modelsOverride,
  modelOverride,
  onModelChange,
}: {
  agent: Agent;
  modelsOverride?: AgentModels | null;
  modelOverride?: string;
  onModelChange?: (m: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const models = modelsOverride !== undefined ? modelsOverride : agent.models;
  const model = modelOverride !== undefined ? modelOverride : agent.model;
  const selectModel = onModelChange ?? agent.setModel;
  const { effort } = agent;
  const activeVendor = vendorOf(model);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={wrap} className="cb-picker-wrap">
      <button
        type="button"
        className="model-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('agent.modelMenu')}
        disabled={!models?.models.length}
        onClick={() => setOpen((o) => !o)}
      >
        {activeVendor.logo ? (
          <Logo id={activeVendor.logo} className="size-3.5 shrink-0" />
        ) : (
          <Icon name="bolt" className="size-[14px] shrink-0" />
        )}
        <span className="min-w-0 max-w-[140px] truncate">{model ? modelName(model) : '—'}</span>
        <span className="cb-effort-tag shrink-0 text-ink-3">· {t(`effort.${effort}`)}</span>
        <Icon name="chevronDown" className="size-3 shrink-0" />
      </button>
      {open && models && (
        <div className="menu model-menu max-h-[380px] overflow-y-auto" role="menu">
          <div className="menu-label">{t('agent.effort')}</div>
          <div className="grid grid-cols-4 gap-1 px-1.5 pb-1.5">
            {EFFORTS.map((e) => (
              <button
                key={e}
                type="button"
                className={`rounded-md px-2 py-1 text-center text-xs font-medium transition-colors ${
                  e === effort ? 'bg-ink text-paper' : 'bg-black/5 text-ink-2 hover:text-ink dark:bg-white/10'
                }`}
                role="menuitemradio"
                aria-checked={e === effort}
                onClick={() => {
                  agent.setEffort(e);
                  setOpen(false);
                }}
              >
                {t(`effort.${e}`)}
              </button>
            ))}
          </div>
          <div className="menu-sep" />
          <div className="menu-label">{t('agent.model')}</div>
          <div className="max-h-[240px] overflow-y-auto">
            {models.models.map((m) => {
              const v = vendorOf(m);
              return (
                <button
                  key={m}
                  type="button"
                  className="menu-item"
                  role="menuitemradio"
                  aria-checked={m === model}
                  onClick={() => {
                    selectModel(m);
                    setOpen(false);
                  }}
                >
                  {v.logo ? (
                    <Logo id={v.logo} className="size-3.5 shrink-0" />
                  ) : (
                    <Icon name="sparkle" className="size-3.5 shrink-0" />
                  )}
                  <span className="flex-1 truncate">{modelName(m)}</span>
                  {m === model && <Icon name="check" className="size-3.5" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
