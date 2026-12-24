// External model-API providers （外接模型 API）.
//
// The canvas generates with Muse's built-in media tools by default.
// On top of that the user can plug in their own API keys for outside
// image/video platforms — official APIs (OpenAI, Gemini, fal.ai,
// Replicate, Runway, 火山方舟， 阿里百炼， 硅基流动， MiniMax, 可灵）
// and OpenAI-compatible relay stations （中转平台： 302.AI, DMXAPI,
// OpenRouter, or any custom base URL). Each preset below carries the
// platform's official site / get-a-key page (the client renders the
// brand tile as a link there), its wire protocol, and editable
// default model ids — model names churn fast, so defaults are a
// starting point the user can overwrite in the API panel, never a
// promise.
//
// All HTTP goes through an injected `http` function: the action layer
// routes it through the privileged host handler (providerHttp),
// because action code itself has no direct network egress. Keys live
// only in the providers table server-side; nothing here logs them,
// and error messages are scrubbed of the key before they surface.

export type Protocol =
  | "openai"
  | "gemini"
  | "fal"
  | "replicate"
  | "runway"
  | "volc"
  | "dashscope"
  | "siliconflow"
  | "minimax"
  | "kling"
  | "openrouter"
  | "runninghub"
  | "liblib"
  | "comfy"
  | "together"
  | "huggingface";

export interface ProviderPreset {
  id: string;
  name: string;
  tagline: string;
  /** Official site (brand tile links here). */
  siteUrl: string;
  /** Page where the user creates an API key. */
  keyUrl: string;
  protocol: Protocol;
  defaultBaseUrl: string;
  defaultImageModel: string;
  defaultVideoModel: string;
  /** Text/LLM model for stage planning （预演台规划）; "" if none. */
  defaultTextModel: string;
  supportsImage: boolean;
  supportsVideo: boolean;
  /** Can this platform run the LLM scene planner via chat completions? */
  supportsText: boolean;
  /** Brand tile rendering: background, foreground, short mark text. */
  brand: { bg: string; fg: string; mark: string };
  keyHint: string;
  note: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "meta",
    name: "Meta 官方 Model API",
    tagline: "Muse Video 2 生视频 · Muse Image 2 生图（官方直连）",
    siteUrl: "https://dev.meta.ai",
    keyUrl: "https://dev.meta.ai",
    protocol: "openai",
    defaultBaseUrl: "https://api.meta.ai/v1",
    defaultImageModel: "muse-image-2.0",
    defaultVideoModel: "muse-video-2.0",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "muse-ember-1.1",
    supportsText: true,
    brand: { bg: "#000000", fg: "#ffffff", mark: "∞" },
    keyHint: "dev.meta.ai 创建的 Model API Key",
    note: "Meta 官方 API：muse-video-2.0 单段最长 30 秒、多镜头、同步声音，原生 720p/24fps，$0.08/秒；muse-image-2.0 $0.01/张。按 OpenAI 兼容接口（/images、/videos、/chat）适配，尚未用真 Key 实测——填 Key 后先小额试一条，平台报错会原文透传。画布内置生成已是同一代 Video 2 / Image 2，不填 Key 也能用。",
  },
  {
    id: "openai",
    name: "OpenAI",
    tagline: "GPT Image 官方直连",
    siteUrl: "https://platform.openai.com/api-keys",
    keyUrl: "https://platform.openai.com/api-keys",
    protocol: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultImageModel: "gpt-image-1",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: false,
    defaultTextModel: "gpt-4o-mini",
    supportsText: true,
    brand: { bg: "#000000", fg: "#ffffff", mark: "◎" },
    keyHint: "sk-proj-…",
    note: "Sora 视频 API 已停服，这里只接图片；视频可用 fal / 火山 / 可灵等。",
  },
  {
    id: "gemini",
    name: "Google Gemini（Flow 同源）",
    tagline: "Flow 同源模型：Nano Banana 3 生图 · Omni Flash 生视频，画布内直接生成",
    siteUrl: "https://aistudio.google.com/api-keys",
    keyUrl: "https://aistudio.google.com/api-keys",
    protocol: "gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultImageModel: "gemini-nano-banana-3",
    defaultVideoModel: "gemini-omni-1.2-flash",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "gemini-2.5-flash",
    supportsText: true,
    brand: { bg: "linear-gradient(135deg,#4285f4,#9b72cb,#d96570)", fg: "#ffffff", mark: "✦" },
    keyHint: "AI Studio 里创建的 API Key",
    note: "Flow 网页禁止被内嵌（X-Frame-Options: SAMEORIGIN，2026-12-17 实测）且没有公开 API，网页搬不进画布；这里走官方 Gemini API 调 Flow 同源的模型，在画布节点里直接生成。API 按量计费，和 Google AI Pro 订阅的 Flow 积分是两套账。旧 Veo 预览 API 已于 2026-10-22 停服、Imagen API 已于 2026-08-17 停服，继任模型就是 Omni Flash 和 Nano Banana；视频参考图最多 6 张，时长 3–15 秒。",
  },
  {
    id: "fal",
    name: "fal.ai",
    tagline: "聚合平台：Kling / Veo / Flux / Nano Banana 一个 Key 全调",
    siteUrl: "https://fal.ai/",
    keyUrl: "https://fal.ai/dashboard/keys",
    protocol: "fal",
    defaultBaseUrl: "https://queue.fal.run",
    defaultImageModel: "fal-ai/nano-banana-2",
    defaultVideoModel: "fal-ai/veo3.1",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#000000", fg: "#ffffff", mark: "fal" },
    keyHint: "fal Dashboard → Keys",
    note: "模型填 fal 的 endpoint id（如 fal-ai/flux/dev），在 fal.ai/models 里挑。",
  },
  {
    id: "replicate",
    name: "Replicate",
    tagline: "开源模型聚合：Flux / Seedance / Kling",
    siteUrl: "https://replicate.com/collections/official",
    keyUrl: "https://replicate.com/account/api-tokens",
    protocol: "replicate",
    defaultBaseUrl: "https://api.replicate.com/v1",
    defaultImageModel: "black-forest-labs/flux-schnell",
    defaultVideoModel: "bytedance/seedance-1-pro",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#000000", fg: "#ffffff", mark: "R" },
    keyHint: "r8_…",
    note: "模型填 owner/name（如 black-forest-labs/flux-dev）。",
  },
  {
    id: "runway",
    name: "Runway",
    tagline: "Gen-4.5 / Veo 3.1 官方 API",
    siteUrl: "https://dev.runway.com",
    keyUrl: "https://dev.runway.com",
    protocol: "runway",
    defaultBaseUrl: "https://api.dev.runwayml.com/v1",
    defaultImageModel: "gen4_image",
    defaultVideoModel: "gen4.5",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#000000", fg: "#ffffff", mark: "RW" },
    keyHint: "key_…（Runway Dev 项目里创建）",
    note: "视频模型也可填 veo3.1 / veo3.1_fast。",
  },
  {
    id: "volc",
    name: "火山方舟",
    tagline: "字节 Seedream 生图 · Seedance 生视频（人民币结算）",
    siteUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apikey",
    keyUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apikey",
    protocol: "volc",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultImageModel: "doubao-seedream-5-0-260128",
    defaultVideoModel: "doubao-seedance-2-0-260128",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#1664ff", fg: "#ffffff", mark: "火" },
    keyHint: "ark-…（方舟控制台 → API Key）",
    note: "需先在方舟开通对应模型；Seedance/Seedream 有余额门槛，以控制台为准。模型也可填推理接入点 ID。",
  },
  {
    id: "dashscope",
    name: "阿里百炼",
    tagline: "通义万相 Wan 生图/生视频，也可调可灵（人民币结算）",
    siteUrl: "https://bailian.console.aliyun.com/",
    keyUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key",
    protocol: "dashscope",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/api/v1",
    defaultImageModel: "qwen-image-plus",
    defaultVideoModel: "wan2.6-t2v",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#ff6a00", fg: "#ffffff", mark: "百" },
    keyHint: "sk-…（百炼控制台 → API Key，华北2北京）",
    note: "Key、模型、Endpoint 必须同地域；连了参考图时视频模型会自动把 t2v 换成 i2v。",
  },
  {
    id: "siliconflow",
    name: "硅基流动",
    tagline: "国产聚合：Z-Image / Wan / FLUX（人民币结算）",
    siteUrl: "https://cloud.siliconflow.cn/",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    protocol: "siliconflow",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultImageModel: "Tongyi-MAI/Z-Image-Turbo",
    defaultVideoModel: "Wan-AI/Wan2.2-T2V-A14B",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "deepseek-ai/DeepSeek-V3",
    supportsText: true,
    brand: { bg: "#6c5ce7", fg: "#ffffff", mark: "Si" },
    keyHint: "sk-…（控制台 → API 密钥）",
    note: "连了参考图时视频模型会自动把 T2V 换成 I2V。",
  },
  {
    id: "minimax",
    name: "MiniMax 海螺",
    tagline: "海螺 Hailuo 生视频 · MiniMax 生图（人民币结算）",
    siteUrl: "https://platform.minimaxi.com",
    keyUrl: "https://platform.minimaxi.com",
    protocol: "minimax",
    defaultBaseUrl: "https://api.minimaxi.com",
    defaultImageModel: "image-01",
    defaultVideoModel: "MiniMax-Hailuo-2.3",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#1b6ef3", fg: "#ffffff", mark: "M" },
    keyHint: "开放平台 → 接口密钥",
    note: "国内站 api.minimaxi.com；海外站把 Base URL 改成 https://api.minimax.io。",
  },
  {
    id: "kling",
    name: "可灵 Kling",
    tagline: "快手可灵官方 API：文生/图生视频、生图",
    siteUrl: "https://klingai.com/dev",
    keyUrl: "https://kling.ai/dev/api-key",
    protocol: "kling",
    defaultBaseUrl: "https://api-singapore.klingai.com",
    defaultImageModel: "kling-v2-1",
    defaultVideoModel: "kling-4.0",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "linear-gradient(135deg,#5b5bd6,#00c2a8)", fg: "#ffffff", mark: "灵" },
    keyHint: "新版填单个 API Key；旧版填 AccessKey:SecretKey",
    note: "新版 Bearer Key 走 api-singapore（国内服务器可改 api-beijing.klingai.com）；旧版 AK:SK 自动走 JWT 老接口。",
  },
  {
    id: "ai302",
    name: "302.AI",
    tagline: "中转聚合：一个 Key 调 GPT Image / Gemini / 可灵等",
    siteUrl: "https://dash.302.ai",
    keyUrl: "https://dash.302.ai",
    protocol: "openai",
    defaultBaseUrl: "https://api.302.ai/v1",
    defaultImageModel: "gpt-image-1",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "gpt-4o-mini",
    supportsText: true,
    brand: { bg: "#111111", fg: "#ffffff", mark: "302" },
    keyHint: "使用 API → API Keys 里创建",
    note: "OpenAI 兼容协议；视频模型按 302 API 超市里的模型 id 填（走 /videos 接口的模型）。",
  },
  {
    id: "dmxapi",
    name: "DMXAPI",
    tagline: "中转聚合：OpenAI 兼容，一个 Key 调多家模型",
    siteUrl: "https://www.dmxapi.cn",
    keyUrl: "https://www.dmxapi.cn/token",
    protocol: "openai",
    defaultBaseUrl: "https://www.dmxapi.cn/v1",
    defaultImageModel: "gpt-image-1",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "gpt-4o-mini",
    supportsText: true,
    brand: { bg: "#2563eb", fg: "#ffffff", mark: "DMX" },
    keyHint: "sk-…（控制台 → API 令牌）",
    note: "OpenAI 兼容协议；模型 id 以 DMXAPI 模型广场为准。",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    tagline: "中转聚合：Nano Banana / GPT Image 等生图模型",
    siteUrl: "https://openrouter.ai/keys",
    keyUrl: "https://openrouter.ai/keys",
    protocol: "openrouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultImageModel: "google/gemini-2.5-flash-image",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: false,
    defaultTextModel: "deepseek/deepseek-chat",
    supportsText: true,
    brand: { bg: "#000000", fg: "#ffffff", mark: "OR" },
    keyHint: "sk-or-v1-…",
    note: "只接生图（chat modalities）；视频请用 fal / Replicate / 官方 API。",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    tagline: "文本大模型：给 3D 预演台做场景规划",
    siteUrl: "https://platform.deepseek.com",
    keyUrl: "https://platform.deepseek.com/api_keys",
    protocol: "openai",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultImageModel: "",
    defaultVideoModel: "",
    supportsImage: false,
    supportsVideo: false,
    defaultTextModel: "deepseek-chat",
    supportsText: true,
    brand: { bg: "#4d6bfe", fg: "#ffffff", mark: "深" },
    keyHint: "sk-…（开放平台 → API keys）",
    note: "只接文本规划（预演台的自然语言搭景）；生图/生视频请用其他平台或 Muse 内置。",
  },
  {
    id: "runninghub",
    name: "RunningHub",
    tagline: "ComfyUI 工作流托管：云端跑你的工作流出图/出视频",
    siteUrl: "https://www.runninghub.cn",
    keyUrl: "https://www.runninghub.cn",
    protocol: "runninghub",
    defaultBaseUrl: "https://www.runninghub.cn",
    defaultImageModel: "",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#000000", fg: "#d8f34e", mark: "R" },
    keyHint: "32 位 API Key（任务与账单 → 密钥；国内站 .cn 与国际站 .ai 的 Key/工作流不互通）",
    note: "工作流型平台，不是填模型名：图片/视频框填「workflowId:提示词节点Id:字段名」（如 1904136902449209346:6:text，节点 Id 和字段名在工作流导出 JSON 里看）。只填 workflowId 也能跑，但按工作流原参数出图、画布提示词不会注入。参考图暂未适配（需给图片节点做映射），连了参考图会直接报错说明。国际站把 Base URL 改成 https://www.runninghub.ai。",
  },
  {
    id: "liblib",
    name: "LiblibAI 哩布哩布",
    tagline: "国产模型/工作流社区开放平台：模板生图",
    siteUrl: "https://www.liblib.art",
    keyUrl: "https://www.liblib.art",
    protocol: "liblib",
    defaultBaseUrl: "https://openapi.liblibai.cloud",
    defaultImageModel: "5d7e67009b344550bc1aa6ccbfa1d7f4",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: false,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#000000", fg: "#ffffff", mark: "L" },
    keyHint: "AccessKey:SecretKey（开放平台的两个 Key 用冒号拼起来填）",
    note: "图片框填模板 templateUuid，默认是官方旗舰 F.1 文生图模板；换模板就换 UUID。只接文生图：参考图/视频/文本未适配，连参考图会报错说明。",
  },
  {
    id: "comfy",
    name: "Comfy Cloud",
    tagline: "ComfyUI 官方云端：粘贴工作流 JSON 云端运行",
    siteUrl: "https://comfy.org/cloud",
    keyUrl: "https://platform.comfy.org/login",
    protocol: "comfy",
    defaultBaseUrl: "https://cloud.comfy.org",
    defaultImageModel: "",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#0a2436", fg: "#ffffff", mark: "C" },
    keyHint: "Comfy Platform API Key（API 运行需付费套餐，免费层跑不了）",
    note: "工作流型平台：图片/视频框粘贴 ComfyUI 导出的 API 格式工作流 JSON（File → Export (API)）。生成时自动把提示词注入第一个 CLIPTextEncode 节点、参考图上传后注入 LoadImage 节点。没有工作流 JSON 就生成不了，这里不假装填个模型名能出图。",
  },
  {
    id: "jimeng",
    name: "即梦 AI",
    tagline: "字节即梦：API 走火山方舟 Seedream / Seedance",
    siteUrl: "https://jimeng.jianying.com",
    keyUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apikey",
    protocol: "volc",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultImageModel: "doubao-seedream-5-0-260128",
    defaultVideoModel: "doubao-seedance-2-0-260128",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: false,
    brand: { bg: "#ffffff", fg: "#111111", mark: "梦" },
    keyHint: "ark-…（即梦网页没有独立 API Key，去火山方舟控制台创建）",
    note: "即梦网页端不发 API Key；它的生图/生视频模型在 API 侧就是火山方舟的 Seedream/Seedance，用方舟 Key 调用，和「火山方舟」那张卡同一条接口。需先在方舟开通对应模型。",
  },
  {
    id: "poe",
    name: "Poe",
    tagline: "中转聚合：一个 Key 调几百个模型（文本规划）",
    siteUrl: "https://poe.com",
    keyUrl: "https://poe.com/api/keys",
    protocol: "openai",
    defaultBaseUrl: "https://api.poe.com/v1",
    defaultImageModel: "",
    defaultVideoModel: "",
    supportsImage: false,
    supportsVideo: false,
    defaultTextModel: "assistant",
    supportsText: true,
    brand: { bg: "#ffffff", fg: "#5d5bd6", mark: "Poe" },
    keyHint: "poe.com/api/keys 创建（付费模型需订阅/点数）",
    note: "OpenAI 兼容 chat 接口，只接文本（预演台规划）；Poe 上的生图/生视频 bot 返回的是聊天消息格式，未适配到画布生成，别指望填了就能出图。",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    tagline: "开源模型聚合：FLUX 等生图 + 文本规划",
    siteUrl: "https://huggingface.co",
    keyUrl: "https://huggingface.co/settings/tokens",
    protocol: "huggingface",
    defaultBaseUrl: "https://router.huggingface.co/v1",
    defaultImageModel: "black-forest-labs/FLUX.1-schnell",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: false,
    defaultTextModel: "meta-llama/Llama-3.1-8B-Instruct",
    supportsText: true,
    brand: { bg: "#ffffff", fg: "#111111", mark: "HF" },
    keyHint: "hf_…（Settings → Tokens，需带 Inference 权限）",
    note: "生图走 Inference Providers 的 text-to-image 任务接口（模型填 Hub 上的 repo id）；参考图/视频未适配。文本走 OpenAI 兼容 chat。",
  },
  {
    id: "together",
    name: "Together AI",
    tagline: "开源模型聚合：FLUX 生图 + 文本规划",
    siteUrl: "https://www.together.ai",
    keyUrl: "https://api.together.ai",
    protocol: "together",
    defaultBaseUrl: "https://api.together.xyz/v1",
    defaultImageModel: "black-forest-labs/FLUX.1-schnell-Free",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: false,
    defaultTextModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    supportsText: true,
    brand: { bg: "#ffffff", fg: "#111111", mark: "together" },
    keyHint: "api.together.ai → Settings → API Keys",
    note: "生图走 /images/generations（连参考图时作为 image_url 传入，适合 FLUX Kontext 类编辑模型）；视频未适配。文本走 OpenAI 兼容 chat。",
  },
  {
    id: "groq",
    name: "Groq",
    tagline: "极速文本推理：给 3D 预演台做场景规划",
    siteUrl: "https://groq.com",
    keyUrl: "https://console.groq.com/keys",
    protocol: "openai",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    defaultImageModel: "",
    defaultVideoModel: "",
    supportsImage: false,
    supportsVideo: false,
    defaultTextModel: "openai/gpt-oss-120b",
    supportsText: true,
    brand: { bg: "#ffffff", fg: "#f55036", mark: "groq" },
    keyHint: "gsk_…（console.groq.com/keys 创建）",
    note: "只接文本规划（OpenAI 兼容 chat）；Groq 没有生图/生视频接口。",
  },
  {
    id: "custom",
    name: "自定义中转",
    tagline: "任意 OpenAI 兼容中转站：填 Base URL + Key + 模型",
    siteUrl: "",
    keyUrl: "",
    protocol: "openai",
    defaultBaseUrl: "",
    defaultImageModel: "",
    defaultVideoModel: "",
    supportsImage: true,
    supportsVideo: true,
    defaultTextModel: "",
    supportsText: true,
    brand: { bg: "#3a3a40", fg: "#ffffff", mark: "＋" },
    keyHint: "中转站给的 Key",
    note: "图片走 /images/generations（有参考图走 /images/edits），视频走 /videos 异步接口（Agnes 的 mode/agnesapi 方言自动适配）；生成在后台跑，慢平台也不会超时。中转站不支持的接口会直接报错。",
  },
];

