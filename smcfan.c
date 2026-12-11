/*
 * smcfan.c — 直连 AppleSMC 的风扇/温度小工具
 *
 * 目标机：Mac mini M4 (Mac16,10)，单风扇，1000–4900 RPM。
 * 只用 IOKit，无第三方依赖。写操作需要 root。
 *
 * 子命令：
 *   smcfan read-temp            输出温度（浮点，聚合后的 CPU 温度）
 *   smcfan read-fan             输出 "RPM MODE"（当前转速 + F0Md 模式）
 *   smcfan set <rpm>            切手动 + 写目标转速（1 秒后回读校验）
 *   smcfan auto                 交还系统（F0Md=0，1 秒后回读校验）
 *   smcfan info                 输出 JSON {tempC,fanRpm,mode,minRpm,maxRpm}
 *   smcfan dump [substr]        枚举所有 key（调试用，实测温度 key）
 *
 * 编译：clang -O2 -Wall -o smcfan smcfan.c -framework IOKit -framework CoreFoundation
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <unistd.h>
#include <IOKit/IOKitLib.h>

#define KERNEL_INDEX_SMC 2

#define SMC_CMD_READ_BYTES 5
#define SMC_CMD_WRITE_BYTES 6
#define SMC_CMD_READ_INDEX 8
#define SMC_CMD_READ_KEYINFO 9
#define SMC_CMD_READ_PLIMIT 11
#define SMC_CMD_READ_VERS 12

typedef struct { uint8_t major, minor, build, reserved; uint16_t release; } SMCVers;
typedef struct { uint16_t version, length; uint32_t cpuPLimit, gpuPLimit, memPLimit; } SMCPLimit;
typedef struct { uint32_t dataSize; uint32_t dataType; uint8_t dataAttributes; } SMCKeyInfo;

/* 内核 ABI，sizeof == 80，别动字段顺序 */
typedef struct {
  uint32_t key;
  SMCVers vers;
  SMCPLimit pLimitData;
  SMCKeyInfo keyInfo;
  uint8_t result;
  uint8_t status;
  uint8_t data8;
  uint32_t data32;
  uint8_t bytes[32];
} SMCKeyData;

static io_connect_t g_conn = 0;

static uint32_t str2key(const char *s) {
  return ((uint32_t)(uint8_t)s[0] << 24) | ((uint32_t)(uint8_t)s[1] << 16) |
         ((uint32_t)(uint8_t)s[2] << 8) | (uint32_t)(uint8_t)s[3];
}

static void key2str(uint32_t k, char out[5]) {
  out[0] = (char)((k >> 24) & 0xff);
  out[1] = (char)((k >> 16) & 0xff);
  out[2] = (char)((k >> 8) & 0xff);
  out[3] = (char)(k & 0xff);
  out[4] = 0;
}

static int smc_open(void) {
  io_service_t svc = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSMC"));
  if (!svc) { fprintf(stderr, "smcfan: AppleSMC service not found\n"); return 0; }
  io_connect_t c = 0;
  kern_return_t r = IOServiceOpen(svc, mach_task_self(), 0, &c);
  IOObjectRelease(svc);
  if (r != KERN_SUCCESS) {
    fprintf(stderr, "smcfan: IOServiceOpen failed 0x%x\n", r);
    return 0;
  }
  g_conn = c;
  return 1;
}

static kern_return_t smc_call(SMCKeyData *in, SMCKeyData *out) {
  size_t outSize = sizeof(SMCKeyData);
  return IOConnectCallStructMethod(g_conn, KERNEL_INDEX_SMC, in, sizeof(SMCKeyData), out, &outSize);
}

static int read_key_info(const char *key, SMCKeyInfo *ki) {
  SMCKeyData in, out;
  memset(&in, 0, sizeof in); memset(&out, 0, sizeof out);
  in.key = str2key(key);
  in.data8 = SMC_CMD_READ_KEYINFO;
  if (smc_call(&in, &out) != KERN_SUCCESS || out.result != 0) return 0;
  *ki = out.keyInfo;
  return 1;
}

static int read_bytes(const char *key, uint8_t *buf, uint32_t *size, uint32_t *type) {
  SMCKeyInfo ki;
  if (!read_key_info(key, &ki)) return 0;
  if (ki.dataSize == 0 || ki.dataSize > 32) return 0;
  SMCKeyData in, out;
  memset(&in, 0, sizeof in); memset(&out, 0, sizeof out);
  in.key = str2key(key);
  in.keyInfo.dataSize = ki.dataSize;
  in.data8 = SMC_CMD_READ_BYTES;
  if (smc_call(&in, &out) != KERN_SUCCESS || out.result != 0) return 0;
  memcpy(buf, out.bytes, ki.dataSize);
  if (size) *size = ki.dataSize;
  if (type) *type = ki.dataType;
  return 1;
}

