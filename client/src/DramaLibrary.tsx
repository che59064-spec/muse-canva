// 短剧库：多部短剧并存的库 + 题材模板。
//
// Every drama the user has started lives here as its own entry —
// genre, script/outline progress, character/scene/shot counts,
// production progress and finished episodes — newest first. Opening
// one restores its exact workspace (production dialog included);
// starting a new genre never overwrites or blocks on the old one:
// the old drama stays in the library, one tap back. Only the user's
// explicit delete (two-step confirm) removes an entry.

import { useState } from "react";
import { Clapperboard, LibraryBig, Play, Plus, Search, Trash2 } from "lucide-react";

export interface DramaLibrarySession {
  id: string;
  title: string;
  summary: string;
  updatedAt: number;
  genre: string;
  aspect: string;
  episodes: number;
  characters: number;
  scenes: number;
  shots: number;
  itemsDone: number;
  itemsTotal: number;
  finalsDone: number;
  finalsTotal: number;
  coverUrl: string | null;
  sourcePreview: string;
}

export interface DramaGenreTemplate {
  name: string;
  /** Visual style handed to the planner (must exist in DramaStudio STYLES). */
  style: string;
  desc: string;
  /** Starter logline the user edits before planning. */
  seed: string;
}

/** 题材库：one tap starts a NEW drama in that genre (the previous
 * drama stays untouched in the library below). */
export const DRAMA_GENRES: DramaGenreTemplate[] = [
  {
    name: "都市情感",
    style: "都市情感",
    desc: "重逢、误会、拉扯",
    seed: "分手三年的前任在深夜便利店重逢，她正为母亲的手术费发愁，他却刚被公司裁员——两个人嘴上互怼，却在雨夜里互相兜了底。",
  },
  {
    name: "古风仙侠",
    style: "古风仙侠",
    desc: "师徒、渡劫、宿命",
    seed: "被逐出师门的小师妹在山下救了个失忆的剑客，他腰间的玉佩正是当年灭门案的唯一线索。",
  },
  {
    name: "悬疑惊悚",
    style: "悬疑惊悚",
    desc: "反转、密室、真相",
    seed: "女主收到一封自己笔迹的信，信上写着她三天后会失踪；她按信里的地址找过去，敲门的却是另一个自己。",
  },
  {
    name: "喜剧夸张",
    style: "喜剧夸张",
    desc: "乌龙、打脸、爆笑",
    seed: "外卖小哥送错一单，却被富豪认成失散多年的儿子，稀里糊涂住进豪宅，亲儿子这时找上门了。",
  },
  {
    name: "科幻未来",
    style: "科幻未来",
    desc: "AI、时空、抉择",
    seed: "记忆删除师接到一单：删掉客户关于亡妻的全部记忆；动手前他发现，那段记忆里有自己年轻时的脸。",
  },
  {
    name: "校园青春",
    style: "校园青春",
    desc: "暗恋、比赛、成长",
    seed: "转学生和年级第一被迫组队参加机器人比赛，一个只想混学分，一个输不起，决赛前夜机器人被人动了手脚。",
  },
  {
    name: "职场商战",
    style: "职场商战",
    desc: "逆袭、内斗、翻盘",
    seed: "被合伙人踢出公司的创始人，带着核心算法投奔死对头，第一单就撞上老东家的生死局。",
  },
  {
    name: "家庭伦理",
    style: "家庭伦理",
    desc: "亲情、秘密、和解",
    seed: "母亲临终前留下一把钥匙，兄妹三人打开老宅的阁楼，才知道父亲当年离开的真正原因。",
  },
  {
    name: "武侠江湖",
    style: "武侠江湖",
    desc: "恩仇、镖局、快意",
    seed: "退隐的刀客在客栈救了个被追杀的少女，她怀里揣着的镖，正是十年前让他金盆洗手的那一镖。",
  },
  {
    name: "民国谍战",
    style: "民国谍战",
    desc: "潜伏、接头、生死",
    seed: "舞厅歌女每晚唱同一首歌，台下听众里藏着接头人；今晚歌词被换了一句，意味着有人叛变了。",
  },
  {
    name: "末世求生",
    style: "末世求生",
    desc: "废墟、物资、人性",
    seed: "洪水退去的第七天，姐弟俩在废弃超市找到最后一箱罐头，门外传来敲门声——是邻居，也是曾经抢过他们物资的人。",
  },
  {
    name: "乡村田园",
    style: "乡村田园",
    desc: "回乡、治愈、烟火气",
    seed: "大城市混不下去的设计师回村继承爷爷的果园，直播卖果第一天，评论区来了个意想不到的人。",
  },
];

interface Props {
  sessions: DramaLibrarySession[];
  currentId: string;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onNewGenre: (genre: DramaGenreTemplate) => void;
  onNewBlank: () => void;
}

