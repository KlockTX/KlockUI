# KlockUI 多次采样工作流深度优化方案（2026-12-27）

> 范围：项目内所有「一次意图 → 多次/多段采样」的链路，含 Hires 二采、img2img/局部重绘、批量抽卡与条带重抽、MOSS→Krea2 链式双模二采，以及新增的多轮采样与择优。
> 依据优先级：**ComfyUI 0.45.0 与模型官方规范 > 项目实际文件（代码/官方模板/盘上权重/本机实测） > 社区实践**。
> 硬件约束：RTX 5060 Laptop，8GB VRAM / 16GB RAM，ComfyUI 0.45.0，torch 2.14.1+cu130。所有方案均以此为准。
> 状态：**P0–P3 已实施并提交**（`8753e63` / `14d1c17` / `d543c7a` / `98b7c02`）；后端、前端与文档验收数据见 §4。

---

## 0. 依据清单与时效

| 类别 | 来源 | 时效 / 版本 | 角色 |
|---|---|---|---|
| 官方模板 | `sdxl_refiner_prompt_example.json`（两段 `KSamplerAdvanced`，首段 `noise=enable` 0→20 步，次段 `noise=disable` 20→10000，seed 固定 0） | 随 ComfyUI 0.45.0 安装 | 最高优先级：多段采样「尾段续采不重复加噪」语义 |
| 官方模板 | `image_krea2_turbo_t2i_int8.json`、`image_krea2_turbo_int8_image_style_reference.json` | 随 0.45.0 安装 | 最高优先级：Krea 二段式（8 步 / CFG 1 / euler+simple）与风格参考独立图 |
| 官方源码 | `comfy/supported_models.py`、`comfy/latent_formats.py`、`comfy_extras/nodes_easycache.py` | 本机 0.45.0，2026-12-27 核对 | 最高优先级：shift、latent 类别、缓存节点契约 |
| 项目实际 | `comfy_bridge.py`、`assets/app.js`、`assets/data.js`、`server.py` | 诊断基线提交 `69a0e04`，2026-12-27 | 现状基线与缺口定位（实施后以 §4 验收为准） |
| 本机实测 | `.workbuddy/memory/MEMORY.md` §3/§7/§13、`ComfyUI/memory.md` 44 节、`docs/moss-krea2-chain-plan-20261227.md` | 2026-11-11 ~ 12-27 | 8GB 约束、耗时与画质对照 |
| 社区实践 | Hires denoise 0.3–0.45、低基准 + 二采、best-of-N 筛选 | 2026 年 | 补充；未实测不升格为默认 |

---

## 1. 现状诊断（代码级，含确切位置）

| 链路 | 当前实现 | 已确认缺口 | 证据位置 |
|---|---|---|---|
| Hires 二采 | 四架构共用 `_hires_pixel_chain()`；首采 + 放大（latent / pixel / model）+ 二采 `KSampler` | ① 二采 `seed` 与主采样相同；② `generate()` 的 `info.width/height` 未按 `multiple` 对齐，与 `build_graph()` 的 `hr_w/hr_h` 有 0–16px 偏差；③ `hr_steps` 构图值与 `_timeout_for()` 估算在非 Krea 上分叉 | `comfy_bridge.py:1103-1122,1178,1250,1329,1391,1688-1691`；`_timeout_for:846-857` |
| Hires + Krea 风格参考 | 风格参考分支直接 `return _build_krea_style_reference(...)` | `enable_hr` 静默失效，无 `info.degradations` 提示 | `comfy_bridge.py:1288-1294` |
| Krea 二采步数 | `_krea_hr_steps()` 已统一前端/构图/超时 | 仅覆盖 Krea；其余架构的二采步数与超时仍各算各的 | `comfy_bridge.py:831-843,1105,855`；`app.js:9874-9876` |
| 批量抽卡 | `n_iter` 1–12，顺序 `base_seed+index` 提交；批末统一做条带检测与同 seed 重抽 1 次 | ① 条带重抽在整批结束后阻塞执行，12 张时等待被拉长；② 重抽结果未记入 `info.degradations`/`info.retries`；③ 无多轮与择优原语 | `comfy_bridge.py:1720-1754`；`app.js:1130-1140,9823` |
| 条带检测 | `_fragmentation_score()`，≥3 条合并接缝 + 等距判据，阈值 3.2 | 仅识别条带；纯黑/纯白/过曝/空图未覆盖；无排序分 | `comfy_bridge.py:1543-1599`（`fe78a14` 修复 2 条竖边误报） |
| 链式双模二采 | `/local/chain/plan` → MOSS 25 步 → `/local/chain/reverse` → Krea2 img2img 8 步 denoise 0.45；「重抽构图 / 重抽精修」 | ① 「重抽精修」固定 stage1 却重跑 WD14+4B 反推（约 25s，且 4B 温度 0.4 会改写提示词）；② denoise/steps 写死；③ 弹窗状态不持久化，刷新即丢；④ 无构图多候选择优 | `app.js:3746-3887`；`server.py` `/local/chain/reverse` |
| 进度与队列 | `_JOB_INDEX`/`_JOB_COUNT` + WebSocket 真实步数，`/local/generate/cancel` | 单次请求内多张是串行提交，取消后保留中途结果；无「轮」的概念 | `server.py:5764-5800`；`comfy_bridge.py:1720-1727` |

