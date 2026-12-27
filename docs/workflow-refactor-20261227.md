# KlockUI 多模型工作流重构方案（2026-12-27）

> 范围：已接入/已定义的 5 个架构 —— Anima（2.9B）、MOSS-Image、Krea 2、Z-Image、SDXL/Illustrious；以及共用后处理环节（Hires、局部重绘、控制图、风格参考、放大、跳步缓存）。  
> 目标：统一环节划分、输入输出契约、决策条件、异常处理与验证标准；**本文件为方案，未修改任何代码**。  
> 依据优先级：**ComfyUI 与模型官方规范 > 项目实际文件（代码/模板/盘上权重/本机实测） > 社区实践**。  
> 官方规范为重构目标；项目实际文件是现状基线与 8GB/16GB 硬件约束的核验依据；社区资料仅作补充。三者冲突时正文逐条标注「官方要求 / 现状差异 / 采用依据」，不直接以现状覆盖官方规范。  
> 注：「记忆文件与项目实际冲突时以项目实际为准」仅适用于记忆核对，不改变本方案的官方优先顺序。

---

## 0. 依据清单与时效

| 类别           | 来源                                                                                                                                                           | 时效 / 适用版本                                                                   | 在本方案中的角色                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | -------------------------------- |
| 项目实际         | `comfy_bridge.py` 2303 行、`assets/data.js` 3016 行、`server.py` 7144 行、`models.manifest.json`（verified_at 2026-11-18）                                           | 2026-11-25 最新提交 `b30f8cf`                                                   | 现状基线（非规范依据）；记录差异与实现缺口            |
| 本机实测         | `.workbuddy/memory/MEMORY.md`、`ComfyUI/memory.md` 44 节、11-11~11-24 日志                                                                                        | 2026-11-11~11-24，RTX 5060 Laptop 8GB/16GB，ComfyUI 0.45.0，torch 2.14.1+cu130 | 8GB/16GB 约束与画质对照；与官方不符时列差异而非直接推翻 |
| ComfyUI 官方源码 | `comfy/supported_models.py`（Anima/MOSSImage/Krea2/ZImage/SDXL 类）、`comfy/latent_formats.py`、`comfy_extras/nodes_easycache.py`、`comfy_extras/nodes_textgen.py` | 本机 0.45.0，2026-12-27 读取                                                     | **最高优先级**：shift / latent / 节点契约  |
| ComfyUI 官方模板 | `venv/.../comfyui_workflow_templates_json/templates/`（krea2/moss/anima/z_image/sdxl/seedvr2/anima-lllite 共 30+ 模板）                                           | 随 0.45.0 安装                                                                 | **最高优先级**：官方节点图与默认参数             |
| 官方文档         | docs.comfy.org：MOSS-Image、Krea 2、Z-Image-Turbo、Anima、SeedVR2、EasyCache/LazyCache、BasicScheduler                                                              | EasyCache 页 2026-12-03/07 更新；SeedVR2 社区指南 2026-12-25 更新                     | **最高优先级**：分辨率范围、版本门槛、异常排查        |
| 模型官方         | `OpenMOSS/MOSS-Image` README + `USERGUIDE.md`（仓库最近提交 2026-11-08）、`Illustrious XL` 官博/官网                                                                      | 2026 年                                                                      | **最高优先级**：官方采样配方、尺寸/提示词规范        |
| 社区实践         | Anima-2.9B HF 模型页、WAI-Illustrious 指南、mossimage.org ComfyUI 指南、2026-11-24 社区优化调研、2026-11-25 Krea2 bf16 可行性判定                                                  | 2026-08~12                                                                  | 补充与风险提示，未实测不升格为规范                |

---

## 1. 统一工作流框架（S0–S7）

所有架构共用同一条主干，差异只落在各段的**参数表与条件分支**，不再各写一套 `build_graph` 逻辑。

