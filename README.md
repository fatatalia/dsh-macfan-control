# dsh-macfan-control

一个 dsh 插件，直接把 Mac 的风扇转速接过来自己管：按温度曲线调速、带迟滞防抖、
故障自动交还系统，并配一个独立看门狗保证 dsh 崩了或被杀时也不会把风扇锁死在手动模式。

不依赖任何第三方软件——直接通过 IOKit 对 AppleSMC 读写 `F0Md` / `F0Tg` 两个键。
配置界面挂在 dsh 设置页里的「Mac 风扇控制」分区。

> 目前只在 **Mac mini M4（Mac16,10，单风扇 1000–4900 RPM）** 上实测过。
> 其他机型要动之前先读「温度通道」和「SMC 读写要点」两节，别照抄。

## 目录

```
smcfan.c         C 工具源码（IOKit 直连 AppleSMC，无第三方依赖）
build.sh         重建脚本
smcfan           编译产物（clang -O2）
index.js         插件 host 端（HTTP 路由 + 控制循环 + 看门狗生命周期）
lib/control.js   曲线插值 / 夹紧 / 迟滞 / 故障交还
lib/watchdog.js  独立子进程看门狗
client.js        前端页面（设置页「Mac 风扇控制」分区 + 曲线编辑器）
config.json      运行配置（首次启动自动生成）
cordis.patch.yml 插件声明
```

## 构建

```bash
./build.sh
```

只依赖 Xcode CLT 的 clang 和系统 IOKit 框架。写 SMC 需要 root；dsh 主实例本身以 root 运行。

## smcfan 子命令

| 命令 | 输出 / 行为 |
|---|---|
| `smcfan read-temp` | 一个温度浮点数，如 `44.8` |
| `smcfan read-fan` | `RPM MODE`，如 `1000 0` |
| `smcfan set <rpm>` | 写 F0Md=1 + F0Tg，夹紧到 1000–4900，延时 1 秒回读校验；失败非零退出 |
| `smcfan auto` | 写 F0Md=0 交还系统，延时 1 秒回读校验 |
| `smcfan info` | `{"tempC":44.4,"fanRpm":1000,"mode":0,"minRpm":1000,"maxRpm":4900}` |
| `smcfan temps` | 调试：一行输出候选温度通道 `Tp01=45.2 ...` |
| `smcfan dump [substr]` | 调试：枚举 SMC key |

退出码：0 成功；2/3 写失败；4/5 回读校验失败；70 打不开 AppleSMC。

## 温度通道（实测结论）

本机 Mac16,10 空闲态、6 组与 `macmon cpu_temp_avg`（42.2℃）对照：

- `Tp01` 45.1–46.0、`Tp05` 45.7–46.5、`Tp09` 45.1–45.2、`Tp0D` 45.3–45.4 —— 四条极稳（波动 ≤1.4℃）
- `Te05` 43.3–43.5 —— E 核，同样稳
- `Tp02`/`Tp06`/`TCMz` **会在 45–74℃ 之间跳**（TCMz 常态 74.2），取最大会把风扇骗到满转
- `Tg0D`/`Tg0L`/`Tg0P` 偶发 0.8 与 41.x 跳变，GPU 空闲时不稳

因此 `read-temp` 只用上述 5 条稳定通道：取中位数、剔除偏离中位数 >5℃ 的毛刺、再求平均。
与 macmon 的 `cpu_temp_avg` 恒差约 +3℃（die 通道 vs 加权平均），趋势一致。

## SMC 读写要点（踩过的坑）

- **`flt ` 类型的字节序是小端原始内存**：直接 `memcpy(&f, bytes, 4)`。
  按大端拼 `uint32` 再转 float 会得到 `5.9e-39` 一类的垃圾值——我第一次实现就是这么错的，
  表现为「读成功但全是 0」。
- **`F0Ac` 是 `flt ` 不是 fpe2**（Intel 时代的 `fpe2` 公式在 M4 上不适用）。
- **写入是异步的**：`set` 写完立刻回读还是旧值，必须 `sleep(1)` 再校验。
- **`F0Md` 是 `ui8 `**，值写 `bytes[0]`；`1`=强制手动，`0`=交还系统。
- **没有 `Ftst` 锁**（那是 M4 Max MacBook 才有的），桌面 M4 直写 `F0Md=1` 即生效。
- `SMC_CMD_READ_INDEX` 返回的 key 在 `out.key` 字段，**不是 `out.data32`**；写错会枚举出 0 个 key。
- `sizeof(SMCKeyData) == 80`，字段顺序不能动（内核 ABI）。

## 运行行为

- 每 `pollSec`（默认 3 秒）读一次温度，按配置曲线线性插值算目标转速，与 `minRpm` 取 max，夹到 1000–4900。
- 曲线外推：低于最低点取最低点转速，高于最高点取最高点转速（**再高也不交还系统**）。
- 迟滞：目标转速与上次写入值差 < 80 RPM 就不写。
- 故障交还：连续 3 次读温失败，或连续 3 次写 SMC 失败 → `smcfan auto`，状态标 `degraded` 并记录原因。
- 看门狗：独立 `node lib/watchdog.js`，主进程每 3 秒 touch 时间戳文件；超过 20 秒没更新就执行 `smcfan auto` 并自行退出。
- 启动自检：若 SMC 停在手动模式但配置 `enabled=false`（上次没交还干净），立刻 `smcfan auto`。

## 主会话接入

1. profile 里加 `link: ~/project/dsh-macfan-control`
2. cordis 配置插入插件行（`cordis.patch.yml` 已备好）
3. 重启 dsh 主实例

配置项：`configPath`（默认 `~/project/dsh-macfan-control/config.json`）、`smcfanPath`、`pollSec`。

## 安装

```bash
git clone <this-repo> ~/project/dsh-macfan-control
cd ~/project/dsh-macfan-control
./build.sh                        # 编译 smcfan
```

然后在 dsh 的 profile 里挂上：

```bash
# ~/.dsh/profiles/<profile>/package.json
#   dependencies 加：  "dsh-macfan-control": "link:<绝对路径>"
#   dsh.profile.bundles 数组加： "dsh-macfan-control"
cd ~/.dsh/profiles/<profile> && pnpm install
```

再按 `cordis.patch.yml` 里的样子往 profile 的 `cordis.patch.yml` 补一条 insert，
最后重启 dsh 主实例。重启后设置页会多出「Mac 风扇控制」，默认 **未启用**——
不开它，风扇控制权一直在系统手里。

## 安全

- 插件默认 `enabled: false`，必须手动打开才接管。
- 交还路径有三条：正常停用、插件 dispose、看门狗超时兜底。三条任一触发都写 `F0Md=0`。
- 写 SMC 失败或连续读不到温度时自动交还，不会硬撑。
- 温度超过曲线最高点也**不交还**——一路顶到最高转速（这是刻意设计：系统的自动策略在这种情况下往往更保守）。

## 许可

MIT