export function presetById(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

/**
 * Per-channel adaptation audit (2026-12-15): every preset's
 * image/video/text submit request was replayed against the real
 * platform with a fake key. "adapted" = the request reached the
 * platform and its auth error came back verbatim (path, headers and
 * body shape accepted far enough to check the key; the default
 * model id itself can only be proven with a real key). "verified" =
 * a real generation succeeded end to end. "partial" = one API
 * generation works, another is not wired. "unsupported" = no
 * implementation; the UI must say so before the user pastes a key.
 */
export type ChannelStatus =
  | "verified"
  | "adapted"
  | "partial"
  | "unverified"
  | "unsupported";

export interface ProviderAdaptation {
  image: ChannelStatus;
  video: ChannelStatus;
  text: ChannelStatus;
  note: string;
}

export const PROVIDER_ADAPTATION: Record<string, ProviderAdaptation> = {
  meta: {
    image: "unverified",
    video: "unverified",
    text: "unverified",
    note: "2026-12-17 按 Meta 官方 Model API 收录：muse-image-2.0（$0.01/张）、muse-video-2.0（$0.08/秒，单段最长30秒、原生720p/24fps）、文本 muse-ember-1.1，走 OpenAI 兼容接口。尚未用真 Key 实测，填 Key 后先小额试一条；画布内置已是同一代模型。",
  },
  openai: {
    image: "adapted",
    video: "unsupported",
    text: "adapted",
    note: "假 Key 验证：生图/文本均返回 401 鉴权错误原文。视频未适配（Sora API 已停服）。",
  },
  gemini: {
    image: "adapted",
    video: "adapted",
    text: "adapted",
    note: "假 Key 验证（2026-12-17）：Nano Banana 3 生图与 Omni Flash 生视频的 Interactions 接口均返回 API key not valid，请求形状到达鉴权层；未经真 Key 实测生成。Veo/Imagen 旧 API 已停服，默认模型已换继任的 Omni Flash / Nano Banana 3。",
  },
  fal: {
    image: "adapted",
    video: "adapted",
    text: "unsupported",
    note: "假 Key 验证：图片/视频队列接口均返回 401。文本规划未适配。",
  },
  replicate: {
    image: "adapted",
    video: "adapted",
    text: "unsupported",
    note: "假 Key 验证返回 401；官方模型已改走 /models/{owner}/{name}/predictions（旧 version 字段写法会失败）。文本规划未适配。",
  },
  runway: {
    image: "adapted",
    video: "adapted",
    text: "unsupported",
    note: "假 Key 验证：生图/生视频均返回 401（Key 须 key_ 开头）。文本规划未适配。",
  },
  volc: {
    image: "adapted",
    video: "adapted",
    text: "unsupported",
    note: "假 Key 验证：Seedream/Seedance 均返回 401 鉴权错误。需先在方舟开通模型；文本规划未适配。",
  },
  dashscope: {
    image: "adapted",
    video: "adapted",
    text: "unsupported",
    note: "假 Key 验证：生图/生视频均返回 InvalidApiKey。Key 与模型须同地域；文本规划未适配。",
  },
  siliconflow: {
    image: "adapted",
    video: "adapted",
    text: "adapted",
    note: "假 Key 验证：三通道均返回 Token is invalid。",
  },
  minimax: {
    image: "adapted",
    video: "adapted",
    text: "unsupported",
    note: "假 Key 验证：平台以 HTTP 200 + base_resp 返回鉴权错误，已适配解析透传。文本规划未适配。",
  },
  kling: {
    image: "partial",
    video: "adapted",
    text: "unsupported",
    note: "视频假 Key 验证返回 401 鉴权错误；生图仅旧版 AK:SK 已适配，新版 Bearer Key 生图未适配。文本规划未适配。",
  },
  ai302: {
    image: "adapted",
    video: "adapted",
    text: "adapted",
    note: "假 Key 验证：三通道均返回 Invalid API key。视频模型 id 按 302 模型广场填。",
  },
  dmxapi: {
    image: "adapted",
    video: "adapted",
    text: "adapted",
    note: "假 Key 验证：三通道均返回无效的令牌。模型 id 以 DMXAPI 模型广场为准。",
  },
  openrouter: {
    image: "adapted",
    video: "unsupported",
    text: "adapted",
    note: "假 Key 验证：生图/文本均返回 401。视频未适配。",
  },
  deepseek: {
    image: "unsupported",
    video: "unsupported",
    text: "adapted",
    note: "假 Key 验证：文本返回 401 鉴权错误。只做预演台文本规划，生图/生视频未适配。",
  },
  runninghub: {
    image: "partial",
    video: "partial",
    text: "unsupported",
    note: "工作流型：假 Key 探活 status/query 接口返回 APIKEY_USER_NOT_FOUND（路径与鉴权形态对得上），提交接口假 Key 超时未验、未经真 Key 实测。必须填 workflowId（最好带提示词节点映射），参考图未适配。文本规划未适配。",
  },
  liblib: {
    image: "partial",
    video: "unsupported",
    text: "unsupported",
    note: "按官方 HMAC-SHA1 签名格式实现文生图；测试环境连不上 openapi.liblibai.cloud 探活（超时），未经真 Key 实测。视频/文本/参考图未适配。",
  },
  comfy: {
    image: "partial",
    video: "partial",
    text: "unsupported",
    note: "工作流型：假 Key 探活 /api/user 返回 401。必须粘贴 API 格式工作流 JSON，未经真 Key 实测（API 运行需付费套餐）。文本规划未适配。",
  },
  jimeng: {
    image: "adapted",
    video: "adapted",
    text: "unsupported",
    note: "即梦无独立 Key，API 即火山方舟 Seedream/Seedance（假 Key 验证同火山方舟卡）。文本规划未适配。",
  },
  poe: {
    image: "unsupported",
    video: "unsupported",
    text: "unverified",
    note: "OpenAI 兼容 chat 按官方文档接入，模型列表接口公开可达；chat 假 Key 探活未完成，未经真 Key 实测。生图/生视频 bot 未适配。",
  },
  huggingface: {
    image: "adapted",
    video: "unsupported",
    text: "unverified",
    note: "假 Key 验证：生图任务接口返回 401 Invalid username or password。文本 chat 按 OpenAI 兼容文档接入未探活。视频/参考图未适配。",
  },
  together: {
    image: "partial",
    video: "unsupported",
    text: "partial",
    note: "假 Key 验证：/models 返回 401 Unauthorized；生图/chat 接口按官方文档接入，未逐个假 Key 探活、未经真 Key 实测。视频未适配。",
  },
  groq: {
    image: "unsupported",
    video: "unsupported",
    text: "adapted",
    note: "假 Key 验证：/models 返回 401 Invalid API Key。只做预演台文本规划，生图/生视频未适配（平台也没有）。",
  },
  custom: {
    image: "verified",
    video: "verified",
    text: "verified",
    note: "Agnes 中转已真实生成验证（生图/生视频/预演台文本规划）；其他中转取决于其是否支持 /images、/videos、/chat 接口，不支持会透传平台错误原文。",
  },
};

export interface ProviderConfig {
  presetId: string;
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  imageModel: string;
  videoModel: string;
  textModel: string;
}

export interface HttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  bodyText?: string;
  timeoutMs?: number;
  multipart?: {
    fields: Record<string, string>;
    files: {
      name: string;
      filename: string;
      contentType: string;
      dataBase64: string;
    }[];
  };
}

