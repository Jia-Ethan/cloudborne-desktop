import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AgentModels } from '../agent';
import { EFFORTS } from '../agent';
import { vendorOf } from '../brands';
import { canonicalModelLabel, groupCuratedModels, modelTagOf } from '../curatedModels';
import { useI18n, type MessageKey } from '../i18n';
import type { Agent } from '../useAgent';
import { FloatingMenu } from './FloatingMenu';
import { Icon } from './Icon';
import { Logo } from './Logo';

/** Human-friendly display label for any relay model id (DeepSeek, Claude, GPT, Gemini, Grok, etc.). */
export function modelName(id: string): string {
  return canonicalModelLabel(id);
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const models = modelsOverride !== undefined ? modelsOverride : agent.models;
  const model = modelOverride !== undefined ? modelOverride : agent.model;
  const selectModel = onModelChange ?? agent.setModel;
  const { effort } = agent;
  const activeVendor = vendorOf(model);

  const vendorGroups = useMemo(
    () => groupCuratedModels(models?.models ?? []),
    [models?.models],
  );
  const multiVendor = vendorGroups.length > 1;

  useLayoutEffect(() => {
    if (!open) return;
    const selectedEl = listRef.current?.querySelector<HTMLElement>('.cb-model-option.is-selected');
    selectedEl?.scrollIntoView({ block: 'nearest' });
  }, [open, model]);

  return (
    <div className="cb-picker-wrap cb-picker-model">
      <button
        ref={triggerRef}
        type="button"
        className="model-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('agent.modelMenu')}
        title={model ? `${canonicalModelLabel(model)} · ${t(`effort.${effort}`)}` : undefined}
        disabled={!vendorGroups.length}
        onClick={() => setOpen((o) => !o)}
      >
        {activeVendor.logo ? (
          <Logo id={activeVendor.logo} className="size-3.5 shrink-0" />
        ) : (
          <Icon name="bolt" className="size-[14px] shrink-0" />
        )}
        <span className="min-w-0 max-w-[160px] truncate">
          {model ? canonicalModelLabel(model) : '—'}
        </span>
        <span className="cb-effort-tag shrink-0 text-ink-3">· {t(`effort.${effort}`)}</span>
        <Icon name="chevronDown" className="size-3 shrink-0" />
      </button>

      <FloatingMenu
        open={open && vendorGroups.length > 0}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
        preferredPlacement="top-start"
        topSafe={56}
        maxHeight={420}
        defaultWidth={268}
        className="model-menu cb-curated-model-menu"
        ariaLabel={t('agent.modelMenu')}
      >
        <div className="cb-model-menu-head">
          <div className="menu-label">{t('agent.effort')}</div>
          <div className="grid grid-cols-4 gap-1 px-1.5 pb-1.5">
            {EFFORTS.map((e) => (
              <button
                key={e}
                type="button"
                className={`cb-effort-pill ${e === effort ? 'is-on' : ''}`}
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
        </div>

        <div ref={listRef} className="cb-model-groups">
          {vendorGroups.map((group, gi) => (
            <div key={group.vendorId} className="cb-model-group">
              {gi > 0 && <div className="menu-sep" />}
              {multiVendor ? (
                <div className="cb-model-vendor-head">
                  {group.logo ? (
                    <Logo id={group.logo} className="size-3 shrink-0" />
                  ) : (
                    <Icon name="sparkle" className="size-3 shrink-0" />
                  )}
                  <span>{group.vendorName}</span>
                </div>
              ) : (
                <div className="menu-label">{t('agent.model')}</div>
              )}
              {group.models.map((m) => {
                const selected = m === model;
                const tag = modelTagOf(m);
                return (
                  <button
                    key={m}
                    type="button"
                    className={`menu-item cb-model-option ${selected ? 'is-selected' : ''}`}
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => {
                      selectModel(m);
                      setOpen(false);
                    }}
                  >
                    {!multiVendor &&
                      (group.logo ? (
                        <Logo id={group.logo} className="size-3.5 shrink-0" />
                      ) : (
                        <Icon name="sparkle" className="size-3.5 shrink-0" />
                      ))}
                    <span className="min-w-0 flex-1 truncate">
                      {canonicalModelLabel(m, { compact: multiVendor })}
                    </span>
                    {tag && (
                      <span className={`cb-model-tag cb-model-tag--${tag}`}>
                        {t(`model.tag.${tag}` as MessageKey)}
                      </span>
                    )}
                    <span className="cb-model-check" aria-hidden>
                      {selected && <Icon name="check" className="size-3.5" />}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </FloatingMenu>
    </div>
  );
}
