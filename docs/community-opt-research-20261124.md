# 社区优化技术栈调研（2026-11-24）

> 目的：在现有优化（EasyCache、`--fast-disk`、SeedVR2/ESRGAN 分块、LoRA 预算）之外，找社区里还有没有值得试的加速/省显存技术。
> 方法：查 ComfyUI changelog、社区节点仓库、HF 量化权重页；每条都标注来源与「已验证 / 未验证」。**未在本机实测前不下结论。**
> 本文件不进发行包（`scripts/make_release.py` 的 `DEV_ONLY`）。

---

## 一、结论摘要（按 ROI 排序）

| 序 | 技术 | 预期收益 | 代价 / 风险 | 状态 |
|---|---|---|---|---|
| 1 | **NVFP4 量化权重**（Krea2 / MOSS / Z-Image / Anima 都已有成品） | 权重体积约 −40~55%，FP4 张量核在 50 系上是 FP8 的 2 倍算力 | 画质有分歧（见 §3.1）；8GB 上仍要靠 dynamic VRAM 卸载；换文件要动前端模型列表 | 引擎已原生支持，未实测 |
| 2 | **LoRA 物理烘焙**（FastTool / 离线 merge） | 消除大盘模型每轮重新 stage + 重打 `N patches` 的开销（此前实测 3 个 LoRA 慢 45~145%） | 每个组合产一个 12GB 级文件；烘焙本身吃显存（可走 CPU）；LoRA 强度失去可调性 | 未实测 |
| 3 | **第二档跳步缓存**（CacheDiT / MagCache / WaveSpeed FBCache） | CacheDiT 在 Z-Image-Turbo 9 步报 1.5x；MagCache 报 2~3x；FBCache 1.5~3x | 与现有 EasyCache 重叠，可能只能二选一；MagCache 画质损失明显 | 未实测 |
| 4 | **文本编码器量化**（Qwen3-VL-4B / Qwen3.5-9B 的 nvfp4） | MOSS 的 TE 现占 7.34GB，压到 ~5GB 量级可换分辨率 | 需确认与 MOSS 私有 codebook 的兼容性 | 未实测 |
| 5 | **SageAttention（Blackwell 预编译）** | 社区报 1.2~1.35x 采样加速 | wheel 需精确匹配 torch 2.14.1+cu130；`--use-sage-attention` 在 Qwen/Wan 上出黑图，需改用节点 | 未实测 |
| 6 | **Z-Image Triton W8A8 节点** | 作者报 1.3x、−3.5GB | 只对 BF16 底模有意义，我们已是 int8 convrot；LoRA 只作用 ~20% 层 | 暂缓 |

---

## 二、已核验的本地事实（先排除「白折腾」项）

1. **引擎已原生支持 NVFP4 加载**：`ComfyUI\comfy\ops.py`（`comfy_quant` 元数据、`module.quant_format == "nvfp4"`）、`comfy\quant_ops.py`（`quantize_nvfp4`）、`comfy\model_management.py:2110 supports_nvfp4_compute()`。RTX 5060 在 2026-11-22 记录中已确认 `supports_nvfp4_compute=True`。→ 换 NVFP4 权重**不需要升级引擎、不需要装节点**。
2. **`--fast-disk` 自动探测、Comfy Compiler（aimdo + CUDA graphs）都已在 0.45.0 里**：changelog 显示它们分别落在 v0.36.0 与 v0.35.0，早于我们当前版本。→ 「升级引擎拿这些」这条路不成立。
3. **启动参数该有的都有**：`comfy\cli_args.py` 里 `--vram-headroom`、`--reserve-vram`、`--disable-nvml-pressure`、`--fp16-intermediates`、`--force-channels-last`、`--mmap-torch-files`、`--cache-none`、`--disable-fast-disk` 全部存在（0.45.0 之前就有）。这些属于「本地已有、未系统测」，不算新技术。
4. **当前引擎 0.45.0，最新 0.46.2**（2026-11-20）。0.45.0→0.46.2 对我们的增量只有：Dynamic VRAM 采样调度串模型的修复（质量隐患）、`--force-output-rerun`（命中缓存时输出节点也写文件，正好省掉我们「计时必须换 seed」的绕法）、APG 在 cfg 1.0 的修复。**没有新的提速项。**

---

## 三、候选详述

### 3.1 NVFP4 量化权重

**机制**：权重以 FP4（E2M1 + 微缩放）存储与计算，Blackwell 的 FP4 张量核吞吐是 FP8 的 2 倍。ComfyUI 用逐层 `comfy_quant` 元数据混排 nvfp4 / int8 convrot / bf16。