| 段      | 名称             | 输入                                                  | 输出                                          | 统一决策条件                                                                                                                                                                                                      | 异常/降级                                                                                    |
| ------ | -------------- | --------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **S0** | 入口归一化          | `endpoint`、`payload`、`model`、`seed`                 | 规范化 `payload` + `arch` + `seed` + `count`   | `_classify()` 按张量名判架构；`arch ∉ ALLOWED_ARCHS` → 显式报 `unknown_arch`，禁止静默改 arch；`steps∈[1,150]`、`cfg`、`width/height` 按架构对齐                                                                                     | E1 未知架构/坏 seed → 直接报错；`n_iter` 限 1–12                                                    |
| **S1** | 资源加载           | `model`、`loras`、`payload.vae`                       | `model_link`、`clip_link`、`vae_link`         | 按架构选 `UNETLoader`/`CheckpointLoaderSimple`、`CLIPLoader.type`、`VAELoader`；Krea/MOSS LoRA 用 `LoraLoaderModelOnly`，Anima/SDXL 用 `LoraLoader`；`loraBudget()` ≥10GB→1、6–10GB→2、否则 3                              | E1 缺 TE/VAE/底模 → 明确文件名报错；E2 LoRA 超预算 → 告警并写 `info`；PEFT `base_model.model.` 前缀不兼容 → 装前校验 |
| **S2** | 条件构建           | `prompt`、`negative_prompt`、`@box`、`style_ref`       | `positive`、`negative` conditioning          | MOSS：`@box`→JSON 进正向；Krea：`cfg<=1` 走 `ConditioningZeroOut`，`cfg>1` 才编码负面；Z-Image：蒸馏负面无效，空负或 ZeroOut；SDXL：`CLIPSetLastLayer(-clip_skip)`；Anima：质量前缀 + 负面长串                                                   | E2 `@box` 非 MOSS 架构剥离；非 MOSS 用户误用 `@box` 在 `info` 提示                                     |
| **S3** | Latent / 输入初始化 | `endpoint`、`uploaded`、`klock_mask`、`width/height`   | `latent_link`                               | t2i：按架构选 `EmptyLatentImage` / `EmptySD3LatentImage` / `EmptyFlux2LatentImage`；img2img：`LoadImage → ImageScale(lanczos) → VAEEncode`；mask：`LoadImageMask → GrowMask(8) → SetLatentNoiseMask`，denoise 地板 0.75 | E1 mask 与 latent 尺寸不符 → 前端锁 16 倍数、后端跳过对齐；E2 mask 上传失败 → **不得静默**，写 `info.degradations`   |
| **S4** | 采样与分支决策        | `steps/cfg/sampler/scheduler/shift`、Hires、style_ref | 主 `KSampler`（或 SamplerCustomAdvanced）与可选二采图 | 蒸馏模型 CFG=1；shift 按架构 baked 值；Hires 仅 `txt2img`；Krea 风格参考仅 `txt2img` + 参考图 + LoRA 就位                                                                                                                         | E2 风格参考缺 LoRA/上传失败 → 回退普通 t2i 并回报；E1 Krea 二采倍率 >1.35 或 base <1K → 拒绝或告警                  |
| **S5** | 执行期增强          | `klock_easy_cache`、`klock_controlnet`、`payload`     | 增广后的 `graph`、`timeout`                      | EasyCache 仅 `steps>=16`，阈值按 `EASY_CACHE_MAX_THRESHOLD` 压上限；Tiled VAE 默认开；ControlNet 仅 `anima`；超时按架构与二采步数估算                                                                                                  | E2 缓存阈值被裁剪 → 日志 + `info`；E3 WebSocket 断线回退时间估算；E4 NeverOOM 整批后 `/free`                   |
| **S6** | 输出与后处理         | 引擎返回图像                                              | `images`、`infotexts`、`fragmented`           | 条带判据（等距接缝+贯穿性，阈值 3.2）→ 同 seed 重抽一次；后处理放大按原生倍数 / SeedVR2 6.3M 像素硬上限 / ESRGAN 6M 分块                                                                                                                           | E3 条带重抽失败保留 `fragmented` 标记；E4 SeedVR2 超限收敛倍数并返 `vramClamped`；`WinError 10061` 提示引擎重启    |
| **S7** | 验证与回报          | 生成结果 + 运行日志                                         | `info` JSON + 验收记录                          | 统一回报：实际采样器/调度器、VAE、arch、缓存、mask、controlnet、style_reference、degradations、fragmented                                                                                                                          | E3 OOM/进程崩溃 → 重启引擎而不改工作流；验收按 V0–V3 分级                                                    |