static int write_bytes8(const char *key, uint8_t v) {
  SMCKeyInfo ki;
  if (!read_key_info(key, &ki)) return 0;
  SMCKeyData in, out;
  memset(&in, 0, sizeof in); memset(&out, 0, sizeof out);
  in.key = str2key(key);
  in.keyInfo.dataSize = ki.dataSize;
  in.data8 = SMC_CMD_WRITE_BYTES;
  memset(in.bytes, 0, sizeof in.bytes);
  in.bytes[0] = v;
  if (smc_call(&in, &out) != KERN_SUCCESS || out.result != 0) return 0;
  return 1;
}

static int write_bytes_raw(const char *key, const uint8_t *data, uint32_t len) {
  SMCKeyInfo ki;
  if (!read_key_info(key, &ki)) return 0;
  if (len > ki.dataSize) len = ki.dataSize;
  SMCKeyData in, out;
  memset(&in, 0, sizeof in); memset(&out, 0, sizeof out);
  in.key = str2key(key);
  in.keyInfo.dataSize = ki.dataSize;
  in.data8 = SMC_CMD_WRITE_BYTES;
  memset(in.bytes, 0, sizeof in.bytes);
  memcpy(in.bytes, data, len);
  if (smc_call(&in, &out) != KERN_SUCCESS || out.result != 0) return 0;
  return 1;
}

/* ── 解码 ─────────────────────────────────────────────────────────── */
static int decode_float(const uint8_t *b, uint32_t size, uint32_t type, double *out) {
  if (type == str2key("flt ")) {
    if (size < 4) return 0;
    /* ⚠️ AppleSMC 的 flt 是小端原始内存字节，直接 memcpy；
       按大端拼 uint32 再转 float 会得到 5.9e-39 这种垃圾（实测踩过）。 */
    float f;
    memcpy(&f, b, 4);
    *out = (double)f;
    return 1;
  }
  if (type == str2key("sp78")) {
    if (size < 2) return 0;
    int16_t s = (int16_t)((b[0] << 8) | b[1]);
    *out = s / 256.0;
    return 1;
  }
  if (type == str2key("fpe2")) {
    if (size < 2) return 0;
    *out = ((b[0] << 8) | b[1]) / 4.0;
    return 1;
  }
  if (type == str2key("ui8 ")) {
    if (size < 1) return 0;
    *out = (double)b[0];
    return 1;
  }
  if (type == str2key("ui16")) {
    if (size < 2) return 0;
    *out = (double)((b[0] << 8) | b[1]);
    return 1;
  }
  return 0;
}

static int read_temp_key(const char *key, double *out) {
  uint8_t buf[32]; uint32_t size = 0, type = 0;
  if (!read_bytes(key, buf, &size, &type)) return 0;
  double v;
  if (!decode_float(buf, size, type, &v)) return 0;
  /* 合理区间过滤：SMC 里有些 flt 通道常年为 0 或异常值 */
  if (v < -20.0 || v > 130.0) return 0;
  *out = v;
  return 1;
}

static int read_rpm(const char *key, double *out) {
  uint8_t buf[32]; uint32_t size = 0, type = 0;
  if (!read_bytes(key, buf, &size, &type)) return 0;
  double v;
  if (!decode_float(buf, size, type, &v)) return 0;
  if (v < 0 || v > 20000) return 0;
  *out = v;
  return 1;
}

/*
 * 温度通道实测结论（2026-12-11 本机 Mac16,10，空闲态 6 组对比 macmon cpu_temp_avg=42.2）：
 *   Tp01 45.1–46.0   Tp05 45.7–46.5   Tp09 45.1–45.2   Tp0D 45.3–45.4   → 四条极稳，波动 ≤1.4℃，互差 ≤1.5
 *   Te05 43.3–43.5   → E 核，同样稳
 *   Tp02 / Tp06 / TCMz 会在 45–74℃ 之间跳（TCMz 常态 74.2），Tp2/Tp6 偶尔 62；取最大会把风扇骗到满转
 *   Tg0D/Tg0L/Tg0P 偶发 0.8 与 41.x 跳变，GPU 空闲时不稳，不能进聚合
 * 所以只用 5 条稳定通道，取「剔除离群后的平均」，不用最大值。
 */
static const char *TEMP_KEYS[] = { "Tp01", "Tp05", "Tp09", "Tp0D", "Te05", NULL };

