# 工作室怎么串起来

一个进程。`gxr_studio.cli` 拿图库锁，听 `127.0.0.1`，`create_app` 装上图库、任务表、渲染和安全中间件。浏览器打开的页面来自 `web/`，脚本是普通 ES 模块，没有打包步骤。

请求先过 `SecurityMiddleware`（令牌、Host、Origin），再过 `ObserveMiddleware`（`X-Request-ID` 和进程内计数）。业务路由在 `api/routes.py`、`render_routes.py`、`camdata_routes.py`、`lut_routes.py`。

数据在本机，不调用外部服务：

| 东西 | 放哪 | 谁用 |
| --- | --- | --- |
| 照片和边车 | 图库目录，默认 `~/Pictures/GXR Studio` | `library.store` |
| SQLite 索引 | `<图库>/.studio/index.sqlite`，可以删掉重建 | `library.store`，表结构在 `src/gxr_studio/library/schema.sql` |
| HDR 版本（相机 JPG + 增益图） | `<图库>/.studio/hdr/<id 前两位>/<id>-v2.jpg`，做不了的记 `.json`；可以删掉，下次导入后重新生成 | `hdr.derived` |
| 相机数据和标定 | 应用数据目录 | `camdata` |
| LUT 库、原文件和 cube 导出 | 应用数据目录：`luts/library.json`、`luts/<SHA>.cube`、`luts/exports/<SHA>.cube` | `lut.library` |
| 完整本机配方、候选、冻结依赖和质量证据 | 应用数据目录 `recipes/recipes.sqlite` | `recipes.repository` 独占长期写入 |
| 私有质量包及冻结训练、评估输入 | 应用数据目录 `fit_contexts/<SHA>/` | `fit_contexts`；训练器没有评估数据加载能力 |
| 界面偏好（引导是否结束、导出 HDR） | 应用数据目录 `prefs.json` | `prefs` |
| 导出的 JPEG/PNG | 导出目录 | `export` |
| 存储卡 | 只读。测试禁止碰 `/Volumes` 里真实的卡 | `cards` |

校准包 `calib/2` 按 `jlaunch`、`qlaunch`、`l08firm` 保存两套 ISO 模型分支，各自核对相机数据中同单元的原厂 04 色表行。`camdata.unit_model.UnitModel` 在冻结的 `engine/` 外接入 fit-v4-r2 的 native-C040-v2.0：白平衡后码值 → 本单元输入映射 → 配方曲线 → C100 矩阵 → 色表 → RGB。查表色度来自原厂 04 矩阵，乘子作用在配方矩阵的色度上。50mm 用二次输入残差，MOUNT 用一次残差；fit-v4-r2 冻结的 28mm 输入残差为零，尚未包含 cal28-r1 的 IN6w。

CPU 烘焙与 WebGPU 共享输入多项式和原厂 04 查表矩阵。烘焙表按查表色度建网格，配方色度仍用自身矩阵；缓存包含单元、ISO、相机数据与校准版本。精确路径保留 float64 的研究运算顺序。实拍校准 ISO、部分包、状态和复核命令见 [逐单元校准](unit-calibration.md)。

渲染链是 `raw` 读 DNG，`engine` 拿拟合好的整数表，`render` 把裁切和配方套上去。`lut` 沿用既有隔离worker，调用 `recipes` 拟合独立RGB曲线、C100矩阵和扇区。`fit_contexts` 在开跑前冻结显式导入的私有质量输入；唯一整数训练胜者封存后才读取留出并运行完整准入。记录和被引用的模型长期归RecipeRepository，任务清理、LUT删除、名称隐藏均不删除它们。`devtools` 只给测试和假卡用，运行时代码不许 import 它（import-linter 会查）。数据格式与质量状态见 [完整本机配方](full-recipes.md)。

