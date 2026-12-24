// Canvas extras benchmarked from Pavo's public feature set, built
// with what this canvas can really do client-side:
// - 画布 Agent: one instruction -> background AI plan -> node graph.
// - Skill 广场: categorized creation templates with search, favorites
//   and user-saved custom skills (localStorage), plus a 风格库 that
//   appends a style anchor to a prompt.
// - 视频节点工具: 抽帧 / 逐帧拉片（抽帧组）/ 片段截取 / 音视频分离 /
//   顺序合成导出， all done by playing the media through
//   captureStream + MediaRecorder in the browser (realtime; MP4
//   where the recorder supports it, else WebM transcoded to MP4
//   on the server — see mp4.ts).

import { useEffect, useMemo, useRef, useState } from "react";
import {
Bot,
Loader2,
Palette,
Plus,
Search,
Send,
Star,
Trash2,
Wand2,
X,
} from "lucide-react";
import { api } from "./api";
import {
DRAMA_SKILL_DESC,
DRAMA_SKILL_NAME,
DRAMA_SKILL_RULES,
} from "../../server/src/drama-skill";
import type { ProviderEntry } from "./ProvidersPanel";
import {
Item,
PillTab,
Rise,
Sheet,
Stagger,
} from "./motion-ui";

// ---- Skill 广场 + 风格库 ---------------------------------------------------

export interface Skill {
  name: string;
  cat: string;
  desc: string;
  prompt: string;
}

export const SKILL_CATALOG: Skill[] = [
  // The 短剧 Agent invokes this skill automatically on every plan
  // and every segment prompt (server/src/drama-skill.ts is the
  // single source); listed here so it can also be used directly.
  { name: DRAMA_SKILL_NAME, cat: "影视短剧", desc: DRAMA_SKILL_DESC, prompt: DRAMA_SKILL_RULES },
  { name: "一镜到底广告", cat: "商业广告", desc: "产品穿屏转场 + 环绕运镜", prompt: "一支一镜到底产品广告：产品特写开场，镜头穿过产品表面转场到使用场景，环绕展示质感，最后定格品牌画面，全程无剪切感" },
  { name: "电商主图", cat: "商业广告", desc: "一图一个卖点", prompt: "电商产品主图：产品居中、真实生活场景、自然光，一图只讲一个卖点，画面干净高级" },
  { name: "电商场景图", cat: "商业广告", desc: "产品融入生活场景", prompt: "电商产品场景图：产品放在真实使用场景中，人物手部自然入画，自然光，突出使用氛围" },
  { name: "节日海报", cat: "商业广告", desc: "节日氛围视觉", prompt: "节日主题海报视觉：主体居中，节日元素环绕，留白给标题，色彩喜庆但克制" },
  { name: "选角导演", cat: "影视短剧", desc: "角色三视图锚定", prompt: "生成角色三视图展板：正面、侧面、背面，同一角色同一服装同一发型，纯色背景，全身" },
  { name: "站位图白模预演", cat: "影视短剧", desc: "先预演走位运镜", prompt: "两人相向走近停下对峙，镜头过肩缓推，最后停在两人中景" },
  { name: "御剑飞行预演", cat: "影视短剧", desc: "大范围运动镜头", prompt: "御剑飞行绕过石峰，镜头身后低位跟拍，拉高绕到正面，最后面部近景" },
  { name: "双人对峙", cat: "影视短剧", desc: "纵深空间走位", prompt: "长廊里两人相向走近停下对峙，镜头从一人肩后沿长廊缓推，停在两人中景" },
  { name: "情绪短片", cat: "影视短剧", desc: "胶片感氛围片", prompt: "胶片感情绪短片：暗调逆光，人物缓慢走过街道，镜头跟拍，氛围安静，不大笑不说话" },
  { name: "产品广告片", cat: "商业广告", desc: "特写到定格", prompt: "一支产品广告短片：产品特写开场，镜头环绕展示质感，最后定格品牌画面" },
  { name: "羊毛毡动画", cat: "动画游戏", desc: "手工质感定格", prompt: "羊毛毡定格动画风格：毛毡小人走过毛毡小镇，手工缝线质感，柔和光线，逐帧微动" },
  { name: "黏土动画", cat: "动画游戏", desc: "黏土定格风", prompt: "黏土定格动画风格：黏土角色在黏土场景里行动，手指捏痕可见，色彩明快" },
  { name: "AI 战斗导演", cat: "动画游戏", desc: "动作场面分镜", prompt: "动作战斗短片：两人近身交锋，镜头快速横移跟随，招式有起承转合，最后定格对峙" },
  { name: "游戏角色立绘", cat: "动画游戏", desc: "角色设定图", prompt: "游戏角色立绘：全身站姿，服装细节完整，纯色背景，设定图质感" },
  { name: "知识科普", cat: "科普教学", desc: "概念可视化", prompt: "知识科普短片关键帧：把抽象概念变成直观的实物比喻，画面简洁，主体明确" },
  { name: "历史场景复原", cat: "科普教学", desc: "时代氛围", prompt: "历史场景复原画面：时代建筑与服饰准确，自然光，纪录片质感，无现代元素" },
  { name: "美食特写", cat: "生活自媒体", desc: "食欲感镜头", prompt: "美食特写短片：热气升腾，镜头缓慢推近食物纹理，暖色光，食欲感拉满" },
  { name: "旅行大片", cat: "生活自媒体", desc: "航拍转场", prompt: "旅行大片：航拍海岸线开场，镜头俯冲转到人物背影望向远山，风吹衣角" },
  { name: "宠物日常", cat: "生活自媒体", desc: "治愈系", prompt: "宠物日常短片：小猫在窗边晒太阳伸懒腰，镜头缓慢推近，治愈安静" },
  { name: "穿搭展示", cat: "生活自媒体", desc: "全身转身展示", prompt: "穿搭展示短片：人物全身入画缓慢转身，服装版型清晰，背景干净，街拍感" },
  { name: "古风短剧", cat: "影视短剧", desc: "古装氛围", prompt: "古风短剧关键帧：古装人物立于庭院回廊，衣袂微动，雾气与逆光，电影感构图" },
  { name: "都市夜景", cat: "生活自媒体", desc: "霓虹雨夜", prompt: "都市雨夜短片：霓虹倒映湿地面，人物撑伞走过便利店，镜头跟拍，氛围感" },
  { name: "品牌发布会", cat: "商业广告", desc: "科技感揭幕", prompt: "品牌发布会视觉：暗场中产品被光束揭幕，镜头缓慢环绕，科技感高级" },
  { name: "分镜灯光布局", cat: "影视短剧", desc: "布光参考", prompt: "分镜灯光参考图：同一场景三种布光对比（逆光/侧光/顶光），人物站位不变" },
];