**统一输入契约（A1111 兼容层）**：`endpoint ∈ {txt2img, img2img}`；核心字段 `prompt/negative_prompt/steps/cfg_scale/width/height/sampler_name/scheduler/seed/n_iter/enable_hr/hr_scale/denoising_strength`；内部字段统一前缀 `_`（`_mask_uploaded`、`_style_ref_uploaded`），外部扩展字段统一 `klock_*`（`klock_mask`、`klock_controlnet`、`klock_style_ref`、`klock_easy_cache`）。

**统一输出契约**：`{images: [base64], info: JSON字符串, parameters: {}}`；`info` 必含 `arch`、`sd_model_checkpoint`、`sampler_actual`、`scheduler_actual`、`vae`、`steps`、`cfg_scale`、`width`、`height`、`all_seeds`、`infotexts`、`fragmented`；可选特性字段按需出现，缺失等于未启用。

---

## 2. 统一异常分级与验证标准

### 异常分级

| 级  | 定义       | 处理原则                                  | 典型项                                                       |
| -- | -------- | ------------------------------------- | --------------------------------------------------------- |
| E1 | 输入/资源硬错误 | 立即失败，中文可读错误，不半途改图                     | 未知架构、缺 TE/VAE、mask 尺寸错位、非法分辨率、SeedVR2 超上限                 |
| E2 | 可预期降级    | 自动降级但**必须进 `info.degradations`**，前端可见 | 非 MOSS 的 `@box`、风格参考 LoRA 缺失、mask/参考图上传失败、LoRA 超预算、缓存阈值裁剪 |
| E3 | 引擎偶发状态   | 限次重试或提示用户，不改语义参数                      | 条带伪影重抽 1 次、进度 WS 断线、`WinError 10061`、进程级 OOM              |
| E4 | 资源保底     | 收敛规模或释放显存，明确告知代价                      | `vramClamped`、UPSCALE_MAX_EDGE=8192、NeverOOM `/free`      |

### 验证标准

| 级            | 内容                                                                  | 通过判据                                                      |
| ------------ | ------------------------------------------------------------------- | --------------------------------------------------------- |
| **V0 静态**    | `py_compile`、`node --check`、`_classify()` 全模型、`index.html` `?v=` 已升 | 无 unknown 架构；无语法错                                         |
| **V1 图结构**   | 脱离服务调用 `build_graph()` 打印节点图                                        | 节点 ID 无冲突；`CLIPLoader.type`、latent 节点类别、条件链路、二采步数符合该架构表   |
| **V2 端到端**   | 固定 seed 实跑（**计时必须换 seed**，避开 ComfyUI 执行缓存）                          | 出图 1 张；耗时/显存在 8GB 内；`info` 回报与界面选择一致；同 seed 开/关缓存 PSNR 达标 |
| **V3 画质/稳定** | 架构专属提示词与异常样本                                                        | 文字渲染/布局/结构符合预期；条带评分 ≤3.2；重抽与降级行为符合 E2/E3                  |

---

## 3. 各模型重构后工作流


### 3.1 Anima 2.9B（含 MiaoMiao / Silvermoon 微调系）

