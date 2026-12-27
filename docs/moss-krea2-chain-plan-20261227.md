# MOSS → Krea2 链式工作流可行性评估与实施计划（2026-12-27）

> 对应截图诉求：「MOSS 转 krea2 接 QWEN4 反推……自动构图、角色选配、双模二采、独立重抽」。
> 依据优先级：ComfyUI 0.45.0 官方模板/节点源码 > 本机实际代码与 8GB/16GB 实测约束 > 社区做法。
> 状态（2026-12-27）：**C0–C3 已实施并通过端到端验证**；C4 真视觉反推未做，需另下 Qwen3-VL 4B GGUF + mmproj 后评估。

## 0. 结论

**能搞，但要拆开看。** 五项能力中四项可用现有资产直接实现；「Qwen4 反推」有两种实现口径：

| 口径 | 做法 | 新模型 | 可行性 |
|---|---|---|---|
| **轻量（推荐先做）** | WD14 ONNX 提标签 → 现有 CPU Qwen3.5-4B 改写成 Krea2 英文自然段 | 无 | 立即可做，CPU 1–2s + 数秒 |
| **真视觉反推** | Qwen3-VL 4B GGUF + mmproj 走 llama-server `--mmproj` 看图说话 | 约 3–4GB 下载 | 可行但需补权重；CPU 10 线程约 1–3 分钟/张，待实测 |

**硬件红线**：MOSS（DiT 5.04GB + TE 7.34GB）与 Krea2（DiT 12.57GB + TE 5.24GB）在 8GB VRAM / 16GB RAM 下不可共存，必须「阶段 1 → `unload()` → 反推 → 阶段 2」严格串行。

## 1. 逐项能力与现状对照

| 能力 | KlockUI 现状（已核对代码） | 缺口 | 实施方案 | 风险 |
|---|---|---|---|---|
| 自动构图（免手画框） | `_moss_layout_prompt()` 把 `@box x0,y0,x1,y1 \| 描述` 转为 MOSS 原生 `abs_centralized / yxyx` JSON；前端 `MOSS_LAYOUT_TEMPLATE` 仅手动插入 | 无「创意 → @box」自动生成 | 现有 CPU Qwen3.5-4B 输出 `@box` 草稿；校验坐标范围（0–100、x0<x1、y0<y1）、人物数量；**自动生成 → 可编辑 → 确认**，沿用确认式生成约定 | LLM 坐标易漂移；必须允许人工改框后确认 |
| 角色选配 | `assets/characters.js` / `characters-normal.js` 约 396 / 271 条标签包；MOSS 中文角色词库 320 条；`loras.manifest.json` 35 支（krea 20 / anima 14 / zimage 1） | 无「创意 → 角色 → 分阶段提示词/LoRA」自动映射 | 4B 从角色库选出 1–N 个候选 → 拼 MOSS 中文/英文描述与 Krea2 英文自然段；Krea2 侧挂对应 LoRA | MOSS 不认 LoRA；12.57GB Krea2 受 `loraBudget()` 限制最多 1 个 LoRA，多角色只能写进提示词 |
| 反推（QWEN4） | WD14 `/local/interrogate`（CPU ONNX，booru 标签）+ CPU Qwen3.5-4B 文本提示词层（`/local/prompt`，`PROMPT_LLM_SYSTEM_KREA`）；**当前 GGUF 为 `qwen35` text-only，无 mmproj/视觉塔** | 缺「图 → 标签/视觉特征 → Krea2 英文段落」串联；真视觉反推缺 VLM 权重 | C1：WD14 标签 → 4B 按 Krea2 保真规则改写成 flowing paragraph（不输出逗号标签）；C4 可选：下载 Qwen3-VL 4B GGUF + mmproj，llama-server 启视觉模式 | WD14 丢失构图/光影细节；视觉 VLM 需额外下载与 CPU 耗时实测 |
| 双模二采 | MOSS t2i/Krea2 img2img 各自可用；Krea2 `VAEEncode` + 低 denoise 二采、风格参考链路已存在 | 无两阶段串联 runner | 前端编排：MOSS `@box` 出构图稿 → 反推改写 → Krea2 img2img 精修（denoise 独立可调）；阶段间 `unload()` | 12.57GB DiT 冷载 + offload 慢；denoise 过高会洗掉 MOSS 构图，需 A/B 定默认值 |
| 独立重抽 | 条带伪影同 seed 重抽、history seed 回读 | 无链式阶段状态 | 缓存 `{idea, boxes, stage1:{seed,image,path}, reverse:{tags,prompt}, stage2:{seed,denoise,image,path}}`；「重抽构图」换 stage1 seed，「重抽精修」固定 stage1 只换 stage2 seed | 两阶段产物都写 `D:\AI\outputs`，绝不覆盖/删除历史；需明确重抽提示与耗时 |

