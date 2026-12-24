// 短剧连贯编排 Skill — the single source of truth for how a 短剧
// episode is paced and stitched. Three callers share this file so the
// rules can never drift apart:
// 1. server planning (actions.ts DRAMA_SYSTEM + plan checker/repair)
// — the 短剧 Agent invokes this skill on every plan;
// 2. client production (DramaProduce buildItems) — every segment's
// video prompt carries the per-shot timing/continuity rules;
// 3. Skill 广场 (CanvasTools SKILL_CATALOG) — the same skill is
// listed there for direct use on the canvas.
// Pure constants/helpers only: the client bundle imports this module,
// so nothing server-only may land here.
//
// Born from a finished-episode review: segments were joined with an
// obvious black curtain, 10s segments carried too little dialogue
// (long dead pauses before anyone spoke), and the plot jumped scene
// to scene a few lines at a time with no continuity.
//
// 2026-12-17, Muse Video 2: one segment now runs up to 30s with
// multi-shot cuts and synced audio inside it, so the planner merges
// a scene's consecutive shots into ONE 20-30s multi-shot segment
// instead of mechanically slicing every 10s — fewer stitch seams,
// dialogue and sound planned as one continuous take. 10s segments
// remain for scene changes, complex action, or short beats, and old
// 10s plans stay valid unchanged.

export const DRAMA_SKILL_NAME = "短剧连贯编排";
export const DRAMA_SKILL_DESC =
  "同场景合并成20-30秒多镜头段、台词足量、停顿有因、剧情一点点推进、直接拼接无黑幕";

/** Segment durations the planner may pick. 20/30s is the Video 2
 * default for a continuous scene; 10s is the short-beat exception. */
export const DRAMA_SEGMENT_DURATIONS = [10, 20, 30] as const;

/** Snap any planner-supplied duration to a supported segment length. */
export function snapDramaDuration(v: number): number {
  if (!Number.isFinite(v) || v <= 15) return 10;
  return v <= 25 ? 20 : 30;
}

/** Spoken-character target for one segment. Chinese dialogue runs
 * roughly 4-5 chars/sec at natural pace; a segment needs about
 * 3.5-5 spoken chars per second so speech + action fill it with
 * only short motivated pauses (10s: 35-50, 20s: 70-100,
 * 30s: 105-150). Speaker labels and punctuation do not count. */
export function dialogueTarget(durationSec: number): {
  min: number;
  max: number;
} {
  const d = Math.max(5, durationSec);
  return { min: Math.round(d * 3.5), max: Math.round(d * 5) };
}

/** Count spoken characters in a dialogue field: strip speaker
 * labels (「角色名：」/「角色名:」 at line starts), quotes and
 * punctuation, count what is actually said. */