**官方语义对照**：官方 `sdxl_refiner_prompt_example.json` 的二段采样把第二段设为 `noise=disable`（尾段续采）。Hires 放大改变了 latent 形状，不能直接续采，因此 KlockUI 采用 `VAEDecode → 放大 → VAEEncode → KSampler(denoise)` 是工程必要偏离；但二采的 `steps / denoise / seed` 应显式可核验，不能与首采隐式耦合。

---

## 2. 统一多次采样框架（M0–M5）

所有多次采样链路共用同一主干，差异只在「段数、段间数据形式、二的决策条件」。

| 段 | 名称 | 输入 | 输出 | 统一决策条件 | 异常/降级（E1–E4） |
|---|---|---|---|---|---|
| **M0** | 意图与轮次归一化 | `endpoint`、`payload`、`rounds`、`n_iter` | 规范化采样计划 `[{round, seed, n_iter, endpoint, ...}]` | `arch` 由 `_classify()` 判定；`n_iter∈[1,12]`、`rounds∈[1,4]`；`enable_hr` 仅 `txt2img`；`rounds>1` 仅在主队列支持时启用 | E1 非法轮次/未知架构直报；E2 `rounds>1` 与 Hires 冲突时明确降级说明 |
| **M1** | 首段采样 | 计划项、模型/LoRA/VAE、条件 | `latent_1`（或 `image_1`） | 按架构选 latent 节点与 shift；EasyCache 仅 `steps≥16` 且阈值按 `EASY_CACHE_MAX_THRESHOLD` 裁剪；`cfg<=1` 蒸馏模型负面无效 | E2 缓存裁剪 / LoRA 超预算 / 风格参考 LoRA 缺失 → `info.degradations` |
| **M2** | 段间变换 | `latent_1`、`mode∈{latent,pixel,model,img2img,chain}` | `latent_2` 或 `image_2` | Hires：低基准 + 目标尺寸 `hr_w/hr_h`（与 `multiple` 对齐）；链式：MOSS 图 → WD14+4B → Krea2 英文段落 | E2 风格参考 + Hires 同开 → 明确记录「风格参考不支持 Hires，二采未执行」；E1 蒙版尺寸错位 |
| **M3** | 二段采样 | `latent_2`、`hr_steps`、`denoise`、`seed_2` | `image` | `_hr_steps_for(payload, arch)` 唯一真源；二采 seed 默认沿用首采（可复现），显式 `hr_second_pass_seed` 时独立；Krea 二采固定 `euler+simple`；链式 denoise 可配 | E3 条带命中 → 立即同 seed 重抽 1 次；E4 8GB 超像素按架构收敛 |
| **M4** | 评分与重抽 | `image`、`info` | `quality_score`、`retries`、`fragmented` | 条带评分 >3.2、空图/纯色/过曝检测；重抽上限 1 次/张，不删任何历史产出 | E3 重抽仍坏 → 保留标记，前端提示「同种子重抽」，禁止静默覆盖 |
| **M5** | 记录、对比与回报 | 所有段产物 + 元数据 | 作品库记录、`info` JSON、择优视图 | 每张记录 `{seed, all_seeds, stage_seeds, denoise, hr_steps, arch, vae, retries, degradations}`；择优只排序不删除 | E2 链式阶段缓存失败 → 降级为完整重跑并告知 |

**统一回报契约（在现有 `info` 上增量扩展，不破坏 A1111 兼容）**

| 字段 | 类型 | 含义 |
|---|---|---|
| `hr_steps_actual` | int | 二采实际步数（与 `_hr_steps_for` 一致） |
| `hr_w` / `hr_h` | int | 对齐 `multiple` 后的最终输出尺寸，与 PNG 实际像素一致 |
| `second_pass_seed` | int | 二采实际 seed |
| `retries` | list[int] | 发生过条带重抽的下标；重抽成功移出 `fragmented` 但保留记录 |
| `quality_scores` | list[float] | 每张图的可核验异常评分（条带分优先，其余为空/0） |
| `chain` | dict | 链式模式：父阶段 seed、反推引擎、denoise、提示词摘要 |

---

## 3. 逐链路优化清单

### 3.1 Hires 与 img2img 二采（P0）