export interface HttpResponse {
  status: number;
  contentType: string;
  dataBase64: string;
  finalUrl?: string;
}

export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;
export type SignKlingFn = (
  accessKey: string,
  secretKey: string,
) => Promise<string>;

export interface RefImage {
  dataBase64: string;
  mimeType: string;
}

export interface GenInput {
  kind: "image" | "video";
  prompt: string;
  aspect: string;
  durationSec: number | null;
  resolution: "standard" | "high" | "ultra";
  refImages: RefImage[];
}

export interface MediaResult {
  dataBase64: string;
  mimeType: string;
}

export type SubmitOutcome =
  | { state: "done"; media: MediaResult }
  | { state: "pending"; externalId: string };

export type PollOutcome =
  | { state: "pending" }
  | { state: "done"; media: MediaResult }
  | { state: "failed"; error: string };

// ---------------------------------------------------------------- helpers

function base(cfg: ProviderConfig): string {
  return cfg.baseUrl.replace(/\/+$/, "");
}

function dataUrl(ref: RefImage): string {
  return `data:${ref.mimeType};base64,${ref.dataBase64}`;
}

function scrub(text: string, cfg: ProviderConfig): string {
  let out = text;
  if (cfg.apiKey) out = out.split(cfg.apiKey).join("•••");
  return out.slice(0, 400);
}

function decodeText(res: HttpResponse): string {
  return Buffer.from(res.dataBase64, "base64").toString("utf8");
}

type Json = Record<string, unknown>;

function parseJson(res: HttpResponse): Json {
  try {
    const v: unknown = JSON.parse(decodeText(res));
    return v !== null && typeof v === "object" ? (v as Json) : {};
  } catch {
    return {};
  }
}

function dig(obj: unknown, path: (string | number)[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** Human-readable provider error from a non-2xx response. */
function httpError(
  cfg: ProviderConfig,
  res: HttpResponse,
  what: string,
): Error {
  const json = parseJson(res);
  const msg =
    str(dig(json, ["error", "message"])) ??
    // Gemini Interactions errors come array-wrapped: [{error:{...}}]
    str(dig(json, [0, "error", "message"])) ??
    str(json.message) ??
    str(json.detail) ??
    str(dig(json, ["base_resp", "status_msg"])) ??
    decodeText(res).slice(0, 200);
  const hint =
    res.status === 401 || res.status === 403
      ? "（Key 无效、没开通该模型，或余额不足）"
      : res.status === 404
        ? "（模型 id 或 Base URL 不对）"
        : res.status === 429
          ? "（限流或余额不足）"
          : "";
  return new Error(
    scrub(`${what}失败 HTTP ${res.status}${hint}：${msg}`, cfg),
  );
}

async function callJson(
  http: HttpFn,
  cfg: ProviderConfig,
  req: HttpRequest,
  what: string,
): Promise<Json> {
  const res = await http(req);
  if (res.status < 200 || res.status >= 300) throw httpError(cfg, res, what);
  return parseJson(res);
}

function jsonReq(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): HttpRequest {
  return {
    url,
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    bodyText: JSON.stringify(body),
  };
}

function bearer(cfg: ProviderConfig): Record<string, string> {
  return { Authorization: `Bearer ${cfg.apiKey}` };
}

/** Download finished media bytes from a provider URL. */
async function downloadMedia(
  http: HttpFn,
  cfg: ProviderConfig,
  url: string,
  kind: "image" | "video",
  headers: Record<string, string> = {},
): Promise<MediaResult> {
  if (url.startsWith("data:")) {
    const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
    if (m?.[1] && m[2]) return { mimeType: m[1], dataBase64: m[2] };
    throw new Error("平台返回的图片数据格式不对");
  }
  const res = await http({ url, method: "GET", headers });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "下载生成结果");
  }
  if (!res.dataBase64) throw new Error("平台返回的结果文件是空的");
  const mimeType =
    res.contentType.split(";")[0]?.trim() ||
    (kind === "video" ? "video/mp4" : "image/png");
  return { dataBase64: res.dataBase64, mimeType };
}

/** Pixel size for an aspect at a long edge, even numbers. */
function sizeFor(aspect: string, longEdge: number, sep = "x"): string {
  const [a = 16, b = 9] = aspect.split(":").map(Number);
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
  if (a >= b) return `${longEdge}${sep}${even((longEdge * b) / a)}`;
  return `${even((longEdge * a) / b)}${sep}${longEdge}`;
}

function modelFor(cfg: ProviderConfig, kind: "image" | "video"): string {
  const model = (kind === "image" ? cfg.imageModel : cfg.videoModel).trim();
  if (!model) {
    throw new Error(
      `这个平台还没填${kind === "image" ? "图片" : "视频"}模型。打开「模型 API」面板，在该平台的配置里填上模型 id 再生成。`,
    );
  }
  return model;
}

// ------------------------------------------------------- OpenAI-compatible
// Covers OpenAI itself and every OpenAI-compatible relay （中转）:
// images via /images/generations (+ /images/edits multipart when
// references are wired in), videos via the async /videos API.

/** Agnes AI (apihub.agnes-ai.com) video dialect detection. */
function isAgnes(cfg: ProviderConfig, model: string): boolean {
  return (
    cfg.baseUrl.includes("agnes-ai.com") ||
    model.toLowerCase().startsWith("agnes-")
  );
}