export function DramaLibrary(props: Props) {
  const [query, setQuery] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const q = query.trim();
  const visible = q
    ? props.sessions.filter(
        (s) =>
          s.title.includes(q) ||
          s.genre.includes(q) ||
          s.sourcePreview.includes(q),
      )
    : props.sessions;

  return (
    <section aria-label="短剧库" className="mb-4">
      {/* 题材库：start a new genre without touching the old drama */}
      <div className="mb-4 rounded-2xl bg-[var(--glass-fill)] p-3">
        <div className="mb-2 flex items-center gap-2">
          <Plus size={15} className="text-[var(--accent)]" />
          <p className="flex-1 text-sm font-semibold">新建题材</p>
          <button
            type="button"
            aria-label="新建空白短剧"
            onClick={props.onNewBlank}
            className="flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 text-xs font-semibold text-[var(--on-accent)]"
          >
            <Plus size={13} /> 空白新建
          </button>
        </div>
        <p className="mb-2.5 text-xs leading-relaxed text-[var(--dim)]">
          点一个题材直接开新剧（梗概可改）；正在做的旧剧不会被覆盖，留在下面库里随时点回。
        </p>
        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4">
          {DRAMA_GENRES.map((g) => (
            <button
              key={g.name}
              type="button"
              aria-label={`新建${g.name}短剧`}
              onClick={() => props.onNewGenre(g)}
              className="rounded-xl bg-[var(--glass-fill-hover)] px-2 py-2.5 text-left transition hover:ring-1 hover:ring-[var(--accent)]"
            >
              <span className="block truncate text-sm font-semibold">
                {g.name}
              </span>
              <span className="mt-0.5 block truncate text-[11px] text-[var(--dim)]">
                {g.desc}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* 我的短剧：every saved drama, switch / continue / delete */}
      <div className="rounded-2xl bg-[var(--glass-fill)] p-3">
        <div className="mb-2 flex items-center gap-2">
          <LibraryBig size={15} className="text-[var(--accent)]" />
          <p className="flex-1 text-sm font-semibold">
            我的短剧库（{props.sessions.length} 部）
          </p>
        </div>
        <p className="mb-2.5 text-xs leading-relaxed text-[var(--dim)]">
          每部含题材、剧本、大纲、人物、场景、片段和成片，不会自动清理；已发起的后台生成不中断，点回任意一部接着做。
        </p>
        {props.sessions.length > 3 && (
          <label className="mb-2.5 flex items-center gap-2 rounded-lg bg-[var(--input-bg)] px-2.5 ring-1 ring-[var(--input-border)]">
            <Search size={14} className="shrink-0 text-[var(--dim)]" />
            <input
              aria-label="搜索短剧库"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜剧名 / 题材"
              className="h-9 min-w-0 flex-1 bg-transparent text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
            />
          </label>
        )}
        {visible.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            {props.sessions.length === 0
              ? "库里还没有短剧，点上面任意题材开第一部。"
              : "没有匹配的短剧，换个关键词。"}
          </p>
        ) : (
          <ul className="space-y-2">
            {visible.map((s) => {
              const isCurrent = s.id === props.currentId;
              const finished =
                s.finalsTotal > 0 && s.finalsDone >= s.finalsTotal;
              const meta = [
                s.genre,
                s.aspect,
                s.episodes ? `${s.episodes} 集` : "",
                s.characters ? `${s.characters} 人物` : "",
                s.scenes ? `${s.scenes} 场景` : "",
                s.shots ? `${s.shots} 片段` : "",
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <li
                  key={s.id}
                  className={`flex gap-3 rounded-2xl p-2.5 ${
                    isCurrent
                      ? "bg-[var(--glass-fill-hover)] ring-1 ring-[var(--accent)]"
                      : "bg-[var(--glass-fill-hover)]"
                  }`}
                >
                  {s.coverUrl ? (
                    <img
                      src={s.coverUrl}
                      alt={`《${s.title}》封面`}
                      loading="lazy"
                      className="h-[4.5rem] w-14 shrink-0 rounded-xl object-cover"
                    />
                  ) : (
                    <span className="flex h-[4.5rem] w-14 shrink-0 items-center justify-center rounded-xl bg-[var(--glass-fill)] text-[var(--dim)]">
                      <Clapperboard size={20} />
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-1 text-sm font-semibold">
                      <span className="min-w-0 truncate">《{s.title}》</span>
                      {isCurrent && (
                        <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.5 align-middle text-[10px] font-bold text-[var(--on-accent)]">
                          当前
                        </span>
                      )}
                      {finished && (
                        <span className="rounded-full bg-[var(--glass-fill)] px-1.5 py-0.5 align-middle text-[10px] font-bold text-[var(--accent)] ring-1 ring-[var(--accent)]">
                          成片已拼好
                        </span>
                      )}
                    </p>
                    {meta && (
                      <p className="mt-0.5 truncate text-xs text-[var(--dim)]">
                        {meta}
                      </p>
                    )}
                    <p className="mt-0.5 truncate text-xs text-[var(--dim)]">
                      {s.summary}
                      {s.itemsTotal > 0 &&
                        ` · 生成 ${s.itemsDone}/${s.itemsTotal}`}
                      {s.finalsTotal > 0 &&
                        ` · 成片 ${s.finalsDone}/${s.finalsTotal} 集`}
                    </p>
                    <p className="mt-0.5 truncate text-[11px] text-[var(--dim)]">
                      {new Date(s.updatedAt).toLocaleString()}
                    </p>
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <button
                        type="button"
                        aria-label={`${isCurrent ? "继续当前短剧" : "打开短剧"}《${s.title}》`}
                        onClick={() => props.onOpen(s.id)}
                        className="flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--on-accent)]"
                      >
                        <Play size={12} /> {isCurrent ? "继续这部" : "打开这部"}
                      </button>
                      {confirmDeleteId === s.id ? (
                        <>
                          <button
                            type="button"
                            aria-label={`确认删除短剧《${s.title}》`}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              props.onDelete(s.id);
                            }}
                            className="flex h-8 items-center rounded-lg bg-[var(--danger)] px-2.5 text-xs font-semibold text-white"
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            aria-label="取消删除"
                            onClick={() => setConfirmDeleteId(null)}
                            className="flex h-8 items-center rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--dim)]"
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          aria-label={`删除短剧《${s.title}》`}
                          onClick={() => setConfirmDeleteId(s.id)}
                          className="flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--danger)]"
                        >
                          <Trash2 size={13} /> 删除
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