| # | 改动 | 决策条件 | 依据 | 风险 / 验证 |
|---|---|---|---|---|
| H1 | 抽 `_hr_steps_for(payload, arch)` 作二采步数唯一真源，构图、`_timeout_for`、`info.hr_steps_actual` 共用 | 非 Krea：`max(8, round(steps/2))`，显式值限 2–12；Krea 沿用 `_krea_hr_steps` 2–8 | 项目实际 `app.js:9874` + 官方 Krea 两段式 | 低；V1 五架构核对三处一致 |
| H2 | `generate()` 用与 `build_graph()` 相同的 `multiple` 与取整公式计算 `hr_w/hr_h` 回写 `info.width/height` | `enable_hr and endpoint=="txt2img"` | 项目实际 `comfy_bridge.py:1117-1122,1688-1691` | 低；V2 核对 `info` 尺寸 == PNG 尺寸 |
| H3 | Krea 风格参考 + Hires 同开时写 `info.degradations`，前端提示 | `style_files and endpoint=="txt2img" and enable_hr` | 官方风格参考模板不含二采；E2 契约 | 低；V1/V2 验证降级可见 |
| H4 | `_timeout_for` 使用 `_hr_steps_for` 并计入 `n_iter`（按张单独超时，不乘 count） | 全部 | 代码一致性 | 低；避免显式低二采步数时超时虚高 |
| H5 | 二采独立 seed 作为**可选开关**，不改默认 | `klock_second_pass_seed` 显式给出才用 | 官方两段式第二段不重复加噪，但 Hires 尺寸变化不可直接续采；不武断改默认 | 中；需 A/B 对照 PSNR 与视觉，默认沿用 seed 保证复现 |

### 3.2 批量抽卡与条带重抽（P1）

| # | 改动 | 决策条件 | 依据 | 风险 / 验证 |
|---|---|---|---|---|
| B1 | 条带重抽改为「逐张即测即重试」，上限 1 次/张，记 `info.retries` | `_fragmentation_score(data) > 3.2` | 项目实际 `comfy_bridge.py:1728-1754`、`fe78a14` | 低；12 张批量不再等到批末，索引无错位 |
| B2 | 扩展 `_quality_flags(data)`：纯黑/纯白/近零方差/严重过曝，只标记不自动删 | 全部 | E3 原则「不改语义参数、不删历史」 | 低；需 12 张正常样本误报为 0 |
| B3 | 队列增加 `rounds∈[1,4]` 原语：每轮 `n_iter` 张、轮间 seed 顺序递增，取消后保留已完成轮次 | `rounds>1` 且非链式 | 现有 `/local/generate/cancel` 与队列状态 | 中；需验证进度条按轮次与张数单调、取消边界不丢已出图 |
| B4 | 前端「多轮采样」入口：轮数选择、实时轮次进度、逐轮耗时与张数 | 抽卡档或标准档 | 用户操作一致性 | 中；UI 需在一屏内完成，不挤占主参数区 |

### 3.3 多轮择优（P2，新增能力）

| # | 改动 | 决策条件 | 依据 | 风险 / 验证 |
|---|---|---|---|---|
| S1 | 后端 `/local/sample/rank` 或前端本地评分：按 `quality_flags`、清晰度（拉普拉斯方差）、用户评级排序，仅返回排序与理由 | 批量 ≥2 张或 `rounds>1` | 项目现有 WD14/图库评级，无外部模型 | 低；排序不删图，评分可解释 |
| S2 | 前端「择优对比」视图：缩略图网格、seed / denoise / 耗时 / 评分对比、一键「以此图做二采 / 精修 / 载入参数」 | 结果 ≥2 张 | 确认式交互约定 | 中；需保证 blob URL 释放与作品库一致 |
| S3 | 「固定首采 → 多次二采」原语：同一首采图跑 N 个 denoise（如 0.25/0.35/0.45）或不同 seed 的二采，对比择优 | 用户从结果选 1 张发起 | 本机实测 denoise 决定结构保留程度（`docs/moss-krea2-chain-plan-20261227.md` V3） | 中；8GB 下每张需串行，队列时长线性增长，UI 明示 |

### 3.4 链式双模二采（P3）