LUT 库沿用 `lut.cube` 和 `lut.spaces`，用 `PrivateDir` 和 `durable_write` 保存。输入空间先读文件内的明确声明（`LUMIXPHOTOSTYLE`、注释里的 input 字段），再读 TITLE、文件名中的输入域，最后才读目标风格名。TITLE、文件名先一起检查明确的 input 标记，再检查转换源域和其他关键词，同级标记冲突时保留 conflict。文件内声明不受风格名或灰轴形状覆盖。只自动选择现有受支持空间，F-Log2C 的独立色域尚未支持，保留 unknown。无声明、无输入域关键词的创意 LUT 保留 unknown，不凭灰轴选 sRGB。33 点灰轴仅用于核对关键词猜测，known、guessed、unknown、conflict 四态沿用；未知或冲突时需选择输入空间。

输出先读注释中的 output 字段，再读 TITLE、文件名及其他注释的显示传递函数。Rec709 / BT.709 选 `rec709`，sRGB 选 `srgb`，BT1886 / Gamma 2.4 选 `gamma24`（零黑位假设）；原色名不当作传递函数，Rec709 与 BT1886 同时出现时采用 Gamma 2.4。没有明确输出或声明冲突时保持原有 sRGB 默认，用户仍可手选现有输出控件。

自动识别版本记在条目的 `identification_version`（当前为 2），与渲染用的空间 `version` 分开。首次读旧库时重新识别未手选过的条目；`input_space_manual=true` 的整个空间配置保持原样，包括只改过输出、色域或范围的条目。自动条目的输入或输出空间变了，空间版本只递增一次，清空旧库中的 fit、recipe、camera_lut；仅依据或状态更新不升空间版本。迁移原子写入，重复打开不再改写。原始 cube、名称、分组、收藏和署名保持不动。缩略图、预览的磁盘缓存键和图片 URL 同时带 LUT 身份与空间版本。新完整拟合固定原始LUT、空间和署名，现行LUT改选或删除不会改写已归档结果。用户改选空间会停止还在运行的拟合。旧版 SHA 命名的 cube 文件首次打开时登记到库。

署名从整个 cube 的注释读取。内容和署名未改时，导出使用原始字节，TITLE 需要清理时只替换该行；署名改过时保留全部原注释，头部增加当前字段，末尾的 JSON 注释保留多行字段。旧库首次读取时补齐此前未采集的署名，保留用户已改过的字段。

照片编辑只存 LUT 的 SHA，颜色空间从库读取。`lut.photo` 接在 `finish.serve.color_image`，预览和全尺寸导出共用。显示类 LUT 使用现有底图，Log 类使用 DNG 的场景 XYZ，支持 A12 50mm、28mm、MOUNT；仍需可用的白平衡和色彩矩阵。各单元使用自身 DNG 矩阵，曝光采用既有固定中灰锚（50mm 测光标定），不按 LUT 自动曝光；MOUNT 与 28mm 的绝对曝光沿用 50mm 锚，输出均标为电脑预测。全尺寸仍按 RAW 条带计算。照片调整在 LUT 之后执行。没有新增写卡路径；全部调节和机内 LUT 两档预测延期。