```
S0 张量名 llm_adapter.blocks.0.cross_attn.q_proj.weight → anima；质量前缀注入；@box 剥离
S1 UNETLoader → CLIPLoader(qwen_3_06b_base, type=stable_diffusion) → VAELoader(qwen_image_vae)
   → LoraLoader(普通双端)；gacha 自动挂 anima_turbo_v0.2
S2 CLIPTextEncode(正/负)；质量前缀 masterpiece, best quality, ...
S3 16 倍数对齐；t2i EmptySD3LatentImage；img2img/Inpaint 走通用链
S4 ModelSamplingAuraFlow(shift 3.5，勿用 ModelSamplingSD3)；Euler + SGM Uniform
   28–50 步 / CFG 3.5–5；gacha 10 步 / CFG 1；Hires 1.25x / denoise 0.4
S5 EasyCache 上限 0.03（steps≥16）；Tiled VAE；AnimaLLLiteApply 仅 anima
S6 VAEDecode → SaveImage(klock/anima)；条带判据 + 重抽
S7 info 回报 controlnet / step_cache / sampler_actual
```

- **决策条件**：`arch == "anima"`；MiaoMiao 用 `32 步/CFG4`、Silvermoon `28 步/CFG4`、通用 `28–44 步/CFG4`（`data.js` 现行）。
- **依据**：Anima 2.9B 官方模型页（Euler + sgm_uniform，28–50 步，CFG 3.5–5，2026-08）；ComfyUI `supported_models.py` Anima `shift=3.0` baked；Anima-2.9B 社区页推荐 shift 5–7 用于多人/大画布；本机 `EASY_CACHE_MAX_THRESHOLD.anima=0.03`（11-22 实测 0.2 时 PSNR 21.18dB，0.03 才 30.69dB）。
- **异常处理**：LLLite 必须挂 MODEL 链路（不是 conditioning）；控制图上传失败记 `info.degradations`；`cfg=1` 抽卡档不依赖负面词。
- **验证要点**：V1 核对 `CLIPSetLastLayer` 仅 SDXL 使用；V2 同 seed 缓存开/关 PSNR ≥30dB；V3 `@box` 行被剥离、LLLite 控制图改变构图。

### 3.2 MOSS-Image 5B

```
S0 张量名 shared_block_modulation.weight + layers.0.proj.ffn_up_gate.weight → moss
   中文直透（不走 4B 转写）；@box/@text 语法保留
S1 UNETLoader(moss_image_sft_int8_convrot) → CLIPLoader(qwen3.5_9b_w4a8_gptq, type=moss_image)
   → VAELoader(flux2-vae_small)；LoraLoaderModelOnly（DiT-only）
S2 _moss_layout_prompt()：@box 0–100% → abs_centralized/yxyx JSON，按最终输出尺寸换算；
   无 @box 原样返回；negative 中文自然语言
S3 EmptyFlux2LatentImage（128ch，16 倍数）；img2img/Inpaint 通用链
S4 默认 ER SDE + Simple / 25–35 步 / CFG 2.5–3.0；fine 50 步 CFG3.0 Euler + Simple；
   gacha 8 步 CFG1 + moss_image_sft_8steps_dmd_lora；Hires 1.5x / denoise 0.35（低基准+二采）
S5 EasyCache 上限 0.2（steps≥16）；Tiled VAE；无 ControlNet/SLG
S6 VAEDecode → SaveImage(klock/moss)；条带判据 + 重抽
S7 info 回报 layout_boxes / step_cache / vae
```

- **官方与本机差异（官方规范为目标，本机实测为当前约束）**：ComfyUI 官方模板 `image_moss_image_t2i.json` 为 25 步/CFG2.5/`er_sde`+`simple` + `SkipLayerGuidanceDiTSimple(22, 0, 0.5)` + `TextGenerate(4096)`；OpenMOSS README/USERGUIDE 为 50 步/CFG3–6/Euler/shift 5/negative-branch skip layer 22/1–2MP/16 倍数。本机 8GB 实测 SLG 只让画面变柔、对多腿崩坏无效，当前未接。按官方优先原则，**SLG 22 / negative-branch skip 22 与 `TextGenerate` 列为待 A/B 补测的官方对齐项**（尤其文字渲染/布局场景），当前不默认启用以免回退已验证画质与耗时，但不视为对官方规范的否定。
- **异常处理**：非 MOSS 剥离 `@box`（已在 `build_graph:1075`）；Hires 用 `hr_w/hr_h` 换算布局框；`layout_boxes` 在 `info` 回报，值为 0 时提示语法未命中；turbo 预合并底模不在盘，勿在 8 步档二次挂 DMD LoRA。
- **验证要点**：V1 核对 `EmptyFlux2LatentImage` + `LoraLoaderModelOnly`；V2 布局对调对照实验（框左右对调应翻转构图）；V3 50 步 CFG3 文字渲染、复杂构图用 1.5x 低基准 Hires。