| # | 改动 | 决策条件 | 依据 | 风险 / 验证 |
|---|---|---|---|---|
| C1 | 反推结果缓存：`stage1.seed` 与图像 hash 未变时「重抽精修」复用上次 `/local/chain/reverse` 结果，省约 25s 且避免提示词漂移；新增「重推改写」显式重算 | `reroll=="stage2"` 且缓存 key 命中 | 1024 实测反推 25.3s；4B 温度 0.4 非确定 | 低；V2 验证缓存命中与显式重推两条路径 |
| C2 | 链式参数可调：stage1 步数/CFG（默认 25/2.5）、stage2 步数/denoise（默认 8/0.45）、stage2 seed 策略 | 链式弹窗 | 现有写死常量 `CHAIN_STAGE1_STEPS=25`、`CHAIN_STAGE2_DENOISE=0.45` | 低；参数范围护栏，1024 8GB 上限 |
| C3 | 链式状态持久化到 `.cache/chain-state.json`（只存路径/seed/参数/反推文本，不存 base64），刷新可续；产物 `info.chain` 记父子关系 | 弹窗状态变化时 | 不碰 `.cache/history.json`，不删 `outputs` | 中；文件损坏时降级为空状态而非报错 |
| C4 | 构图多候选：stage1 一次出 2–4 个 `@box` 构图候选 → 用户选 1 张 → 反推 + Krea2 精修 | 链式弹窗「构图候选数」 | 与 S2 择优视图复用 | 中；8GB 下 1024 单张 MOSS 90s，4 候选约 6 分钟，默认 1、上限 3 |

---

## 4. 里程碑与验收

| 里程碑 | 内容 | 验收标准（V0–V3） | 提交粒度 |
|---|---|---|---|
| **P0 一致性** | H1–H5 | **已完成**（`8753e63`）：V0 全过；V1 四架构 × 3 种 Hires 模式图结构无缺失引用，`_hr_steps_for` 三处一致；V2 Z-Image 768→960 固定 seed 出图，PNG 与 `info.width/height` 均 960×960，`hr_steps_actual=4`、`second_pass_seed=77777`；Krea 风格参考 + Hires 写入 `info.degradations` | 1 次 |
| **P1 重抽与多轮** | B1–B4 | **已完成**（`14d1c17`）：`_quality_flags()` 单元测试 black/white 正确标记、正常噪声/渐变无误报；V2 Z-Image 512 `rounds=2` 出 2 张（seed 424242/424243，`round_seeds=[[424242],[424243]]`），逐张条带即测即重抽并记 `retries` | 1 次 |
| **P2 择优** | S1–S3 | **已完成**（`d543c7a`）：V0 与 DOM id 核对无缺失；7861 重启后服务接口 `rounds=2` 出 2 张（seed 20261228/20261229）；择优弹窗按 `quality_flags`/清晰度/用户评级排序，不删图；「固定首采 · 多次二采」可调 denoise 序列 | 1 次 |
| **P3 链式深化** | C1–C4 | **已完成**（`98b7c02`）：V0/V1 通过；V2 浏览器端到端（1024，MOSS 12 步 / Krea2 6 步）：重抽精修命中反推缓存 64.1s（`/local/chain/reverse` 调用数不变，stage1 不变、stage2 seed 更新），显式「重推改写」118.2s（调用数 +1），刷新恢复 idea/参数/两阶段预览；构图候选 2 + 点选 +「确认并精修」父子 seed 1985882195 → 823035755，`info.chain` 完整；V3 候选与精修布局一致（见 `_chain_verify/p3_candidates_dialog.png`） | 1 次 |

**验证分级沿用 `docs/workflow-refactor-20261227.md` §2**：V0 静态编译与 `node --check`；V1 脱离服务 `build_graph()` 结构核对；V2 固定 seed 端到端（**计时必须换 seed** 避开 ComfyUI 执行缓存，至少 2–3 次取 min，单次计时噪声可达 ±17%）；V3 画质与稳定性对照。

---

## 5. 风险与硬约束

1. `D:\AI\outputs` **绝不删**；所有重抽、择优、缓存只新增文件，不使用「最新 N 张」通配删除。
2. 阶段间不主动 `/free`：ComfyUI DynamicVRAM 在加载新模型时自行卸载旧权重；`/free` 方案已撤销（进程级 `cuMemSetAccess` OOM 风险）。
3. 测试实例使用独立 `KLOCK_CACHE_DIR`，共用 `history.json` 会污染作品库记录。
4. 改前端必升 `index.html` 的 `?v=`；改 `server.py`/`comfy_bridge.py` 后需重启 7861。
5. 8GB 下 Hires 二采与大批量均需串行控制；`rounds` 与构图候选默认保守值，不在 UI 默认放开高耗时组合。
6. 官方对齐项（MOSS SLG22、Z-Image 8 步、二采独立 seed）按「官方目标 + 本机基线 + A/B 验证」处理，未实测不切换默认。

---

## 6. 与已有文档的关系

- `docs/workflow-refactor-20261227.md`：定义 S0–S7 / E1–E4 / V0–V3 与单模型工作流；本方案是其「多次采样」维度的深化，不推翻既有架构配方。
- `docs/moss-krea2-chain-plan-20261227.md`：定义 C0–C3 链式实现与 1024 实测；本方案 P3 在其之上做缓存、参数化与多候选。
- 实施完成后需同步更新 `README.md` 功能表、`skill.md` 参数说明与 `.workbuddy/memory/MEMORY.md`。