export const STYLE_PRESETS: { name: string; prompt: string }[] = [
  { name: "写实电影感", prompt: "写实电影感，浅景深，自然光影" },
  { name: "胶片复古", prompt: "胶片质感，轻微柔焦，暗调逆光，颗粒感" },
  { name: "动漫风", prompt: "精细日系动漫插画风，线条干净，色彩明快" },
  { name: "古风仙侠", prompt: "古风仙侠，雾气缭绕，衣袂飘动，青白配色" },
  { name: "赛博朋克", prompt: "赛博朋克，霓虹光影，雨夜街道，青品红配色" },
  { name: "羊毛毡", prompt: "羊毛毡手工质感，缝线可见，柔和光线" },
  { name: "黏土定格", prompt: "黏土定格动画质感，捏痕可见，色彩明快" },
  { name: "水墨国风", prompt: "水墨国风，留白构图，墨色晕染" },
  { name: "极简高级", prompt: "极简高级，干净克制，大面积留白" },
  { name: "港风复古", prompt: "港风复古，暖黄灯光，霓虹招牌，胶片色调" },
];

const FAV_KEY = "wu-xian-hua-bu-skill-favs";
const CUSTOM_KEY = "wu-xian-hua-bu-custom-skills";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

interface SkillPanelProps {
  onClose: () => void;
  /** Fill the home/canvas prompt with this skill's prompt. */
  onUse: (skill: Skill) => void;
  /** Append a style anchor to the selected gen node's prompt. */
  onStyle: (style: { name: string; prompt: string }) => void;
  hasGenSelected: boolean;
}

