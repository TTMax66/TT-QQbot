#!/usr/bin/env bash
# ============================================================
#  QQ 机器人（独立版）· 依赖安装 —— Linux / macOS
#
#  作用：把需要的依赖装进"本文件夹"，不写系统目录、不需要 root：
#    · Node.js 20+  ->  ./node/bin/node        （必需）
#    · ffmpeg       ->  ./bin/ffmpeg           （可选，仅视频抽帧用）
#
#  用法：
#    ./依赖安装.sh              # 安装缺失的依赖（已装好的会跳过）
#    ./依赖安装.sh --force      # 强制重装
#    ./依赖安装.sh --node-only  # 只装 Node
#    ./依赖安装.sh --ffmpeg-only# 只装 ffmpeg
#
#  要求：系统有 curl 或 wget；解压用 tar（Linux/macOS 都自带）。
#        全程走国内镜像（npmmirror / 腾讯），连不上会依次 fallback。
# ============================================================

set -u
# 本文件在 安装依赖/ 里，真正要装到的是上一层的程序目录
cd "$(dirname "$0")/.." || exit 1
APP_DIR="$(pwd)"

NODE_VER="22.22.3"           # 固定的 LTS 版本，够新且稳定
MIN_NODE_MAJOR=20
# @ffmpeg-installer 的**每个平台包版本号都不一样**（4.1.0 / 4.1.4 / 4.1.5），
# 所以不能写死一个 FFMPEG_PKG_VER —— 下面 install_ffmpeg 会去 registry 查 latest。
FFMPEG_VER_FALLBACK="4.1.0" # 查不到时的兜底（只有 linux-x64 / darwin-x64 / win32-x64 是 4.1.0）
NODE_DIR="$APP_DIR/node"
BIN_DIR="$APP_DIR/bin"

FORCE=0
DO_NODE=1
DO_FFMPEG=1
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --node-only) DO_FFMPEG=0 ;;
    --ffmpeg-only) DO_NODE=0 ;;
  esac
done

say() { printf '%s\n' "$*"; }
hr() { say "────────────────────────────────────────"; }

# 探测下载工具
DL="curl"
if command -v curl >/dev/null 2>&1; then
  DL="curl"
elif command -v wget >/dev/null 2>&1; then
  DL="wget"
else
  say "  [X] 系统里既没有 curl 也没有 wget，没法下载。"
  say "      Debian/Ubuntu: sudo apt install curl"
  say "      macOS       : brew install curl"
  exit 1
fi

# download <url> <outfile> —— 跟随重定向，失败返回非 0
download() {
  local url="$1" out="$2"
  if [ "$DL" = "curl" ]; then
    curl -fL --retry 2 --connect-timeout 15 --max-time 600 -o "$out" "$url" >/dev/null 2>&1
  else
    wget -q --tries=2 --timeout=60 -O "$out" "$url" >/dev/null 2>&1
  fi
}

# fetch_text <url> —— 取一段文本到 stdout（查 registry 元数据用）。
# 必须复用上面探测到的 $DL：只有 wget 的机器上没有 curl。
fetch_text() {
  if [ "$DL" = "curl" ]; then
    curl -fsSL --connect-timeout 10 --max-time 30 "$1" 2>/dev/null
  else
    wget -q --timeout=30 -O - "$1" 2>/dev/null
  fi
}

# 探测平台（用 bash 大小写展开，少依赖 tr）
OS_RAW="$(uname -s)"
OS="${OS_RAW,,}"
case "$OS" in
  linux*)  PLAT="linux" ;;
  darwin*) PLAT="darwin" ;;
  *) say "  [X] 不支持的系统：$OS_RAW（本脚本只管 Linux/macOS）"; exit 1 ;;
esac
ARCH="$(uname -m)"
# 注意 armv7l：树莓派等 32 位 ARM 上 uname -m 是 armv7l，
# 老版本漏了这条，会掉进 default 分支按 x64 下载 —— 装完在 ARM 上跑不起来。
# 32 位 x86 不做映射：Node 20+ 官方已经没有 linux-x86 构建（实测 404），
# 硬装只会在最后一步报错，不如提前说清楚。
case "$ARCH" in
  x86_64|amd64)       NARCH="x64" ;;
  aarch64|arm64)      NARCH="arm64" ;;
  armv7l|armv7|armhf) NARCH="armv7l" ;;
  i386|i686)
    say "  [X] 检测到 32 位 x86（$ARCH）：Node 20+ 官方已不再提供 linux-x86 构建。"
    say "      请换 64 位系统，或手动安装 18.x 并改 package.json 的 engines。"
    exit 1 ;;
  *) say "  [!] 未识别架构 $ARCH，默认按 x64 尝试"; NARCH="x64" ;;