async function submitOpenAI(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  if (input.kind === "image") {
    const size = sizeFor(
      input.aspect,
      input.resolution === "ultra"
        ? 3840
        : input.resolution === "high"
          ? 2560
          : 1024,
    );
    let json: Json;
    if (input.refImages.length) {
      const res = await http({
        url: `${base(cfg)}/images/edits`,
        method: "POST",
        headers: bearer(cfg),
        multipart: {
          fields: { model, prompt: input.prompt, size, n: "1" },
          files: input.refImages.map((ref, i) => ({
            name: "image[]",
            filename: `reference-${i + 1}.${ref.mimeType === "image/png" ? "png" : "jpg"}`,
            contentType: ref.mimeType,
            dataBase64: ref.dataBase64,
          })),
        },
      });
      if (res.status < 200 || res.status >= 300) {
        throw httpError(cfg, res, "图生图");
      }
      json = parseJson(res);
    } else {
      json = await callJson(
        http,
        cfg,
        jsonReq(`${base(cfg)}/images/generations`, bearer(cfg), {
          model,
          prompt: input.prompt,
          size,
          n: 1,
        }),
        "生图",
      );
    }
    const b64 = str(dig(json, ["data", 0, "b64_json"]));
    if (b64) return { state: "done", media: { dataBase64: b64, mimeType: "image/png" } };
    const url = str(dig(json, ["data", 0, "url"]));
    if (url) {
      return { state: "done", media: await downloadMedia(http, cfg, url, "image") };
    }
    throw new Error("平台没有返回图片（响应里既没有 b64_json 也没有 url）");
  }
  // video
  if (isAgnes(cfg, model)) {
    // Agnes Video 2.5 speaks a dialect of the OpenAI Videos API:
    // `mode` is required (text / keyframe / reference), `size` is
    // a tier string ("720P", flash is fixed to it) with the shape
    // in `aspect_ratio`, and results are retrieved from
    // /agnesapi?video_id=&model_name= — the generic OpenAI body
    // failed with HTTP 400 "mode is required" on the user's
    // agnes-video-2.5-flash config.
    const body: Record<string, unknown> = {
      model,
      prompt: input.prompt,
      seconds: String(input.durationSec ?? 5),
      mode: input.refImages.length ? "reference" : "text",
      size:
        model.includes("flash") || input.resolution === "standard"
          ? "720P"
          : "1080P",
      aspect_ratio: input.aspect,
    };
    if (input.refImages.length) {
      body.images = input.refImages.slice(0, 5).map((ref) => dataUrl(ref));
    }
    const json = await callJson(
      http,
      cfg,
      jsonReq(`${base(cfg)}/videos`, bearer(cfg), body),
      "提交视频任务",
    );
    const id = str(json.video_id) ?? str(json.id) ?? str(json.task_id);
    if (!id) throw new Error("平台没有返回视频任务 id");
    return { state: "pending", externalId: id };
  }
  const body: Record<string, unknown> = {
    model,
    prompt: input.prompt,
    size: sizeFor(input.aspect, input.resolution === "standard" ? 1280 : 1920),
    seconds: String(input.durationSec ?? 5),
  };
  const firstRef = input.refImages[0];
  if (firstRef) {
    body.input_reference = { image_url: dataUrl(firstRef) };
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/videos`, bearer(cfg), body),
    "提交视频任务",
  );
  const id = str(json.id);
  if (!id) throw new Error("平台没有返回视频任务 id");
  return { state: "pending", externalId: id };
}

async function pollOpenAI(
  http: HttpFn,
  cfg: ProviderConfig,
  externalId: string,
): Promise<PollOutcome> {
  if (isAgnes(cfg, cfg.videoModel)) {
    const origin = base(cfg).replace(/\/v1$/, "");
    const res = await http({
      url: `${origin}/agnesapi?video_id=${encodeURIComponent(externalId)}&model_name=${encodeURIComponent(cfg.videoModel)}`,
      method: "GET",
      headers: bearer(cfg),
    });
    if (res.status < 200 || res.status >= 300) {
      throw httpError(cfg, res, "查询视频任务");
    }
    const json = parseJson(res);
    const status = str(json.status) ?? "";
    if (status === "completed" || status === "succeeded") {
      const url =
        str(dig(json, ["metadata", "url"])) ??
        str(json.video_url) ??
        str(json.url) ??
        str(dig(json, ["output", "url"]));
      if (!url) {
        return {
          state: "failed",
          error: "平台报告视频已完成，但没有返回视频地址",
        };
      }
      return {
        state: "done",
        media: await downloadMedia(http, cfg, url, "video"),
      };
    }
    if (status === "failed" || status === "cancelled") {
      return {
        state: "failed",
        error: scrub(
          str(dig(json, ["error", "message"])) ??
            str(json.error) ??
            str(json.detail) ??
            "平台报告视频生成失败",
          cfg,
        ),
      };
    }
    return { state: "pending" };
  }
  const res = await http({
    url: `${base(cfg)}/videos/${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: bearer(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询视频任务");
  }
  const json = parseJson(res);
  const status = str(json.status) ?? "";
  if (status === "completed" || status === "succeeded") {
    const media = await downloadMedia(
      http,
      cfg,
      `${base(cfg)}/videos/${encodeURIComponent(externalId)}/content`,
      "video",
      bearer(cfg),
    );
    return { state: "done", media };
  }
  if (status === "failed" || status === "cancelled") {
    return {
      state: "failed",
      error: scrub(
        str(dig(json, ["error", "message"])) ?? "平台报告视频生成失败",
        cfg,
      ),
    };
  }
  return { state: "pending" };
}

// ------------------------------------------------------------------ Gemini
//
// Google Flow's webpage cannot be embedded (flow.google.com sends
// X-Frame-Options: SAMEORIGIN, verified 2026-12-17) and Flow has no
// public API, so the in-canvas route to Flow's models is the official
// Gemini API: Nano Banana 3 for images and Gemini Omni Flash for
// video, both on the Interactions API (POST {base}/interactions).
// The legacy Veo predictLongRunning path stays for veo-* model ids a
// user may still have configured (the Gemini-API Veo preview shut
// down 2026-10-22; Imagen shut down 2026-08-17), and non-Nano-Banana
// image models keep the generateContent path.

function geminiHeaders(cfg: ProviderConfig): Record<string, string> {
  return { "x-goog-api-key": cfg.apiKey };
}

/** Pull the generated image/video out of an Interactions response:
 * steps[].content[] blocks of type image/video with base64 `data`
 * (the output_image/output_video convenience fields are SDK-only,
 * but read them too in case the REST shape grows them). */
function interactionMedia(
  json: Json,
  kind: "image" | "video",
): MediaResult | null {
  const direct = dig(json, [`output_${kind}`]);
  const directData = str(dig(direct, ["data"]));
  if (directData) {
    return {
      dataBase64: directData,
      mimeType:
        str(dig(direct, ["mime_type"])) ??
        (kind === "video" ? "video/mp4" : "image/png"),
    };
  }
  const steps = dig(json, ["steps"]);
  if (Array.isArray(steps)) {
    // Last matching block wins (final model output).
    let found: MediaResult | null = null;
    for (const step of steps) {
      const content = dig(step, ["content"]);
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (str(dig(block, ["type"])) !== kind) continue;
        const data = str(dig(block, ["data"]));
        if (data) {
          found = {
            dataBase64: data,
            mimeType:
              str(dig(block, ["mime_type"])) ??
              (kind === "video" ? "video/mp4" : "image/png"),
          };
        }
      }
    }
    if (found) return found;
  }
  return null;
}

async function submitGeminiInteraction(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
  model: string,
): Promise<SubmitOutcome> {
  const content: Record<string, unknown>[] = input.refImages
    .slice(0, 6)
    .map((ref) => ({
      type: "image",
      data: ref.dataBase64,
      mime_type: ref.mimeType,
    }));
  content.push({ type: "text", text: input.prompt });
  const body: Record<string, unknown> = { model, input: content };
  if (input.kind === "video") {
    // Background execution + polling: a 15s Omni render can outlast
    // one HTTP request's budget, and the external-gen worker already
    // polls pending jobs for up to 15 minutes.
    body.background = true;
    const secs = Math.min(15, Math.max(3, Math.round(input.durationSec ?? 8)));
    body.response_format = {
      type: "video",
      aspect_ratio: input.aspect === "9:16" ? "9:16" : "16:9",
      duration: `${secs}s`,
    };
  } else {
    body.response_format = {
      type: "image",
      aspect_ratio: input.aspect,
      ...(input.resolution === "ultra"
        ? { image_size: "4K" }
        : input.resolution === "high"
          ? { image_size: "2K" }
          : {}),
    };
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/interactions`, geminiHeaders(cfg), body),
    input.kind === "video" ? "提交 Omni Flash 视频任务" : "Nano Banana 生图",
  );
  const media = interactionMedia(json, input.kind);
  if (media) return { state: "done", media };
  const id = str(json.id);
  const status = str(json.status);
  if (id && status !== "completed" && status !== "failed") {
    // externalId carries the poll path so pollGemini can GET it as-is.
    return { state: "pending", externalId: `interactions/${id}` };
  }
  throw new Error(
    input.kind === "video"
      ? "Omni Flash 没有返回视频，可能被安全策略拦截，换个提示词试试"
      : "Nano Banana 没有返回图片，可能被安全策略拦截，换个提示词试试",
  );
}

async function submitGemini(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  const lower = model.toLowerCase();
  if (input.kind === "image") {
    if (lower.startsWith("imagen")) {
      throw new Error(
        "Imagen API 已于 2026-08-17 停服。把图片模型改成 gemini-nano-banana-3（Nano Banana 3，Flow 同源生图模型）再生成。",
      );
    }
    if (lower.includes("nano-banana")) {
      return submitGeminiInteraction(http, cfg, input, model);
    }
    const parts: Record<string, unknown>[] = [{ text: input.prompt }];
    for (const ref of input.refImages) {
      parts.push({
        inlineData: { mimeType: ref.mimeType, data: ref.dataBase64 },
      });
    }
    const json = await callJson(
      http,
      cfg,
      jsonReq(
        `${base(cfg)}/models/${encodeURIComponent(model)}:generateContent`,
        geminiHeaders(cfg),
        {
          contents: [{ parts }],
          generationConfig: {
            responseModalities: ["IMAGE"],
            imageConfig: { aspectRatio: input.aspect },
          },
        },
      ),
      "Gemini 生图",
    );
    const outParts = dig(json, ["candidates", 0, "content", "parts"]);
    if (Array.isArray(outParts)) {
      for (const part of outParts) {
        const data = str(dig(part, ["inlineData", "data"]));
        if (data) {
          return {
            state: "done",
            media: {
              dataBase64: data,
              mimeType: str(dig(part, ["inlineData", "mimeType"])) ?? "image/png",
            },
          };
        }
      }
    }
    throw new Error("Gemini 没有返回图片，可能被安全策略拦截，换个提示词试试");
  }
  if (!lower.startsWith("veo-")) {
    return submitGeminiInteraction(http, cfg, input, model);
  }
  const instance: Record<string, unknown> = { prompt: input.prompt };
  const firstRef = input.refImages[0];
  if (firstRef) {
    instance.image = {
      bytesBase64Encoded: firstRef.dataBase64,
      mimeType: firstRef.mimeType,
    };
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(
      `${base(cfg)}/models/${encodeURIComponent(model)}:predictLongRunning`,
      geminiHeaders(cfg),
      {
        instances: [instance],
        parameters: {
          aspectRatio: input.aspect === "9:16" ? "9:16" : "16:9",
          durationSeconds: input.durationSec ?? 8,
          resolution: input.resolution === "standard" ? "720p" : "1080p",
        },
      },
    ),
    "提交 Veo 视频任务",
  );
  const name = str(json.name);
  if (!name) throw new Error("Veo 没有返回任务名");
  return { state: "pending", externalId: name };
}

async function pollGemini(
  http: HttpFn,
  cfg: ProviderConfig,
  externalId: string,
): Promise<PollOutcome> {
  const res = await http({
    url: `${base(cfg)}/${externalId}`,
    method: "GET",
    headers: geminiHeaders(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询 Gemini 任务");
  }
  const json = parseJson(res);
  if (externalId.startsWith("interactions/")) {
    const status = str(json.status);
    if (status === "failed" || status === "cancelled") {
      return {
        state: "failed",
        error: scrub(
          str(dig(json, ["error", "message"])) ?? "Omni Flash 生成失败",
          cfg,
        ),
      };
    }
    const media = interactionMedia(json, "video");
    if (media) return { state: "done", media };
    if (status === "completed") {
      return { state: "failed", error: "Omni Flash 任务完成但没有返回视频" };
    }
    return { state: "pending" };
  }
  if (!json.done) return { state: "pending" };
  const errMsg = str(dig(json, ["error", "message"]));
  if (errMsg) return { state: "failed", error: scrub(errMsg, cfg) };
  const uri =
    str(
      dig(json, [
        "response",
        "generateVideoResponse",
        "generatedSamples",
        0,
        "video",
        "uri",
      ]),
    ) ??
    str(dig(json, ["response", "generatedVideos", 0, "video", "uri"]));
  if (!uri) return { state: "failed", error: "Veo 任务完成但没有返回视频地址" };
  const media = await downloadMedia(http, cfg, uri, "video", geminiHeaders(cfg));
  return { state: "done", media };
}

// --------------------------------------------------------------------- fal

async function submitFal(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  const body: Record<string, unknown> = { prompt: input.prompt };
  if (input.kind === "image") body.aspect_ratio = input.aspect;
  if (input.refImages.length === 1 && input.refImages[0]) {
    body.image_url = dataUrl(input.refImages[0]);
  } else if (input.refImages.length > 1) {
    body.image_urls = input.refImages.map(dataUrl);
    if (input.refImages[0]) body.image_url = dataUrl(input.refImages[0]);
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/${model}`, { Authorization: `Key ${cfg.apiKey}` }, body),
    "提交 fal 任务",
  );
  const statusUrl = str(json.status_url);
  const responseUrl = str(json.response_url);
  if (!statusUrl || !responseUrl) {
    throw new Error("fal 没有返回任务查询地址");
  }
  return {
    state: "pending",
    externalId: JSON.stringify({ s: statusUrl, r: responseUrl }),
  };
}