export function SkillPanel(props: SkillPanelProps) {
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState("全部");
  const [favs, setFavs] = useState<string[]>(() => readJson(FAV_KEY, []));
  const [custom, setCustom] = useState<Skill[]>(() => readJson(CUSTOM_KEY, []));
  const [newName, setNewName] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const cats = useMemo(
    () => ["全部", "收藏", ...Array.from(new Set(SKILL_CATALOG.map((s) => s.cat))), "我的"],
    [],
  );
  const all = [...custom, ...SKILL_CATALOG];
  const shown = all.filter((s) => {
    if (cat === "收藏" && !favs.includes(s.name)) return false;
    if (cat === "我的" && !custom.some((c) => c.name === s.name)) return false;
    if (cat !== "全部" && cat !== "收藏" && cat !== "我的" && s.cat !== cat)
      return false;
    const q = query.trim();
    return !q || `${s.name}${s.desc}${s.prompt}`.includes(q);
  });
  const toggleFav = (name: string) => {
    const next = favs.includes(name)
      ? favs.filter((f) => f !== name)
      : [...favs, name];
    setFavs(next);
    try {
      window.localStorage.setItem(FAV_KEY, JSON.stringify(next));
    } catch {
      // Session-only favorites.
    }
  };
  const saveCustom = () => {
    if (!newName.trim() || !newPrompt.trim()) return;
    const next = [
      { name: newName.trim(), cat: "我的", desc: "自定义 Skill", prompt: newPrompt.trim() },
      ...custom.filter((c) => c.name !== newName.trim()),
    ];
    setCustom(next);
    setNewName("");
    setNewPrompt("");
    try {
      window.localStorage.setItem(CUSTOM_KEY, JSON.stringify(next));
    } catch {
      // Session-only.
    }
  };
  const deleteCustom = (name: string) => {
    const next = custom.filter((c) => c.name !== name);
    setCustom(next);
    try {
      window.localStorage.setItem(CUSTOM_KEY, JSON.stringify(next));
    } catch {
      // Session-only.
    }
  };

  return (
    <Sheet
      label="Skill 广场"
      backdropClassName="fixed inset-0 z-40 flex items-end justify-center bg-black/55 sm:items-center sm:p-4"
      panelClassName="glass flex max-h-[94dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl sm:rounded-3xl"
    >
        <div className="flex items-center gap-2 border-b border-[var(--divider)] px-4 py-3">
          <Wand2 size={18} className="text-[var(--accent)]" />
          <p className="flex-1 font-semibold">Skill 广场</p>
          <button
            type="button"
            aria-label="关闭 Skill 广场"
            onClick={props.onClose}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <X size={17} />
          </button>
        </div>
        <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <div className="relative">
            <Search
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dim)]"
            />
            <input
              aria-label="搜索 Skill"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 Skill，如：广告 / 三视图 / 动画"
              className="w-full rounded-full bg-[var(--input-bg)] py-2.5 pl-9 pr-3 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] placeholder:text-[var(--dim)]"
            />
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {cats.map((c) => (
              <PillTab
                key={c}
                ariaLabel={`分类：${c}`}
                ariaPressed={cat === c}
                active={cat === c}
                pillId="skill-cat"
                pillClassName="bg-[var(--accent)]"
                onClick={() => setCat(c)}
                className={`h-8 rounded-full px-3 text-xs font-medium transition-colors ${
                  cat === c
                    ? "text-[var(--on-accent)]"
                    : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                }`}
              >
                {c}
              </PillTab>
            ))}
          </div>

          <Stagger step={0.03} className="mt-4 grid gap-2 sm:grid-cols-2">
            {shown.map((s) => (
              <Item key={s.name} layout className="min-w-0">
              <div className="card-lift h-full rounded-2xl bg-[var(--glass-fill)] p-3 ring-1 ring-transparent hover:ring-[var(--glass-border)]">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{s.name}</p>
                    <p className="text-xs text-[var(--dim)]">
                      {s.cat} · {s.desc}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label={`${favs.includes(s.name) ? "取消收藏" : "收藏"} Skill ${s.name}`}
                    onClick={() => toggleFav(s.name)}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill-hover)]"
                  >
                    <Star
                      size={15}
                      className={
                        favs.includes(s.name)
                          ? "fill-[var(--accent)] text-[var(--accent)]"
                          : ""
                      }
                    />
                  </button>
                  {custom.some((c) => c.name === s.name) && (
                    <button
                      type="button"
                      aria-label={`删除自定义 Skill ${s.name}`}
                      onClick={() => deleteCustom(s.name)}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill-hover)] hover:text-[var(--danger)]"
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
                <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-[var(--dim)]">
                  {s.prompt}
                </p>
                <button
                  type="button"
                  aria-label={`使用 Skill ${s.name}`}
                  onClick={() => props.onUse(s)}
                  className="mt-2 flex h-9 w-full items-center justify-center rounded-lg bg-[var(--accent)] text-sm font-semibold text-[var(--on-accent)]"
                >
                  用这个 Skill
                </button>
              </div>
              </Item>
            ))}
            {!shown.length && (
              <p className="text-sm text-[var(--dim)]">
                没有匹配的 Skill，换个关键词，或在下面新建自己的。
              </p>
            )}
          </Stagger>

          <h3 className="mb-2 mt-6 flex items-center gap-1.5 font-semibold">
            <Palette size={16} className="text-[var(--accent)]" /> 风格库
          </h3>
          <p className="mb-2 text-xs text-[var(--dim)]">
            {props.hasGenSelected
              ? "点一个风格，追加到当前选中生成节点的提示词"
              : "先在画布选中一个生成节点，再点风格追加到它的提示词"}
          </p>
          <Stagger step={0.03} className="flex flex-wrap gap-1.5">
            {STYLE_PRESETS.map((s) => (
              <Item key={s.name}>
              <button
                key={s.name}
                type="button"
                aria-label={`应用风格：${s.name}`}
                disabled={!props.hasGenSelected}
                onClick={() => props.onStyle(s)}
                className="h-9 rounded-full bg-[var(--glass-fill)] px-3.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
              >
                {s.name}
              </button>
              </Item>
            ))}
          </Stagger>

          <h3 className="mb-2 mt-6 font-semibold">新建我的 Skill</h3>
          <input
            aria-label="自定义 Skill 名称"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Skill 名称，如：我的产品广告公式"
            className="mb-2 w-full rounded-lg bg-[var(--input-bg)] px-3 py-2 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] placeholder:text-[var(--dim)]"
          />
          <textarea
            aria-label="自定义 Skill 提示词"
            value={newPrompt}
            rows={3}
            onChange={(e) => setNewPrompt(e.target.value)}
            placeholder="提示词模板，点「用这个 Skill」时填入输入框"
            className="w-full resize-y rounded-lg bg-[var(--input-bg)] px-3 py-2 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] placeholder:text-[var(--dim)]"
          />
          <button
            type="button"
            aria-label="保存自定义 Skill"
            disabled={!newName.trim() || !newPrompt.trim()}
            onClick={saveCustom}
            className="mt-2 flex h-10 items-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-4 text-sm font-semibold text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
          >
            <Plus size={15} /> 保存 Skill
          </button>
        </div>
    </Sheet>
  );
}