### 3.3 Krea 2（Turbo / Noct V4）

```
S0 txtfusion.projector.weight → krea；负面提示词仅在 cfg>1 时有意义
S1 UNETLoader(krea2_noct_v4_int8_convrot，盘上实际) → CLIPLoader(qwen3vl_4b_fp8_scaled, type=krea2)
   → VAELoader(qwen_image_vae)；LoraLoaderModelOnly；krea2_turbo_lora 在 Turbo 下隐藏
S2 cfg<=1 → ConditioningZeroOut；cfg>1 → CLIPTextEncode；风格 LoRA 触发词置于提示词末尾
S3 EmptyLatentImage（官方模板节点类别）；img2img/Inpaint 通用链
S4 分支 A（普通 t2i）：Euler + Simple / 8 步 / CFG 1 / 1K–2K 原生直出，不插 shift 节点
   分支 B（风格参考，仅 txt2img + 参考图 + krea2_style_reference 就位）：
     TextEncodeQwenImageEditPlus + FluxKontextMultiReferenceLatentMethod(index_timestep_zero)
     + ModelSamplingFlux(max_shift 1.15, base_shift 0.5) + CFGGuider + SamplerCustomAdvanced
   分支 C（Hires）：像素链 + 4 步 euler/simple 二采，倍率 ≤1.35
S5 EasyCache 上限 0.1（steps≥16）；LoRA 预算 ≥10GB→1；Tiled VAE
S6 VAEDecode → SaveImage(klock/krea 或 klock/krea-style)
S7 info 回报 style_reference 张数 / vae / step_cache
```

- **关键变更（消除实际代码内部冲突）**：`data.js` 已将 fine 改为 16 步 + 1.25x/0.30、hires 改为 20 步 + 1.35x/0.35（注释明确推翻旧「8 步后偏离」结论，与官方 4/6/8/16 步 × CFG 网格一致）；但 `comfy_bridge.py:1297` 仍硬编码二采 4 步，且 `ComfyUI/memory.md §36.2` 保留旧结论。重构统一为：**主采样按档位（8/16/20，上限 20），二采默认 4 步，fine/hires 允许显式 6–8 步**，同时修正 `memory.md` 旧结论。
- **依据**：docs.comfy.org Krea 2（Turbo 8 步/CFG1，RAW 52 步/CFG3.5，Turbo 单边 1024–2048，RAW ≤1024；风格 LoRA 强度 1.0 + 触发词）；官方 `image_krea2_turbo_t2i_int8.json`；`supported_models.py` Krea2 `shift=1.15` baked。
- **异常处理**：风格参考图最多 3 张；LoRA 缺失或上传失败回退 t2i 并写 `info.degradations`；`cfg>1` 才编码负面；风格参考分支强制限 `txt2img` 避免吞掉 img2img 蒙版。
- **验证要点**：V1 比对 `_build_krea_style_reference` 与官方模板四处硬条件；V2 8 步 1024² 热态 28–58s、VRAM ≤7.4GB；V3 16 步 vs 8 步同 seed 目视更精细而非糊；LoRA 触发词缺失视为挂载无效。