## 2. 链路设计（沿用统一框架 S0–S7 / E1–E4）

```
S0 创意输入 → 4B 生成 @box 布局草稿 + 角色候选 → 用户确认/编辑
S1 MOSS 加载（DiT 5.04GB + TE 7.34GB + flux2-vae_small）
S2 _moss_layout_prompt() 转 abs_centralized JSON；中文描述直透
S3 EmptyFlux2LatentImage（128ch latent）
S4 MOSS 采样（ER SDE + Simple，25 步 CFG 2.5，官方基线）
S5 可选 SLG 22 / EasyCache th0.2（均按现有护栏）
S6 输出 stage1 构图稿到 D:\AI\outputs（不删、不覆盖）
S7 unload() → 反推（WD14→4B 改写，或 C4 视觉 VLM）→ 生成 Krea2 英文提示词
--- 阶段边界：显存必须归零 ---
S1' Krea2 加载（DiT 12.57GB + Qwen3-VL 4B + qwen_image_vae）
S2' 角色 LoRA（受 loraBudget 限制）+ 反推提示词
S3' LoadImage(stage1) → ImageScale → VAEEncode
S4' Krea2 img2img 精修（euler + simple，CFG 1，低 denoise）
S6' 输出 stage2 精修稿 + info.degradations 分段回报
```

**异常约定**：反推失败自动降级为「用户原提示词 + stage1 图」（记入 `degradations`）；自动 @box 解析失败降级为无框自由文本；任一阶段报错保留已产出的阶段稿，不做通配删除。

## 3. 里程碑（审阅确认后实施）

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| C0 自动构图 + 角色选配 ✅ | `/local/chain/plan`：4B 输出 `@box` JSON 草稿 + 角色库匹配（最多 40 候选、2 个角色）；像素/0–1 坐标归一化、标签归一、失败重试一次 | 中文创意实测生成 2 个合法 `@box`；角色只从候选名精确取；草稿可编辑 |
| C1 WD14 → 4B 反推改写 ✅ | `/local/chain/reverse`：WD14 60 标签 + 4B 按 `CHAIN_REVERSE_SYSTEM` 改写英文自然段；失败降级 WD14 原文并记 `degradations` | 实测 21 标签 → 864 字符英文段落，保留左侧构图/红裙/黑猫，无逗号标签串 |
| C2 双模二采串联 ✅ | 前端「链式生成」弹窗：MOSS 25 步 → 反推 → Krea2 img2img 8 步 denoise 0.45；两阶段各自入作品库，分段进度与降级回报 | 512 端到端实测：MOSS 19.9s + 反推 22s + Krea2 52.8s，8GB 无 OOM |
| C3 独立重抽 ✅ | 链式状态缓存 + 「重抽构图 / 重抽精修」两按钮；仅重抽精修固定 stage1 图与 seed | 实测仅换 stage2 seed 重跑 44.2s，产物与上一张不同，stage1 未重跑 |
| C4 真视觉反推（可选） | 下载 Qwen3-VL 4B GGUF + mmproj，llama-server 视觉模式 A/B | 与 C1 同图对照画质与耗时；仅当明显更优且耗时可接受时切默认 |

## 4. 决策点与风险

1. **反推口径（需用户拍板）**：先做 C1（零下载、立即可用），还是直接等 C4（下 3–4GB 视觉模型、CPU 慢）？建议 C1 → C4 对照后再决定默认。
2. **自动 @box 质量**：LLM 手写坐标未必比人工框准；必须「可编辑草稿 + 确认」，不可一键盲跑。
3. **角色 LoRA 上限**：Krea2 12.57GB 在 8GB 上 `loraBudget()` 只给 1 个 LoRA，多角色自动选配只能体现在提示词，不可承诺全员挂 LoRA。
4. **两阶段总耗时**：MOSS 25 步 + Krea2 8 步 img2img 在 8GB 上预计数分钟；先用 512 小图验证收益，再上 1024。
5. **历史与文件安全**：阶段稿写 `D:\AI\outputs`，保留全部版本；重抽只新增文件，遵守「绝不删 outputs」硬约束。

## 5. 与当前重构的关系

P0–P2 已落地（`4e9a5a1`）：未知架构硬失败、`info.degradations`、`info.vae` 全架构、Krea 二采步数统一、MOSS 可选 SLG。本链式工作流是 P0–P2 之上的新增功能层，不改动已有单模型链路；`info.degradations` 与 `_moss_layout_prompt()` 可直接复用。