// ---- 画布 Agent ------------------------------------------------------------

export interface AgentPlanNode {
  key: string;
  kind: "text" | "image" | "video";
  label: string;
  prompt: string;
  aspect: string;
}
export interface AgentPlan {
  reply: string;
  nodes: AgentPlanNode[];
  edges: { from: string; to: string }[];
}

interface AgentPanelProps {
  providers: ProviderEntry[];
  /** Short description of nodes already on the canvas. */
  context: string;
  onClose: () => void;
  onApply: (plan: AgentPlan) => void;
}

export function AgentPanel(props: AgentPanelProps) {
  const [instruction, setInstruction] = useState("");
  const [providerId, setProviderId] = useState<number | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reply, setReply] = useState<string | null>(null);
  const textProviders = props.providers.filter(
    (p) => p.config && p.supportsText,
  );
  const applyRef = useRef(props.onApply);
  applyRef.current = props.onApply;

  useEffect(() => {
    if (!jobId || !planning) return;
    let stop = false;
    const tick = async () => {
      try {
        const job = await api.getAiPlanJob({ jobId });
        if (stop) return;
        if (job.status === "done" && job.result) {
          const plan = JSON.parse(job.result) as AgentPlan;
          setPlanning(false);
          setReply(plan.reply);
          applyRef.current(plan);
        } else if (job.status === "failed") {
          setError(job.error ?? "Agent 规划失败，再试一次");
          setPlanning(false);
        }
      } catch {
        // Next tick retries.
      }
    };
    const t = window.setInterval(() => void tick(), 3500);
    void tick();
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [jobId, planning]);

  const send = async () => {
    const text = instruction.trim();
    if (text.length < 2) {
      setError("先告诉 Agent 想做什么，如：给这个产品做一条 10 秒广告片");
      return;
    }
    setError(null);
    setReply(null);
    setPlanning(true);
    try {
      const job = await api.startAiPlan({
        kind: "agent",
        payload: JSON.stringify({ instruction: text, context: props.context }),
        providerId,
      });
      if (job.status === "failed") {
        setError(job.error ?? "Agent 启动失败");
        setPlanning(false);
        return;
      }
      setJobId(job.jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Agent 启动失败");
      setPlanning(false);
    }
  };

  return (
    <Sheet
      label="画布 Agent"
      backdropClassName="fixed inset-0 z-40 flex items-end justify-center bg-black/55 sm:items-center sm:p-4"
      panelClassName="glass flex w-full max-w-lg flex-col overflow-hidden rounded-t-3xl sm:rounded-3xl"
    >
        <div className="flex items-center gap-2 border-b border-[var(--divider)] px-4 py-3">
          <Bot size={18} className="text-[var(--accent)]" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">画布 Agent</p>
            <p className="truncate text-xs text-[var(--dim)]">
              一句话指挥，它把文本/生图/生视频节点链摆到画布上
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭画布 Agent"
            onClick={props.onClose}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <X size={17} />
          </button>
        </div>
        <div className="px-4 py-4 pb-safe">
          <textarea
            aria-label="给画布 Agent 的指令"
            value={instruction}
            rows={4}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="例：做一条耳机广告片——先角色/产品三视图，再关键帧，最后 10 秒视频，干净科技感"
            className="w-full resize-y rounded-xl bg-[var(--input-bg)] px-3 py-2.5 text-sm leading-relaxed text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] placeholder:text-[var(--dim)]"
          />
          <div className="mt-3 flex items-center gap-2">
            <select
              aria-label="Agent 规划模型"
              value={providerId ?? ""}
              onChange={(e) =>
                setProviderId(e.target.value ? Number(e.target.value) : null)
              }
              className="h-10 min-w-0 flex-1 rounded-full bg-[var(--input-bg)] px-3 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)]"
            >
              <option value="">✦ Muse 内置</option>
              {textProviders.map((p) => (
                <option key={p.presetId} value={p.config?.id}>
                  ✦ {p.config?.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label="发送给画布 Agent"
              disabled={planning}
              onClick={() => void send()}
              className="flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-[var(--accent)] px-5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
            >
              {planning ? (
                <>
                  <Loader2 size={15} className="animate-spin" /> 规划中…
                </>
              ) : (
                <>
                  <Send size={15} /> 发送
                </>
              )}
            </button>
          </div>
          {planning && (
            <Rise y={6}>
            <p className="mt-3 text-sm text-[var(--dim)]">
              Agent 正在拆任务、排节点链，约 1 分钟，摆好会自动出现在画布上。
            </p>
            </Rise>
          )}
          {reply && !planning && (
            <Rise y={6}>
              <p className="mt-3 rounded-lg bg-[var(--glass-fill)] px-3 py-2 text-sm text-[var(--text)]">
                {reply}
              </p>
            </Rise>
          )}
          {error && (
            <Rise y={6}>
              <p className="mt-3 rounded-lg bg-[var(--notice-bg)] px-3 py-2 text-sm text-[var(--notice-text)]">
                {error}
              </p>
            </Rise>
          )}
        </div>
    </Sheet>
  );
}

// ---- 视频节点工具 ----------------------------------------------------------

interface CapturableVideo extends HTMLVideoElement {
  captureStream?: () => MediaStream;
  mozCaptureStream?: () => MediaStream;
}

function loadVideo(url: string): Promise<CapturableVideo> {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video") as CapturableVideo;
    v.playsInline = true;
    // Metadata only: preload="auto" buffers the whole clip in memory
    // before we even seek/play — with several segments that starves
    // the WebView. Playback streams what it needs.
    v.preload = "metadata";
    v.crossOrigin = "anonymous";
    const timer = window.setTimeout(
      () => reject(new Error("视频读取超时")),
      20000,
    );
    v.onloadedmetadata = () => {
      window.clearTimeout(timer);
      resolve(v);
    };
    v.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error("视频读取失败"));
    };
    v.src = url;
  });
}

function seekTo(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, 4000);
    v.onseeked = () => {
      window.clearTimeout(timer);
      resolve();
    };
    v.currentTime = t;
  });
}