esac
say ""
say "  ============================================"
say "   QQ 机器人 · 依赖安装"
say "  ============================================"
say ""
say "  平台：$PLAT / $NARCH    文件夹：$APP_DIR"
say ""

# ---------- Node.js ----------
node_ok() {
  local n="$1"
  [ -x "$n" ] || return 1
  local major
  major="$("$n" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "${major:-0}" -ge "$MIN_NODE_MAJOR" ] 2>/dev/null
}

install_node() {
  local target="$NODE_DIR/bin/node"
  if node_ok "$target" && [ "$FORCE" -eq 0 ]; then
    say "  ✓ Node 已装好：$("$target" -v)  ($target)"
    return 0
  fi

  say "  · 正在下载 Node.js $NODE_VER ($PLAT-$NARCH)…"
  mkdir -p "$NODE_DIR"

  # 优先 tar.gz：各架构都有，且不需要系统额外带 xz。
  # 精简镜像（Alpine / slim Debian）常常没有 xz，tar 会报
  #   Can't initialize filter; unable to run program "xz -d"
  # 而 Node 官方的 .tar.gz 完全等价，没必要在这上面卡住用户。
  local ext="tar.gz"
  local pkg="node-v${NODE_VER}-${PLAT}-${NARCH}.${ext}"
  local tmp="$APP_DIR/.node-install"
  rm -rf "$tmp"; mkdir -p "$tmp"

  # 多镜像 fallback：npmmirror -> 腾讯 -> 官方
  local urls=(
    "https://npmmirror.com/mirrors/node/v${NODE_VER}/${pkg}"
    "https://mirrors.tencent.com/nodejs-release/v${NODE_VER}/${pkg}"
    "https://nodejs.org/dist/v${NODE_VER}/${pkg}"
  )
  local got=0
  for u in "${urls[@]}"; do
    local host="${u#*//}"; host="${host%%/*}"
    say "    镜像：$host"
    if download "$u" "$tmp/$pkg"; then got=1; break; fi
  done
  if [ "$got" -eq 0 ]; then
    say "  [X] Node 下载失败（所有镜像都不通）。检查网络后重试。"
    return 1
  fi

  say "  · 解压 Node…"
  if ! tar -xf "$tmp/$pkg" -C "$tmp" >/dev/null 2>&1; then
    say "  [X] Node 解压失败，压缩包可能损坏。"
    rm -rf "$tmp"; return 1
  fi
  local src="$tmp/node-v${NODE_VER}-${PLAT}-${NARCH}"
  if [ ! -x "$src/bin/node" ]; then
    say "  [X] 解压后找不到 node 可执行文件。"
    rm -rf "$tmp"; return 1
  fi

  # 覆盖式安装：清掉旧的再拷进去
  rm -rf "$NODE_DIR"
  mkdir -p "$NODE_DIR"
  cp -R "$src/." "$NODE_DIR/"
  chmod +x "$NODE_DIR/bin/node" 2>/dev/null || true
  # 便携目录里的 npm/npx 是相对软链（../lib/node_modules/npm/bin/npm-cli.js）。
  # 整个目录原样拷贝时本来有效；但如果解压/拷贝落在不支持软链的文件系统上
  # （FAT32/exFAT 的 U 盘、某些网盘同步目录），软链会变空文件，npm 就用不了。
  # 这里逐个检查：目标文件存在但软链打不开，就重建它。corepack 同理。
  local nm="$NODE_DIR"
  if [ -f "$nm/lib/node_modules/npm/bin/npm-cli.js" ]; then
    for name in npm npx; do
      local clipath="$nm/lib/node_modules/npm/bin/${name}-cli.js"
      [ -f "$clipath" ] || continue
      if [ ! -e "$nm/bin/$name" ] && [ ! -x "$nm/bin/$name" ]; then
        ln -sf "../lib/node_modules/npm/bin/${name}-cli.js" "$nm/bin/$name" 2>/dev/null || true
      fi
    done
  fi
  if [ -f "$nm/lib/node_modules/corepack/dist/corepack.js" ]; then
    [ -e "$nm/bin/corepack" ] || ln -sf '../lib/node_modules/corepack/dist/corepack.js' "$nm/bin/corepack" 2>/dev/null || true
  fi

  rm -rf "$tmp"
  if node_ok "$NODE_DIR/bin/node"; then
    say "  ✓ Node 装好：$("$NODE_DIR/bin/node" -v)"
    say "    位置：$NODE_DIR/bin/node"
    return 0
  fi
  say "  [X] Node 安装后版本校验没过。"
  return 1
}