边框和时间戳在浏览器里画，大图不为它们请求服务器，显卡预览也不因它们退场。版面（边框的外形、条的高度、标志和文字的位置与字号、日期戳的位置、字号和发光半径）是纯函数：`finish/layout.py` 是导出用的那一份，`frame.py`、`stamp.py` 只按它画；`web/assets/finish_layout.js` 是同一套算式的 JS 版，`tests/test_finish_layout_parity.py` 用同样的输入逐项对照（矩形、线、标志、字号、每个字的列逐个数字相同，字符串逐字相同）。量字不用 Pillow 的排版引擎，也不用画布：Pillow 在装了 libraqm 的电脑上走 RAQM（小数步进、字距），没有的走 BASIC（按像素取整的步进，DSEG 这类没有字体指令的字还要被自动对齐器再改一遍），同一个字号量出来的宽度不一样，版面会随电脑变。版面用的是字体文件本身的整数（`finish/sfnt.py` 读出每个字符的步进宽度、字形外框、上沿高度，单位是字体单位）和整数算式：一行字的宽度 = 步进之和 × 字号 / upm，每个字画在 `floor(起点 + 前面各字的步进之和 × 字号 / upm + 0.5)` 那一列，没有字距。导出一个字一个字地画在这些列上（Pillow 一次只排一个字，所有字体对象还是明确指定 BASIC，中文回退字体也一样）；预览拿到的是同一份表（`/api/finish/assets/<字体>.json`，只读，和字体文件、标志一样只有固定几个名字），一个字一个字地画在同样的列上。`tests/test_finish_fonts.py` 核对表和 Pillow 逐字相符（五个字体的每个字形）、两种引擎下导出的字节相同、版面不碰 Pillow 的量字；`tests/test_viewer_browser.py::test_browser_layout_matches_the_export_layout` 在真 Chrome 里用服务器给的表算一遍，和 Python 的结果逐项相同。中文回退字体是系统字体，读不到表，按 1000 像素的字号量一次（Pillow 一次、画布一次），只能和系统字体一样准。文字放不下时：先缩字号，哈苏的参数行再放不下就从最后一项开始去掉，徕卡标志旁边的字放不下就不画，字都不会画到画布外面去。边框上的字符串来自 `/api/photos/{id}/meta` 的 `frame`，和导出是同一份。

预览按导出时的像素算版面：照片的导出尺寸由显卡路径的颜色层换算（`view.gpuExport`），或由服务器出图的 `X-GXR-Scale`（导出的长边是响应里这张图的几倍）换算，边框的最小像素（徕卡水印条至少 64 像素等）因此和导出一致。服务器出图时草稿里的边框、时间戳一律是「没有」，只出照片；`web/assets/stage_finish.js` 把照片放进边框、在叠加的 canvas 上画字、线、标志和日期戳。边框标签的样式卡片同样在浏览器里画（`finish_cards.js`）：底图是舞台上正在显示的画面（显卡读回，或服务器出的图），都没有时才请求一张长边 480 的小图。`finish.compose.finish_unframed` 是 `finish_array` 的前半段；大图和导出走 `finish_array`，除了画布，各样式的导出字节和重构之前相同（`tests/test_finish_compose.py` 核对拆分，重构前后用 10080 种边框和日期戳输入逐字节对过，只有画布不同）。所有边框使用独立的 `output_ratio`，默认 3:4；照片与字幕块按固定方向居中补到所选比例。画布样式与「白边 · 中」重复，已移除。详见 `docs/output-ratio.md`。

HDR 在 `hdr`：`gain` 从同一张 DNG 算增益图（对不齐就不做），`container` 按 ISO 21496-1 + Ultra HDR 封装，主图字节不动。导入结束后另起一个 `hdr` 任务生成图库里的 HDR 版本；导出勾选 HDR 时由 `finish.hdr_export` 让 RAW 亮度跟着成片的几何、日期戳和边框走，在编码之前的成片像素上重新算。

成片导出只编码一次（`finish.serve.export_finish`）：`render_stage_rgb` 给出转正的 uint8 数组（没有编辑的相机 JPG 是 `load_jpeg` 解码出来的那份），有长边就在数组上 `_fit`（Lanczos），然后 `export.write_rgb_with_exif` 用 `_finish` 的参数写一次 JPEG 或 PNG（质量 ≥ 90 用 4:4:4，否则 4:2:0；优化霍夫曼表；sRGB ICC；源照片能搬走的 EXIF，方向写 1，尺寸写输出尺寸）。HDR 的增益在同一份数组上拟合，不再解码刚写好的 JPEG。以前要先 `encode_jpeg`（4:2:0）、有长边再解码编码一次、最后又解码编码一次，PNG 也先过一遍 JPEG。预览和接口的 `render_stage` 还是对同一份数组 `encode_jpeg` 一次，字节没有变（`tests/test_export_once.py` 拿旧代码的冻结副本 `tests/support/export_once_legacy.py` 逐字节对照）；没有编辑的相机 JPG 原尺寸导出也和以前逐字节相同。