/** Release a detached video element's decoder/buffers promptly
 * instead of leaving it for GC — on a phone WebView each lingering
 * element holds a decode pipeline. */
function disposeVideo(v: HTMLVideoElement) {
  try {
    v.pause();
    v.removeAttribute("src");
    v.load();
  } catch {
    // Best-effort release.
  }
}

function frameFile(
  v: HTMLVideoElement,
  name: string,
  maxEdge = 1280,
  quality = 0.85,
): Promise<File> {
  // Cap the frame's long edge: a native-res frame canvas (1080p+
  // RGBA) plus its JPEG blob was a needless memory spike when the
  // frame only feeds a reference upload or a thumbnail.
  const srcW = v.videoWidth || 640;
  const srcH = v.videoHeight || 360;
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(srcW * scale));
  canvas.height = Math.max(1, Math.round(srcH * scale));
  const g = canvas.getContext("2d");
  if (!g) return Promise.reject(new Error("抽帧失败"));
  g.drawImage(v, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) =>
        b
          ? resolve(new File([b], name, { type: "image/jpeg" }))
          : reject(new Error("抽帧失败")),
      "image/jpeg",
      quality,
    ),
  );
}

/** 抽帧： one frame at `timeSec` (default: middle) as an image File,
 * long edge capped (default 1280; thumbnails pass a smaller cap). */
export async function extractFrame(
  url: string,
  timeSec?: number,
  maxEdge = 1280,
): Promise<File> {
  const v = await loadVideo(url);
  try {
    const t =
      timeSec ?? Math.min(0.5, (v.duration || 1) / 2);
    await seekTo(v, Math.max(0, Math.min(t, (v.duration || 1) - 0.05)));
    return await frameFile(v, "抽帧.jpg", maxEdge);
  } finally {
    disposeVideo(v);
  }
}

/** 逐帧拉片： `count` evenly spaced frames as image Files. */
export async function extractFrames(
  url: string,
  count: number,
): Promise<File[]> {
  const v = await loadVideo(url);
  try {
    const dur = v.duration || 1;
    const files: File[] = [];
    for (let i = 0; i < count; i++) {
      const t = (dur * (i + 0.5)) / count;
      await seekTo(v, Math.min(t, dur - 0.05));
      files.push(await frameFile(v, `拉片-${i + 1}.jpg`));
    }
    return files;
  } finally {
    disposeVideo(v);
  }
}

function recorderMime(): string {
  // MP4 (H.264 + AAC) first: every exported/downloaded video must
  // be MP4, and where the recorder can encode it directly (Safari,
  // newer Chrome) no server transcode is needed at all. The WebM
  // fallbacks are transcoded to MP4 on the server after upload
  // (see mp4.ts) — VP8 before VP9 there because realtime SOFTWARE
  // VP9 at 540x960 saturates cores alongside source decode +
  // canvas compositing, a concat-time WebView kill contributor.
  const candidates = [
    'video/mp4;codecs="avc1.640028,mp4a.40.2"',
    "video/mp4;codecs=avc1,mp4a.40.2",
    "video/mp4",
    "video/webm;codecs=vp8,opus",
    "video/webm",
    "video/webm;codecs=vp9,opus",
  ];
  return candidates.find((c) => MediaRecorder.isTypeSupported(c)) ?? "";
}

/** Base MIME without codec parameters ("video/webm;codecs=vp9,opus"
 * -> "video/webm"). Recorded Files must carry this form: the upload
 * actions accept exact base types only, and the download extension
 * is derived from it — a WebM recording named .mp4 misleads players. */
function baseMime(mime: string, fallback = "video/webm"): string {
  return mime.split(";")[0]?.trim() || fallback;
}

function extForMime(mime: string): string {
  const base = baseMime(mime);
  if (base === "video/mp4" || base === "audio/mp4") return "mp4";
  if (base === "video/quicktime") return "mov";
  return "webm";
}

/** Reject as soon as `signal` aborts, even while `promise` (a video
 * load, a play() call) is still pending. */
function withAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException("已停止拼接", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(new DOMException("已停止拼接", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Record a playing video element's stream for [start,end]. */
async function recordSegment(
  url: string,
  start: number,
  end: number,
  audioOnly: boolean,
  onProgress?: (label: string) => void,
): Promise<File> {
  const v = await loadVideo(url);
  const dur = v.duration || 0;
  const from = Math.max(0, Math.min(start, dur));
  const to = Math.max(from + 0.2, Math.min(end, dur || end));
  await seekTo(v, from);
  const capture = v.captureStream ?? v.mozCaptureStream;
  if (!capture) throw new Error("这个浏览器不支持视频截取/分离");
  const stream = capture.call(v);
  const tracks = audioOnly
    ? stream.getAudioTracks()
    : stream.getTracks();
  if (!tracks.length) {
    throw new Error(audioOnly ? "这个视频没有音轨" : "读不到视频流");
  }
  const recStream = new MediaStream(tracks);
  const mime = audioOnly
    ? MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm"
    : recorderMime();
  const rec = new MediaRecorder(
    recStream,
    mime ? { mimeType: mime } : undefined,
  );
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  const done = new Promise<void>((resolve) => {
    rec.onstop = () => resolve();
  });
  v.muted = false;
  v.volume = 0;
  rec.start(250);
  await v.play();
  const startedAt = Date.now();
  await new Promise<void>((resolve) => {
    const check = window.setInterval(() => {
      onProgress?.(
        `处理中 ${Math.min(to - from, (Date.now() - startedAt) / 1000).toFixed(0)}/${(to - from).toFixed(0)} 秒`,
      );
      if (v.currentTime >= to || v.ended) {
        window.clearInterval(check);
        resolve();
      }
    }, 200);
  });
  disposeVideo(v);
  rec.stop();
  await done;
  const type = audioOnly ? "audio/webm" : baseMime(mime);
  return new File(
    [new Blob(chunks, { type })],
    audioOnly ? "分离音频.webm" : `截取片段.${extForMime(type)}`,
    { type },
  );
}

/** 片段截取： record [start,end] seconds into a new video File. */
export function trimVideo(
  url: string,
  start: number,
  end: number,
  onProgress?: (label: string) => void,
): Promise<File> {
  return recordSegment(url, start, end, false, onProgress);
}

/** 音视频分离： record only the audio track into an audio File. */
export async function extractAudio(
  url: string,
  onProgress?: (label: string) => void,
): Promise<File> {
  const v = await loadVideo(url);
  return recordSegment(url, 0, v.duration || 0, true, onProgress);
}

/** Average luminance (0-255) of the video's current frame, sampled
 * on a tiny shared canvas. Null when the frame cannot be read
 * (not decoded yet, tainted) — callers then skip black-trimming
 * rather than guess. */
const lumCanvas =
  typeof document !== "undefined" ? document.createElement("canvas") : null;
if (lumCanvas) {
  lumCanvas.width = 32;
  lumCanvas.height = 18;
}
function frameLuminance(v: HTMLVideoElement): number | null {
  if (!lumCanvas || v.readyState < 2 || !v.videoWidth) return null;
  const g = lumCanvas.getContext("2d", { willReadFrequently: true });
  if (!g) return null;
  try {
    g.drawImage(v, 0, 0, lumCanvas.width, lumCanvas.height);
    const data = g.getImageData(0, 0, lumCanvas.width, lumCanvas.height).data;
    let sum = 0;
    let n = 0;
    for (let i = 0; i < data.length; i += 16) {
      sum +=
        0.2126 * (data[i] ?? 0) +
        0.7152 * (data[i + 1] ?? 0) +
        0.0722 * (data[i + 2] ?? 0);
      n++;
    }
    return n ? sum / n : null;
  } catch {
    return null;
  }
}

/** A segment prepared for hard-cut stitching: loaded, seeked past
 * any pure-black head frames (a generated clip that fades in from
 * black), paused on its first real frame so playback — and the
 * picture switch — is instant when its turn comes. */
interface PreparedClip {
  v: CapturableVideo;
  startAt: number;
}

async function prepareClip(url: string): Promise<PreparedClip> {
  const v = await loadVideo(url);
  v.preload = "auto";
  // Find the first non-black frame within the first 0.9s. The
  // threshold is near-pure-black only: a legitimately dark night
  // scene stays, a fade-from-black head is skipped so the stitch
  // never shows a black curtain between segments.
  let startAt = 0;
  for (const t of [0, 0.15, 0.3, 0.45, 0.6, 0.75, 0.9]) {
    if (v.duration && t >= v.duration - 0.2) break;
    await seekTo(v, t);
    const lum = frameLuminance(v);
    if (lum == null || lum >= 8) {
      startAt = t;
      break;
    }
    startAt = t;
  }
  if (v.currentTime > startAt + 0.05) await seekTo(v, startAt);
  v.pause();
  return { v, startAt };
}

/** 顺序合成导出（直接拼接，无黑幕）: play the videos back-to-back
 * into one canvas and record it, hard-cut style — the next segment
 * is preloaded and seeked to its first real frame while the
 * current one plays, the canvas keeps showing the current picture
 * until the next segment's first frame is drawable, and pure-black
 * head/tail frames inside a segment are trimmed. There is no
 * fade, no black frame and no load gap between segments: the
 * previous segment's last frame is followed directly by the next
 * segment's first frame. Audio is routed through an AudioContext
 * into the recording only (never the speakers), so dialogue
 * survives the concat without blasting the room; if the audio
 * graph cannot be built the clips fall back to muted
 * picture-only. Realtime; the recorder prefers MP4 (H.264+AAC)
 * and falls back to WebM, which the upload path transcodes to MP4
 * on the server — the File carries the real base MIME and
 * matching extension either way. Aborting `signal` stops playback
 * and recording immediately and rejects with an AbortError,
 * discarding the partial recording. This is a single-track concat
 * — true multi-track compositing stays 规划中. */
export async function concatVideos(
  urls: string[],
  onProgress?: (label: string) => void,
  signal?: AbortSignal,
  opts?: { maxEdge?: number },
): Promise<File> {
  if (urls.length < 2) throw new Error("至少选两个视频节点再合成");
  onProgress?.("准备拼接…");
  let prepared: PreparedClip | null = await withAbort(
    prepareClip(urls[0] ?? ""),
    signal,
  );
  // Cap the recording canvas at a 960 long edge (854 in low-memory
  // mode): a 1080p/4K source clip otherwise means a huge canvas +
  // recorder for the whole episode, a real WebView crash
  // contributor. Aspect is preserved; segments are letterbox-fit
  // below either way.
  const srcW = prepared.v.videoWidth || 1280;
  const srcH = prepared.v.videoHeight || 720;
  const capScale = Math.min(1, (opts?.maxEdge ?? 960) / Math.max(srcW, srcH));
  const W = Math.max(2, Math.round((srcW * capScale) / 2) * 2);
  const H = Math.max(2, Math.round((srcH * capScale) / 2) * 2);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("合成失败");
  /** Draw one frame. Returns false (and leaves the canvas showing
   * the previous segment's last frame) when this segment has no
   * drawable frame yet — the canvas is NEVER cleared to black
   * between segments, which is what read as a black curtain. */
  const drawFrame = (v: HTMLVideoElement): boolean => {
    if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) return false;
    const scale = Math.min(W / v.videoWidth, H / v.videoHeight);
    const w = v.videoWidth * scale;
    const h = v.videoHeight * scale;
    if (Math.abs(w - W) > 2 || Math.abs(h - H) > 2) {
      // Letterbox bars only when the segment's aspect really
      // differs, filled in the same frame as the picture.
      g.fillStyle = "#000";
      g.fillRect(0, 0, W, H);
    }
    g.drawImage(v, (W - w) / 2, (H - h) / 2, w, h);
    return true;
  };
  // First real frame onto the canvas BEFORE recording starts, so
  // the film opens on picture, not on the canvas's initial black.
  drawFrame(prepared.v);
  const canvasStream = canvas.captureStream(30);
  // One fixed audio track for the recorder; each clip's element
  // source feeds it in turn.
  let audioCtx: AudioContext | null = null;
  let audioDest: MediaStreamAudioDestinationNode | null = null;
  try {
    audioCtx = new AudioContext();
    await audioCtx.resume().catch(() => {});
    audioDest = audioCtx.createMediaStreamDestination();
    for (const track of audioDest.stream.getAudioTracks()) {
      canvasStream.addTrack(track);
    }
  } catch {
    audioCtx = null;
    audioDest = null;
  }
  const mime = recorderMime();
  // Bitrate scaled to the capped frame (~0.11 bits/px/frame):
  // the old fixed 8Mbps made an 80s episode an ~80MB in-memory
  // recording before upload even started — a guaranteed phone
  // OOM. 540×960 lands near 1.7Mbps, ~17MB for 80s.
  const videoBits = Math.round(
    Math.min(4_000_000, Math.max(1_200_000, W * H * 30 * 0.11)),
  );
  const rec = new MediaRecorder(
    canvasStream,
    mime
      ? { mimeType: mime, videoBitsPerSecond: videoBits, audioBitsPerSecond: 96_000 }
      : undefined,
  );
  // Stream the recording to OPFS when available: chunks are
  // written to disk as they arrive and the finished File is
  // disk-backed, so the episode never sits whole in JS memory.
  // Fallback keeps chunks in memory (still far smaller at the
  // scaled bitrate).
  const type = baseMime(mime);
  let opfsWritable: FileSystemWritableFileStream | null = null;
  let opfsHandle: FileSystemFileHandle | null = null;
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (root) {
      opfsHandle = await root.getFileHandle(
        `concat-latest.${extForMime(type)}`,
        { create: true },
      );
      opfsWritable = await opfsHandle.createWritable();
    }
  } catch {
    opfsWritable = null;
    opfsHandle = null;
  }
  const chunks: Blob[] = [];
  let writeChain: Promise<void> = Promise.resolve();
  rec.ondataavailable = (e) => {
    if (!e.data.size) return;
    if (opfsWritable) {
      const w = opfsWritable;
      const data = e.data;
      writeChain = writeChain.then(() => w.write(data)).catch(() => {
        // Disk write failed mid-record: keep the rest in memory.
        opfsWritable = null;
        chunks.push(data);
      });
    } else {
      chunks.push(e.data);
    }
  };
  const done = new Promise<void>((resolve) => {
    rec.onstop = () => resolve();
  });
  rec.start(1000);
  try {
    for (let i = 0; i < urls.length; i++) {
      if (signal?.aborted) {
        throw new DOMException("已停止拼接", "AbortError");
      }
      onProgress?.(`拼接第 ${i + 1}/${urls.length} 段…`);
      const clip =
        prepared ??
        (await withAbort(prepareClip(urls[i] ?? ""), signal));
      prepared = null;
      const v = clip.v;
      // Preload the NEXT segment now, while this one plays: by the
      // time this segment ends the next is loaded and seeked to
      // its first real frame, so the switch is a hard cut with no
      // load gap for the recorder to fill with black/freeze.
      const nextPromise: Promise<PreparedClip | null> =
        i + 1 < urls.length
          ? prepareClip(urls[i + 1] ?? "").catch(() => null)
          : Promise.resolve(null);
      let routed = false;
      if (audioCtx && audioDest) {
        try {
          audioCtx.createMediaElementSource(v).connect(audioDest);
          routed = true;
        } catch {
          routed = false;
        }
      }
      // Routed clips play at full volume into the recording graph
      // only; unrouted ones stay muted so concat is never audible.
      v.muted = !routed;
      v.volume = 1;
      // Show this segment's first frame immediately (hard cut from
      // the previous segment's last frame), then play.
      drawFrame(v);
      await withAbort(v.play(), signal);
      await new Promise<void>((resolve) => {
        let raf = 0;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          cancelAnimationFrame(raf);
          window.clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        // Stopping mid-clip: pause the source right away so the
        // recording ends here instead of at the clip's end.
        const onAbort = () => {
          v.pause();
          finish();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        // A clip whose `ended` never fires (stalled decode) must not
        // hang the whole concat forever.
        const timer = window.setTimeout(
          finish,
          Math.max(2, (v.duration || 10) - clip.startAt + 6) * 1000,
        );
        let lastDrawAt = 0;
        let lastLumAt = 0;
        let blackTailChecks = 0;
        const draw = (now = 0) => {
          if (settled) return;
          // captureStream(30) samples at 30fps; drawing at display
          // rate (60-120Hz) just burns compositing budget.
          if (now && now - lastDrawAt < 1000 / 30) {
            if (!v.ended) raf = requestAnimationFrame(draw);
            return;
          }
          lastDrawAt = now;
          // Trim a fade-to-black tail: in the last 1.25s, check
          // luminance BEFORE drawing — a near-pure-black frame is
          // never drawn (the canvas keeps the last real frame),
          // and two consecutive ones end the segment here instead
          // of recording the black curtain.
          const dur = v.duration || 0;
          if (dur > 2 && v.currentTime > dur - 1.25) {
            const lum = frameLuminance(v);
            if (lum != null && lum < 7) {
              if (now - lastLumAt > 120) {
                lastLumAt = now;
                blackTailChecks++;
              }
              if (blackTailChecks >= 2) {
                v.pause();
                finish();
                return;
              }
              if (!v.ended && !settled) raf = requestAnimationFrame(draw);
              return;
            }
            blackTailChecks = 0;
          }
          drawFrame(v);
          if (!v.ended && !settled) raf = requestAnimationFrame(draw);
        };
        draw();
        v.onended = () => {
          // Last real frame stays on the canvas until the next
          // segment's first frame hard-cuts over it — unless the
          // clip ended on black, which is never drawn.
          const lum = frameLuminance(v);
          if (lum == null || lum >= 7) drawFrame(v);
          finish();
        };
      });
      disposeVideo(v);
      if (signal?.aborted) {
        // Release the preloaded next segment too.
        const pending = await nextPromise.catch(() => null);
        if (pending) disposeVideo(pending.v);
        throw new DOMException("已停止拼接", "AbortError");
      }
      prepared = await nextPromise;
      if (i + 1 < urls.length && !prepared) {
        // Preload failed (transient read error): prepare it now.
        // The canvas holds the previous frame meanwhile — a brief
        // freeze in the worst case, never black.
        prepared = await withAbort(
          prepareClip(urls[i + 1] ?? ""),
          signal,
        );
      }
    }
  } finally {
    if (rec.state !== "inactive") rec.stop();
    await done;
    if (audioCtx) await audioCtx.close().catch(() => {});
    if (signal?.aborted && opfsWritable) {
      // Discard the partial recording and release the file lock so
      // the next concat can write the same OPFS slot.
      await writeChain.catch(() => {});
      await opfsWritable.abort().catch(() => {});
      opfsWritable = null;
    }
  }
  if (opfsWritable && opfsHandle && !chunks.length) {
    await writeChain;
    await opfsWritable.close().catch(() => {});
    const file = await opfsHandle.getFile();
    return new File([file], `合成导出.${extForMime(type)}`, { type });
  }
  if (opfsWritable) {
    // Partial OPFS write + memory tail: the memory chunks alone
    // are not the whole film, so this path only happens when a
    // disk write failed — surface it instead of a truncated film.
    await opfsWritable.abort().catch(() => {});
    if (chunks.length) {
      throw new Error("拼接写盘失败，成片没存全，点重新拼接再试");
    }
  }
  return new File(
    [new Blob(chunks, { type })],
    `合成导出.${extForMime(type)}`,
    { type },
  );
}
