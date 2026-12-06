#!/usr/bin/env bash
# setup_arm64_browser.sh — 为无 root 的 arm64 精简镜像准备真实浏览器：
#   1) 下载 Chrome for Testing linux-arm64（解压到 ~/.local/chrome-cft-arm64）
#   2) 用 apt 仅下载（不安装）Chromium 运行时依赖 .deb，解压到 ~/.local/chromium-arm64
#   3) 生成指向本地字体目录的 fontconfig 配置（含文泉驿中文字体）
# 不执行任何下载包内的代码；所有 .deb 仅用 dpkg-deb -x 解包。
#
# 可覆盖： CFT_VERSION / CFT_DIR / LIB_PREFIX / DL_DIR
set -euo pipefail

CFT_VERSION="${CFT_VERSION:-158.0.8127.107}"
HOME_DIR="${HOME:-/home/node}"
CFT_DIR="${CFT_DIR:-$HOME_DIR/.local/chrome-cft-arm64}"
LIB_PREFIX="${LIB_PREFIX:-$HOME_DIR/.local/chromium-arm64}"
DL_DIR="${DL_DIR:-$HOME_DIR/browser-downloads}"
DEB_CACHE="$HOME_DIR/.local/apt-cache"
APT_LISTS="$HOME_DIR/.local/apt-lists"
FONT_CONF="$LIB_PREFIX/etc/fonts/fonts.conf"

mkdir -p "$DL_DIR" "$DL_DIR/debs" "$CFT_DIR" "$LIB_PREFIX" \
         "$APT_LISTS/partial" "$DEB_CACHE/archives/partial" "$LIB_PREFIX/etc/fonts"

# ---------- 1) Chrome for Testing arm64 ----------
CHROME_BIN="$CFT_DIR/chrome-linux-arm64/chrome"
if [[ ! -x "$CHROME_BIN" ]]; then
  ZIP="$DL_DIR/chrome-linux-arm64-$CFT_VERSION.zip"
  URL="https://storage.googleapis.com/chrome-for-testing-public/$CFT_VERSION/linux-arm64/chrome-linux-arm64.zip"
  if [[ ! -s "$ZIP" ]]; then
    echo "[browser-setup] downloading $URL"
    curl -fL --retry 3 -o "$ZIP" "$URL"
  fi
  echo "[browser-setup] extracting CfT arm64 → $CFT_DIR"
  python3 -I -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
    "$ZIP" "$CFT_DIR"
  chmod +x "$CHROME_BIN"
else
  echo "[browser-setup] CfT already present: $CHROME_BIN"
fi

# ---------- 2) 运行时依赖（apt 只下载，再解包到本地前缀） ----------
APT_OPTS=(
  -o Dir::State::Lists="$APT_LISTS"
  -o Dir::Cache="$DEB_CACHE"
  -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/debian.sources
  -o Dir::Etc::sourceparts=-
  -o APT::Get::List-Cleanup=0
)
echo "[browser-setup] apt update (user-local state)"
apt-get "${APT_OPTS[@]}" update -qq

PKGS=(
  libc6 libgcc-s1 libstdc++6 zlib1g libzstd1 libexpat1
  libglib2.0-0 libffi8 libpcre2-8-0
  libfontconfig1 libfreetype6 fontconfig-config
  fonts-wqy-zenhei fonts-liberation fonts-dejavu-core
  libnss3 libnspr4
  libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0
  libcairo2 libpixman-1-0 libpng16-16 libxcb-shm0 libxcb-render0
  libcups2
  libdbus-1-3 libsystemd0 libuuid1
  libdrm2 libdrm-common libpciaccess0
  libgbm1 libxkbcommon0
  libgtk-3-0 libgdk-pixbuf-2.0-0
  libpango-1.0-0 libpangocairo-1.0-0 libpangoft2-1.0-0
  libharfbuzz0b libharfbuzz-subset0 libthai0 libdatrie1
  libx11-6 libx11-xcb1 libxcb1 libxcb-dri3-0 libxcb-present0 libxcb-sync1
  libxcomposite1 libxcursor1 libxdamage1 libxfixes3 libxi6 libxrandr2
  libxrender1 libxext6 libxinerama1
  libxss1 libxtst6
  libasound2
  libwayland-client0 libwayland-cursor0 libwayland-egl1
  libegl1 libgl1 libglx0 libopengl0 libglvnd0
  libnotify4
  libsecret-1-0 libgcrypt20 libgpg-error0
  libjpeg62-turbo libwebp7 libwebpmux3 libtiff6 libjbig0 liblerc4
  libxml2
  ca-certificates
)
echo "[browser-setup] downloading dependency .deb packages"
apt-get "${APT_OPTS[@]}" install -y --no-install-recommends --download-only \
  -o Debug::NoLocking=true "${PKGS[@]}" || {
    echo "[browser-setup] download-only closure failed; falling back to apt-get download"
    ( cd "$DL_DIR/debs" && apt-get "${APT_OPTS[@]}" download "${PKGS[@]}" )
  }

# download-only 把 deb 放在 $DEB_CACHE/archives；把它们与 DL_DIR/debs 一起解包
shopt -s nullglob
DEBS=("$DEB_CACHE"/archives/*.deb "$DL_DIR"/debs/*.deb)
echo "[browser-setup] extracting ${#DEBS[@]} deb packages → $LIB_PREFIX"
for deb in "${DEBS[@]}"; do
  dpkg-deb -x "$deb" "$LIB_PREFIX"
done

# ---------- 3) fontconfig 本地配置 ----------
cat > "$FONT_CONF" <<EOF
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>$LIB_PREFIX/usr/share/fonts</dir>
  <cachedir>$HOME_DIR/.local/fontconfig-cache</cachedir>
  <config></config>
</fontconfig>
EOF

# ---------- 4) 自检：缺失的动态库 ----------
export LD_LIBRARY_PATH="$LIB_PREFIX/lib/aarch64-linux-gnu:$LIB_PREFIX/usr/lib/aarch64-linux-gnu:$LIB_PREFIX/lib:$LIB_PREFIX/usr/lib:$CFT_DIR/chrome-linux-arm64"
echo "[browser-setup] ldd missing-lib report for CfT chrome:"
MISSING=$(ldd "$CHROME_BIN" 2>/dev/null | grep -i 'not found' || true)
if [[ -n "$MISSING" ]]; then
  echo "$MISSING"
  echo "[browser-setup] WARNING: some libraries still missing (see above)"
else
  echo "[browser-setup] OK: chrome binary resolves all direct libraries"
fi
"$CHROME_BIN" --version >/dev/null 2>&1 && echo "[browser-setup] OK: chrome --version runs" || \
  echo "[browser-setup] WARNING: chrome --version failed"
echo "[browser-setup] done. CHROME_BIN=$CHROME_BIN"