接口出的成片有一层缓存（`finish.serve.render_stage(cache=True)`）：半格一对每档尺寸都存，单张照片只存全尺寸（预览尺寸的底图已经在 `render_preview` 那层缓存里）。键是 `_stage_key`，里面有照片记录和每个文件（SHA-256、修改时间、大小）、边车（含编辑记录 `rev`）和合并后的编辑、用上的默认边框和日期戳、LUT 的出图标识、自定义标志、相机数据和校准版本、渲染引擎和应用版本，以及 stage、尺寸、品质和底图。本机配方的内容在配方库里，键看不到，所以不缓存；导出、缩略图和 HDR 也不走这层。成片和预览放在同一个 96 MB 的结果缓存里，但成片最多占 32 MB：一张全尺寸成片有几 MB，超了只挤掉最旧的成片，不会挤掉编辑器要的预览。换相机数据或校准时整个缓存清空。同一个键还在算的时候又来了请求（例如算到一半刷新了页面），它不另算，等那一次算完拿同样的字节，标 `X-GXR-Cache: joined`；等的请求都走了、再过 1 秒宽限（`render.cancel.JOIN_GRACE`，刷新后的新请求要 0.25 秒左右才到）还没人接上，才在安全点停下，宽限期里算完的图照常进缓存；出错时每个等的请求拿到同样的错误（`render.cancel.Flights`）。其余时候 `X-GXR-Cache` 只有 `hit` 和 `miss`，字节和重新算的一样。

接口出成片时还会登记「发请求的连接断了没有」（`render.cancel.cancel_when`）。页面刷新、换照片或中止 fetch 时，浏览器会断开连接。渲染在安全点上检查，最多每 0.2 秒问一次：每个条带、每次配方显示、每段 LUT、成片几何的前后，还有存缓存之前。断了就抛 `RenderCancelled` 停下，不编码，也不进缓存；接口记一条 `render_cancelled`，回 409。导出和缩略图没有登记，安全点什么都不做。

生成前，`hdr.capture` 核对原始文件中双方都有的拍摄时间、秒的小数部分、曝光时间、光圈、ISO、相机型号、镜头和图像唯一 ID。已知字段冲突就记为 `capture_mismatch`，原因 JSON 和导出提示均为“RAW 与 JPG 不是同一次拍摄”。缺失、空白或未知数值不表示相同，仍须通过图像检查；不以文件名、文件修改时间或当前日期补全。相机时钟一致地设在 2000 年也可以正常配对。

图像检查包含全局平移、4×4 局部结构相关和多种窗口大小的亮度残差。局部必须有当前位置的相关证据；小范围搜索没有更优结果不能证明已对齐。残差检查先平均取样，再拟合窗口内的亮度关系；超过误差门槛的连续区域会导致不支持。v1 缓存不再显示为已通过，下一次导入后按 v2 重查。

关闭应用时，先在 `hdr_lock` 内停止接受新 HDR 任务并发出取消信号，再等现有 HDR 线程退出，最后关闭图库。整轮枚举出错会把 HDR 进度设为 `failed`，由任务表调用 `on_job_failed`；逐张失败仍独立计数。

后台导入和拟合走 `jobs`。任务抛错时 `register_alert_service` 调用 `on_job_failed`，由 `StudioNotifier` 记一条打过码的告警。

## 显卡预览（功能开关 `gpu_preview`）

大图可以在浏览器的 WebGPU 里实时计算，不再每动一下就请求服务器出图。

### 引擎和数据