async function pollFal(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
): Promise<PollOutcome> {
  let urls: { s?: string; r?: string } = {};
  try {
    urls = JSON.parse(externalId) as { s?: string; r?: string };
  } catch {
    return { state: "failed", error: "fal 任务记录损坏，请重新生成" };
  }
  if (!urls.s || !urls.r) return { state: "failed", error: "fal 任务记录损坏，请重新生成" };
  const headers = { Authorization: `Key ${cfg.apiKey}` };
  const statusRes = await http({ url: urls.s, method: "GET", headers });
  if (statusRes.status < 200 || statusRes.status >= 300) {
    throw httpError(cfg, statusRes, "查询 fal 任务");
  }
  const status = str(parseJson(statusRes).status) ?? "";
  if (status !== "COMPLETED") return { state: "pending" };
  const result = await callJson(
    http,
    cfg,
    { url: urls.r, method: "GET", headers },
    "取 fal 结果",
  );
  const url =
    str(dig(result, ["images", 0, "url"])) ??
    str(dig(result, ["image", "url"])) ??
    str(dig(result, ["video", "url"])) ??
    str(result.video_url);
  if (!url) return { state: "failed", error: "fal 任务完成但响应里没有媒体地址" };
  return { state: "done", media: await downloadMedia(http, cfg, url, kind) };
}

// --------------------------------------------------------------- Replicate

async function submitReplicate(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  const inp: Record<string, unknown> = {
    prompt: input.prompt,
    aspect_ratio: input.aspect,
  };
  if (input.kind === "video") inp.duration = input.durationSec ?? 5;
  const firstRef = input.refImages[0];
  if (firstRef) {
    inp.image = dataUrl(firstRef);
    inp.input_image = dataUrl(firstRef);
  }
  // Official models are addressed by owner/name in the path;
  // /predictions' `version` field wants a version hash, so sending
  // "black-forest-labs/flux-schnell" there fails with a real key
  // (2026-12-15 audit). A bare hash still goes through /predictions.
  const json = model.includes("/")
    ? await callJson(
        http,
        cfg,
        jsonReq(`${base(cfg)}/models/${model}/predictions`, bearer(cfg), {
          input: inp,
        }),
        "提交 Replicate 任务",
      )
    : await callJson(
        http,
        cfg,
        jsonReq(`${base(cfg)}/predictions`, bearer(cfg), {
          version: model,
          input: inp,
        }),
        "提交 Replicate 任务",
      );
  const id = str(json.id);
  if (!id) throw new Error("Replicate 没有返回任务 id");
  return { state: "pending", externalId: id };
}

async function pollReplicate(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
): Promise<PollOutcome> {
  const res = await http({
    url: `${base(cfg)}/predictions/${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: bearer(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询 Replicate 任务");
  }
  const json = parseJson(res);
  const status = str(json.status) ?? "";
  if (status === "succeeded") {
    const output = json.output;
    const url =
      str(output) ??
      (Array.isArray(output) ? str(output[0]) : undefined) ??
      str(dig(output, ["url"]));
    if (!url) return { state: "failed", error: "Replicate 完成但没有返回媒体地址" };
    return { state: "done", media: await downloadMedia(http, cfg, url, kind) };
  }
  if (status === "failed" || status === "canceled") {
    return {
      state: "failed",
      error: scrub(str(json.error) ?? "Replicate 报告生成失败", cfg),
    };
  }
  return { state: "pending" };
}

// ------------------------------------------------------------------ Runway

function runwayHeaders(cfg: ProviderConfig): Record<string, string> {
  return { ...bearer(cfg), "X-Runway-Version": "2024-11-06" };
}

function runwayRatio(aspect: string, kind: "image" | "video"): string {
  if (kind === "image") {
    return (
      {
        "16:9": "1920:1080",
        "9:16": "1080:1920",
        "1:1": "1024:1024",
        "4:3": "1360:1024",
        "3:4": "1024:1360",
      }[aspect] ?? "1920:1080"
    );
  }
  return (
    {
      "16:9": "1280:720",
      "9:16": "720:1280",
      "1:1": "960:960",
      "4:3": "1104:832",
      "3:4": "832:1104",
    }[aspect] ?? "1280:720"
  );
}

async function submitRunway(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  let path: string;
  let body: Record<string, unknown>;
  if (input.kind === "image") {
    path = "/text_to_image";
    body = {
      model,
      promptText: input.prompt.slice(0, 1000),
      ratio: runwayRatio(input.aspect, "image"),
    };
    const firstRef = input.refImages[0];
    if (firstRef) {
      body.referenceImages = [{ uri: dataUrl(firstRef), tag: "reference" }];
    }
  } else if (input.refImages[0]) {
    path = "/image_to_video";
    body = {
      model,
      promptImage: dataUrl(input.refImages[0]),
      promptText: input.prompt.slice(0, 1000),
      ratio: runwayRatio(input.aspect, "video"),
      duration: input.durationSec ?? 5,
    };
  } else {
    path = "/text_to_video";
    body = {
      model,
      promptText: input.prompt.slice(0, 1000),
      ratio: runwayRatio(input.aspect, "video"),
      duration: input.durationSec ?? 5,
    };
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}${path}`, runwayHeaders(cfg), body),
    "提交 Runway 任务",
  );
  const id = str(json.id);
  if (!id) throw new Error("Runway 没有返回任务 id");
  return { state: "pending", externalId: id };
}

async function pollRunway(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
): Promise<PollOutcome> {
  const res = await http({
    url: `${base(cfg)}/tasks/${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: runwayHeaders(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询 Runway 任务");
  }
  const json = parseJson(res);
  const status = str(json.status) ?? "";
  if (status === "SUCCEEDED") {
    const output = json.output;
    const url = Array.isArray(output) ? str(output[0]) : str(output);
    if (!url) return { state: "failed", error: "Runway 完成但没有返回媒体地址" };
    return { state: "done", media: await downloadMedia(http, cfg, url, kind) };
  }
  if (status === "FAILED" || status === "CANCELLED") {
    return {
      state: "failed",
      error: scrub(str(json.failure) ?? "Runway 报告生成失败", cfg),
    };
  }
  return { state: "pending" };
}

// ------------------------------------------------------------ 火山方舟 Ark

async function submitVolc(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  if (input.kind === "image") {
    const body: Record<string, unknown> = {
      model,
      prompt: input.prompt,
      size:
        input.resolution === "standard"
          ? "2K"
          : sizeFor(input.aspect, input.resolution === "ultra" ? 3840 : 2560),
      response_format: "url",
      watermark: false,
    };
    if (input.refImages.length) {
      body.image = input.refImages.map(dataUrl);
    }
    const json = await callJson(
      http,
      cfg,
      jsonReq(`${base(cfg)}/images/generations`, bearer(cfg), body),
      "Seedream 生图",
    );
    const url = str(dig(json, ["data", 0, "url"]));
    const b64 = str(dig(json, ["data", 0, "b64_json"]));
    if (b64) return { state: "done", media: { dataBase64: b64, mimeType: "image/png" } };
    if (url) return { state: "done", media: await downloadMedia(http, cfg, url, "image") };
    throw new Error("Seedream 没有返回图片地址");
  }
  const content: Record<string, unknown>[] = [
    { type: "text", text: input.prompt },
  ];
  for (const ref of input.refImages) {
    content.push({
      type: "image_url",
      image_url: { url: dataUrl(ref) },
      role: "reference_image",
    });
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/contents/generations/tasks`, bearer(cfg), {
      model,
      content,
      ratio: input.aspect,
      duration: input.durationSec ?? 5,
      resolution: input.resolution === "standard" ? "720p" : "1080p",
      watermark: false,
    }),
    "提交 Seedance 视频任务",
  );
  const id = str(json.id);
  if (!id) throw new Error("Seedance 没有返回任务 id");
  return { state: "pending", externalId: id };
}

async function pollVolc(
  http: HttpFn,
  cfg: ProviderConfig,
  externalId: string,
): Promise<PollOutcome> {
  const res = await http({
    url: `${base(cfg)}/contents/generations/tasks/${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: bearer(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询 Seedance 任务");
  }
  const json = parseJson(res);
  const status = str(json.status) ?? "";
  if (status === "succeeded") {
    const url = str(dig(json, ["content", "video_url"]));
    if (!url) return { state: "failed", error: "Seedance 完成但没有返回视频地址" };
    return { state: "done", media: await downloadMedia(http, cfg, url, "video") };
  }
  if (status === "failed" || status === "expired" || status === "cancelled") {
    return {
      state: "failed",
      error: scrub(
        str(dig(json, ["error", "message"])) ?? `Seedance 任务${status}`,
        cfg,
      ),
    };
  }
  return { state: "pending" };
}

// ------------------------------------------------------------- 阿里百炼

async function submitDashScope(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  let model = modelFor(cfg, input.kind);
  const headers = { ...bearer(cfg), "X-DashScope-Async": "enable" };
  if (input.kind === "image" && input.refImages.length) {
    // Reference-guided image editing goes through the synchronous
    // multimodal endpoint (qwen-image-edit family).
    if (!/edit/i.test(model)) model = "qwen-image-edit-plus";
    const content: Record<string, unknown>[] = input.refImages.map((ref) => ({
      image: dataUrl(ref),
    }));
    content.push({ text: input.prompt });
    const json = await callJson(
      http,
      cfg,
      jsonReq(
        `${base(cfg)}/services/aigc/multimodal-generation/generation`,
        bearer(cfg),
        {
          model,
          input: { messages: [{ role: "user", content }] },
          parameters: { n: 1, watermark: false },
        },
      ),
      "百炼图生图",
    );
    const url = str(
      dig(json, ["output", "choices", 0, "message", "content", 0, "image"]),
    );
    if (!url) throw new Error("百炼没有返回图片地址");
    return { state: "done", media: await downloadMedia(http, cfg, url, "image") };
  }
  if (input.kind === "image") {
    const json = await callJson(
      http,
      cfg,
      jsonReq(
        `${base(cfg)}/services/aigc/text2image/image-synthesis`,
        headers,
        {
          model,
          input: { prompt: input.prompt },
          parameters: {
            size: sizeFor(input.aspect, 1328, "*"),
            n: 1,
            watermark: false,
          },
        },
      ),
      "提交百炼生图任务",
    );
    const taskId = str(dig(json, ["output", "task_id"]));
    if (!taskId) throw new Error("百炼没有返回任务 id");
    return { state: "pending", externalId: taskId };
  }
  // video
  const firstRef = input.refImages[0];
  if (firstRef) model = model.replace(/t2v/i, "i2v");
  const inp: Record<string, unknown> = { prompt: input.prompt };
  if (firstRef) inp.img_url = dataUrl(firstRef);
  const json = await callJson(
    http,
    cfg,
    jsonReq(
      `${base(cfg)}/services/aigc/video-generation/video-synthesis`,
      headers,
      {
        model,
        input: inp,
        parameters: {
          size: sizeFor(input.aspect, input.resolution === "standard" ? 1280 : 1920, "*"),
          duration: input.durationSec ?? 5,
          watermark: false,
        },
      },
    ),
    "提交百炼视频任务",
  );
  const taskId = str(dig(json, ["output", "task_id"]));
  if (!taskId) throw new Error("百炼没有返回任务 id");
  return { state: "pending", externalId: taskId };
}

async function pollDashScope(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
): Promise<PollOutcome> {
  const res = await http({
    url: `${base(cfg)}/tasks/${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: bearer(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询百炼任务");
  }
  const json = parseJson(res);
  const status = str(dig(json, ["output", "task_status"])) ?? "";
  if (status === "SUCCEEDED") {
    const url =
      str(dig(json, ["output", "video_url"])) ??
      str(dig(json, ["output", "results", 0, "url"]));
    if (!url) return { state: "failed", error: "百炼任务完成但没有返回媒体地址" };
    return { state: "done", media: await downloadMedia(http, cfg, url, kind) };
  }
  if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN") {
    return {
      state: "failed",
      error: scrub(
        str(dig(json, ["output", "message"])) ?? `百炼任务${status}`,
        cfg,
      ),
    };
  }
  return { state: "pending" };
}

// --------------------------------------------------------------- 硅基流动

async function submitSiliconFlow(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  let model = modelFor(cfg, input.kind);
  if (input.kind === "image") {
    const body: Record<string, unknown> = {
      model,
      prompt: input.prompt,
      image_size: sizeFor(input.aspect, 1024),
    };
    const firstRef = input.refImages[0];
    if (firstRef) body.image = dataUrl(firstRef);
    const json = await callJson(
      http,
      cfg,
      jsonReq(`${base(cfg)}/images/generations`, bearer(cfg), body),
      "硅基流动生图",
    );
    const url =
      str(dig(json, ["images", 0, "url"])) ??
      str(dig(json, ["data", 0, "url"]));
    if (!url) throw new Error("硅基流动没有返回图片地址");
    return { state: "done", media: await downloadMedia(http, cfg, url, "image") };
  }
  const firstRef = input.refImages[0];
  if (firstRef) model = model.replace(/T2V/i, "I2V");
  const body: Record<string, unknown> = {
    model,
    prompt: input.prompt,
    image_size: sizeFor(input.aspect, 1280),
    duration: input.durationSec ?? 5,
    ratio: input.aspect,
  };
  if (firstRef) body.image = dataUrl(firstRef);
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/video/submit`, bearer(cfg), body),
    "提交硅基流动视频任务",
  );
  const id = str(json.requestId) ?? str(json.request_id) ?? str(json.id);
  if (!id) throw new Error("硅基流动没有返回任务 id");
  return { state: "pending", externalId: id };
}

async function pollSiliconFlow(
  http: HttpFn,
  cfg: ProviderConfig,
  externalId: string,
): Promise<PollOutcome> {
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/video/status`, bearer(cfg), {
      requestId: externalId,
    }),
    "查询硅基流动视频任务",
  );
  const status = str(json.status) ?? "";
  if (status === "Succeed" || status === "succeeded" || status === "SUCCEEDED") {
    const url = str(dig(json, ["results", "videos", 0, "url"]));
    if (!url) return { state: "failed", error: "硅基流动完成但没有返回视频地址" };
    return { state: "done", media: await downloadMedia(http, cfg, url, "video") };
  }
  if (/fail/i.test(status)) {
    return {
      state: "failed",
      error: scrub(str(json.reason) ?? "硅基流动报告视频生成失败", cfg),
    };
  }
  return { state: "pending" };
}