### 3.4 Z-Image Turbo
```
S0 cap_embedder.0.weight + noise_refiner. → zimage
S1 UNETLoader(z_image_turbo_int8_convrot) → CLIPLoader(qwen_3_4b_fp8_mixed, type=lumina2)
   → VAELoader(ae.safetensors)；LoraLoader
S2 CLIPTextEncode；蒸馏负面无效 → 空负或 ConditioningZeroOut；中文文字用引号
S3 EmptySD3LatentImage（16 倍数）
S4 ModelSamplingAuraFlow(shift 3)；Res Multistep + Simple；基线 8 步 / CFG 1；
   本机档位 9（标准）/16（fine + 1.25x 0.30）/20（hires + 1.4x 0.35）
S5 EasyCache 不插（steps<16 时自动跳过；16/20 步按未测架构沿用阈值，需实测）；Tiled VAE
S6 VAEDecode → SaveImage(klock/zimage)；条带判据 + 重抽
S7 info 回报 vae（当前实现缺 zimage 映射，需补）
```
- **官方 vs 本机分歧（官方 8 步为基准，本机档位为实测差异）**：官方 `image_z_image_turbo_int8.json` 为 8 步/CFG1/`res_multistep`+`simple`/shift 3 + `ConditioningZeroOut`；社区多源建议 8–10 步、CFG1、Shift 3–6，超过 10 步有蒸馏崩坏风险。本机 `data.js` 实测 9 步不变糊、16/20 步收益递减但不糊，故当前档位暂保留，同时**将纯采样加步上限收在 12**，并把「向官方 8 步 + `ConditioningZeroOut` 收敛」列入 P2 A/B 验证；更高细节优先走低噪二采。
- **异常处理**：`info.vae` 当前只映射 anima/moss/krea（`comfy_bridge.py:1727`），zimage/sdxl 回报空串 → 统一改为全架构映射；负面被忽略时前端提示而非静默。
- **验证要点**：V1 `CLIPLoader.type=lumina2`、`EmptySD3LatentImage`、无 `ConditioningZeroOut` 遗漏；V2 8/9 步同 seed 与官方模板目视一致；V3 中英双语文字引号渲染。

### 3.5 SDXL / Illustrious / Pony
```
S0 conditioner.* / first_stage_model.* / input_blocks.* → sdxl
S1 CheckpointLoaderSimple；LoraLoader（双端）；可选 VAELoader 覆盖；
   CLIPSetLastLayer(stop_at_clip_layer=-clip_skip)
S2 CLIPTextEncode(正/负)；Danbooru 标签；质量前缀按子系切换
S3 EmptyLatentImage（8 倍数；inpaint 例外跳过对齐）；img2img/Inpaint 通用链
S4 默认 Euler a + Karras（Illustrious）/ DPM++ 2M SDE + Karras（Pony）；
   20–30 步 / CFG 4.5–7.5；clip skip 2；Hires 1.25x / 0.35–0.4
S5 EasyCache（steps≥16，未测架构沿用传入阈值）；Tiled VAE；NeverOOM
S6 VAEDecode → SaveImage(klock/sdxl)；条带判据 + 重抽
S7 info 回报 sampler_actual / scheduler_actual / vae
```
- **依据**：ComfyUI 官方 `image_sdxl_simple.json` 25 步/CFG7/`dpmpp_2m`+`karras`；Illustrious 官网示例 28 步/CFG6–7.5/`euler_ancestral`+`normal`；社区 WAI-Illustrious 指南 Euler a 20–30 步/CFG5–7、Hires 20 步 denoise 0.35–0.5；`supported_models.py` SDXL 按 `state_dict` 动态判 EPS / V_PREDICTION / EDM / zsnr。
- **异常处理**：`v_pred`/`ztsnr` 权重不得套 epsilon 的 CFG 区间；`checkpoints/` 当前为空，属已定义未接入架构，V2/V3 需装入权重后补测。
- **验证要点**：V1 核对 CLIP skip 仅此架构生效；V2 装入 Illustrious 后 26 步 CFG5 冒烟；V3 Hires 1.25x/0.4 与官方示例构图一致。

