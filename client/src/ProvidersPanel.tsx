// 模型 API panel: external model platforms the user can plug their own
// API key into, alongside the default Muse built-in generation. Each
// card's tile shows the vendor's real logo mark (owned PNGs under
// assets/providers/, one per preset id, sourced and verified per
// DATA-PLAN.md) and links to the platform's official site; 「获取
// Key」 jumps to the platform's key page, and 「配置」 opens the
// form: base URL + API key + image/video model ids, all editable
// because platforms rename models and relays move hosts. Keys are
// stored server-side only; this panel only ever sees the masked tail.
// The custom relay has no vendor, so it keeps a generic ＋ tile.

import { useState } from "react";
import {
Check,
ExternalLink,
KeyRound,
Loader2,
Sparkles,
Trash2,
X,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { logoForProvider } from "./providerLogos";
import { Expand, Item, Rise, Sheet, Stagger } from "./motion-ui";

const FIELDS = actionFields<typeof Actions>();

export type ProviderEntry = ApiResponse<
  typeof api,
  "listProviders"
>["providers"][number];

interface Draft {
  name: string;
  baseUrl: string;
  apiKey: string;
  imageModel: string;
  videoModel: string;
  textModel: string;
}

const CHANNEL_STATUS: Record<
  ProviderEntry["adaptation"]["image"],
  { label: string; className: string }
> = {
  verified: {
    label: "已实测",
    className: "bg-[var(--accent)] font-semibold text-[var(--on-accent)]",
  },
  adapted: {
    label: "已适配",
    className: "bg-[var(--glass-fill-hover)] text-[var(--text)]",
  },
  partial: {
    label: "部分适配",
    className: "bg-[var(--glass-fill-hover)] text-[var(--accent)]",
  },
  unverified: {
    label: "待验证",
    className: "bg-[var(--glass-fill-hover)] text-[var(--accent)]",
  },
  unsupported: {
    label: "未适配",
    className: "bg-[var(--glass-fill)] text-[var(--dim)] line-through",
  },
};

function ChannelChip({
  name,
  status,
}: {
  name: string;
  status: ProviderEntry["adaptation"]["image"];
}) {
  const s = CHANNEL_STATUS[status];
  return (
    <span
      className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${s.className}`}
    >
      {name}·{s.label}
    </span>
  );
}

function draftFor(p: ProviderEntry): Draft {
  return {
    name: p.config?.name ?? p.name,
    baseUrl: p.config?.baseUrl ?? p.defaultBaseUrl,
    apiKey: "",
    imageModel: p.config?.imageModel ?? p.defaultImageModel,
    videoModel: p.config?.videoModel ?? p.defaultVideoModel,
    textModel: p.config?.textModel ?? p.defaultTextModel,
  };
}

export function ProvidersPanel({
  providers,
  loading,
  onClose,
  onChanged,
  initialExpandedId,
}: {
  providers: ProviderEntry[];
  loading: boolean;
  onClose: () => void;
  onChanged: () => void;
  /** Open straight onto one platform's config form (e.g. the Flow
   * panel's 「填 Gemini Key」 lands on the Gemini card). */
  initialExpandedId?: string | null;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(
    initialExpandedId ?? null,
  );
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => {
    const p = initialExpandedId
      ? providers.find((x) => x.presetId === initialExpandedId)
      : undefined;
    return p ? { [p.presetId]: draftFor(p) } : {};
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [messages, setMessages] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});
  // Logo tiles that failed to decode fall back to the brand-mark tile
  // instead of a blank/broken image (2026-12-17: logos not showing).
  const [failedLogos, setFailedLogos] = useState<Record<string, boolean>>({});

  const configured = providers.filter((p) => p.config).length;

  const setMessage = (presetId: string, ok: boolean, text: string) =>
    setMessages((prev) => ({ ...prev, [presetId]: { ok, text } }));

  const toggleExpand = (p: ProviderEntry) => {
    if (expandedId === p.presetId) {
      setExpandedId(null);
      return;
    }
    setDrafts((prev) =>
      prev[p.presetId] ? prev : { ...prev, [p.presetId]: draftFor(p) },
    );
    setExpandedId(p.presetId);
    setConfirmDeleteId(null);
  };

  const patchDraft = (presetId: string, patch: Partial<Draft>) =>
    setDrafts((prev) => ({
      ...prev,
      [presetId]: { ...(prev[presetId] as Draft), ...patch },
    }));

  const save = async (p: ProviderEntry) => {
    const draft = drafts[p.presetId];
    if (!draft) return;
    if (!draft.baseUrl.trim()) {
      setMessage(p.presetId, false, "先填 Base URL（默认已按官网填好，一般不用改）");
      return;
    }
    if (!p.config && !draft.apiKey.trim()) {
      setMessage(
        p.presetId,
        false,
        "先填 API Key：点上方「获取 Key」去官网创建，再粘贴回来",
      );
      return;
    }
    setBusyId(p.presetId);
    try {
      await api.saveProvider({
        presetId: p.presetId,
        name: draft.name.trim() || undefined,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.apiKey.trim() || undefined,
        imageModel: draft.imageModel.trim(),
        videoModel: draft.videoModel.trim(),
        textModel: draft.textModel.trim(),
      });
      patchDraft(p.presetId, { apiKey: "" });
      setMessage(
        p.presetId,
        true,
        "已保存。在生成节点的「生成引擎」里选它就能用；点「测试连接」可以先验一下 Key。",
      );
      onChanged();
    } catch (err) {
      setMessage(
        p.presetId,
        false,
        err instanceof Error ? err.message : "保存失败，再试一次",
      );
    } finally {
      setBusyId(null);
    }
  };

  const test = async (p: ProviderEntry) => {
    if (!p.config) return;
    setBusyId(p.presetId);
    try {
      const res = await api.testProvider({ id: p.config.id });
      setMessage(p.presetId, res.ok, res.message);
    } catch (err) {
      setMessage(
        p.presetId,
        false,
        err instanceof Error ? err.message : "测试失败，再试一次",
      );
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (p: ProviderEntry) => {
    if (!p.config) return;
    setBusyId(p.presetId);
    try {
      await api.deleteProvider({ id: p.config.id });
      setConfirmDeleteId(null);
      setDrafts((prev) => ({ ...prev, [p.presetId]: draftFor({ ...p, config: null }) }));
      setMessage(p.presetId, true, "已删除这个平台的配置和 Key。");
      onChanged();
    } catch (err) {
      setMessage(
        p.presetId,
        false,
        err instanceof Error ? err.message : "删除失败，再试一次",
      );
    } finally {
      setBusyId(null);
    }
  };

  const inputCls =
    "w-full rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-2.5 py-2 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]";
  const labelCls = "mb-1 block text-xs font-medium text-[var(--dim)]";

  return (
    <Sheet
      label="模型 API"
      variant="dialog"
      onClose={onClose}
      backdropClassName="fixed inset-0 z-[55] flex items-start justify-center overflow-y-auto bg-black/45 px-3 py-6 sm:items-center"
      panelClassName="glass scroll-slim w-[min(96vw,880px)] rounded-2xl p-4"
      panelStyle={{ maxHeight: "calc(100dvh - 48px)", overflowY: "auto" }}
    >
        <div className="mb-1 flex items-center gap-2">
          <KeyRound size={17} className="shrink-0 text-[var(--accent)]" />
          <span className="text-base font-semibold text-[var(--text)]">
            模型 API
          </span>
          <span className="text-xs text-[var(--dim)]">
            {configured > 0
              ? `已配置 ${configured} 个外部平台`
              : "还没配置外部平台"}
          </span>
          <button
            type="button"
            aria-label="关闭模型 API"
            onClick={onClose}
            className="ml-auto flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <X size={16} />
          </button>
        </div>
        <p className="mb-3 text-xs leading-relaxed text-[var(--dim)]">
          默认用 Muse 内置生成，不用配任何东西。想用其他平台的模型（比如
          Seedance、Veo、可灵），点平台 logo 去官网注册拿 API Key，填回这里保存，再到生成节点的「生成引擎」里选它。Key
          只存在这台画布的服务端，页面上只显示尾号。
        </p>

        {/* Muse built-in: the default engine */}
        <Rise delay={0.05} y={10} className="mb-2.5 flex items-center gap-3 rounded-xl bg-[var(--glass-fill)] px-3 py-2.5 ring-1 ring-[var(--accent)]/60">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)] text-[var(--on-accent)]">
            <Sparkles size={20} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
              Muse 内置
              <span className="rounded-md bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--on-accent)]">
                默认
              </span>
            </span>
            <span className="block text-xs leading-snug text-[var(--dim)]">
              图片 + 视频 + 预演台规划，开箱即用，不用填 Key
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--accent)]">
            <Check size={14} /> 使用中
          </span>
        </Rise>

        {loading ? (
          <p className="flex items-center gap-2 py-4 text-xs text-[var(--dim)]">
            <Loader2 size={13} className="animate-spin" /> 正在读取平台列表…
          </p>
        ) : (
          <Stagger delay={0.08} step={0.03} className="grid gap-2.5 sm:grid-cols-2">
            {providers.map((p) => {
              const expanded = expandedId === p.presetId;
              const draft = drafts[p.presetId];
              const message = messages[p.presetId];
              const busy = busyId === p.presetId;
              const logo = failedLogos[p.presetId]
                ? undefined
                : logoForProvider(p);
              const onLogoError = () =>
                setFailedLogos((prev) => ({ ...prev, [p.presetId]: true }));
              return (
                <Item key={p.presetId} className="min-w-0">
                <div className="h-full rounded-xl bg-[var(--glass-fill)] p-3 ring-1 ring-transparent transition-[box-shadow,background-color] duration-300 hover:bg-[var(--glass-fill-hover)] hover:ring-[var(--glass-border)]">
                  <div className="flex items-start gap-3">
                    {logo && p.siteUrl ? (
                      <a
                        href={p.siteUrl}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`打开 ${p.name} 官网`}
                        title={`${p.name} 官网`}
                        className="block h-11 w-11 shrink-0 overflow-hidden rounded-xl ring-1 ring-black/10 transition hover:opacity-85"
                      >
                        <img
                          src={logo}
                          alt={`${p.name} logo`}
                          className="h-full w-full object-cover"
                          draggable={false}
                          onError={onLogoError}
                        />
                      </a>
                    ) : logo ? (
                      <span className="block h-11 w-11 shrink-0 overflow-hidden rounded-xl ring-1 ring-black/10">
                        <img
                          src={logo}
                          alt={`${p.config?.name ?? p.name} logo`}
                          className="h-full w-full object-cover"
                          draggable={false}
                          onError={onLogoError}
                        />
                      </span>
                    ) : (
                      <span
                        aria-hidden
                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-[13px] font-bold tracking-tight"
                        style={{ background: p.brand.bg, color: p.brand.fg }}
                      >
                        {p.brand.mark}
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-[var(--text)]">
                          {p.config?.name ?? p.name}
                        </span>
                        <ChannelChip name="图片" status={p.adaptation.image} />
                        <ChannelChip name="视频" status={p.adaptation.video} />
                        <ChannelChip name="文本" status={p.adaptation.text} />
                        {p.config && (
                          <span className="flex items-center gap-0.5 rounded-md bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--on-accent)]">
                            <Check size={10} /> 已配置 {p.config.keyMasked}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
                        {p.tagline}
                      </p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--dim)]">
                        适配审计：{p.adaptation.note}
                      </p>
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {p.siteUrl && (
                    <a
                      href={p.siteUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`${p.name} 官网`}
                      className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill-hover)] px-2.5 text-xs font-medium text-[var(--text)] hover:opacity-85"
                    >
                      官网 <ExternalLink size={12} />
                    </a>
                    )}
                    {p.keyUrl && (
                    <a
                      href={p.keyUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`去 ${p.name} 获取 API Key`}
                      className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill-hover)] px-2.5 text-xs font-medium text-[var(--text)] hover:opacity-85"
                    >
                      <KeyRound size={12} /> 获取 Key
                    </a>
                    )}
                    <button
                      type="button"
                      aria-label={`${expanded ? "收起" : "配置"} ${p.name}`}
                      aria-expanded={expanded}
                      onClick={() => toggleExpand(p)}
                      className={`ml-auto flex h-8 items-center rounded-lg px-3 text-xs font-semibold ${
                        expanded
                          ? "bg-[var(--glass-fill-hover)] text-[var(--text)]"
                          : "bg-[var(--accent)] text-[var(--on-accent)]"
                      }`}
                    >
                      {expanded ? "收起" : p.config ? "修改配置" : "填 Key 配置"}
                    </button>
                  </div>

                  <Expand open={expanded && !!draft}>
                    {draft && (
                    <div className="mt-3 space-y-2.5 border-t border-[var(--divider)] pt-3">
                      <div>
                        <label className={labelCls} htmlFor={`prov-name-${p.presetId}`}>
                          显示名称
                        </label>
                        <input
                          {...FIELDS.saveProvider.name}
                          id={`prov-name-${p.presetId}`}
                          aria-label={`${p.name} 显示名称`}
                          value={draft.name}
                          onChange={(e) =>
                            patchDraft(p.presetId, { name: e.target.value })
                          }
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className={labelCls} htmlFor={`prov-base-${p.presetId}`}>
                          Base URL
                        </label>
                        <input
                          {...FIELDS.saveProvider.baseUrl}
                          id={`prov-base-${p.presetId}`}
                          aria-label={`${p.name} Base URL`}
                          value={draft.baseUrl}
                          onChange={(e) =>
                            patchDraft(p.presetId, { baseUrl: e.target.value })
                          }
                          placeholder={p.defaultBaseUrl}
                          autoCapitalize="off"
                          autoCorrect="off"
                          spellCheck={false}
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className={labelCls} htmlFor={`prov-key-${p.presetId}`}>
                          API Key{p.keyHint ? `（${p.keyHint}）` : ""}
                        </label>
                        <input
                          {...FIELDS.saveProvider.apiKey}
                          id={`prov-key-${p.presetId}`}
                          aria-label={`${p.name} API Key`}
                          type="password"
                          value={draft.apiKey}
                          onChange={(e) =>
                            patchDraft(p.presetId, { apiKey: e.target.value })
                          }
                          placeholder={
                            p.config
                              ? `已保存 ${p.config.keyMasked}，留空不改`
                              : "粘贴从官网拿到的 Key"
                          }
                          autoCapitalize="off"
                          autoCorrect="off"
                          spellCheck={false}
                          autoComplete="off"
                          className={inputCls}
                        />
                      </div>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {p.supportsImage && (
                          <div>
                            <label
                              className={labelCls}
                              htmlFor={`prov-img-${p.presetId}`}
                            >
                              {p.presetId === "runninghub"
                                ? "图片工作流（workflowId:节点Id:字段名）"
                                : p.presetId === "comfy"
                                  ? "图片工作流 JSON（API 格式）"
                                  : p.presetId === "liblib"
                                    ? "模板 templateUuid"
                                    : "图片模型"}
                            </label>
                            <input
                              {...FIELDS.saveProvider.imageModel}
                              id={`prov-img-${p.presetId}`}
                              aria-label={`${p.name} 图片模型`}
                              value={draft.imageModel}
                              onChange={(e) =>
                                patchDraft(p.presetId, {
                                  imageModel: e.target.value,
                                })
                              }
                              placeholder={p.defaultImageModel}
                              autoCapitalize="off"
                              autoCorrect="off"
                              spellCheck={false}
                              className={inputCls}
                            />
                          </div>
                        )}
                        {p.supportsVideo && (
                          <div>
                            <label
                              className={labelCls}
                              htmlFor={`prov-vid-${p.presetId}`}
                            >
                              {p.presetId === "runninghub"
                                ? "视频工作流（workflowId:节点Id:字段名）"
                                : p.presetId === "comfy"
                                  ? "视频工作流 JSON（API 格式）"
                                  : "视频模型"}
                            </label>
                            <input
                              {...FIELDS.saveProvider.videoModel}
                              id={`prov-vid-${p.presetId}`}
                              aria-label={`${p.name} 视频模型`}
                              value={draft.videoModel}
                              onChange={(e) =>
                                patchDraft(p.presetId, {
                                  videoModel: e.target.value,
                                })
                              }
                              placeholder={p.defaultVideoModel}
                              autoCapitalize="off"
                              autoCorrect="off"
                              spellCheck={false}
                              className={inputCls}
                            />
                          </div>
                        )}
                      </div>
                      {p.supportsText && (
                        <div className="mt-2.5">
                          <label
                            className={labelCls}
                            htmlFor={`prov-text-${p.presetId}`}
                          >
                            文本模型（3D 预演台规划用）
                          </label>
                          <input
                            {...FIELDS.saveProvider.textModel}
                            id={`prov-text-${p.presetId}`}
                            aria-label={`${p.name} 文本模型`}
                            value={draft.textModel}
                            onChange={(e) =>
                              patchDraft(p.presetId, {
                                textModel: e.target.value,
                              })
                            }
                            placeholder={p.defaultTextModel || "如 deepseek-chat"}
                            autoCapitalize="off"
                            autoCorrect="off"
                            spellCheck={false}
                            className={inputCls}
                          />
                        </div>
                      )}
                      {p.note && (
                        <p className="text-[11px] leading-relaxed text-[var(--dim)]">
                          {p.note}
                        </p>
                      )}
                      {message && (
                        <Rise key={message.text} y={4}>
                          <p
                            className={`text-xs leading-relaxed ${
                              message.ok
                                ? "text-[var(--accent)]"
                                : "text-[var(--error-text)]"
                            }`}
                          >
                            {message.text}
                          </p>
                        </Rise>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          aria-label={`保存 ${p.name} 配置`}
                          disabled={busy}
                          onClick={() => void save(p)}
                          className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-40"
                        >
                          {busy && <Loader2 size={14} className="animate-spin" />}
                          保存
                        </button>
                        <button
                          type="button"
                          aria-label={`测试 ${p.name} 连接`}
                          disabled={busy || !p.config}
                          title={p.config ? undefined : "先保存配置再测试"}
                          onClick={() => void test(p)}
                          className="flex h-9 items-center rounded-lg bg-[var(--glass-fill-hover)] px-3 text-sm font-medium text-[var(--text)] disabled:opacity-40"
                        >
                          测试连接
                        </button>
                        {p.config &&
                          (confirmDeleteId === p.presetId ? (
                            <button
                              type="button"
                              aria-label={`确认删除 ${p.name} 配置`}
                              disabled={busy}
                              onClick={() => void remove(p)}
                              className="ml-auto flex h-9 items-center gap-1 rounded-lg bg-[var(--danger)] px-3 text-sm font-semibold text-white disabled:opacity-40"
                            >
                              <Trash2 size={14} /> 确认删除
                            </button>
                          ) : (
                            <button
                              type="button"
                              aria-label={`删除 ${p.name} 配置`}
                              disabled={busy}
                              onClick={() => setConfirmDeleteId(p.presetId)}
                              className="ml-auto flex h-9 items-center gap-1 rounded-lg px-2.5 text-sm font-medium text-[var(--danger)] hover:bg-[var(--glass-fill)] disabled:opacity-40"
                            >
                              <Trash2 size={14} /> 删除
                            </button>
                          ))}
                      </div>
                    </div>
                    )}
                  </Expand>
                </div>
                </Item>
              );
            })}
          </Stagger>
        )}
    </Sheet>
  );
}