# ---------- ffmpeg（可选） ----------
ffmpeg_ok() {
  local f="$1"
  [ -x "$f" ] || return 1
  "$f" -version >/dev/null 2>&1
}

install_ffmpeg() {
  local target="$BIN_DIR/ffmpeg"
  if ffmpeg_ok "$target" && [ "$FORCE" -eq 0 ]; then
    say "  ✓ ffmpeg 已装好：$target"
    return 0
  fi
  # 系统 PATH 里已有也算数
  if ffmpeg_ok "$(command -v ffmpeg 2>/dev/null || echo /nonexistent)" && [ "$FORCE" -eq 0 ]; then
    say "  ✓ 系统 PATH 里已有 ffmpeg，不用装。"
    return 0
  fi

  say "  · 正在下载 ffmpeg（可选，仅视频抽帧需要）…"
  mkdir -p "$BIN_DIR"
  local tmp="$APP_DIR/.ffmpeg-install"
  rm -rf "$tmp"; mkdir -p "$tmp"
  local got=0

  # 方案 A：@ffmpeg-installer 分平台包（内含单文件二进制，最省事）
  # 注意：每个平台包的版本号不同，先查 registry 的 latest，再拼 tarball 地址。
  local ipkg=""
  case "$PLAT-$NARCH" in
    linux-x64)   ipkg="linux-x64" ;;
    linux-arm64) ipkg="linux-arm64" ;;
    darwin-x64)  ipkg="darwin-x64" ;;
    darwin-arm64)ipkg="darwin-arm64" ;;
    *) ipkg="" ;;
  esac
  if [ -n "$ipkg" ]; then
    local iver="$FFMPEG_VER_FALLBACK"
    local meta_url="https://registry.npmmirror.com/@ffmpeg-installer/${ipkg}"
    local meta
    if meta="$(fetch_text "$meta_url")" && [ -n "$meta" ]; then
      local found
      # registry 元数据里 dist-tags 是 {"latest":"4.1.5","beta":...}，
      # 用 tr 把逗号拆成行再抠 "latest":"x"，避免依赖 jq（精简系统里未必有）。
      found="$(printf '%s' "$meta" | tr ',' '\n' | grep -o '"latest":"[^"]*"' 2>/dev/null | head -1 | cut -d'"' -f4 || true)"
      [ -n "$found" ] && iver="$found"
    fi
    local iurl="https://registry.npmmirror.com/@ffmpeg-installer/${ipkg}/-/${ipkg}-${iver}.tgz"
    say "    ffmpeg 包：${ipkg}@${iver}"
    if download "$iurl" "$tmp/ffmpeg.tgz"; then
      if tar -xzf "$tmp/ffmpeg.tgz" -C "$tmp" >/dev/null 2>&1 && [ -f "$tmp/package/ffmpeg" ]; then
        cp "$tmp/package/ffmpeg" "$target"; chmod +x "$target"; got=1
      fi
    fi
  fi

  # 方案 B：johnvansickle 静态构建（覆盖 linux-x64 / arm64 / armhf）
  if [ "$got" -eq 0 ] && [ "$PLAT" = "linux" ]; then
    local jarch="$NARCH"
    [ "$NARCH" = "x64" ] && jarch="amd64"
    local jurl="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-${jarch}-static.tar.xz"
    if download "$jurl" "$tmp/ffmpeg.tar.xz"; then
      if tar -xf "$tmp/ffmpeg.tar.xz" -C "$tmp" >/dev/null 2>&1; then
        local jbin
        jbin="$(find "$tmp" -maxdepth 2 -type f -name ffmpeg 2>/dev/null | head -1)"
        if [ -n "$jbin" ]; then cp "$jbin" "$target"; chmod +x "$target"; got=1; fi
      fi
    fi
  fi

  rm -rf "$tmp"
  if [ "$got" -eq 1 ] && ffmpeg_ok "$target"; then
    say "  ✓ ffmpeg 装好：$target"
    return 0
  fi
  # ffmpeg 是可选项：失败只警告，不阻断
  say "  [!] ffmpeg 没装上（不影响机器人本体，只是视频抽帧用不了）。"
  say "      需要的话手动装：Ubuntu: sudo apt install ffmpeg / macOS: brew install ffmpeg"
  return 0
}

# ---------- 执行 ----------
rc=0
[ "$DO_NODE" -eq 1 ] && { install_node || rc=1; }
[ "$DO_FFMPEG" -eq 1 ] && install_ffmpeg || true
hr
if [ "$rc" -eq 0 ]; then
  say "  依赖处理完成。现在可以运行：./start.sh"
else
  say "  有必需依赖没装成功，请看上面的报错。"
fi
say ""
exit "$rc"