### 3.6 共用后处理与增强（跨架构）
| 环节 | 重构后规则 | 依据与异常 |
|---|---|---|
| Hires 二采 | 统一 `_hires_pixel_chain()`；latent / pixel / model 三模式；Krea 倍率 ≤1.35、MOSS 1.5x 低基准、Anima/SDXL 1.25x | 本机实测（MOSS 688+1.5x 44.6s vs 1024 直出 64.8s）；`_hr_mode` 必须识别模型名，禁止静默降级 bicubic |
| 局部重绘 | `LoadImageMask(channel=red) → GrowMask(8) → SetLatentNoiseMask`；denoise 地板 0.75；画布对齐 16 倍数且后端不二次对齐 | 本机实测 mask 内差异 54.99 / 外 0.40；expand=20 出双头，8 为安全值 |
| ControlNet | 仅 `anima`：`ModelPatchLoader + AnimaLLLiteApply` 挂 MODEL 链路；控制图独立文件名 | 本机实测 + 官方 `image_anima_lllite_*` 模板；非 LLLite 权重不可用 `ControlNetLoader` |
| 跳步缓存 | `steps>=16` 才插；`{moss:0.2, anima:0.03, krea:0.1}`；zimage/sdxl 未测沿用传入阈值并打日志 | docs.comfy.org EasyCache 标注 experimental（最后修改 2026-12-03）；本机 11-22 跨架构 PSNR 实测 |
| 放大 | 算法四选一：SeedVR2 / AnimeSharp / UltraSharp / Remacri；原生倍数出图；SeedVR2 硬上限 6.3M 输出像素；ESRGAN >6M 切 512 瓦片 overlap 64；单步上限 8192 | docs.comfy.org SeedVR2（2026 已 ComfyUI 原生支持 3B INT8；社区 2026-12-25 指南指出 GGUF Q4_K_M 更慢且微纹理损失）；本机 8GB 实测上限与耗时 |

---

## 4. 主要变更对比总表

| # | 环节 | 现状（项目实际） | 重构后 | 依据（优先级 / 时效） | 风险 |
|---|---|---|---|---|---|
| 1 | S0 架构守卫 | `build_graph:1070` 非白名单静默改成 `current_arch()` | 显式抛 `unknown_arch`，不允许静默替换 | 项目历史踩坑（zimage 报 2560 vs 1024）；`skill.md §6.2` | 低，调用方需处理新异常 |
| 2 | S0/S7 降级可见性 | 三处上传失败仅 `log.warning`，前端无感 | 全部记入 `info.degradations` 并显示 | 统一契约；`comfy_bridge.py:1604/1613/1630` | 低 |
| 3 | S1 VAE 回报 | `generate:1727` 字典缺 zimage/sdxl | 全架构映射 + `info.vae` 必填 | 项目代码缺口 | 低 |
| 4 | S2/S4 官方扩写节点 | 4B 外部转写层 + 确认式生成 | 保持；MOSS/Krea 的 `TextGenerate` 列为可选扩展（本机 0.45.0 已标 DEPRECATED） | 官方模板默认 on；`nodes_textgen.py:116` 标记弃用；本机确认式流程已可用 | 中，弃用节点不宜直接依赖 |
| 5 | S4 Krea 步数与二采 | `data.js` fine=16/hires=20；桥接二采硬编码 4 步；`memory.md §36.2` 仍写「8 步后偏离」 | 主采样按档位（8/16/20），二采默认 4、允许显式 6–8；同步修订 memory 旧结论 | 官方 CFG/步数网格（支持 16 步）+ 本机实测；同步修订项目旧结论 | 中，高步数线性增耗时 |
| 6 | S4 Z-Image 步数 | 9/16/20 步 | 保留档位，纯采样上限收 12；超 12 改低噪二采 | 官方模板 8 步 + 社区 8–10 步警告，本机实测加步不糊 | 低（本机实测优先） |
| 7 | S4 MOSS SLG | 未接 | 默认不接；文字/布局场景提供可选 SLG 22 开关 | 官方模板/README 推荐 vs 本机实测否决 | 中，SLG 可能使画面变柔 |
| 8 | S5 超时估算 | `_timeout_for` 二采按 `max(8, steps//2)` 估算，与 Krea 实际固定 4 步不一致，且未按目标像素预算调整 | 二采步数与实际分支共用同一函数，并计入像素预算 | `comfy_bridge.py:831` / `:1297` | 低（现为偏保守，不会提前超时） |
| 9 | S6 条带重抽 | 重抽失败仍留坏图，仅 `fragmented` 下标 | 保持一次重抽 + 失败保留标记与前端提示，禁止入图库 | 硬约束（历史误删事故后重建） | 低 |
| 10 | S6 SeedVR2 后端 | 第三方节点 + Q4_K_M GGUF（1.86GB），6.3M 像素上限 | 保留现网稳定链路；另评估官方原生 `seedvr2_3b_int8_convrot`（3.5GB）迁移 | docs.comfy.org 2026 原生支持；社区 2026-12-25 指 Q4_K_M 更慢、微纹理损失 | **高**：16GB RAM 下 BlockSwap 风险，先不动 |
| 11 | S1 注释准确性 | 注释称 Krea「普通 4 通道 latent」 | 以官方 `EmptyLatentImage` 节点类别为准，注释改为「官方模板空 latent 节点」 | `supported_models.py` Krea2 `latent_format=Wan21(16ch)` 与注释矛盾 | 低（仅文档） |
| 12 | 文档滞后 | `MEMORY.md §12` 记 `9685a0a`、7861 在跑；`skill.md` LoRA 31 支 | 以实际 `b30f8cf`、35 支、当前端口状态为准 | 2026-12-27 实盘复核 | 低 |