static int read_temp_aggregate(double *out) {
  double vals[8];
  int n = 0;
  for (int i = 0; TEMP_KEYS[i] && n < 8; i++) {
    double v;
    if (read_temp_key(TEMP_KEYS[i], &v)) vals[n++] = v;
  }
  if (!n) return 0;
  /* 中位数 */
  double sorted[8];
  memcpy(sorted, vals, sizeof(double) * n);
  for (int i = 1; i < n; i++) {
    double k = sorted[i];
    int j = i - 1;
    while (j >= 0 && sorted[j] > k) { sorted[j + 1] = sorted[j]; j--; }
    sorted[j + 1] = k;
  }
  double med = sorted[n / 2];
  /* 偏离中位数超过 5℃ 的通道视为毛刺，剔除后再平均 */
  double sum = 0;
  int cnt = 0;
  for (int i = 0; i < n; i++) {
    if (vals[i] - med > 5.0 || med - vals[i] > 5.0) continue;
    sum += vals[i];
    cnt++;
  }
  if (!cnt) { *out = med; return 1; }
  *out = sum / cnt;
  return 1;
}

static int read_mode(double *out) {
  uint8_t buf[32]; uint32_t size = 0, type = 0;
  if (!read_bytes("F0Md", buf, &size, &type)) return 0;
  double v;
  if (!decode_float(buf, size, type, &v)) return 0;
  if (v < 0 || v > 3) return 0;
  *out = v;
  return 1;
}

/* ── 命令 ─────────────────────────────────────────────────────────── */
static int cmd_read_temp(void) {
  double t;
  if (!read_temp_aggregate(&t)) { fprintf(stderr, "smcfan: read temp failed\n"); return 1; }
  printf("%.1f\n", t);
  return 0;
}

static int cmd_read_fan(void) {
  double rpm = -1, mode = -1;
  if (!read_rpm("F0Ac", &rpm)) { fprintf(stderr, "smcfan: read F0Ac failed\n"); return 1; }
  if (!read_mode(&mode)) mode = 0;
  printf("%d %d\n", (int)(rpm + 0.5), (int)mode);
  return 0;
}

static void clamp_rpm(int *rpm) {
  double lo = 1000, hi = 4900;
  double v;
  if (read_rpm("F0Mn", &v) && v >= 500 && v <= 10000) lo = v;
  if (read_rpm("F0Mx", &v) && v >= 500 && v <= 10000) hi = v;
  if (lo < 1000) lo = 1000;
  if (hi > 4900) hi = 4900;
  if (hi < lo) hi = lo;
  if (*rpm < (int)lo) *rpm = (int)lo;
  if (*rpm > (int)hi) *rpm = (int)hi;
}

static int cmd_set(int rpm) {
  clamp_rpm(&rpm);
  /* F0Md 是 ui8：1=强制手动，0=系统 */
  if (!write_bytes8("F0Md", 1)) {
    fprintf(stderr, "smcfan: write F0Md=1 failed\n");
    return 2;
  }
  usleep(120 * 1000);
  float f = (float)rpm;
  uint8_t be[4];
  /* 同 decode_float：小端原始字节，别手拼大端 */
  memcpy(be, &f, 4);
  if (!write_bytes_raw("F0Tg", be, 4)) {
    fprintf(stderr, "smcfan: write F0Tg=%d failed\n", rpm);
    return 3;
  }
  /* 写入是异步的：立刻回读还是旧值，必须等 ~1 秒 */
  sleep(1);
  double back = 0, mode = 0;
  int okTg = read_rpm("F0Tg", &back);
  int okMd = read_mode(&mode);
  if (!okTg || (int)(back + 0.5) != rpm) {
    fprintf(stderr, "smcfan: verify failed (F0Tg readback %s)\n", okTg ? "" : "error");
    return 4;
  }
  if (!okMd || (int)mode != 1) {
    fprintf(stderr, "smcfan: verify failed (F0Md readback %s)\n", okMd ? "" : "error");
    return 5;
  }
  return 0;
}

static int cmd_auto(void) {
  if (!write_bytes8("F0Md", 0)) {
    fprintf(stderr, "smcfan: write F0Md=0 failed\n");
    return 2;
  }
  sleep(1);
  double mode = -1;
  if (!read_mode(&mode)) {
    fprintf(stderr, "smcfan: verify read failed\n");
    return 3;
  }
  if ((int)(mode + 0.5) != 0) {
    fprintf(stderr, "smcfan: verify failed (F0Md=%d)\n", (int)mode);
    return 4;
  }
  return 0;
}

static int cmd_info(void) {
  double t = -1, rpm = -1, mode = -1, mn = 1000, mx = 4900;
  int okT = read_temp_aggregate(&t);
  int okR = read_rpm("F0Ac", &rpm);
  int okM = read_mode(&mode);
  if (!read_rpm("F0Mn", &mn)) mn = 1000;
  if (!read_rpm("F0Mx", &mx)) mx = 4900;
  char ts[32], rs[32], ms[32];
  if (okT) snprintf(ts, sizeof ts, "%.1f", t); else snprintf(ts, sizeof ts, "null");
  if (okR) snprintf(rs, sizeof rs, "%d", (int)(rpm + 0.5)); else snprintf(rs, sizeof rs, "null");
  if (okM) snprintf(ms, sizeof ms, "%d", (int)(mode + 0.5)); else snprintf(ms, sizeof ms, "null");
  printf("{\"tempC\":%s,\"fanRpm\":%s,\"mode\":%s,\"minRpm\":%d,\"maxRpm\":%d}\n",
         ts, rs, ms, (int)(mn + 0.5), (int)(mx + 0.5));
  return 0;
}