export function countSpokenChars(dialogue: string): number {
  const spoken = dialogue
    .split(/\n+/)
    .map((line) => line.replace(/^[^：:「]{1,12}[：:]\s*/, ""))
    .join("")
    .replace(/[「」『』“”"'，。！？、；：…—·,.!?;:\s()（）]/g, "");
  return [...spoken].length;
}

/** The full skill text. Injected verbatim into the drama planner's
 * system prompt and listed in Skill 广场. */
export const DRAMA_SKILL_RULES = `短剧分镜必须遵守以下编排规则，逐条自检后再输出：

一、直接拼接，无黑幕
- 每段视频首帧就是正在发生的动作或人物状态，尾帧停在动作/表情的进行时；严禁淡入、淡出、黑场、黑幕、标题卡、定格收尾。段与段之间是硬切直接拼接，上一段尾帧的下一帧就是下一段首帧。
- videoPrompt 里不得出现「淡入/淡出/黑场/转场特效」等词，并明确写「无黑场无淡入淡出，首帧直接进入动作」。

二、长段多镜头打法（Video 2：单段最长 30 秒，段内切镜、声音同步）
- 不再机械地每段固定 10 秒。同一场景里连续发生的镜头合并成一段 20-30 秒的多镜头段（durationSec 填 20 或 30）：段内按秒级时间轴切 2-5 个镜头（全景交代→中景对话→近景反应→特写钩子），镜头切换写进 timing 和 videoPrompt，台词、环境声与画面同步生成，一条出完、不要拆成几条再拼——接缝越少越好。
- 只有换场景、复杂动作（打斗/追逐/大量走位）、或剧情确实只有一个短节拍时，才拆成 10 秒段（durationSec 填 10）。durationSec 只能填 10、20、30。
- 每段内容量与台词密度：有对白的段台词总量按时长给足——10 秒 35-50 字、20 秒 70-100 字、30 秒 105-150 字（不含说话人标注和标点），拆成多个回合（一问一答、打断、反应句都算回合），不要一个人独白到底，也不要只有一两句。长段靠回合推进和镜头切换保持节奏，不是把一句话拖长。
- 开口要早：第一句台词在第 0.5-1 秒内说出，段首不许人物干站着/干走着好几秒才说话。段首 0-1 秒用承接上段的动作或反应开场，台词随即跟上。
- 停顿必须有剧情理由且短：听完重话的反应停顿 0.3-0.8 秒、悬念停顿最多 1.2 秒；全段无台词空白合计不超过时长的 15%。停顿期间人物必须有可见反应或动作（眼神、呼吸、手部动作、走位），不许静止发呆。台词说完不要拖尾：最后一句在段尾前 0.5-1.5 秒内落点，剩下时间用结尾钩子的动作/表情收住，不留几秒空镜。
- 纯动作/空镜段（无台词）只在剧情确实需要时用，且每约 2 秒必须有一个新动作节拍推进（进入→发现→反应→决定），全段动作不断档；一集里至多 1 段无台词，且无台词段用 10 秒、不要拉长。
- 每句台词都要推进至少一件事：新信息、关系变化、决定、冲突升级。禁止寒暄灌水、重复上一句意思、把背景设定一口气念完。
- dialogue 字段按「角色名：「台词」」逐行写全所有回合；timing 字段写清本段秒级分镜时间轴，如「0-6s 镜头1全景：承接上段推门进来，第一句台词；6-14s 镜头2中景：对峙四回合；14-15s 镜头3近景：反应停顿（攥紧拳头）；15-27s 镜头4中景：反击四回合；27-30s 镜头5特写钩子：门外传来脚步声，两人同时回头」，镜头起止秒首尾相接铺满全段。
- 同步声音写进 videoPrompt：对白口型对上、环境声（雨声/门铃/脚步/市集嘈杂等与场景一致）随画面同步；除非剧情需要，不要配乐盖过对白。

三、剧情连贯，一点点推进（不跳戏、不杂乱）
- 一集只走一条主线因果链：每段只推进一小步——承接上一段的人物状态/未决问题 → 本段发生一个新信息或冲突升级 → 结尾留一个钩子（未答的问题、新出现的人/物、刚做出的决定、被打断的话）。下一段开头必须直接接这个钩子（回答它、反应它、或被它打断），不许另起炉灶。长段内部同样如此：每个镜头推进一小步，段内不跳戏。
- continuity 字段每段必填，写清「承接：上一段结尾的状态/钩子；本段推进：新信息或冲突；结尾钩子：留给下一段的悬念」。第一段写开场状态与本段钩子。
- 场景不要频繁换：一个场景的戏尽量在一段长段里拍完再考虑换；换场景必须有因果交代——上一段台词或动作里先出现去向（「走，去祠堂」/起身出门），下一段以到达/进入新场景的动作开场。禁止几句话就换一个场景、禁止无交代跳地点跳时间。
- 人物状态连续：位置、朝向、情绪、服装、发型、手里拿的道具、伤痕脏污，跨段保持并逐步变化，不许每段重置成初始状态。action 和 videoPrompt 要写明本段开始时人物在哪、什么状态，结束时变成什么状态。
- 大情节拆开慢慢讲：一个大转折（揭晓身份、翻脸、表白）至少拆到 2-3 段里铺垫→爆发→余波，不要一段里几句话带过整个大事件，也不要一段里塞两个不相干的事件。

四、输出前自检（逐段核对，不合格就改）
- 每段 durationSec 是 10/20/30 之一，同场景连续戏优先 20-30 秒长段；有对白段台词字数在对应时长目标内（数一遍，不够就补回合，超了就删减或拆段）。
- 每段 timing 是铺满全段的分镜时间轴（镜头起止秒相接），第一句台词 ≤1 秒、无超过 1.2 秒的空白停顿、最后一句在段尾前 1.5 秒内落点。
- 相邻段 continuity 能首尾相接：上一段结尾钩子 = 下一段承接；场景变化处有因果交代。
- videoPrompt 含分镜时间轴、台词原文与说话人、停顿位置与反应动作、同步声音、首尾状态，并写明无黑场无淡入淡出、硬切拼接。`;

/** Per-segment instruction appended to each video-generation prompt
 * at production time (DramaProduce). Carries the same rules at shot
 * scale, plus the neighbour context so the generator connects this
 * segment to the previous hook and sets up the next one. */
export function dramaShotPromptRules(args: {
  durationSec: number;
  dialogue: string;
  timing?: string;
  continuity?: string;
  prevTitle?: string;
  prevDialogue?: string;
  nextTitle?: string;
}): string {
  const target = dialogueTarget(args.durationSec);
  const spoken = countSpokenChars(args.dialogue);
  const d = args.durationSec;
  const lines: string[] = [
    `本段 ${d} 秒一条生成完成：段内按分镜时间轴自然切镜（不要拆成多条、不要拼接），对白与环境声和画面同步生成、口型对上。硬切直接拼接：首帧直接进入正在发生的动作，尾帧停在动作/表情进行时，严禁淡入、淡出、黑场、黑幕、标题卡、定格收尾，段首段尾都不许出现黑画面。`,
  ];
  if (args.continuity?.trim()) {
    lines.push(`剧情承接：${args.continuity.trim()}。`);
  } else if (args.prevTitle) {
    lines.push(
      `剧情承接：紧接上一段「${args.prevTitle}」${args.prevDialogue ? `（上一段台词：${args.prevDialogue}）` : ""}，人物位置、情绪、道具状态与上一段结尾一致，开场直接回应上一段留下的钩子，不要重新介绍场景和人物。`,
    );
  }
  if (args.nextTitle) {
    lines.push(
      `结尾钩子：本段结尾留一个悬念或未完成的动作，自然引向下一段「${args.nextTitle}」，不要把话说完、不要收束成完整结局。`,
    );
  }
  if (args.timing?.trim()) {
    lines.push(`分镜时间轴（严格按此节奏切镜）：${args.timing.trim()}。`);
  }
  if (args.dialogue.trim()) {
    lines.push(
      `台词节奏：第一句在第 0.5-1 秒内开口，不许干站好几秒才说话；回合之间只留 0.3-0.8 秒带可见反应（眼神/呼吸/手部动作）的停顿，悬念停顿最多 1.2 秒，全段无台词空白合计不超过 ${Math.max(1.5, Math.round(d * 0.15 * 10) / 10)} 秒；最后一句在第 ${d - 1.5}-${d - 0.5} 秒内说完，余下时间用钩子动作/表情收住，不留空镜。台词按顺序逐句说全、口型对上，不要漏句不要改词。`,
    );
    if (spoken < target.min) {
      lines.push(
        `本段台词偏少（约 ${spoken} 字，目标 ${target.min}-${target.max} 字）：在不改变剧情走向的前提下，自然补足反应句、追问或打断，把对话回合补足，让 ${d} 秒里对话充实、停顿有因，不要大段沉默。`,
      );
    }
  } else {
    lines.push(
      `本段无台词：动作节拍不断档，每约 2 秒一个新节拍（进入→发现→反应→决定），人物全程有明确动作和表情变化，不许静止发呆或空镜拖时间。`,
    );
  }
  return lines.join("");
}