---

## 5. 潜在风险与未决分歧

1. **官方规范与本机实测的三处分歧：官方为目标、本机为当前基线，差异项均需 A/B 验证后再向官方收敛**：MOSS 的 SLG 22、Krea 的高步数、Z-Image 的 16/20 步。不得在未做 A/B 的前提下以本机实测直接否定官方默认，也不得未经 8GB/16GB 验证直接覆盖现有稳定配方。
2. **EasyCache 官方定位是 experimental**（docs.comfy.org 2026-12-03/07 更新），跨架构阈值只有本机 11-22 一组数据；Z-Image 16/20 步、SDXL 与新量化权重尚未做 PSNR 对照，不应默认开启。
3. **SeedVR2 迁移风险高**：官方已原生支持，但 8GB 显存 + 16GB 内存不满足社区建议的 16–24 BlockSwap + 32GB RAM；且本机 Q4_K_M 链路已实测稳定（6.3M 上限内无卡死），迁移需独立 A/B。
4. **Krea 2 完整 bf16 不可行**：26.28GB > 15.6GB RAM + 8GB VRAM，官方 fp8/int8 仍是唯一现实路径（`docs/krea2-bf16-feasibility-20261125.md`，2026-11-25）。
5. **SDXL/Illustrious 已定义但当前 `models/checkpoints/` 为空**：所有相关改动只能做 V0/V1，V2/V3 待权重到位后补测。
6. **外部资料时效参差**：社区教程与镜像站可能滞后于 ComfyUI 0.45.0；所有外部参数进入 `data.js` 前必须先过本机 V2 固定 seed 实测。

---


## 6. 建议实施顺序（待审阅确认后执行）

| 阶段 | 内容 | 验证 |
|---|---|---|
| P0（零风险，改文档/回报） | 修订 `MEMORY.md` 滞后条目、补 `info.degradations`、补全 `info.vae` 全架构映射、修正注释 | V0 + V2（回归一次 MOSS/Krea） |
| P1（守卫与一致性） | 架构显式报错、Krea 二采步数解耦、`_timeout_for` 计入二采、后端 upscalers/Gallery 常量对齐 | V0 + V1 五架构全图 |
| P2（可选能力） | MOSS SLG 22 开关、官方 prompt enhancer 评估（注意节点弃用）、Z-Image 步数护栏 | V2 PSNR 对照 + V3 目视 |
| P3（高风险，单独决策） | SeedVR2 原生 3B INT8 迁移、NVFP4 权重、LoRA 物理烘焙 | 独立 A/B + 内存/显存采样，不并入常规改动 |

> 依据与时效均以 2026-12-27 检索/核对为准；执行任一阶段前请复核 `models.manifest.json` 与本机引擎版本。