- 引擎在 `frontend/`（TypeScript + WGSL），构建产物 `web/assets/gpu/engine.js` 提交进仓库。
- `web/assets/gpu_stage.js` 决定这一张、这组参数走显卡还是服务器，分支与 `finish.serve.color_image` 一一对应。
- 显卡要的数据由 `gpu/` 准备，经 `api/gpu_routes.py` 的只读接口下发，不写文件：
  - DNG 原字节和 RAW 布局；
  - 相机 JPG 原文件，浏览器按 EXIF 方向解码，实测与 PIL 逐字节相同；
  - 预览网格的配方烘焙表，与 `render_preview` 共用缓存；
  - LUT 表：显示类输入（sRGB / Rec.709 / Gamma 2.4）是 8 位精确表——全部 256³ 个输入逐个交给生产函数
    `lut.photo._apply` 算出来（RGBA，64 MB，两个线程约 4 秒，按 LUT 版本缓存两张），着色器只查表，与 Python 逐像素相同，
    一维表和任何输出空间都包括在内；Log 类输入下发 3D 表和空间参数，由着色器计算；
  - 成片裁切框，与 `finish_array` 裁出的位置相同。请求严格校验（有限数、类型、范围、尺寸不超过这张照片），不合格回 422。
- 开关关着时 `/gpu` 只回 `{"enabled": false}`，不解析 DNG、不预热；`/api/settings` 带着开关状态，前端据此不发任何显卡请求。
- LUT 库的旧格式升级在启动时做（`app._migrate_luts`）；只读接口按 `persist=False` 读库，不写盘。

### 配方卡片（`web/assets/look_cards.js`、`look_model.js`）

大图的「配方」标签里，每个配方（现行完整配方、历史文件条目、相机里的、电脑上的）是一张卡片：当前这张照片套上这个配方的样子，加名字和一行说明。

- 画法：显卡预览在用时，`Engine.thumb` 用每个配方的烘焙表在 RAW 上画小图——同样的三遍（颜色 → 几何 → 缩小），画在引擎自己的纹理里，不碰舞台的纹理，也不看舞台现在显示什么；
  调整、曲线、几何和裁切取舞台同一份草稿（`preview.js` 的 `gpuContext`），所以点了卡片以后舞台画出来的就是它（真浏览器测试在真照片上比对，容差见 `tests/test_look_cards_browser.py`）。
  显卡做不了的（没有 WebGPU、只有 JPG 的近似、RAW 写法特殊）才请服务器出长边约 300 像素的小图，一张一张来。
- 不挡舞台：卡片先是骨架，舞台稳了（手没有在拖、参数 120 毫秒没变、没在出图）才开始画，看得见的先画；任何指针、键盘、滚轮或输入事件都取消当前尝试，服务器请求带取消信号，取表后和 GPU 读回后都再检查，过期结果不画也不存；
  换照片或重搭面板时旧的一批停下。图按「照片 + 相机数据版本 + GPU 或服务器路径 + 显示宽高比 + 配方 + LUT + 调整 + 曲线 + 几何 + 裁切 + 小图大小」缓存最近 90 张；显卡偏好变更时清缓存并作废在途结果。
- 点一张卡片就是点原来的配方按钮：`recipes.js` 的 `switchRecipe` / `applyComputer` 和卡片出图共用 `recipeTarget` / `computerTarget`，写进去的编辑一模一样。
- 说明只写画面上量得出来的（表在 `look_model.js`，来源写在表上面）；表里没有的配方不写。为别的镜头单元做的配方不藏起来，灰着列在「这张照片用不了的配方」里，写清原因，并链到 `#/recipes?unit=<这张照片的单元>`。
- 「未校准」不在照片上：它是当前配方名字下面的一行小字（只在选了配方、没套 LUT、这张照片没有校准时），提示气泡写具体原因（`calibration_note.js`）。

### 照片文件的打开（`library.media`）

`/raw`、`/camera-jpg` 和 RAW 布局解析共用 `open_media`：路径必须是图库根下面的相对路径；图库根按 realpath 确定，并核对不在卡上或受保护目录里。
POSIX 从图库根逐级 `O_DIRECTORY|O_NOFOLLOW` 打开，最后一级 `O_NOFOLLOW`，任何一级是链接都失败，核对和打开是同一次操作；
Windows 逐级 lstat 拒绝链接和重解析点，打开后核对 (st_dev, st_ino) 和 fd 的真实位置（`GetFinalPathNameByHandleW`）。
之后只用这个 fd：`FdResponse` 按块发送，支持单段 Range（206 / 416），RAW 布局从同一个 fd 读字节，不按路径重开。