**成品（都是「拖进 Load Diffusion Model 就能跑」的单文件）**：
- MOSS-Image SFT NVFP4 —— 4.49GB，作者标 bf16 原版 10.16GB；RTX 5090 上 1920×1088 10.96 s/张、1024×1024 4.92 s/张；**峰值显存 16.2GB**（TE 占大头，8GB 上必然走卸载）。作者称「比官方 int8 也快」。来源：[BennyDaBall/MOSS-Image-SFT-NVFP4](https://hf-mirror.com/BennyDaBall/MOSS-Image-SFT-NVFP4)。
- Krea2 Turbo mixed NVFP4 —— 明确要求 Blackwell + comfy-kitchen，体积未在卡片给出可核验数字。来源：[InsecureErasure/Krea2-Turbo-mixed-NVFP4](https://hf-mirror.com/InsecureErasure/Krea2-Turbo-mixed-NVFP4)。
- Z-Image Turbo nvfp4 mixed —— 作者声明「未亲自测试」；评论区有一条 RTX 5060 8GB 上 1024×1536 / 9 步 / 9 秒内的报告（单条，未经复现）。来源：[ApacheOne/ZImageTurbo-nvfp4_mixed](https://hf-mirror.com/ApacheOne/ZImageTurbo-nvfp4_mixed)。
- Anima FP8 / NVFP4Mixed —— 卡片建议「要速度保画质用 FP8」，并注明 FP8/NVFP4 与 torch.compile 不兼容。来源：[Bedovyy/Anima-FP8](https://huggingface.co/Bedovyy/Anima-FP8)。

**反证（必须写进来）**：一篇 8GB 卡跑 MiniMax H3 的实测总结明确写「NVFP4 有重影、画质差，8GB 下 INT8 ConvRot 才是唯一可用权重」；另一份 5060 8GB 的 FLUX.3 Klein 配方也说「没有任何来源比较过该模型 NVFP4 与 int8 的画质/速度」，因此以 int8 为主、NVFP4 只作备选。→ **NVFP4 的画质结论按模型走，不能外推。** 来源：[8GB 跑通 MiniMax H3](https://m.toutiao.com/article/7674131042588049926/)、[FLUX 3 Klein on RTX 5060](https://smeltcore.com/recipes/flux-3-image-klein-on-rtx-5060-int8-lead-nvfp4-option-on-blackwell-in-comfyui-8-gb/)。

**为什么值得我们试**：真正的痛点不是算力，是 Krea2 12.57GB 塞不进 8GB → 每轮生成都要重新 stage 一遍权重、重打 LoRA patch。体积减半若能让它更接近「可常驻」，收益远大于采样器级优化。

**代价**：新文件 = 新模型名，要进 `models\diffusion_models\`，前端 `MODEL_PROFILES` / 预设 / `models.manifest.json` 都要加条目；在拿到 PSNR 数据前**不要**替换默认模型。

**自建通道**：Comfy-Org 的 [comfy-quants](https://github.com/Comfy-Org/comfy-quants) 有 `export-model-nvfp4 --config configs/anima_2b_nvfp4.yaml` 这类现成配置，可以按需自己量化，不必等别人发。

### 3.2 LoRA 物理烘焙

**机制**：把 LoRA 权重在加载期一次性融合进底模参数，采样时 `N patches` 变 0。来源：[ComfyUI-FastTool](https://comfy.icu/extension/Fengxiaoxiao-001__ComfyUI-FastTool)（含 SDXL / Anima 烧录器、多 LoRA 堆叠器、CLIP 移到 CPU 节点）。

**对应我们的实测**：Krea2 8 步 640² 无 LoRA 13.12s → 3 个 LoRA 32.21s（+145%）。烘焙后应该回到接近无 LoRA 的耗时。

**代价**：每个「底模 + LoRA 组合」产出一个 12GB 级文件（Krea2），盘上开销大；强度失去可调；Anima（3.9GB）最划算，Z-Image 次之。

**更省的替代**：不装节点，直接用现成的离线 merge 脚本产一个合并 checkpoint（烘焙一次、长期用），避免把节点引入生产环境。

### 3.3 第二档跳步缓存

- **CacheDiT**（[Jasonzzt/ComfyUI-CacheDiT](https://github.com/Jasonzzt/ComfyUI-CacheDiT)）：作者只在 Z-Image-Turbo（9 步、warmup 3、skip_interval 2）上验证，报 1.5x。
- **MagCache**（[Zehong-Ma/ComfyUI-MagCache](https://github.com/zehong-ma/comfyui-magcache)）：论文级方案，报 2~3x；Qwen-Image 推荐参数 thresh 0.10 / retention 0.20 / K 2；画质损失比 TeaCache 小，但仍是「可接受的损失」。SDXL 另有需标定的分支。
- **WaveSpeed / FBCache**：以首块残差阈值决定跳步，社区对照表中 1.5~3x。

**与现有实现的关系**：我们已经按架构给了 EasyCache 阈值（MOSS 0.2 / Anima 0.03 / Krea 0.1），且 `steps<16` 不插。这三者与 EasyCache 属于同一类，且低步数模型（Krea 8–14 步、Z-Image 9 步）本身跳步空间就小。**判断：只在 EasyCache 效果差的架构上单独试，不叠加。**

### 3.4 文本编码器量化

- Qwen3-VL-4B-Instruct NVFP4：4.03GB vs FP16 源 8.88GB（−55%）。来源：[InsecureErasure/Qwen3-VL-4B-Instruct-NVFP4](https://hf-mirror.com/InsecureErasure/Qwen3-VL-4B-Instruct-NVFP4)。
- Qwen3.5-9B 的 nvfp4+convrot int8 混排版本存在，放 `models\text_encoders\`，用普通 CLIP loader 加载。来源：[rockerBOO/Qwen3.5-9B-...-nvfp4-convrot-int8](https://huggingface.co/rockerBOO/Qwen3.5-9B-heretic-ara-v1-nvfp4-convrot-int8)。

**对我们的意义**：MOSS 的 `qwen3.5_9b_w4a8_gptq` 现在是 7.34GB，是 8GB 卡上最大的一块。若换成 nvfp4 版能压到 5GB 量级，等于给采样腾出 2GB 以上。**前提**：MOSS 私有 codebook、`flux2-vae_small` 链路不能被破坏，必须同 seed 对比。

### 3.5 SageAttention（Blackwell 预编译）

社区已有 sm_120 预编译轮子（[ziggyxp](https://github.com/ziggyxp/sageattention-blackwell-pt211-cu130-cp313)、[mobcat40](https://github.com/mobcat40/sageattention-blackwell)），标称「~35% 更快的扩散采样」。两个仓库都写：**不要用 `--use-sage-attention`，Qwen/Wan 会出黑图，改用 KJNodes 的 Patch Sage Attention 节点（backend `sageattn_qk_int8_pv_fp16_cuda`）**。

**关键卡点**：现有轮子是 pt2.11 / cu128 或 cu130 + cp313，我们本机是 **torch 2.14.1+cu130**，ABI 不一定兼容；要么等 pt214 轮子，要么源码编译。而且在 8GB 上，采样算力不是主要瓶颈（瓶颈是权重 stage），**优先级放最后**。

### 3.6 Z-Image Triton W8A8（暂缓）

[newgrit1004/ComfyUI-ZImage-Triton](https://comfy.icu/extension/newgrit1004__ComfyUI-ZImage-Triton)：纯 Triton 融合核 + 运行时 W8A8 Hadamard 旋转，作者报 20~30%、省 3.5GB，且是 Z-Image **Base** 的唯一内核级加速。但它的收益前提是「底模是 BF16」；我们跑的是 `z_image_turbo_int8_convrot`，引擎已走 int8 张量核，重叠度高；且 INT8 模式下 LoRA 只作用约 20% 层（作者自己写明）。→ 除非把 Z-Image 换回 BF16 做对照，否则不动。

---

## 四、实测方案（复用现有脚本，判据不变）

前置：`KLOCK_CACHE_DIR` 指向独立目录；计时**必须换 seed**（否则命中执行缓存测出 0.01s）；同配置 2~3 次取 min（单次噪声可达 ±17%）。

| 实验 | 对照 | 指标 | 脚本 |
|---|---|---|---|
| A. Krea2 NVFP4 vs int8 | 同预设、同 seed、8 步 640²/832²，带 3 LoRA / 不带 | s/张、峰值显存、PSNR/最大差值 | `one_run.py` + `compare_png.py`（`D:\AI\_backup\_download\`） |
| B. MOSS TE 换 nvfp4 | 25 步 768² 与 1536² | 能否 1536² 不 OOM、s/张 | `one_run.py`、`mem_probe.py` |
| C. LoRA 烘焙 | Krea2 同预设「3 LoRA 未烘焙 vs 已烘焙」 | s/张 | `lora_cost.py` 改参数 |
| D. CacheDiT on Z-Image | 9 步 抽卡档开/关 | s/张、PSNR | `easycache_ab.py` 改适配 |
| E. 启动参数补测 | `--vram-headroom 1`、`--disable-nvml-pressure`、`--mmap-torch-files` | s/张、最低可用内存 | `sweep.sh` |

**淘汰线**：PSNR < 30dB 或肉眼可见重影/条带 → 直接否；速度提升 < 8% → 不值（低于单次噪声）。

---

## 五、明确排除

- **升级引擎到 0.46.2 换提速**：0.45.0 已含 fast-disk 自动探测与 Comfy Compiler，0.46 无新提速项（只有 `--force-output-rerun` 与 Dynamic VRAM 修复，可作为顺手升级的理由）。
- **Nunchaku int4**：只支持 FLUX / SDXL / SANA / Qwen-Image，不覆盖 Anima / MOSS / Krea2。
- **int8 注意力（comfy-kitchen）**：2026-11-22 已实测否决（提速在噪声内，1280² 画质明显下降）。
- **GGUF**：只降体积不降算力（推理时反量化回 BF16），对我们是负优化。
- **批量出图**：此前已测，8.7s vs 7.4s，显存峰值上升，不做。

---

## 五点五、质量中性、与现有技术不冲突的补充项（2026-11-24 追加）

判定标准：**不改权重精度、不改采样数学、不跳步**；与 EasyCache / int8 convrot / `--fast-disk` 正交。

| 序 | 项 | 预期 | 代价 | 现状核查 |
|---|---|---|---|---|
| 1 | **电源方案从 Silent 改性能档** | 笔记本上常是最大单一变量（10~20%） | 风扇噪音、发热 | 本机当前是 `Silent`（`powercfg /getactivescheme` 实测），电池状态 AC 供电 |
| 2 | **Windows Defender 排除模型与输出目录** | 每次 stage 12GB 权重都要过实时扫描 | 需管理员；降低该目录的勒索防护 | `Get-MpPreference` 的 ExclusionPath 为空（实测） |
| 3 | **预览方式** `auto` → `taesd` 或关预览 | 每步省一次 latent 解码 | 看不到逐步骤进度 | 当前 `--preview-method auto` |
| 4 | `--vram-headroom` / `--disable-nvml-pressure` / `--cache-ram` | 减少与桌面争抢导致的反复卸载 | 需要扫描对照 | 三个都没在正式配置里调过 |
| 5 | **清理 `ComfyUI\output\klock\` 中转文件** | 1184 个文件，目录遍历与磁盘压力 | 按前缀 + 时间窗精确删 | 已记录未清 |
| 6 | **提示词编码缓存 + 模型预热** | 同提示词抽卡跳过 4B LLM 与 TE 编码；切模型后首次生成不再冷启 | 要改 `comfy_bridge.py` | 未做 |
| 7 | **ZImage-Triton 的 INT8 OFF 模式** | 纯 Triton 融合核，作者标「best quality」，约 1.08x | 仅覆盖 Z-Image | 需装节点 |
| 8 | `--mmap-torch-files` / `--disable-mmap` 对照 | 首次加载 | 需实测 | 未测 |
| 9 | 进程优先级 + 关闭 Game Mode | 减少后台抢占 | 全局设置 | 未做 |

**数值边界项（严格说不是「零质量变化」，单列）**：SageAttention（近似注意力）、`--fp16-intermediates`（节点间张量 fp32→fp16）、`VAEComputeDtype` 用 fp16/bf16 解码、NVIDIA 驱动的「CUDA - Sysmem Fallback Policy」设为 Prefer No Sysmem Fallback（避免静默降级到系统内存，代价是 OOM 更早出现）。

---

## 六、来源清单

- ComfyUI changelog：https://docs.comfy.org/changelog
- NVFP4 / Async Offload / Pinned Memory 官方说明：https://blog.comfy.org/p/new-comfyui-optimizations-for-nvidia
- comfy-quants（NVFP4 导出工具）：https://github.com/Comfy-Org/comfy-quants
- ComfyUI-FastTool：https://comfy.icu/extension/Fengxiaoxiao-001__ComfyUI-FastTool
- ComfyUI-CacheDiT：https://github.com/Jasonzzt/ComfyUI-CacheDiT
- ComfyUI-MagCache：https://github.com/zehong-ma/comfyui-magcache
- ComfyUI-ZImage-Triton：https://comfy.icu/extension/newgrit1004__ComfyUI-ZImage-Triton
- SageAttention Blackwell 轮子：https://github.com/ziggyxp/sageattention-blackwell-pt211-cu130-cp313
- Smeltcore（5060 8GB 机型配方）：https://smeltcore.com/recipes/flux-3-image-klein-on-rtx-5060-int8-lead-nvfp4-option-on-blackwell-in-comfyui-8-gb/