// ----------------------------------------------------------------- MiniMax

async function submitMiniMax(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  if (input.kind === "image") {
    const body: Record<string, unknown> = {
      model,
      prompt: input.prompt,
      aspect_ratio: input.aspect,
      response_format: "url",
      n: 1,
    };
    const firstRef = input.refImages[0];
    if (firstRef) {
      body.subject_reference = [
        { type: "character", image_file: dataUrl(firstRef) },
      ];
    }
    const json = await callJson(
      http,
      cfg,
      jsonReq(`${base(cfg)}/v1/image_generation`, bearer(cfg), body),
      "MiniMax 生图",
    );
    const url = str(dig(json, ["data", "image_urls", 0]));
    if (!url) {
      const msg = str(dig(json, ["base_resp", "status_msg"]));
      throw new Error(scrub(msg ?? "MiniMax 没有返回图片地址", cfg));
    }
    return { state: "done", media: await downloadMedia(http, cfg, url, "image") };
  }
  const body: Record<string, unknown> = {
    model,
    prompt: input.prompt,
    duration: input.durationSec === 10 ? 10 : 6,
    resolution: input.resolution === "standard" ? "768P" : "1080P",
  };
  const firstRef = input.refImages[0];
  if (firstRef) body.first_frame_image = dataUrl(firstRef);
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/v1/video_generation`, bearer(cfg), body),
    "提交海螺视频任务",
  );
  const taskId = str(json.task_id);
  if (!taskId) {
    const msg = str(dig(json, ["base_resp", "status_msg"]));
    throw new Error(scrub(msg ?? "海螺没有返回任务 id", cfg));
  }
  return { state: "pending", externalId: taskId };
}

async function pollMiniMax(
  http: HttpFn,
  cfg: ProviderConfig,
  externalId: string,
): Promise<PollOutcome> {
  const res = await http({
    url: `${base(cfg)}/v1/query/video_generation?task_id=${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: bearer(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询海螺任务");
  }
  const json = parseJson(res);
  // MiniMax reports auth/business errors as HTTP 200 + base_resp
  // (2026-12-15 fake-key probe); without this the poll would read
  // "no status" as pending forever.
  const baseCode = dig(json, ["base_resp", "status_code"]);
  if (typeof baseCode === "number" && baseCode !== 0) {
    return {
      state: "failed",
      error: scrub(
        str(dig(json, ["base_resp", "status_msg"])) ??
          `MiniMax 错误码 ${baseCode}`,
        cfg,
      ),
    };
  }
  const status = str(json.status) ?? "";
  if (status === "Success") {
    const fileId = str(json.file_id);
    if (!fileId) return { state: "failed", error: "海螺完成但没有返回文件 id" };
    const fileRes = await http({
      url: `${base(cfg)}/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
      method: "GET",
      headers: bearer(cfg),
    });
    if (fileRes.status < 200 || fileRes.status >= 300) {
      throw httpError(cfg, fileRes, "取海螺视频文件");
    }
    const url = str(dig(parseJson(fileRes), ["file", "download_url"]));
    if (!url) return { state: "failed", error: "海螺没有返回视频下载地址" };
    return { state: "done", media: await downloadMedia(http, cfg, url, "video") };
  }
  if (status === "Fail") {
    return { state: "failed", error: "海螺报告视频生成失败" };
  }
  return { state: "pending" };
}

// -------------------------------------------------------------------- 可灵
// Two generations of the Kling API: the current Bearer-key API with
// the model in the path (kling-4.0 etc. on api-singapore /
// api-beijing), and the legacy AccessKey:SecretKey JWT API under
// /v1/videos + /v1/images on api.klingai.com. Which one runs is
// decided by the key shape the user pasted.

function klingLegacy(cfg: ProviderConfig): boolean {
  return cfg.apiKey.includes(":");
}

async function klingHeaders(
  cfg: ProviderConfig,
  signKling?: SignKlingFn,
): Promise<Record<string, string>> {
  if (!klingLegacy(cfg)) return bearer(cfg);
  const [ak = "", sk = ""] = cfg.apiKey.split(":");
  if (!signKling) throw new Error("可灵旧版 AK:SK 需要签名通道");
  const token = await signKling(ak.trim(), sk.trim());
  return { Authorization: `Bearer ${token}` };
}

function klingBase(cfg: ProviderConfig): string {
  return klingLegacy(cfg) ? "https://api.klingai.com" : base(cfg);
}

async function submitKling(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
  signKling?: SignKlingFn,
): Promise<SubmitOutcome> {
  const model = modelFor(cfg, input.kind);
  const headers = await klingHeaders(cfg, signKling);
  const firstRef = input.refImages[0];
  if (klingLegacy(cfg)) {
    const legacyModel = /kling-v/i.test(model) ? model : "kling-v2-1";
    if (input.kind === "image") {
      const json = await callJson(
        http,
        cfg,
        jsonReq(`${klingBase(cfg)}/v1/images/generations`, headers, {
          model_name: legacyModel,
          prompt: input.prompt,
          aspect_ratio: input.aspect,
          n: 1,
        }),
        "提交可灵生图任务",
      );
      const id = str(dig(json, ["data", "task_id"]));
      if (!id) throw new Error("可灵没有返回任务 id");
      return { state: "pending", externalId: id };
    }
    const path = firstRef ? "/v1/videos/image2video" : "/v1/videos/text2video";
    const body: Record<string, unknown> = {
      model_name: legacyModel,
      prompt: input.prompt,
      duration: String(input.durationSec ?? 5),
      mode: input.resolution === "standard" ? "std" : "pro",
    };
    if (firstRef) body.image = firstRef.dataBase64;
    else body.aspect_ratio = input.aspect;
    const json = await callJson(
      http,
      cfg,
      jsonReq(`${klingBase(cfg)}${path}`, headers, body),
      "提交可灵视频任务",
    );
    const id = str(dig(json, ["data", "task_id"]));
    if (!id) throw new Error("可灵没有返回任务 id");
    return { state: "pending", externalId: id };
  }
  // Current Bearer API: model in the path.
  if (input.kind === "image") {
    throw new Error(
      "可灵新版 API 的生图接口格式与视频不同，暂未接入；生图请用旧版 AK:SK，或换 fal / 火山 / 百炼。视频可正常使用。",
    );
  }
  const path = firstRef
    ? `/image-to-video/${encodeURIComponent(model)}`
    : `/text-to-video/${encodeURIComponent(model)}`;
  const body: Record<string, unknown> = {
    prompt: input.prompt,
    duration: input.durationSec ?? 5,
    aspect_ratio: input.aspect,
    resolution: input.resolution === "standard" ? "720p" : "1080p",
  };
  if (firstRef) body.image = dataUrl(firstRef);
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${klingBase(cfg)}${path}`, headers, body),
    "提交可灵视频任务",
  );
  const id =
    str(dig(json, ["data", "id"])) ??
    str(dig(json, ["data", "task_id"])) ??
    str(json.id);
  if (!id) throw new Error("可灵没有返回任务 id");
  return { state: "pending", externalId: id };
}

async function pollKling(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
  signKling?: SignKlingFn,
): Promise<PollOutcome> {
  const headers = await klingHeaders(cfg, signKling);
  if (klingLegacy(cfg)) {
    const paths =
      kind === "image"
        ? [`/v1/images/generations/${encodeURIComponent(externalId)}`]
        : [
            `/v1/videos/text2video/${encodeURIComponent(externalId)}`,
            `/v1/videos/image2video/${encodeURIComponent(externalId)}`,
          ];
    let json: Json | null = null;
    for (const path of paths) {
      const res = await http({
        url: `${klingBase(cfg)}${path}`,
        method: "GET",
        headers,
      });
      if (res.status >= 200 && res.status < 300) {
        json = parseJson(res);
        break;
      }
      if (path === paths[paths.length - 1]) {
        throw httpError(cfg, res, "查询可灵任务");
      }
    }
    if (!json) return { state: "pending" };
    const status = str(dig(json, ["data", "task_status"])) ?? "";
    if (status === "succeed") {
      const url =
        str(dig(json, ["data", "task_result", "videos", 0, "url"])) ??
        str(dig(json, ["data", "task_result", "images", 0, "url"]));
      if (!url) return { state: "failed", error: "可灵完成但没有返回媒体地址" };
      return { state: "done", media: await downloadMedia(http, cfg, url, kind) };
    }
    if (status === "failed") {
      return {
        state: "failed",
        error: scrub(
          str(dig(json, ["data", "task_status_msg"])) ?? "可灵报告生成失败",
          cfg,
        ),
      };
    }
    return { state: "pending" };
  }
  const res = await http({
    url: `${klingBase(cfg)}/tasks?task_ids=${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: { ...headers, "Content-Type": "application/json" },
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询可灵任务");
  }
  const json = parseJson(res);
  const task = dig(json, ["data", 0]) ?? dig(json, ["data"]) ?? json;
  const status = (str(dig(task, ["status"])) ?? "").toLowerCase();
  if (["succeed", "succeeded", "success", "completed"].includes(status)) {
    const url =
      str(dig(task, ["result", "videos", 0, "url"])) ??
      str(dig(task, ["task_result", "videos", 0, "url"])) ??
      str(dig(task, ["videos", 0, "url"])) ??
      str(dig(task, ["video", "url"])) ??
      str(dig(task, ["url"]));
    if (!url) return { state: "failed", error: "可灵完成但没有返回视频地址" };
    return { state: "done", media: await downloadMedia(http, cfg, url, "video") };
  }
  if (["failed", "fail", "error"].includes(status)) {
    return {
      state: "failed",
      error: scrub(str(dig(task, ["message"])) ?? "可灵报告生成失败", cfg),
    };
  }
  return { state: "pending" };
}

// -------------------------------------------------------------- OpenRouter

async function submitOpenRouter(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  if (input.kind === "video") {
    throw new Error("OpenRouter 只接生图；视频请选 fal / Replicate / 官方 API 平台");
  }
  const model = modelFor(cfg, "image");
  const content: Record<string, unknown>[] = [
    { type: "text", text: `${input.prompt}\n\n画幅比例 ${input.aspect}。` },
  ];
  for (const ref of input.refImages) {
    content.push({ type: "image_url", image_url: { url: dataUrl(ref) } });
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/chat/completions`, bearer(cfg), {
      model,
      messages: [{ role: "user", content }],
      modalities: ["image", "text"],
    }),
    "OpenRouter 生图",
  );
  const url = str(
    dig(json, ["choices", 0, "message", "images", 0, "image_url", "url"]),
  );
  if (!url) throw new Error("OpenRouter 没有返回图片（确认模型支持生图）");
  return { state: "done", media: await downloadMedia(http, cfg, url, "image") };
}

// ------------------------------------------------------------- RunningHub
// Workflow-hosting platform (ComfyUI in the cloud), NOT a model API:
// the "model" field carries a workflowId, optionally with the prompt
// node mapping "workflowId:nodeId:fieldName" so the canvas prompt can
// be injected via nodeInfoList. Without the mapping the workflow runs
// with its saved parameters and the prompt is not injected — the
// preset note says so. Reference images need an image-node mapping
// we don't have a field for yet, so they fail loudly instead of
// being silently dropped.

async function submitRunningHub(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const spec = modelFor(cfg, input.kind);
  if (input.refImages.length) {
    throw new Error(
      "RunningHub 参考图暂未适配（需要给工作流的图片节点做映射）：先去掉参考图生成，或换 fal / 火山等平台带参考图。",
    );
  }
  const [workflowId = "", nodeId, fieldName] = spec.split(":").map((s) => s.trim());
  if (!workflowId) throw new Error("RunningHub 没填 workflowId");
  const nodeInfoList =
    nodeId && fieldName
      ? [{ nodeId, fieldName, fieldValue: input.prompt }]
      : [];
  const res = await http(
    jsonReq(`${base(cfg)}/task/openapi/create`, bearer(cfg), {
      apiKey: cfg.apiKey,
      workflowId,
      nodeInfoList,
    }),
  );
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "提交 RunningHub 工作流任务");
  }
  const json = parseJson(res);
  const code = json.code;
  if (typeof code === "number" && code !== 0) {
    throw new Error(
      scrub(
        `RunningHub 提交失败（code ${code}）：${str(json.msg) ?? "平台未给出原因"}`,
        cfg,
      ),
    );
  }
  const taskId =
    str(dig(json, ["data", "taskId"])) ??
    (typeof dig(json, ["data", "taskId"]) === "number"
      ? String(dig(json, ["data", "taskId"]))
      : undefined);
  if (!taskId) throw new Error("RunningHub 没有返回任务 id");
  return { state: "pending", externalId: taskId };
}