### 版本和失效（`web/assets/gpu_stage.js`）

- 烘焙表的地址和键带相机数据版本（`dv=`）；LUT 表的键带 LUT 的 render token（空间版本）。
- `camdata-changed`、`luts-changed`（LUT 库改了空间、删了 LUT）让前端换代：旧代的请求不管成功还是失败，回来以后都丢掉，
  不装进引擎，也不把新代标成失败；新代重新取表。
- LUT 表还在算（第一次几秒）或取表失败（422 等）时这一帧回到服务器出图，沿用服务器原来的错误提示。
- 引擎里同一个键再上传烘焙表或 LUT 表，先销毁旧的显卡资源；烘焙表最多留 64 张（舞台正在用的那张不会被挤掉），LUT 表最多 3 张（精确表每张 64 MB）。

### 着色器

着色器按 Python 逐项对应：

| 着色器 | 对应的 Python | 做什么 |
| --- | --- | --- |
| `bin.wgsl` | `half_res_codes` + `orient_array` | RAW 合并、转正 |
| `common.wgsl` | `chain._chroma_chunk`、`tones`、`lut.spaces.Target.render`、`finish.pixels` | 颜色链 |
| `geo.wgsl` | `finish.geometry` 的 `_straighten_coords`、`_sample`、`_rot_flip` | 拉直、旋转、翻转、裁切 |

每个 Python 落成 uint8 的地方，着色器都照样取整。

`tests/test_gpu_parity.py` 用合成数据在无头 Chrome 的 SwiftShader 上逐像素对拍（含复审给的两个全合成 LUT 反例）。门槛在 `tests/gpu_gate.py`：
每个用例 ≤1 码值的像素 ≥ 99.99%、平均 ΔE2000 ≤ 0.01（未舍入计数）；在 CPU 有效区蒙版上取边界内外各一像素的边缘带（随拉直、旋转、翻转、裁切变换），
带外最大差 ≤ 4，>2 码值的像素只能出现在冻结的位置上、并由前向量化复算（第一段 uint8 偏 1 码值后走生产 `finish_array`）逐字节重现；
带内 >2 码值的像素 ≤ ceil(N×10⁻⁶)。显示类 LUT 的用例不允许冻结豁免。

### 透视和畸变（垂直、水平、畸变滑块）

拖这三个滑块不请求服务器：`geo.wgsl` 按 `finish/geometry.py` 的 `_expanded_coords` 逐像素反向映射（先逆透视，再用 8 步牛顿法逆径向畸变，双线性取样，画布外填 `#1b1c1f`），再接上旋转 90°、翻转和裁切。

- **画布大小在 JS 里按 float64 算**（`frontend/src/warp.ts`，`_lens` + `_expanded_bounds` 的逐式移植：边缘 240 个点正向映射、留 1.5 像素、下取整 / 上取整），所以和 Python 的画布宽高完全一样；着色器只拿到画布原点和镜头系数。
- **裁剪页的有效区**（暗区和裁剪框的范围）也在浏览器里算：`warp.ts` 的 `validRect` 是 `warp_valid` + `normalized_valid_rect` 的移植，只在 Python 缩到长边 240 之后的那几万个取样点上反向映射（不算整张画布），所以拖动时每一步都有当前几何的有效区，不等服务器。
- **成片的裁切框**仍由 `/api/photos/{id}/gpu/box` 给（`final_box`，含 `fit_preset_in_valid`）：松手之后切到成片页才用到，一个几何一次请求，不在拖动的路上。保存还是老样子：服务器存几何和收好的框，框以服务器的为准。
- 导出尺寸：边框和日期戳的版面要和导出的照片同样大。透视 / 畸变时，浏览器在成片页对**全尺寸**画布再问一次 `/gpu/box`（`final_box`，一个几何一次，不挡画面），用它的宽高（`gpu_warp.js` 的 `exportSize`），一个像素不差；框到之前先用「成片 ÷ 颜色层画布 × 全尺寸画布」估计。旧的估计在旋转的透视上会差二三十像素，极端值上差近一百像素，所以不能当最终值。`tests/test_gpu_export_size.py` 在 2848×4288 上把 `final_box` 的宽高和 `finish_array` 导出的照片宽高逐个对（不旋转、旋转 90°、拉直 + 180° + 翻转的极端值，各配无裁切和 3:2）。