static int cmd_dbg(void) {
  const char *keys[] = {"#KEY","F0Ac","F0Md","F0Tg","Tp01",NULL};
  for (int i = 0; keys[i]; i++) {
    SMCKeyInfo ki;
    int ok = read_key_info(keys[i], &ki);
    printf("%s keyinfo ok=%d size=%u type=%08x\n", keys[i], ok, ok ? ki.dataSize : 0, ok ? ki.dataType : 0);
    uint8_t buf[32]; uint32_t sz = 0, ty = 0;
    int rok = read_bytes(keys[i], buf, &sz, &ty);
    printf("  read ok=%d size=%u bytes:", rok, sz);
    if (rok) for (uint32_t j = 0; j < sz && j < 8; j++) printf(" %02x", buf[j]);
    printf("\n");
  }
  return 0;
}

/* 实测用：只读一批候选温度通道，一行输出 key=value，不做全表遍历 */
static int cmd_temps(void) {
  static const char *keys[] = {
    "Tp01","Tp02","Tp05","Tp06","Tp09","Tp0A","Tp0D","Tp0E",
    "Tp1S","Tp3T","TCMz","TCMb",
    "Te05","Te0A","Te0T","Te0X",
    "Tg0f","Tg0D","Tg0L","Tg0P", NULL
  };
  for (int i = 0; keys[i]; i++) {
    double v;
    if (read_temp_key(keys[i], &v)) printf("%s=%.1f ", keys[i], v);
  }
  printf("\n");
  return 0;
}

static int cmd_dump(const char *filter) {
  uint8_t buf[32]; uint32_t size = 0, type = 0;
  if (!read_bytes("#KEY", buf, &size, &type)) {
    fprintf(stderr, "smcfan: read #KEY failed\n");
    return 1;
  }
  uint32_t count = 0;
  for (uint32_t i = 0; i < size; i++) count = (count << 8) | buf[i];
  int n = 0;
  for (uint32_t i = 0; i < count; i++) {
    SMCKeyData in, out;
    memset(&in, 0, sizeof in); memset(&out, 0, sizeof out);
    in.data8 = SMC_CMD_READ_INDEX;
    in.data32 = i;
    if (smc_call(&in, &out) != KERN_SUCCESS || out.result != 0) continue;
    char k[5];
    key2str(out.key, k);  /* READ_INDEX 把 key 放在 key 字段，不是 data32 */
    if (filter && *filter && !strstr(k, filter)) continue;
    uint8_t vb[32]; uint32_t vs = 0, vt = 0;
    if (!read_bytes(k, vb, &vs, &vt)) continue;
    double dv = 0;
    int dec = decode_float(vb, vs, vt, &dv);
    char ts[5]; key2str(vt, ts);
    if (dec) printf("%s %s %u %.2f\n", k, ts, vs, dv);
    else printf("%s %s %u raw\n", k, ts, vs);
    n++;
  }
  fprintf(stderr, "smcfan: %d keys\n", n);
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr,
            "usage: smcfan read-temp|read-fan|set <rpm>|auto|info|dump [substr]\n");
    return 64;
  }
  if (!smc_open()) return 70;
  const char *cmd = argv[1];
  int rc;
  if (!strcmp(cmd, "read-temp")) {
    rc = cmd_read_temp();
  } else if (!strcmp(cmd, "read-fan")) {
    rc = cmd_read_fan();
  } else if (!strcmp(cmd, "set")) {
    if (argc < 3) { fprintf(stderr, "smcfan: set needs rpm\n"); return 64; }
    rc = cmd_set(atoi(argv[2]));
  } else if (!strcmp(cmd, "auto")) {
    rc = cmd_auto();
  } else if (!strcmp(cmd, "info")) {
    rc = cmd_info();
  } else if (!strcmp(cmd, "temps")) {
    rc = cmd_temps();
  } else if (!strcmp(cmd, "dbg")) {
    rc = cmd_dbg();
  } else if (!strcmp(cmd, "dump")) {
    rc = cmd_dump(argc > 2 ? argv[2] : "");
  } else {
    fprintf(stderr, "smcfan: unknown command %s\n", cmd);
    rc = 64;
  }
  if (g_conn) IOServiceClose(g_conn);
  return rc;
}