async function pollRunningHub(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
): Promise<PollOutcome> {
  const res = await http(
    jsonReq(`${base(cfg)}/openapi/v2/query`, bearer(cfg), {
      taskId: externalId,
    }),
  );
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询 RunningHub 任务");
  }
  const json = parseJson(res);
  const status = str(json.status) ?? "";
  if (status === "SUCCESS") {
    const results = json.results;
    const url = Array.isArray(results)
      ? str(dig(results[0], ["url"]))
      : undefined;
    if (url) {
      return { state: "done", media: await downloadMedia(http, cfg, url, kind) };
    }
    // Workflow tasks may only expose outputs via the legacy endpoint.
    const outRes = await http(
      jsonReq(`${base(cfg)}/task/openapi/outputs`, bearer(cfg), {
        apiKey: cfg.apiKey,
        taskId: externalId,
      }),
    );
    if (outRes.status >= 200 && outRes.status < 300) {
      const outJson = parseJson(outRes);
      const data = outJson.data;
      const outUrl = Array.isArray(data)
        ? (str(dig(data[0], ["fileUrl"])) ?? str(dig(data[0], ["url"])))
        : undefined;
      if (outUrl) {
        return {
          state: "done",
          media: await downloadMedia(http, cfg, outUrl, kind),
        };
      }
    }
    return {
      state: "failed",
      error: "RunningHub 任务成功但没有返回结果地址（结果链接 24 小时有效）",
    };
  }
  if (status === "FAILED") {
    return {
      state: "failed",
      error: scrub(
        str(json.errorMessage) ?? str(json.failedReason) ?? "RunningHub 工作流运行失败",
        cfg,
      ),
    };
  }
  const errorCode = str(json.errorCode);
  if (!status && errorCode && errorCode !== "0") {
    return {
      state: "failed",
      error: scrub(
        `RunningHub 查询失败（${errorCode}）：${str(json.errorMessage) ?? ""}`,
        cfg,
      ),
    };
  }
  return { state: "pending" };
}

// ----------------------------------------------------------------- Liblib
// LiblibAI open platform: HMAC-SHA1 signed requests
// (AccessKey:SecretKey pasted as one key), templateUuid-driven
// text-to-image, async status polling. Signing uses WebCrypto so it
// works in both the action bundle and the privileged worker.

async function liblibSignedUrl(
  cfg: ProviderConfig,
  uri: string,
): Promise<string> {
  const [accessKey = "", secretKey = ""] = cfg.apiKey.split(":");
  if (!accessKey.trim() || !secretKey.trim()) {
    throw new Error(
      "Liblib 的 Key 要填 AccessKey:SecretKey（开放平台的两个 Key 用英文冒号拼起来）",
    );
  }
  const timestamp = String(Date.now());
  const nonce = Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 16).toString(16),
  ).join("");
  const content = `${uri}&${timestamp}&${nonce}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secretKey.trim()),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(content),
  );
  const signature = Buffer.from(sig)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const q = new URLSearchParams({
    AccessKey: accessKey.trim(),
    Signature: signature,
    Timestamp: timestamp,
    SignatureNonce: nonce,
  });
  return `${base(cfg)}${uri}?${q.toString()}`;
}

async function submitLiblib(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  if (input.kind === "video") {
    throw new Error("Liblib 只接文生图；视频请选 RunningHub / 可灵 / 火山等平台");
  }
  if (input.refImages.length) {
    throw new Error(
      "Liblib 参考图暂未适配（图生图需要先上传图片拿 URL）：先去掉参考图，或换 fal / 火山等平台带参考图。",
    );
  }
  const templateUuid = modelFor(cfg, "image");
  const uri =
    templateUuid === "5d7e67009b344550bc1aa6ccbfa1d7f4"
      ? "/api/generate/webui/text2img/ultra"
      : "/api/generate/webui/text2img";
  const [w = 1024, h = 1024] = sizeFor(input.aspect, 1024).split("x").map(Number);
  const url = await liblibSignedUrl(cfg, uri);
  const res = await http(
    jsonReq(url, {}, {
      templateUuid,
      generateParams: {
        prompt: input.prompt,
        imageSize: { width: w, height: h },
        imgCount: 1,
      },
    }),
  );
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "提交 Liblib 生图任务");
  }
  const json = parseJson(res);
  if (typeof json.code === "number" && json.code !== 0) {
    throw new Error(
      scrub(
        `Liblib 提交失败（code ${json.code}）：${str(json.msg) ?? str(json.message) ?? "平台未给出原因"}`,
        cfg,
      ),
    );
  }
  const uuid = str(dig(json, ["data", "generateUuid"]));
  if (!uuid) throw new Error("Liblib 没有返回任务 generateUuid");
  return { state: "pending", externalId: uuid };
}

async function pollLiblib(
  http: HttpFn,
  cfg: ProviderConfig,
  externalId: string,
): Promise<PollOutcome> {
  const url = await liblibSignedUrl(cfg, "/api/generate/webui/status");
  const res = await http(jsonReq(url, {}, { generateUuid: externalId }));
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询 Liblib 任务");
  }
  const json = parseJson(res);
  if (typeof json.code === "number" && json.code !== 0) {
    return {
      state: "failed",
      error: scrub(
        `Liblib 查询失败（code ${json.code}）：${str(json.msg) ?? ""}`,
        cfg,
      ),
    };
  }
  const status = dig(json, ["data", "generateStatus"]);
  if (status === 5) {
    const imgUrl =
      str(dig(json, ["data", "images", 0, "imageUrl"])) ??
      str(dig(json, ["data", "images", 0, "url"]));
    if (!imgUrl) return { state: "failed", error: "Liblib 完成但没有返回图片地址" };
    return {
      state: "done",
      media: await downloadMedia(http, cfg, imgUrl, "image"),
    };
  }
  if (status === 6 || status === 7) {
    return {
      state: "failed",
      error: scrub(
        str(dig(json, ["data", "generateMsg"])) ?? "Liblib 报告生成失败",
        cfg,
      ),
    };
  }
  return { state: "pending" };
}

// ------------------------------------------------------------- Comfy Cloud
// Workflow-hosting: the "model" field holds an API-format ComfyUI
// workflow JSON. The canvas prompt is injected into the first
// CLIPTextEncode node; reference images are uploaded and injected
// into LoadImage nodes in order. No workflow JSON = no generation;
// the preset note says so instead of pretending a model name works.

function comfyHeaders(cfg: ProviderConfig): Record<string, string> {
  return { "X-API-Key": cfg.apiKey };
}

async function submitComfy(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  const raw = modelFor(cfg, input.kind);
  let workflow: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    workflow = parsed as typeof workflow;
  } catch {
    throw new Error(
      "Comfy Cloud 的图片/视频框要粘贴 API 格式工作流 JSON（ComfyUI 里 File → Export (API) 导出的那份），不是模型名。",
    );
  }
  const nodes = Object.values(workflow);
  const textNode = nodes.find(
    (n) =>
      typeof n?.class_type === "string" &&
      n.class_type.includes("CLIPTextEncode") &&
      typeof n.inputs?.text === "string",
  );
  if (!textNode?.inputs) {
    throw new Error(
      "这个工作流里没有 CLIPTextEncode 提示词节点，画布提示词没处注入；换一个带文本编码节点的工作流。",
    );
  }
  textNode.inputs.text = input.prompt;
  if (input.refImages.length) {
    const loadNodes = nodes.filter(
      (n) => n?.class_type === "LoadImage" && n.inputs,
    );
    if (!loadNodes.length) {
      throw new Error(
        "连了参考图，但这个工作流里没有 LoadImage 节点，参考图没处注入；先去掉参考图或换带 LoadImage 的工作流。",
      );
    }
    for (let i = 0; i < Math.min(input.refImages.length, loadNodes.length); i++) {
      const ref = input.refImages[i];
      const node = loadNodes[i];
      if (!ref || !node?.inputs) continue;
      const res = await http({
        url: `${base(cfg)}/api/upload/image`,
        method: "POST",
        headers: comfyHeaders(cfg),
        multipart: {
          fields: { type: "input", overwrite: "true" },
          files: [
            {
              name: "image",
              filename: `reference-${i + 1}.${ref.mimeType === "image/png" ? "png" : "jpg"}`,
              contentType: ref.mimeType,
              dataBase64: ref.dataBase64,
            },
          ],
        },
      });
      if (res.status < 200 || res.status >= 300) {
        throw httpError(cfg, res, "上传参考图到 Comfy Cloud");
      }
      const name = str(parseJson(res).name);
      if (!name) throw new Error("Comfy Cloud 上传参考图没有返回文件名");
      node.inputs.image = name;
    }
  }
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/api/prompt`, comfyHeaders(cfg), {
      prompt: workflow,
    }),
    "提交 Comfy Cloud 工作流",
  );
  const id = str(json.prompt_id) ?? str(json.id);
  if (!id) throw new Error("Comfy Cloud 没有返回 prompt_id");
  return { state: "pending", externalId: id };
}