对拍 `tests/test_gpu_warp_parity.py`：横图、竖图各 20 种几何（单独的垂直 / 水平 / 畸变、三个一起、±100 的极端值、叠加拉直、旋转 90°、翻转、裁切），与 `geometry.warp` 逐像素比。画布宽高必须相同；其余像素 ≤1 码值的占 99.9% 以上，>2 码值的只出现在有效区边缘各一像素里。

唯一的豁免：强桶形畸变（滑块 ≳ 70）下，Python 的 8 步牛顿迭代在靠近镜头映射折返点的一部分像素上没有收敛（残差 > 1e-6，最大可到 0.9），那里 Python 自己取的也不是反函数的解，float64 与 f32 各走各的。测试把这些像素单独数出来，只豁免逐像素比较，占照片内容的比例有上限（3%，滑块 100 时实测 2.6%）。

### 回到服务器出图的情况

以下情况仍由服务器出图，前端不画近似结果：

- 原图（按住空格）；
- 只有 JPG 却选了配方（近似）；
- Log 类输入的 LUT 带一维表，或输出空间着色器不会编码（如 V-Log）；Log 类 LUT 没有 DNG（`lut_needs_raw`）或没有场景色彩；
- LUT 表还没到（第一次计算期间）或取表失败；
- RAW 写法特殊：压缩、线性化表、逐行黑电平等；
- 浏览器没有 WebGPU，或显卡设备丢失。

### 直方图和溢出提示

大图右侧面板顶部的直方图在引擎里多一个小的 compute 通道（`hist.wgsl`，异步读回、忙时跳过）和 `present.wgsl` 里的溢出提示选项；
显卡做不了、走服务器出图时，在浏览器里解码服务器的图再数。规则、门槛、裁剪页的做法和限制见 `docs/histogram.md`。

### 预热

第一次请求某张照片的显卡信息时，后台把它所在单元、所在 ISO 模型的 8 个内置配方先烘焙好（`RenderService.warm_preview_bakes`）。浏览器同时预取左右相邻照片的源图和配方表；
预取按照片和它的编辑版本（`sidecar_rev`）去重，拖滑块不会重复预取。

## 平台层（`osplat`）

POSIX（macOS、Linux）和 Windows 的差别都收在 `osplat`：文件锁（`flock` / `msvcrt.locking`，进程退出系统自动放锁）、fd → 真实路径
（`F_GETPATH` / `/proc/self/fd` / `GetFinalPathNameByHandleW`）、完整落盘（`F_FULLFSYNC` / `fsync`）、拟合子进程看父进程还在不在
（POSIX 看 `getppid` 有没有变；Windows 不过继，改为拿住父进程句柄看它结束没有）。

**按目录句柄的文件操作**：`PrivateDir`、读卡的 `CardReader` 和照片文件的 `library.media` 只通过 `osplat` 的原语碰文件系统
（`open_dir`、`open_dir_at`、`open_file_at`、`lstat_at`、`listdir_fd`、`mkdir_at`、`unlink_at`、`rmdir_at`、`rename_at`），
两个平台走同一套上层代码，句柄一律是整数 fd（Windows 上目录句柄也包成 CRT fd）：

- POSIX：`dir_fd` + `O_DIRECTORY|O_NOFOLLOW`，文件 `O_NOFOLLOW`；
- Windows：`NtCreateFile` 以父目录句柄为根相对打开，带 `FILE_OPEN_REPARSE_POINT`，打开后看属性，重解析点一律当链接拒绝
  （云盘占位文件也会被拒绝，宁可退回服务器出图）；删除（`FileDispositionInformation(Ex)`）和改名（`FileRenameInformation(Ex)`，
  目标以父目录句柄为根）都按已经打开的句柄做；列目录按句柄（`GetFileInformationByHandleEx`）。这些调用不经过 `os.*`，
  原语里自己发出同名的审计事件，`audit` 的保护规则照常生效。

没有"按路径核对、再按路径操作"的实现，也就没有那段空隙。`make type` 同时按 win32 平台做类型检查；
`tests/test_platform_io.py` 的竞态测试在 Windows 上跑时用的是 Windows 原语（Windows 适配暂停期间不走 CI）。

## 半格一对

g250 半格模式下，同一对照片的第 1 张保存完整 3:2 RAW+JPG（MPF 640×424 预览两侧 0–163 与 476–639 列全黑，记作 `first_like`），第 2 张的相机 JPG 是 4288×2848 双联（中缝 2088–2199 列全黑，接缝宽 112），而第 2 张的 DNG 仍是第 2 张自己的完整 3:2 传感器数据。

- **配对与存储**：`halfframe_pairs.py` / `halfframe_library.py` 只按 `g250` 几何配对（连续编号、同方向 EXIF 1/3/6/8、1/8 尺度灰度指纹 MAD ≤ 3.0 且相关 ≥ 0.99，并按方向规则确定第 1 张所在侧 `left`/`right`；旧 48 像素接缝仍保持 P0 只用 JPG 的行为）。配对结果与 `first_like` 缓存在 `.studio/halfframe-pairs-v1.json`，仅保存数字指纹与标志，绝不写文件名、时间或 EXIF；第 2 张在 `shot["files"]` 中仍保留不含 `"dng"` 的 P0 守则，由 `pair` 字段和只读 `pair_sources` 提供两张源 DNG。
- **RAW 合成与 1 列偏移说明**：`halfframe_compose.py` 从两张 DNG 各自在传感器坐标系裁出列 `1099..1099+2087`（宽 2088），把第 1 张放回 `first_half` 侧、中缝填 RGB 0 后再按共享方向转正，再走既有的成片管线；代理预览从两份单 DNG 代理缓存按比例取整拼接。理光相机机内 JPEG 引擎按 `(7, 7)` 裁切而 DNG 的 `DefaultCropOrigin` 写 `[8, 7]`，因此相机 JPEG 相对按 DNG 标准裁切的渲染整幅固定右偏 1 列，半格合成据此从 DNG 列 1099 起切以与相机双联严丝合缝对齐（Studio 的通用 RAW 裁切本身保持不变）。
- **导出与 HDR**：导出支持 `halfframe: "diptych" | "singles" | "both"`（默认沿用 `prefs.json` 中的 `export_halfframe`，缺省为 `diptych`），按日期批量导出自动去重第 1 张并返回 `pairs` 计数；若批量导出发生在后台配对完成之前（尚未识别成对），这两张照片会按两张普通照片各自导出。两半均具 DNG 的半格一对支持衍生 HDR（使用独立 `-pair-v1` 缓存键以忽略旧版单图 `-v2.json`）与导出 HDR（`diptych` / `singles` / `both`）：`pair_raw_luma` 复用半格几何合成半分辨率 RAW 亮度并将中缝标为 `NaN`（增益恒为 0 档；半分辨率沿用 P1a `proxy_geometry(2144)` 对奇数列起点的向下取整，`strip_x0 = 549` 即全分辨率列 1098，偏差仅 0.25 个增益网格像素），两半独立核对对齐相关与位移，成片变换后再按同几何切出两张单格数据层；任一半缺 RAW（如第 1 张纯 JPG）按 `no_raw` 跳过/拒绝，对齐失败或读取损坏回退为 SDR 并附原因。
- **桌面 GPU 预览**：半格一对由 `/gpu` 返回按 `proxy_geometry` 切窗后的两张传感器条带布局（`raw?half=0|1`、`bake?half=0|1`），`Engine.addPairRaw` 逐张合并为两张半格条带纹理后由 `pair_color.wgsl` 实时合成到颜色层再接 `geo.wgsl`，与 Python 渲染链逐像素对齐。