async function pollComfy(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
): Promise<PollOutcome> {
  const res = await http({
    url: `${base(cfg)}/api/history/${encodeURIComponent(externalId)}`,
    method: "GET",
    headers: comfyHeaders(cfg),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "查询 Comfy Cloud 任务");
  }
  const json = parseJson(res);
  const entry = dig(json, [externalId]) ?? json;
  const statusStr = str(dig(entry, ["status", "status_str"])) ?? "";
  const completed = dig(entry, ["status", "completed"]);
  const outputs = dig(entry, ["outputs"]);
  if (outputs && typeof outputs === "object") {
    for (const nodeOut of Object.values(outputs as Record<string, unknown>)) {
      for (const key of ["images", "videos", "gifs"]) {
        const arr = dig(nodeOut, [key]);
        if (Array.isArray(arr) && arr[0]) {
          const filename = str(dig(arr[0], ["filename"]));
          if (!filename) continue;
          const subfolder = str(dig(arr[0], ["subfolder"])) ?? "";
          const type = str(dig(arr[0], ["type"])) ?? "output";
          const q = new URLSearchParams({ filename, subfolder, type });
          return {
            state: "done",
            media: await downloadMedia(
              http,
              cfg,
              `${base(cfg)}/api/view?${q.toString()}`,
              kind,
              comfyHeaders(cfg),
            ),
          };
        }
      }
    }
  }
  if (statusStr === "error" || (completed === true && !outputs)) {
    return { state: "failed", error: "Comfy Cloud 工作流运行失败或没有输出文件" };
  }
  return { state: "pending" };
}

// ---------------------------------------------------------------- Together

async function submitTogether(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  if (input.kind === "video") {
    throw new Error("Together 只接生图和文本；视频请选 fal / 可灵 / 火山等平台");
  }
  const model = modelFor(cfg, "image");
  const [w = 1024, h = 1024] = sizeFor(
    input.aspect,
    input.resolution === "standard" ? 1024 : 1536,
  )
    .split("x")
    .map(Number);
  const body: Record<string, unknown> = {
    model,
    prompt: input.prompt,
    width: w,
    height: h,
    n: 1,
    response_format: "url",
  };
  const firstRef = input.refImages[0];
  if (firstRef) body.image_url = dataUrl(firstRef);
  const json = await callJson(
    http,
    cfg,
    jsonReq(`${base(cfg)}/images/generations`, bearer(cfg), body),
    "Together 生图",
  );
  const b64 = str(dig(json, ["data", 0, "b64_json"]));
  if (b64) return { state: "done", media: { dataBase64: b64, mimeType: "image/png" } };
  const url = str(dig(json, ["data", 0, "url"]));
  if (url) {
    return { state: "done", media: await downloadMedia(http, cfg, url, "image") };
  }
  throw new Error("Together 没有返回图片（响应里既没有 url 也没有 b64_json）");
}

// ------------------------------------------------------------ Hugging Face

async function submitHuggingFace(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
): Promise<SubmitOutcome> {
  if (input.kind === "video") {
    throw new Error("Hugging Face 只接生图和文本；视频请选 fal / 可灵 / 火山等平台");
  }
  if (input.refImages.length) {
    throw new Error(
      "Hugging Face 参考图暂未适配（这里接的是 text-to-image 任务）：先去掉参考图，或换 fal / Together 等平台带参考图。",
    );
  }
  const model = modelFor(cfg, "image");
  const origin = base(cfg).replace(/\/v1$/, "");
  const [w = 1024, h = 1024] = sizeFor(input.aspect, 1024).split("x").map(Number);
  const res = await http(
    jsonReq(
      `${origin}/hf-inference/models/${model}`,
      bearer(cfg),
      { inputs: input.prompt, parameters: { width: w, height: h } },
    ),
  );
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "Hugging Face 生图");
  }
  if (!res.contentType.startsWith("image/") || !res.dataBase64) {
    throw new Error(
      scrub(
        `Hugging Face 没有返回图片：${decodeText(res).slice(0, 200)}`,
        cfg,
      ),
    );
  }
  return {
    state: "done",
    media: {
      dataBase64: res.dataBase64,
      mimeType: res.contentType.split(";")[0]?.trim() || "image/png",
    },
  };
}

// --------------------------------------------------------------- dispatch

export async function submitGeneration(
  http: HttpFn,
  cfg: ProviderConfig,
  input: GenInput,
  signKling?: SignKlingFn,
): Promise<SubmitOutcome> {
  switch (cfg.protocol) {
    case "openai":
      return submitOpenAI(http, cfg, input);
    case "gemini":
      return submitGemini(http, cfg, input);
    case "fal":
      return submitFal(http, cfg, input);
    case "replicate":
      return submitReplicate(http, cfg, input);
    case "runway":
      return submitRunway(http, cfg, input);
    case "volc":
      return submitVolc(http, cfg, input);
    case "dashscope":
      return submitDashScope(http, cfg, input);
    case "siliconflow":
      return submitSiliconFlow(http, cfg, input);
    case "minimax":
      return submitMiniMax(http, cfg, input);
    case "kling":
      return submitKling(http, cfg, input, signKling);
    case "openrouter":
      return submitOpenRouter(http, cfg, input);
    case "runninghub":
      return submitRunningHub(http, cfg, input);
    case "liblib":
      return submitLiblib(http, cfg, input);
    case "comfy":
      return submitComfy(http, cfg, input);
    case "together":
      return submitTogether(http, cfg, input);
    case "huggingface":
      return submitHuggingFace(http, cfg, input);
  }
}

export async function pollGeneration(
  http: HttpFn,
  cfg: ProviderConfig,
  kind: "image" | "video",
  externalId: string,
  signKling?: SignKlingFn,
): Promise<PollOutcome> {
  switch (cfg.protocol) {
    case "openai":
      return pollOpenAI(http, cfg, externalId);
    case "gemini":
      return pollGemini(http, cfg, externalId);
    case "fal":
      return pollFal(http, cfg, kind, externalId);
    case "replicate":
      return pollReplicate(http, cfg, kind, externalId);
    case "runway":
      return pollRunway(http, cfg, kind, externalId);
    case "volc":
      return pollVolc(http, cfg, externalId);
    case "dashscope":
      return pollDashScope(http, cfg, kind, externalId);
    case "siliconflow":
      return pollSiliconFlow(http, cfg, externalId);
    case "minimax":
      return pollMiniMax(http, cfg, externalId);
    case "kling":
      return pollKling(http, cfg, kind, externalId, signKling);
    case "openrouter":
      return { state: "failed", error: "OpenRouter 生图是同步的，不应进入轮询" };
    case "runninghub":
      return pollRunningHub(http, cfg, kind, externalId);
    case "liblib":
      return pollLiblib(http, cfg, externalId);
    case "comfy":
      return pollComfy(http, cfg, kind, externalId);
    case "together":
    case "huggingface":
      return { state: "failed", error: "该平台生图是同步的，不应进入轮询" };
  }
}

/**
 * Cheap connectivity check. Where the platform has a harmless
 * account/models endpoint we call it; where it doesn't, we say so
 * instead of burning a paid generation to "test".
 */
export async function testProvider(
  http: HttpFn,
  cfg: ProviderConfig,
  signKling?: SignKlingFn,
): Promise<{ ok: boolean; message: string }> {
  try {
    switch (cfg.protocol) {
      case "openai":
      case "openrouter":
      case "siliconflow":
      case "together": {
        if (cfg.presetId === "poe") {
          return {
            ok: true,
            message: "已保存（Poe 的模型列表不验 Key，没有免费探活接口，第一次规划时验证）",
          };
        }
        const res = await http({
          url: `${base(cfg)}/models`,
          method: "GET",
          headers: bearer(cfg),
        });
        if (res.status >= 200 && res.status < 300) {
          return { ok: true, message: "连接成功，Key 有效" };
        }
        throw httpError(cfg, res, "测试连接");
      }
      case "replicate": {
        const res = await http({
          url: `${base(cfg)}/account`,
          method: "GET",
          headers: bearer(cfg),
        });
        if (res.status >= 200 && res.status < 300) {
          const name = str(parseJson(res).username);
          return { ok: true, message: name ? `连接成功，账号 ${name}` : "连接成功，Key 有效" };
        }
        throw httpError(cfg, res, "测试连接");
      }
      case "gemini": {
        const res = await http({
          url: `${base(cfg)}/models?pageSize=1`,
          method: "GET",
          headers: geminiHeaders(cfg),
        });
        if (res.status >= 200 && res.status < 300) {
          return { ok: true, message: "连接成功，Key 有效" };
        }
        throw httpError(cfg, res, "测试连接");
      }
      case "kling": {
        // Signing locally proves the AK:SK shape; a real call would
        // need a task id. Bearer keys have no free probe either.
        await klingHeaders(cfg, signKling);
        return {
          ok: true,
          message: klingLegacy(cfg)
            ? "AK:SK 格式正确（可灵没有免费探活接口，生成时验证）"
            : "已保存（可灵没有免费探活接口，生成时验证）",
        };
      }
      default:
        return {
          ok: true,
          message: "已保存（该平台没有免费探活接口，第一次生成时验证 Key 和模型）",
        };
    }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "连接失败",
    };
  }
}

// ---------------------------------------------------------- text / LLM
//
// The 3D 预演台 planner: one chat completion that must return a JSON
// scene plan. OpenAI-compatible platforms (OpenAI, DeepSeek,
// 硅基流动， 302.AI, DMXAPI, OpenRouter, custom relays) share
// POST {base}/chat/completions; Gemini uses generateContent. The
// caller owns the prompt and validates the returned JSON text.

export async function chatText(
  http: HttpFn,
  cfg: ProviderConfig,
  system: string,
  user: string,
): Promise<string> {
  if (
    cfg.protocol === "runninghub" ||
    cfg.protocol === "liblib" ||
    cfg.protocol === "comfy"
  ) {
    throw new Error(
      "这个平台是工作流/生图平台，不支持文本规划；预演台规划换 DeepSeek / Poe / Groq 等文本平台，或用 Muse 内置",
    );
  }
  const model = cfg.textModel.trim();
  if (!model) {
    throw new Error(
      "这个平台还没填文本模型：在「模型 API」里打开它的配置，填上文本模型 id 再试",
    );
  }
  if (cfg.protocol === "gemini") {
    const res = await http({
      url: `${base(cfg)}/models/${encodeURIComponent(model)}:generateContent`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": cfg.apiKey,
      },
      bodyText: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });
    if (res.status < 200 || res.status >= 300) {
      throw httpError(cfg, res, "文本规划");
    }
    const json = parseJson(res);
    const candidates = json.candidates as Json[] | undefined;
    const parts = (candidates?.[0]?.content as Json | undefined)?.parts as
      | Json[]
      | undefined;
    const text = (parts ?? [])
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("");
    if (!text.trim()) throw new Error("平台没有返回规划内容，换个描述再试");
    return text;
  }
  const res = await http({
    url: `${base(cfg)}/chat/completions`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    bodyText: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.4,
    }),
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpError(cfg, res, "文本规划");
  }
  const json = parseJson(res);
  const choices = json.choices as Json[] | undefined;
  const message = choices?.[0]?.message as Json | undefined;
  const content = message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) =>
              part && typeof part === "object" && "text" in part
                ? String((part as Json).text ?? "")
                : "",
            )
            .join("")
        : "";
  if (!text.trim()) throw new Error("平台没有返回规划内容，换个描述再试");
  return text;
}
