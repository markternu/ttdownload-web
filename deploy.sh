#!/usr/bin/env bash
# =============================================================================
#  ttdownload-web 一键部署脚本
#  支持：Ubuntu 20.04/22.04/24.04（推荐）、Debian 12/13、树莓派 OS（Raspberry Pi OS，已在 Pi 4B 实测）
#        Ubuntu 18.04 可用但 yt-dlp 模块可能不可用（系统 Python 太旧）
#
#  前置条件：可 sudo 的账号、systemd、能访问外网（apt 源 / NodeSource / npm / GitHub）。
#  其它系统依赖（Node、aria2、transmission、yt-dlp、ffmpeg、openssl、zip/unzip、jq、
#  build-essential + python3）全部由本脚本负责安装，无需预先准备。
#
#  用法（在项目根目录执行）：
#      sudo ./deploy.sh              # 完整部署：装依赖 -> 建目录 -> 构建 -> systemd 启动 -> 自检
#      sudo ./deploy.sh --no-apt     # 跳过 apt 安装（依赖已就绪时）
#      sudo ./deploy.sh --skip-web   # 跳过前端构建（用已构建好的 public/）
#      sudo ./deploy.sh --port 8080  # 指定端口
#      sudo ./deploy.sh --root /ttdownload
#      sudo ./deploy.sh --check-deps # 只检查依赖（aria2/transmission/node/yt-dlp 等）是否已安装，不做任何改动
#      sudo ./deploy.sh --orig-code  # 打印「下载原始文件」当前有效的 6 位密码（每 15 分钟换一次）
#      sudo ./deploy.sh --set-tr-pass '新密码'  # 单独设置 transmission RPC 密码（同时改 .env 和 transmission，重启生效）
#      sudo ./deploy.sh --update     # 【已部署过】拉取最新代码 + 重新构建 + 重启（最常用）
#      sudo ./deploy.sh --status     # 查看服务状态
#      sudo ./deploy.sh --restart    # 重启服务
#      sudo ./deploy.sh --stop       # 停止服务（不删除任何数据）
#      sudo ./deploy.sh --start      # 启动服务
#      sudo ./deploy.sh --logs       # 查看最近日志（默认 200 行；--logs 500 可指定行数）
#      sudo ./deploy.sh --logs-follow# 实时跟踪日志（Ctrl+C 退出）
#      sudo ./deploy.sh --collect    # 【服务起不来也能用】离线打包日志到当前目录，发给开发者排查
#      sudo ./deploy.sh --check-ports# 端口可达性体检（本机监听/防火墙/公网是否真的能访问）
#      sudo ./deploy.sh --proxy      # 用 nginx 把 http://IP/ttdownload/ 反代到本服务（8080 外网不通时用）
#      sudo ./deploy.sh --proxy --proxy-path /dl   # 自定义子路径
#      sudo ./deploy.sh --bt-proxy   # 【BT 页面上的「反向代理开关」命令行版】把 transmission 9091
#                                    #   反代成 http://IP/transmission/ ，让外网也能打开 BT 控制台
#      sudo ./deploy.sh --bt-proxy-off      # 关闭上面这个反代（配置彻底删除，外界访问不到 9091）
#      sudo ./deploy.sh --bt-proxy-status   # 查看当前状态
#
#  环境问题自检（在服务器上 sudo bash 直接跑）：
#      deploy/scripts/diagnose-env.sh   只读体检（Node/aria2/transmission/yt-dlp/DNS/磁盘/服务）
#      deploy/scripts/fix-node20.sh     Node 升级到 20 并重建依赖、重启服务（幂等）
#      sudo ./deploy.sh --uninstall  # 停止并移除 systemd 服务（保留数据目录）
#
#  脚本做的事：
#    1) 安装系统依赖：Node.js（目标 20；仅老 Ubuntu 退回 18）、aria2、yt-dlp、ffmpeg、openssl、zip/unzip、jq、
#       build-essential/python3；transmission 缺失时改用工程自带 deploy/ubuntutr.sh 交互安装
#    2) 创建下载目录树（三大模块/归档/加密/消费者目录）
#    3) 安装 npm 依赖并构建前端 + 后端
#    4) 生成 .env（保留已有配置，不覆盖密码/token）
#    5) ufw 放行端口 -> 注册 systemd 服务并启动 -> 健康检查
# =============================================================================
set -euo pipefail

# 部署机上不跑浏览器测试：跳过 playwright 的浏览器下载（省几百 MB 空间与构建时间）
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
export npm_config_playwright_skip_browser_download=1

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_NAME="ttdownload-web"
# 仓库属主：sudo 部署时以它身份执行 git/npm/构建，避免产物变成 root 所有
REPO_OWNER="$(stat -c '%U' "$PROJECT_DIR" 2>/dev/null || echo root)"
if [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" && -d "/home/${SUDO_USER}" ]]; then
  # 只有目录确实属于该用户、或它真有写权限时才以它身份构建。
  # 血案：`sudo git clone` / root 建目录后再 sudo ./deploy.sh 时目录是 root 所有，
  # 而 SUDO_USER 是普通用户 → as_owner npm ci 往 root 目录里写 → EACCES，首次部署直接中断。
  if [[ "$REPO_OWNER" == "${SUDO_USER}" ]] || sudo -u "${SUDO_USER}" test -w "$PROJECT_DIR" 2>/dev/null; then
    REPO_OWNER="${SUDO_USER}"
  else
    printf '\033[1;33m[deploy]\033[0m %s\n' "项目目录 $PROJECT_DIR 属于 ${REPO_OWNER}（不是 ${SUDO_USER}）→ 以 ${REPO_OWNER} 身份构建，避免写入被拒"
  fi
fi
as_owner() {
  if [[ "${REPO_OWNER}" != "root" ]] && id "${REPO_OWNER}" >/dev/null 2>&1; then
    sudo -u "${REPO_OWNER}" -H "$@"
  else
    "$@"
  fi
}
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
PORT="${PORT:-8080}"
DOWNLOAD_ROOT="${DOWNLOAD_ROOT:-/ttdownload}"
SKIP_APT=0
SKIP_WEB=0
ACTION="deploy"
LOG_LINES=200
ORIGINAL_ARGS=("$@")   # git pull 后要用新脚本重新执行同样的参数
PROXY_PATH="${PROXY_PATH:-/tt}"
BT_PROXY_PATH="${BT_PROXY_PATH:-/transmission}"
BT_PROXY_TOGGLE="${PROJECT_DIR}/deploy/scripts/nginx-proxy-toggle.sh"

DEPLOY_LOG_DIR="${DOWNLOAD_ROOT}/state/logs"
DEPLOY_LOG="${DEPLOY_LOG_DIR}/deploy.log"
if mkdir -p "$DEPLOY_LOG_DIR" 2>/dev/null; then
  # 让脚本的全部输出同时进日志文件（排查部署问题时可直接把这个文件发出来）
  exec > >(tee -a "$DEPLOY_LOG") 2>&1
  printf '\n===== %s 执行 deploy.sh %s =====\n' "$(date '+%F %T')" "$*" >>"$DEPLOY_LOG" 2>/dev/null || true
fi

# 生成 16 位随机密码（只用字母数字，避免 .env/shell/URL 转义问题）
# 注意：**不能**写成 `tr </dev/urandom | head -c N` —— head 提前退出会让 tr 收到 SIGPIPE(141)，
# 在 set -e + pipefail 下会直接中断整个部署（实机踩过：只补了一半 .env 就退出）。
gen_password() {
  local raw
  raw="$(LC_ALL=C dd if=/dev/urandom bs=64 count=1 2>/dev/null | od -An -tx1 | tr -d ' \n')"
  if [[ -z "$raw" ]]; then raw="$(date +%s%N)$$"; fi
  printf '%s' "${raw:0:16}"
}

# .env 顶部的说明注释（新装时写入；老部署升级时若缺就补上）。
# 目的：以后忘了「下载原始文件」的 6 位数字怎么拿，打开 .env 第一眼就能看到。
ENV_HEADER='# =============================================================================
#  ttdownload-web 配置文件（.env）
#
#  ❓ 忘了「下载原始文件」要用的 6 位数字密码怎么拿？在**服务器上**执行：
#         sudo ./deploy.sh --orig-code
#     它每 15 分钟自动换一次（不需要改本文件、不需要重启）；
#     输对后 15 分钟内不会再问。数字由下面的 ORIGINAL_DL_SECRET 当"种子"算出来，
#     改那个种子 = 立刻换号。
#
#  其它常用命令：
#         sudo ./deploy.sh --status        查看服务状态
#         sudo ./deploy.sh --logs          看最近日志
#         sudo ./deploy.sh --check-deps    依赖体检
#         sudo ./deploy.sh --update        更新代码并重新部署
#
#  ⚠️ 本文件含密码/令牌，权限已设为 600。贴给别人前请先删掉敏感值。
# ============================================================================='
ENV_HEADER_MARK='ttdownload-web 配置文件（.env）'

# 老部署升级时补注释：**只加注释、不动任何配置值**（幂等）
ensure_env_header() {
  [[ -f .env ]] || return 0
  grep -qF "$ENV_HEADER_MARK" .env && return 0
  local tmp; tmp="$(mktemp)"
  { printf '%s\n' "$ENV_HEADER"; cat .env; } > "$tmp" && cat "$tmp" > .env
  rm -f "$tmp"
  chmod 600 .env 2>/dev/null || true
  log "已在 .env 顶部补上说明注释（含"怎么拿 6 位下载密码"；只加注释，未改动任何配置值）"
}

log()  { printf '\033[1;32m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[deploy]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[deploy]\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-apt) SKIP_APT=1; shift ;;
    --skip-web) SKIP_WEB=1; shift ;;
    --port) PORT="$2"; shift 2 ;;
    --root) DOWNLOAD_ROOT="$2"; shift 2 ;;
    --check-deps) ACTION="check-deps"; shift ;;
    --orig-code) ACTION="orig-code"; shift ;;
    --set-tr-pass)
      ACTION="set-tr-pass"
      shift
      TR_PASS_ARG="${1:-}"
      [[ $# -gt 0 ]] && shift
      ;;
    --update) ACTION="update"; shift ;;
    --status) ACTION="status"; shift ;;
    --restart) ACTION="restart"; shift ;;
    --stop) ACTION="stop"; shift ;;
    --start) ACTION="start"; shift ;;
    --logs) ACTION="logs"; shift; if [[ $# -gt 0 && "$1" =~ ^[0-9]+$ ]]; then LOG_LINES="$1"; shift; fi ;;
    --logs-follow) ACTION="logs-follow"; shift ;;
    --collect) ACTION="collect"; shift ;;
    --check-ports) ACTION="check-ports"; shift ;;
    --proxy) ACTION="proxy"; shift ;;
    --proxy-path) PROXY_PATH="$2"; shift 2 ;;
    --bt-proxy) ACTION="bt-proxy"; shift ;;
    --bt-proxy-off|--no-bt-proxy) ACTION="bt-proxy-off"; shift ;;
    --bt-proxy-status) ACTION="bt-proxy-status"; shift ;;
    --bt-proxy-path) BT_PROXY_PATH="$2"; shift 2 ;;
    --uninstall) ACTION="uninstall"; shift ;;
    -h|--help) sed -n '2,36p' "$0"; exit 0 ;;
    *) die "未知参数: $1（--help 查看用法）" ;;
  esac
done

if [[ $EUID -ne 0 && "$ACTION" != "check-deps" && "$ACTION" != "logs" && "$ACTION" != "logs-follow" && "$ACTION" != "collect" && "$ACTION" != "check-ports" ]]; then
  die "请用 root 运行：sudo ./deploy.sh（仅 --check-deps 可以在普通用户下运行）"
fi

# ---------------------------------------------------------------- 依赖检查/安装（ARIA2 + TRANSMISSION）
#  说明：
#   - aria2：未安装则 `apt install -y aria2`；已安装则跳过；
#   - transmission：**必须**使用随工程附带的 deploy/ubuntutr.sh 安装（脚本内交互原样保留），
#     已安装则跳过，不做任何改动。
BT_INSTALLER="${PROJECT_DIR}/deploy/ubuntutr.sh"

have_cmd() { command -v "$1" >/dev/null 2>&1; }

detect_node_major() { node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1; }

# 是否具备交互条件（有 TTY；DEPLOY_ASSUME_TTY=1 用于自动测试模拟）
prompt_ok() {
  [[ "${DEPLOY_ASSUME_TTY:-0}" == "1" ]] && return 0
  [[ -t 0 ]] && return 0
  { true </dev/tty; } 2>/dev/null
}

# 读取用户输入（自动处理有无 TTY 的情况）：read_prompt <变量名> <提示语>
read_prompt() {
  local __var="$1" __prompt="$2" __val=""
  if [[ "${DEPLOY_ASSUME_TTY:-0}" == "1" ]] || [[ -t 0 ]]; then
    IFS= read -r -p "$__prompt" __val || __val=""
  else
    IFS= read -r -p "$__prompt" __val </dev/tty 2>/dev/null || __val=""
  fi
  printf -v "$__var" '%s' "$__val"
}

# 运行 transmission 交互安装脚本（保证 stdin 来自终端，提问可正常输入）
run_bt_installer() {
  if [[ "${DEPLOY_ASSUME_TTY:-0}" == "1" ]] || [[ -t 0 ]]; then
    bash "$BT_INSTALLER"
  else
    bash "$BT_INSTALLER" </dev/tty
  fi
}

aria2_installed() { have_cmd aria2c; }
# 注意：后端只用 transmission 的 JSON-RPC，不需要 transmission-remote；
# 因此这里只以 transmission-daemon 是否存在为准 —— 否则已有配置的 transmission 会被
# deploy/ubuntutr.sh 重新安装（该脚本会 purge 旧配置与 /var/lib/transmission-daemon）。
transmission_installed() { have_cmd transmission-daemon; }

print_dep_status() {
  echo "依赖检查结果："
  if aria2_installed; then echo "  ✓ aria2       已安装（$(aria2c --version 2>/dev/null | head -1)）"; else echo "  ✗ aria2       未安装（部署时会 apt install）"; fi
  if transmission_installed; then
    echo "  ✓ transmission 已安装（transmission-daemon，后端走 JSON-RPC）"
  else
    echo "  ✗ transmission 未安装（部署时会调用 deploy/ubuntutr.sh 交互式安装配置）"
  fi
  have_cmd jq       && echo "  ✓ jq          已安装"       || echo "  ✗ jq          未安装（transmission 安装脚本会一并安装）"
  have_cmd openssl  && echo "  ✓ openssl     已安装"       || echo "  ✗ openssl     未安装（加密功能必需）"
  if have_cmd yt-dlp; then
    echo "  ✓ yt-dlp      $(yt-dlp --version 2>/dev/null)"
    if pip3 show yt-dlp-ejs >/dev/null 2>&1; then echo "  ✓ yt-dlp-ejs  已安装（n challenge 求解脚本）"; else echo "  ✗ yt-dlp-ejs  未安装 → YouTube 会报 No video formats found（部署时会自动补）"; fi
    if js_runtime_available; then echo "  ✓ JS 运行时   $(js_runtime_version)"; else echo "  ✗ JS 运行时   缺失（deno/bun/quickjs/node>=22）→ YouTube 一定失败（部署时会自动装 deno）"; fi
  else
    echo "  ✗ yt-dlp      未安装（公开视频模块需要）"
  fi
  have_cmd ffmpeg   && echo "  ✓ ffmpeg      已安装"       || echo "  ✗ ffmpeg      未安装（视频合并需要）"
  if have_cmd node; then
    NODE_MAJ="$(detect_node_major || echo 0)"
    if [[ "${NODE_MAJ:-0}" -ge 20 ]]; then
      echo "  ✓ node        $(node -v)"
    elif [[ "${NODE_MAJ:-0}" -ge 18 ]]; then
      echo "  ! node        $(node -v)（低于 20，部署时会升级到 Node 20；旧版 Ubuntu 会保留 18）"
    else
      echo "  ✗ node        $(node -v)（低于 18，部署时会升级）"
    fi
  else
    echo "  ✗ node        未安装（部署时会装 NodeSource Node 20）"
  fi
  have_cmd npm      && echo "  ✓ npm         $(npm -v 2>/dev/null | head -1)"    || echo "  ✗ npm         未安装"
  if have_cmd make && have_cmd g++ && have_cmd python3; then
    echo "  ✓ 编译工具链   make/g++/python3 齐全（better-sqlite3 兜底编译需要）"
  else
    echo "  ✗ 编译工具链   缺 make/g++/python3（部署时会装 build-essential python3）"
  fi
  if [ -r /etc/os-release ]; then
    echo "  · 系统        $(. /etc/os-release; echo "${PRETTY_NAME:-unknown}")"
  fi
  echo
}

# aria2：没有才装（apt 直接安装）
ensure_aria2() {
  if aria2_installed; then
    log "aria2 已安装（$(aria2c --version 2>/dev/null | head -1)），跳过安装"
    return 0
  fi
  log "未检测到 aria2，开始安装：apt-get install -y aria2"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y >/dev/null 2>&1 || true
  if ! apt-get install -y aria2; then
    warn "aria2 安装失败（aria2 模块将不可用；可稍后手动 apt install -y aria2）"
    return 1
  fi
  log "aria2 安装完成：$(aria2c --version 2>/dev/null | head -1)"
  return 0
}

# 确保 transmission 自己的两个目录存在，并核对它实际用的目录和 .env 是否一致。
#
# 为什么必须做（真机坑）：这两个目录**不是我们的**（属主 debian-transmission），应用的
# ensureDirs() 故意不创建它们；而它们只在「走 ubuntutr.sh 装 transmission」或「--update」时
# 才会被建。如果机器上**已经有** transmission-daemon（镜像自带 / 用户先装过），脚本会跳过
# ubuntutr.sh，于是 /var/lib/transmission/downloads 根本不存在，而 .env 写死指向它 →
# BT 下完了也永远扫不到货、清理也删不到东西，界面上完全看不出原因。
ensure_transmission_dirs() {
  local d cfg actual want
  for d in /var/lib/transmission/downloads /var/lib/transmission/incomplete; do
    if [[ ! -d "$d" ]]; then
      mkdir -p "$d" 2>/dev/null || true
      if id debian-transmission >/dev/null 2>&1; then chown -R debian-transmission:debian-transmission "$d" 2>/dev/null || true; fi
      log "已创建 transmission 目录: $d"
    fi
  done
  # .env 里写的目录（这个函数可能在 source .env 之前被调用，所以直接读文件）
  want="${BT_DOWNLOAD_DIR:-}"
  if [[ -z "$want" && -f .env ]]; then
    want="$(sed -n 's/^BT_DOWNLOAD_DIR=//p' .env | head -1)"
  fi
  [[ -n "$want" ]] || want="/var/lib/transmission/downloads"
  for cfg in /etc/transmission-daemon/settings.json \
             /var/lib/transmission/.config/transmission-daemon/settings.json \
             /var/lib/transmission-daemon/.config/transmission-daemon/settings.json; do
    [[ -f "$cfg" ]] || continue
    actual="$(sed -n 's/.*"download-dir"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$cfg" | head -1)"
    if [[ -n "$actual" && "$actual" != "$want" ]]; then
      warn "transmission 实际下载目录是 $actual，而 .env 的 BT_DOWNLOAD_DIR=$want —— 不一致会让「下完了但永远扫不到货」！"
      warn "二选一：① 把 .env 改成 BT_DOWNLOAD_DIR=$actual 后重新部署；② 把 $cfg 的 download-dir 改成 $want 并重启 transmission-daemon"
    elif [[ -n "$actual" ]]; then
      log "transmission 下载目录与 .env 一致：$actual"
    fi
    break
  done
}

# 「必须有 nginx 反代」：新服务器通常只开放 22/80/443，8080 外网根本不可达。
# 所以**不再判断端口可不可达** —— 一律确保 nginx 装好、并把 http://<IP>${PROXY_PATH} 反代到 8080。
# setup-nginx-proxy.sh 会在缺 nginx 时自动 apt 安装；安装失败才算致命（那样新服务器会彻底连不上）。
ensure_nginx_proxy() {
  local script="${PROJECT_DIR}/deploy/scripts/setup-nginx-proxy.sh"
  if [[ ! -f "$script" ]]; then
    warn "缺少 ${script}（先 git pull 拿最新代码），无法配置 nginx 反代"
    return 1
  fi
  if ! command -v nginx >/dev/null 2>&1; then
    log "未检测到 nginx → 安装（新服务器只能靠 80 端口进来，8080 外网不可达）"
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y >/dev/null 2>&1 || true
    if ! apt-get install -y nginx; then
      die "nginx 安装失败：新服务器只开放 22/80/443，没有 nginx 就彻底访问不到（请手动 apt install -y nginx 后重跑）"
    fi
    log "nginx 已安装：$(nginx -v 2>&1)"
  fi
  # ⚠️ 装了不等于在跑：真机上遇到过 apt 装完 nginx 仍是 inactive+disabled
  #    （有些镜像的 policy-rc.d 会阻止服务自启）→ 必须显式 enable --now 并验证在监听，
  #    否则"配置成功了但 80 端口根本没人听"，新服务器就彻底访问不到。
  if ! systemctl is-active --quiet nginx; then
    log "nginx 未运行 → 启动并设为开机自启"
    systemctl enable nginx >/dev/null 2>&1 || true
    systemctl start nginx >/dev/null 2>&1 || true
  fi
  if ! systemctl is-active --quiet nginx; then
    warn "nginx 仍未能启动，尝试直接看错误："
    systemctl status nginx --no-pager -l 2>&1 | tail -5 || true
    die "nginx 没在运行 —— 没有它 80 端口就没有人监听，外面进不来（先修好 nginx 再重跑）"
  fi
  if ! ss -ltn 2>/dev/null | grep -qE ':(80|443)\b'; then
    warn "nginx 在跑但 80/443 都没监听（检查 /etc/nginx 下的 server 配置）"
  fi
  log "配置 nginx 反向代理：http://<公网IP>${PROXY_PATH}/ → 127.0.0.1:${PORT}"
  if bash "$script" --path "$PROXY_PATH" --port "$PORT"; then
    log "反向代理就绪：http://<公网IP>${PROXY_PATH}/（安卓端填 IP 会自动走这个路径）"
  else
    warn "反向代理配置失败（不影响本机服务，但外网可能访问不到）。可稍后手动重试："
    warn "  sudo bash ${script} --path ${PROXY_PATH} --port ${PORT}"
    return 1
  fi
}

# 拥塞控制：优先启用 BBR（跨国/跨洲链路上单连接吞吐提升最明显；旧内核不支持就跳过）。
# 用户要求"部署环境有多少带宽就给多少"，而默认的 cubic 在长肥管道上跑不满。
enable_bbr() {
  local cur
  cur="$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo unknown)"
  if [[ "$cur" == "bbr" ]]; then
    log "拥塞控制：已是 bbr"
    return 0
  fi
  modprobe tcp_bbr 2>/dev/null || true
  if ! sysctl -n net.ipv4.tcp_available_congestion_control 2>/dev/null | grep -qw bbr; then
    warn "内核不支持 BBR（当前 ${cur}）—— 跳过（升级内核后可再跑一次 deploy.sh）"
    return 0
  fi
  cat > /etc/sysctl.d/99-ttdownload-bbr.conf <<'CONF'
# 由 ttdownload-web 的 deploy.sh 写入：跨国链路下载提速（用户要求不限制带宽）
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
CONF
  sysctl -p /etc/sysctl.d/99-ttdownload-bbr.conf >/dev/null 2>&1 || true
  log "拥塞控制已启用 BBR（原 ${cur}）"
}

# transmission RPC 默认密码（用户要求：等 60 秒没人输入就用它）
TRANSMISSION_DEFAULT_PASSWORD="${TRANSMISSION_DEFAULT_PASSWORD:-123456a}"

# 非交互自动安装 + 配置 transmission（全新机器无人值守也能装好；不再依赖那个必须交互的脚本）
auto_install_transmission() {
  log "未检测到 transmission，自动安装 transmission-daemon ..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null 2>&1 || warn "apt-get update 失败，继续尝试安装"
  if ! apt-get install -y -qq transmission-daemon transmission-cli >/dev/null 2>&1; then
    warn "自动安装 transmission 失败"
    return 1
  fi
  systemctl stop transmission-daemon >/dev/null 2>&1 || true

  local dl inc
  dl="$(grep -E '^BT_DOWNLOAD_DIR=' .env 2>/dev/null | cut -d= -f2-)"; dl="${dl:-/var/lib/transmission/downloads}"
  inc="$(grep -E '^TRANSMISSION_INCOMPLETE_DIR=' .env 2>/dev/null | cut -d= -f2-)"; inc="${inc:-/var/lib/transmission/incomplete}"
  mkdir -p "$dl" "$inc" /var/lib/transmission-daemon
  chown -R debian-transmission:debian-transmission /var/lib/transmission /var/lib/transmission-daemon 2>/dev/null || true

  # 密码：交互式终端下等用户 60 秒；超时 / 非交互 → 用默认 123456a
  local password=""
  if [[ -t 0 ]]; then
    printf '%s' "请设置 transmission RPC 密码（60 秒内不输入则自动使用 ${TRANSMISSION_DEFAULT_PASSWORD}）: "
    read -r -t 60 password || true
    echo
  fi
  [[ -n "$password" ]] || password="$TRANSMISSION_DEFAULT_PASSWORD"

  if ! python3 - "$dl" "$inc" "$password" <<'PYEOF'; then
import json, os, sys
dl, inc, pwd = sys.argv[1], sys.argv[2], sys.argv[3]
p = '/etc/transmission-daemon/settings.json'
if not os.path.exists(p):
    sys.exit(1)
s = json.load(open(p))
s.update({
    'rpc-enabled': True,
    'rpc-bind-address': '127.0.0.1',
    'rpc-port': 9091,
    'rpc-authentication-required': True,
    'rpc-username': 'opengl',
    'rpc-password': pwd,
    'rpc-whitelist-enabled': False,
    'download-dir': dl,
    'incomplete-dir': inc,
    'incomplete-dir-enabled': True,
    'download-queue-enabled': False,
    'seed-queue-enabled': False,
    'speed-limit-down-enabled': False,
    'speed-limit-up-enabled': False,
    'alt-speed-enabled': False,
    'ratio-limit-enabled': False,
    'idle-seeding-limit-enabled': False,
    'cache-size-mb': 64,
    'peer-limit-global': 500,
    'peer-limit-per-torrent': 100,
})
json.dump(s, open(p, 'w'), indent=4)
PYEOF
    warn "写 transmission 配置失败"
    return 1
  fi

  systemctl enable transmission-daemon >/dev/null 2>&1 || true
  systemctl start transmission-daemon >/dev/null 2>&1 || true
  sleep 3
  if ! systemctl is-active transmission-daemon >/dev/null 2>&1; then
    warn "transmission-daemon 启动失败，请查看：journalctl -u transmission-daemon -n 30"
    return 1
  fi
  mkdir -p "$dl" "$inc"
  chown -R debian-transmission:debian-transmission /var/lib/transmission 2>/dev/null || true

  # 凭据写回 .env（后端走 JSON-RPC，用这份凭据）
  sed -i '/^TRANSMISSION_RPC_USER=/d;/^TRANSMISSION_RPC_PASSWORD=/d' .env
  printf 'TRANSMISSION_RPC_USER=opengl\nTRANSMISSION_RPC_PASSWORD=%s\n' "$password" >> .env
  chmod 600 .env 2>/dev/null || true
  log "transmission 已安装并配置完成（RPC 用户 opengl / 密码 ${password} / 下载目录 ${dl}）"
  return 0
}

# transmission：没装则优先**非交互自动安装**；自动装失败再退回工程自带的交互式脚本
ensure_transmission() {
  if transmission_installed; then
    log "transmission 已安装（transmission-daemon），跳过安装（不做任何改动）"
    return 0
  fi
  if auto_install_transmission; then
    return 0
  fi
  if [[ ! -f "$BT_INSTALLER" ]]; then
    warn "未找到 transmission 安装脚本：${BT_INSTALLER}（transmission 模块将不可用）"
    return 1
  fi
  if ! prompt_ok; then
    warn "自动安装失败，且当前没有可用终端跑交互式安装脚本。"
    warn "请稍后手动执行：sudo bash ${BT_INSTALLER}  然后 sudo ./deploy.sh --restart"
    return 1
  fi
  log "回退到工程自带交互式安装脚本：deploy/ubuntutr.sh"
  echo
  if ! run_bt_installer; then
    warn "transmission 安装脚本执行失败（可稍后手动：sudo bash deploy/ubuntutr.sh）"
    return 1
  fi
  echo
  log "transmission 安装脚本执行完成"
  return 0
}

# 把 transmission RPC 凭据写入 .env（安装脚本里设置的用户名固定 opengl，密码由用户输入）
configure_transmission_env() {
  have_cmd transmission-daemon || return 0
  local user password
  user="$(grep -E '^TRANSMISSION_RPC_USER=' .env 2>/dev/null | cut -d= -f2-)"
  password="$(grep -E '^TRANSMISSION_RPC_PASSWORD=' .env 2>/dev/null | cut -d= -f2-)"
  [[ -n "$user" ]] || user="opengl"
  # 用户名先落盘（安装脚本固定用 opengl），密码允许稍后在网页「设置」里补
  if grep -q '^TRANSMISSION_RPC_USER=' .env; then
    sed -i "s#^TRANSMISSION_RPC_USER=.*#TRANSMISSION_RPC_USER=${user}#" .env
  else
    echo "TRANSMISSION_RPC_USER=${user}" >> .env
  fi
  # 已经有值也让用户有机会**纠正**（真机血案：第一次部署密码敲错，之后再跑部署只会
  # 提示"已在 .env 中配置"然后跳过，于是错的密码一直留着、用户以为"改不了"）。
  # 交互式下回车 = 保持原值；非交互（如 --update/定时脚本）永远不问，避免卡住。
  if [[ -n "$password" ]]; then
    # ⚠️ 用户明确要求：升级时**不要再问密码**，一直用 .env 里的原值。
    #    要改密码请单独执行：sudo ./deploy.sh --set-tr-pass '新密码'
    log "transmission RPC 凭据已在 .env 中配置（用户 ${user}），保持原值（改密码：sudo ./deploy.sh --set-tr-pass '新密码'）"
    return 0
  fi
  if prompt_ok; then
    local input=""
    echo
    read_prompt input "请输入刚才在 transmission 安装脚本里设置的 RPC 密码（用户 ${user}，直接回车可跳过，稍后可在网页「设置」里填）: "
    if [[ -n "$input" ]]; then
      # 更新 .env
      if grep -q '^TRANSMISSION_RPC_PASSWORD=' .env; then
        sed -i "s#^TRANSMISSION_RPC_PASSWORD=.*#TRANSMISSION_RPC_PASSWORD=${input}#" .env
      else
        echo "TRANSMISSION_RPC_PASSWORD=${input}" >> .env
      fi
      if grep -q '^TRANSMISSION_RPC_USER=' .env; then
        sed -i "s#^TRANSMISSION_RPC_USER=.*#TRANSMISSION_RPC_USER=${user}#" .env
      else
        echo "TRANSMISSION_RPC_USER=${user}" >> .env
      fi
      chmod 600 .env
      log "transmission RPC 凭据已写入 .env（BT 模块可直接使用）"
    else
      warn "已跳过写入；请稍后在网页「设置 → 网络设置 → transmission RPC」里填写用户名/密码"
    fi
  else
    warn "非交互环境：请稍后在网页「设置」里填写 transmission RPC 用户名($user)/密码，或手动写入 .env"
  fi
}


# -------------------------------------------------------------------------------- yt-dlp 全家桶
#  YouTube 现在必须解 n challenge：需要
#    (a) yt-dlp 本体；(b) yt-dlp-ejs 挑战求解脚本；(c) 一个受支持的 JS 运行时（deno/bun/quickjs 或 node>=22）
#  三者缺一就会报 "No video formats found!" / "The page needs to be reloaded."，看起来像网络问题。
#  这里做多重兜底，并在最后如实汇报状态（幂等，可重复执行）。

js_runtime_available() {
  command -v deno >/dev/null 2>&1 && return 0
  command -v bun >/dev/null 2>&1 && return 0
  command -v qjs >/dev/null 2>&1 && return 0
  command -v node >/dev/null 2>&1 && [[ "$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)" -ge 22 ]] && return 0
  return 1
}

# 「可用」运行时的版本号；没有可用运行时输出空串。
# 打印与判定**共用 js_runtime_available 的口径**：node<22 不算数 —— 血案见 install_js_runtime()。
js_runtime_version() {
  if command -v deno >/dev/null 2>&1; then deno --version 2>/dev/null | head -1; return 0; fi
  if command -v bun  >/dev/null 2>&1; then bun  --version 2>/dev/null | head -1; return 0; fi
  if command -v qjs  >/dev/null 2>&1; then qjs  --version 2>&1 | head -1; return 0; fi
  if command -v node >/dev/null 2>&1 && [[ "$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)" -ge 22 ]]; then node -v; return 0; fi
  return 0
}

install_js_runtime() {
  # 目录可被环境变量覆盖：测试里指向临时目录，免得真去动服务器的 /usr/local（同 APT_SOURCES_DIR 的先例）
  local DENO_DIR="${DENO_INSTALL_DIR:-/usr/local}"
  local LINK_DIR="${DENO_LINK_DIR:-/usr/bin}"

  js_runtime_available && { log "JS 运行时已就绪：$(js_runtime_version)"; return 0; }

  log "安装 JS 运行时（yt-dlp 解 YouTube n challenge 必需）..."
  # ① 官方安装脚本（deno.land）
  #   ⚠️⚠️ 血案（2026-09-23 全新树莓派从头部署）：这行原来写成
  #        `if DENO_INSTALL=/usr/local curl -fsSL https://deno.land/install.sh | sh -s -- -y`
  #      环境变量只作用于**管道左边的 curl**，右边的 sh 收不到 → deno 被装进安装脚本的默认位置
  #      $HOME/.deno（sudo 部署时是 /root/.deno），紧随其后的 `ln -sf /usr/local/bin/deno`
  #      只造出一个**断链**。结果：`command -v deno` 找不到、yt-dlp 打出
  #      `JS Challenge Providers: ... deno (unavailable)`、YouTube 永远 "No video formats found"，
  #      而部署日志却因为下面第 641 行的口径错误照样打印"✅ 齐全"。
  #      规矩：DENO_INSTALL 必须挂在 **sh 那一侧**；装完必须**真的能跑**（js_runtime_available）才算成功。
  if curl -fsSL https://deno.land/install.sh | DENO_INSTALL="$DENO_DIR" sh -s -- -y >/dev/null 2>&1 \
    && [[ -x "${DENO_DIR}/bin/deno" ]]; then
    ln -sf "${DENO_DIR}/bin/deno" "${LINK_DIR}/deno" 2>/dev/null || true
    if js_runtime_available; then
      log "deno 已安装：$(deno --version 2>/dev/null | head -1)"
      return 0
    fi
  fi
  warn "deno.land 安装失败（或装完仍不可用），改用 GitHub release"

  # ② GitHub release（按架构）
  local DENO_ASSET=""
  case "$(uname -m)" in
    aarch64|arm64) DENO_ASSET="deno-aarch64-unknown-linux-gnu.zip" ;;
    x86_64|amd64)  DENO_ASSET="deno-x86_64-unknown-linux-gnu.zip" ;;
    *)             DENO_ASSET="" ;;
  esac
  if [[ -n "$DENO_ASSET" ]] && curl -fL --retry 2 -o /tmp/deno.zip "https://github.com/denoland/deno/releases/latest/download/${DENO_ASSET}" >/dev/null 2>&1; then
    mkdir -p "${DENO_DIR}/bin"
    if command -v unzip >/dev/null 2>&1; then unzip -o -q /tmp/deno.zip -d "${DENO_DIR}/bin"; else python3 -c "import zipfile;zipfile.ZipFile('/tmp/deno.zip').extractall('${DENO_DIR}/bin')"; fi
    chmod +x "${DENO_DIR}/bin/deno" 2>/dev/null || true
    rm -f /tmp/deno.zip
    ln -sf "${DENO_DIR}/bin/deno" "${LINK_DIR}/deno" 2>/dev/null || true
    if js_runtime_available; then log "deno 已安装（GitHub release）：$(deno --version 2>/dev/null | head -1)"; return 0; fi
  fi
  warn "GitHub release 也失败，尝试发行版仓库的 quickjs"

  # ③ 发行版仓库的 quickjs（体积小、apt 直装）
  if apt-get install -y quickjs >/dev/null 2>&1 && js_runtime_available; then
    log "quickjs 已安装：$(js_runtime_version)"
    return 0
  fi

  # ④ npm 上的 deno 包（有些环境只有 npm 通）
  #    注意：npm -g 装到 npm 的 prefix（如 /usr/local/bin），可能不在 PATH 里 → 同样要**验证能跑**
  if command -v npm >/dev/null 2>&1 && npm install -g deno >/dev/null 2>&1 && js_runtime_available; then
    log "deno 已通过 npm 安装：$(js_runtime_version)"
    return 0
  fi

  warn "❌ 未能安装任何 JS 运行时：YouTube 下载会报 No video formats found!"
  warn "   请稍后执行：sudo bash deploy/scripts/fix-ytdlp.sh（或手动装 deno：https://deno.com/）"
  return 1
}

ensure_ytdlp_ejs() {
  command -v yt-dlp >/dev/null 2>&1 || return 1
  pip3 show yt-dlp-ejs >/dev/null 2>&1 && return 0
  log "安装 yt-dlp-ejs（n challenge 求解脚本）..."
  apt-get install -y python3-pip >/dev/null 2>&1 || true
  pip3 install -U "yt-dlp[default]" >/dev/null 2>&1 \
    || pip3 install -U --break-system-packages "yt-dlp[default]" >/dev/null 2>&1 \
    || pip3 install -U --break-system-packages yt-dlp-ejs >/dev/null 2>&1 || true
  pip3 show yt-dlp-ejs >/dev/null 2>&1
}

# ---------------------------------------------------------------------------
#  确保有「能自动抓 cookies 的无头浏览器」
#  为什么要它：抖音/TikTok 这类站点的网页接口需要浏览器 JS 挑战生成的签名 cookie
#  （__ac_signature/ttwid 等），而且几小时就过期 —— 人工导出根本跟不上，
#  所以由服务端无头浏览器自动获取。这里保证服务器上有一个可用的 chromium。
#  失败不致命：只有抖音/TikTok 这类站点受影响，会在日志/设置页里明确提示。
# ---------------------------------------------------------------------------
ensure_cookie_browser() {
  local found=""
  for b in chromium chromium-browser google-chrome google-chrome-stable; do
    if command -v "$b" >/dev/null 2>&1; then found="$(command -v "$b")"; break; fi
  done
  if [[ -n "$found" ]]; then
    log "无头浏览器已就绪：${found}（用于自动获取抖音/TikTok 等站点的访客 cookies）"
    return 0
  fi

  log "未检测到 chromium，尝试安装（用于自动获取需要 JS 挑战的站点 cookies）..."
  if apt-get install -y chromium >/dev/null 2>&1 && command -v chromium >/dev/null 2>&1; then
    log "已安装 chromium：$(command -v chromium)"
    return 0
  fi
  if apt-get install -y chromium-browser >/dev/null 2>&1 && command -v chromium-browser >/dev/null 2>&1; then
    log "已安装 chromium-browser：$(command -v chromium-browser)"
    return 0
  fi

  warn "没装上 chromium：抖音/TikTok 这类需要「新鲜访客 cookies」的站点可能下载失败"
  warn "  可稍后手工执行：sudo apt install -y chromium   或   sudo bash deploy/scripts/fix-cookies-browser.sh"
  return 0
}

ensure_ytdlp_stack() {
  # yt-dlp 本体：pip[default] → apt → 官方二进制
  if ! command -v yt-dlp >/dev/null 2>&1; then
    log "安装 yt-dlp ..."
    apt-get install -y python3-pip >/dev/null 2>&1 || true
    if pip3 install -U "yt-dlp[default]" >/dev/null 2>&1 \
      || pip3 install -U --break-system-packages "yt-dlp[default]" >/dev/null 2>&1 \
      || apt-get install -y yt-dlp >/dev/null 2>&1; then
      :
    elif curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp; then
      chmod +x /usr/local/bin/yt-dlp
    else
      warn "yt-dlp 安装失败（公开视频模块将不可用；可稍后跑 deploy/scripts/fix-ytdlp.sh）"
    fi
  fi
  ensure_ytdlp_ejs || warn "yt-dlp-ejs 未装上（YouTube 会报 No video formats found；可跑 deploy/scripts/fix-ytdlp.sh）"
  install_js_runtime || true

  # 如实汇报（这行会出现在部署日志与「网络自检」里）
  #   ⚠️ 血案（2026-09-23）：这里原来把"能否用"写成 `{ deno ...; } || { bun ...; } || { qjs ...; } || { node -v; }`
  #   的回落链。deno 那条是**断链**时，链子会一路落到 `node -v` 打印 v20.20.2 → 变量非空 →
  #   直接打印"✅ YouTube 下载依赖齐全"，而 node 20 **不满足** js_runtime_available 要求的 >=22。
  #   结果就是"部署日志说齐全、体检说缺失、YouTube 真的下不了"。
  #   规矩：**判定只有一处**（js_runtime_available），打印复用 js_runtime_version，两者口径必须一致。
  local ytv ejs js
  ytv="$(yt-dlp --version 2>/dev/null || echo 未安装)"
  ejs="$(pip3 show yt-dlp-ejs 2>/dev/null | awk -F': ' '/^Version/{print $2}' || true)"
  js="$(js_runtime_version)"
  log "公开视频依赖：yt-dlp ${ytv}｜yt-dlp-ejs ${ejs:-缺失}｜JS 运行时 ${js:-缺失}"
  if [[ -z "${ejs}" ]] || ! js_runtime_available; then
    warn "⚠️  公开视频（YouTube）可能仍失败：缺 yt-dlp-ejs 或 JS 运行时 → 稍后执行 sudo bash deploy/scripts/fix-ytdlp.sh"
  else
    log "✅ YouTube 下载依赖齐全（yt-dlp + ejs + JS 运行时）"
  fi
}

# Node.js（目标 20）。抽成函数是为了能被 test/deploy-script.test.mjs 用假 apt 跑到。
#
# ⚠️⚠️ 这里有一条血案换来的铁律：**安装命令里绝不能同时点名 `nodejs` 和 `npm`**。
#   NodeSource 的 `nodejs` 包**自带 npm**，并与发行版的 `npm` 互斥
#   （发行版 npm 依赖发行版 nodejs，而 NodeSource 的 nodejs 与它冲突）。
#   两个一起写，apt 会直接甩：
#       E: Unable to correct problems, you have held broken packages.
#   全新 Ubuntu 上部署就卡死在 Node 这一步（见 HANDOVER 已知问题）。
#   只有在**发行版仓库**（NodeSource 源已摘掉）里，`nodejs` + `npm` 才是配套的、可以一起装。
ensure_node() {
  local NODE_WANT_MAJOR=20 NEED_NODE=1 MAJ OS_ID OS_VER OS_MAJ NODE_SETUP
  if command -v node >/dev/null 2>&1; then
    MAJ="$(detect_node_major || echo 0)"
    [[ "${MAJ:-0}" -ge "$NODE_WANT_MAJOR" ]] && NEED_NODE=0
  fi
  if [[ $NEED_NODE -eq 0 ]]; then
    log "Node 已就绪：$(node -v 2>/dev/null) / npm $(npm -v 2>/dev/null)"
    return 0
  fi

  # 只有确实跑不了 Node 20 的老系统才退回 18：Ubuntu 18.04（glibc 2.27）。
  # 注意：树莓派 OS / Debian 的 VERSION_ID 是 12/13 这类数字，不能被当成"Ubuntu 13 < 20"。
  OS_ID="$(. /etc/os-release 2>/dev/null && echo "${ID:-}")"
  OS_VER="$(. /etc/os-release 2>/dev/null && echo "${VERSION_ID:-0}")"
  OS_MAJ="${OS_VER%%.*}"
  NODE_SETUP="$NODE_WANT_MAJOR"
  if [[ "$OS_ID" == "ubuntu" ]] && [[ "${OS_MAJ:-0}" =~ ^[0-9]+$ ]] && (( OS_MAJ < 20 )); then
    NODE_SETUP="18"
    warn "检测到 Ubuntu ${OS_VER}（glibc 较老），退回 Node 18.x"
  fi

  # ① 首选 NodeSource（它的 nodejs 自带 npm，所以**只装 nodejs 这一个包**）
  log "安装 Node.js ${NODE_SETUP}.x（NodeSource）；当前：$(node -v 2>/dev/null || echo '未安装')，系统：${OS_ID:-未知} ${OS_VER:-}"
  if ! curl -fsSL "https://deb.nodesource.com/setup_${NODE_SETUP}.x" | bash -; then
    warn "NodeSource 源配置失败（该系统版本可能暂不支持），改用发行版仓库安装 nodejs"
  fi
  apt-get install -y nodejs || warn "NodeSource 的 nodejs 安装失败，尝试发行版仓库"

  # ② 仍然没有可用的 node → 摘掉 NodeSource 源，改用发行版仓库。
  #    ⚠️ 必须先摘源：NodeSource 的 nodejs 还在的话，发行版的 npm 依旧和它冲突（held broken packages）
  if ! command -v node >/dev/null 2>&1 || [[ "$(detect_node_major || echo 0)" -lt 18 ]]; then
    warn "当前 Node 仍不可用或版本过低（$(node -v 2>/dev/null || echo 未安装)），改用发行版仓库重试"
    # 目录可被 APT_SOURCES_DIR 覆盖：测试里指向临时目录，免得真去动服务器的 /etc/apt
    rm -f "${APT_SOURCES_DIR:-/etc/apt/sources.list.d}/nodesource.list" \
          "${APT_SOURCES_DIR:-/etc/apt/sources.list.d}/nodesource.sources"
    apt-get update -y >/dev/null 2>&1 || true
    # 发行版仓库里 nodejs 不带 npm，这俩是配套的 → 可以（也必须）一起装
    apt-get install -y nodejs npm || true
  fi

  command -v node >/dev/null 2>&1 || die "Node 安装失败：请手动安装 Node 20 后重试（https://nodejs.org 或 nvm）"
  [[ "$(detect_node_major || echo 0)" -ge 18 ]] || die "Node 版本仍然过低：$(node -v)（需要 >= 18.17）"

  # ③ 最后一个兜底：node 有了但没有 npm（个别发行版的包装方式）
  #    仍然**不能**和 nodejs 一起点名；装不上就明确告诉用户怎么办
  if ! command -v npm >/dev/null 2>&1; then
    warn "检测到 node 但缺少 npm，尝试补装 ..."
    if apt-get install -y npm; then
      :
    elif command -v node >/dev/null 2>&1 && [[ -d "$(dirname "$(readlink -f "$(command -v node)")")/../lib/node_modules/npm" ]]; then
      warn "npm 其实随 node 装好了（只是没进 PATH）：试试 sudo ln -sf /usr/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm"
    else
      warn "补装 npm 失败：可执行 sudo apt-get install --reinstall -y nodejs（NodeSource 的 nodejs 自带 npm），或用 nvm 装 Node"
    fi
  fi
  log "Node 已就绪：$(node -v 2>/dev/null) / npm $(npm -v 2>/dev/null)"
  warn "Node 大版本变化后需要重建原生模块（better-sqlite3）——下面的 npm ci 会重新编译，属正常现象"
}

# ---------------------------------------------------------------- 已部署后的管理动作
# ---------------------------------------------------------------- 更新代码（防 GitHub TLS 抖动）
# 用户反复遇到：fatal: unable to access ... GnuTLS, handshake failed: TLS connection was
# non-properly terminated.（树莓派到 GitHub 的链路被掐）
# 顺序：直连重试 3 次 → 走镜像 git → 最后下载源码包覆盖（tarball，保留 .env/state/.git）。
# 可用 UPDATE_MIRRORS="https://ghproxy.net/https://github.com ..." 覆盖镜像列表。
UPDATE_MIRRORS="${UPDATE_MIRRORS:-https://ghproxy.net/https://github.com https://gh-proxy.com/https://github.com https://hub.gitmirror.com/https://github.com}"

update_code() {
  local dir="$PROJECT_DIR"
  local origin_url path_in_repo repo_slug base url turl tmp tgz src
  origin_url="$(as_owner git -C "$dir" -c safe.directory='*' remote get-url origin 2>/dev/null || true)"
  path_in_repo="$(printf '%s' "$origin_url" | sed -E 's#^.*github\.com[/:]##')"
  [[ -n "$path_in_repo" ]] || path_in_repo="markternu/ttdownload-web.git"
  repo_slug="${path_in_repo%.git}"

  # 0) 工作区有未提交修改（例如手动用源码包覆盖过）→ 先自动 stash，
  #    否则 git pull 会报 "Your local changes ... would be overwritten" 卡住更新。
  local dirty
  dirty="$(as_owner git -C "$dir" -c safe.directory='*' status --porcelain --untracked-files=no 2>/dev/null || true)"
  if [[ -n "$dirty" ]]; then
    warn "检测到未提交的本地修改（$(printf '%s' "$dirty" | wc -l) 个文件），先自动暂存到 git stash（可用 git stash list 找回）"
    as_owner git -C "$dir" -c safe.directory='*' stash push -m "deploy auto-stash $(date +%F-%H%M)" >/dev/null 2>&1 || true
  fi

  # 0b) 上次如果走过 tarball 兜底（多了本地提交），先对齐回远端
  local last_msg
  last_msg="$(as_owner git -C "$dir" -c safe.directory='*' log -1 --pretty=%s 2>/dev/null || true)"
  if [[ "$last_msg" == "chore: sync via tarball"* ]]; then
    if as_owner git -C "$dir" -c safe.directory='*' fetch origin && as_owner git -C "$dir" -c safe.directory='*' reset --hard origin/main; then
      log "已把源码包兜底的本地提交对齐回远端 main"
      return 0
    fi
  fi

  # 1) 直连重试 3 次（TLS 握手失败多为瞬时）
  local attempt
  for attempt in 1 2 3; do
    if as_owner git -C "$dir" -c safe.directory='*' pull --ff-only; then return 0; fi
    warn "git pull 失败（第 ${attempt}/3 次），3 秒后重试 ..."
    sleep 3
  done

  # 2) 走镜像 git（拉完恢复 origin）
  for base in $UPDATE_MIRRORS; do
    url="${base}/${repo_slug}.git"
    log "直连失败，尝试镜像拉取：${base}"
    if as_owner git -C "$dir" -c safe.directory='*' remote set-url origin "$url" \
      && as_owner git -C "$dir" -c safe.directory='*' pull --ff-only; then
      as_owner git -C "$dir" -c safe.directory='*' remote set-url origin "$origin_url" 2>/dev/null || true
      log "已通过镜像更新成功（origin 已恢复）"
      return 0
    fi
    as_owner git -C "$dir" -c safe.directory='*' remote set-url origin "$origin_url" 2>/dev/null || true
  done

  # 3) 兜底：下载源码包直接覆盖（不走 git；保留 .env / state / node_modules / .git）
  tmp="$(mktemp -d)"; tgz="${tmp}/src.tar.gz"
  local ok=0
  for base in $UPDATE_MIRRORS; do
    turl="${base}/${repo_slug}/archive/refs/heads/main.tar.gz"
    log "尝试下载源码包：${base}"
    if curl -fsSL --retry 2 --max-time 300 "$turl" -o "$tgz" && tar -tzf "$tgz" >/dev/null 2>&1; then ok=1; break; fi
  done
  if [[ $ok -ne 1 ]]; then
    warn "镜像源码包失败，尝试直连 GitHub 源码包 ..."
    if curl -fsSL --retry 3 --max-time 300 "https://github.com/${repo_slug}/archive/refs/heads/main.tar.gz" -o "$tgz" && tar -tzf "$tgz" >/dev/null 2>&1; then ok=1; fi
  fi
  [[ $ok -eq 1 ]] || { rm -rf "$tmp"; return 1; }
  tar -xzf "$tgz" -C "$tmp"
  src="$(find "$tmp" -maxdepth 1 -mindepth 1 -type d | head -1)"
  [[ -n "$src" ]] || { rm -rf "$tmp"; return 1; }
  tar -C "$src" -c --exclude=node_modules --exclude=.env --exclude=state --exclude=.git . | tar -C "$dir" -x
  chown -R "${REPO_OWNER}:${REPO_OWNER}" "$dir" 2>/dev/null || true
  rm -rf "$tmp"
  as_owner git -C "$dir" -c safe.directory='*' add -A >/dev/null 2>&1 || true
  as_owner git -C "$dir" -c safe.directory='*' -c user.name=ttdownload -c user.email=ttdownload@local \
    commit -m "chore: sync via tarball $(date +%F-%H%M)" >/dev/null 2>&1 || true
  warn "已用源码包完成更新（GitHub 网络不通时的兜底）；下次能连上 GitHub 会自动对齐历史"
  return 0
}

case "$ACTION" in
  check-deps)
    print_dep_status
    exit 0 ;;
  orig-code)
    # 「下载原始文件」当前有效的 6 位密码（每 15 分钟自动换一次）
    [[ -f "${PROJECT_DIR}/dist/tools/originalCode.js" ]] || die "还没构建过（缺 dist/tools/originalCode.js）。先跑一次：sudo ./deploy.sh --update"
    cd "$PROJECT_DIR"
    exec node dist/tools/originalCode.js ;;
  set-tr-pass)
    # 单独设置 transmission RPC 密码：同时改 transmission 的 settings.json 和 .env，重启生效
    [[ -f "$PROJECT_DIR/.env" ]] || die "缺少 $PROJECT_DIR/.env（先完整部署一次）"
    settings=""
    for f in /var/lib/transmission/.config/transmission-daemon/settings.json              /etc/transmission-daemon/settings.json              /var/lib/transmission-daemon/.config/transmission-daemon/settings.json; do
      [[ -f "$f" ]] && settings="$f" && break
    done
    [[ -n "$settings" ]] || die "找不到 transmission 的 settings.json（transmission 可能没装）"
    user="$(grep -E '^TRANSMISSION_RPC_USER=' "$PROJECT_DIR/.env" 2>/dev/null | cut -d= -f2-)"
    [[ -n "$user" ]] || user="opengl"
    pass="${TR_PASS_ARG:-}"
    if [[ -z "$pass" ]]; then
      if ! prompt_ok; then die "非交互环境请直接给密码：sudo ./deploy.sh --set-tr-pass '新密码'"; fi
      read -rsp "新的 transmission RPC 密码（用户 ${user}）: " pass || true
      echo
      read -rsp "再输一次确认: " pass2 || true
      echo
      [[ "$pass" == "$pass2" ]] || die "两次输入不一致，未修改"
    fi
    [[ -n "$pass" ]] || die "密码不能为空"
    [[ "$pass" =~ ^[^[:space:]#]+$ ]] || die "密码不能包含空格或 #"
    # 1) transmission settings.json（rpc-password 写明文，启动时它自己会哈希）
    if command -v jq >/dev/null 2>&1; then
      jq --arg p "$pass" --arg u "$user" '.["rpc-password"]=$p | .["rpc-username"]=$u' "$settings" > "$settings.tmp" \
        && chmod 600 "$settings.tmp" && mv "$settings.tmp" "$settings"
    else
      python3 - "$settings" "$pass" "$user" <<'PYEOF'
import json,sys
p,u,passwd = sys.argv[1], sys.argv[3], sys.argv[2]
with open(p, encoding='utf-8') as f: d=json.load(f)
d['rpc-password']=passwd; d['rpc-username']=u
with open(p,'w',encoding='utf-8') as f: json.dump(d,f,indent=4,ensure_ascii=False)
PYEOF
    fi
    # 2) .env
    if grep -q '^TRANSMISSION_RPC_PASSWORD=' "$PROJECT_DIR/.env"; then
      sed -i "s#^TRANSMISSION_RPC_PASSWORD=.*#TRANSMISSION_RPC_PASSWORD=${pass}#" "$PROJECT_DIR/.env"
    else
      echo "TRANSMISSION_RPC_PASSWORD=${pass}" >> "$PROJECT_DIR/.env"
    fi
    if grep -q '^TRANSMISSION_RPC_USER=' "$PROJECT_DIR/.env"; then
      sed -i "s#^TRANSMISSION_RPC_USER=.*#TRANSMISSION_RPC_USER=${user}#" "$PROJECT_DIR/.env"
    else
      echo "TRANSMISSION_RPC_USER=${user}" >> "$PROJECT_DIR/.env"
    fi
    chmod 600 "$PROJECT_DIR/.env"
    # 3) 重启
    systemctl restart transmission-daemon 2>/dev/null || true
    sleep 2
    systemctl restart "$SERVICE_NAME" 2>/dev/null || true
    log "transmission RPC 密码已更新（用户 ${user}）；transmission 与 ${SERVICE_NAME} 已重启"
    exit 0 ;;
  stop)
    log "停止服务 ${SERVICE_NAME} ..."
    systemctl stop "$SERVICE_NAME" || true
    systemctl status "$SERVICE_NAME" --no-pager | head -8 || true
    log "已停止（数据目录 ${DOWNLOAD_ROOT} 未改动；重新启动：sudo ./deploy.sh --start）"
    exit 0 ;;
  start)
    log "启动服务 ${SERVICE_NAME} ..."
    systemctl start "$SERVICE_NAME"
    sleep 2
    systemctl status "$SERVICE_NAME" --no-pager | head -8 || true
    curl -fsS "http://127.0.0.1:${PORT}/api/health" && echo || warn "健康检查失败，看日志：sudo ./deploy.sh --logs"
    exit 0 ;;
  logs)
    APP_LOG="${DOWNLOAD_ROOT}/state/app.log"
    log "最近 ${LOG_LINES} 行日志（文件：${APP_LOG}）"
    if [[ -f "$APP_LOG" ]]; then
      tail -n "$LOG_LINES" "$APP_LOG"
    else
      warn "还没有应用日志文件，改用 systemd 日志"
      journalctl -u "$SERVICE_NAME" -n "$LOG_LINES" --no-pager
    fi
    echo
    log "部署脚本日志：${DEPLOY_LOG}"
    log "只看某个标记（例如任务创建）：grep 'MARK:TASK_CREATE' ${APP_LOG}"
    exit 0 ;;
  logs-follow)
    APP_LOG="${DOWNLOAD_ROOT}/state/app.log"
    log "实时跟踪日志（Ctrl+C 退出）：${APP_LOG}"
    if [[ -f "$APP_LOG" ]]; then
      tail -f "$APP_LOG"
    else
      journalctl -u "$SERVICE_NAME" -f
    fi
    exit 0 ;;
  collect)
    # 离线收集：不依赖服务是否在运行，直接把日志文件打包出来
    STAMP="$(date +%Y%m%d-%H%M%S)"
    STATE_DIR="${DOWNLOAD_ROOT}/state"
    [[ -d "$STATE_DIR" ]] || die "找不到状态目录 ${STATE_DIR}（用 --root 指定下载根目录）"
    log "离线收集日志（服务在不在跑都可以）：${STATE_DIR}"
    files=()
    for f in "$STATE_DIR"/app.log "$STATE_DIR"/app.log.*; do [[ -f "$f" ]] && files+=("$f"); done
    [[ -f "$STATE_DIR/logs/deploy.log" ]] && files+=("$STATE_DIR/logs/deploy.log")
    [[ -f "$STATE_DIR/app.db" ]] && files+=("$STATE_DIR/app.db")
    if [[ ${#files[@]} -eq 0 ]]; then
      die "没有找到任何日志文件（${STATE_DIR}/app.log 等）"
    fi
    if have_cmd zip; then
      OUT="${PWD}/ttdownload-logs-${STAMP}.zip"
      zip -j -q "$OUT" "${files[@]}" && log "已生成：${OUT}"
    else
      OUT="${PWD}/ttdownload-logs-${STAMP}.tar.gz"
      tar czf "$OUT" -C "$STATE_DIR" . && log "已生成：${OUT}"
    fi
    log "包含 ${#files[@]} 个文件：$(printf '%s ' "${files[@]##*/}")"
    log "把这个文件发给开发者即可（内含 app.log / 轮转日志 / deploy.log / app.db）"
    exit 0 ;;
  check-ports)
    if [[ -f "${PROJECT_DIR}/deploy/scripts/check-ports.sh" ]]; then
      bash "${PROJECT_DIR}/deploy/scripts/check-ports.sh"
    else
      die "缺少 deploy/scripts/check-ports.sh（先 git pull / --update 拿到最新代码）"
    fi
    exit 0 ;;
  proxy)
    if [[ -f "${PROJECT_DIR}/deploy/scripts/setup-nginx-proxy.sh" ]]; then
      bash "${PROJECT_DIR}/deploy/scripts/setup-nginx-proxy.sh" --path "${PROXY_PATH}" --port "${PORT}"
    else
      die "缺少 deploy/scripts/setup-nginx-proxy.sh（先 git pull / --update 拿到最新代码）"
    fi
    exit 0 ;;
  bt-proxy|bt-proxy-off|bt-proxy-status)
    # transmission 9091 的反向代理开关（网页「BT 种子下载」页上那个开关的命令行版本）
    [[ -f "$BT_PROXY_TOGGLE" ]] || die "缺少 deploy/scripts/nginx-proxy-toggle.sh（先 git pull / --update 拿到最新代码）"
    if [[ "$ACTION" = "bt-proxy-status" ]]; then
      bash "$BT_PROXY_TOGGLE" status --path "$BT_PROXY_PATH"
      exit 0
    fi
    if [[ "$ACTION" = "bt-proxy-off" ]]; then
      bash "$BT_PROXY_TOGGLE" disable --path "$BT_PROXY_PATH"
      log "已关闭 transmission 反向代理：外界无法再通过 http://<公网IP>${BT_PROXY_PATH}/ 访问 9091"
      exit 0
    fi
    IP_HINT="$(hostname -I 2>/dev/null | awk '{print $1}')"
    bash "$BT_PROXY_TOGGLE" enable --path "$BT_PROXY_PATH"
    log "transmission 反向代理已开启：http://${IP_HINT:-<服务器IP>}${BT_PROXY_PATH}/web/  （外网可用时把 IP 换成你的公网IP/域名）"
    warn "该地址等于把 BT 控制台放到公网，transmission 必须已经设置了 RPC 用户名/密码；不用时执行 sudo ./deploy.sh --bt-proxy-off 关闭"
    exit 0 ;;
  update)
    log "更新代码并重新部署 ..."
    cd "$PROJECT_DIR"
    if [[ -d .git ]]; then
      log "更新代码（属主 ${REPO_OWNER}；当前版本：$(git -c safe.directory='*' log --oneline -1 2>/dev/null || echo 未知)）"
      git_pull_ok=0
      if update_code; then
        git_pull_ok=1
      else
        # 常见原因一：项目里混入了 root 所有的文件（历史上用 sudo 跑过 git/npm）→ 自动归位后重试
        OWNER_MISMATCH="$(find "$PROJECT_DIR" -not -user "$REPO_OWNER" 2>/dev/null | head -1)"
        if [[ -n "$OWNER_MISMATCH" && "$REPO_OWNER" != "root" ]]; then
          warn "检测到不属于 ${REPO_OWNER} 的文件（例如 ${OWNER_MISMATCH}），正在自动归位属主后重试 ..."
          chown -R "${REPO_OWNER}:${REPO_OWNER}" "$PROJECT_DIR" && log "属主已归位"
          update_code && git_pull_ok=1
        fi
      fi
      if [[ $git_pull_ok -ne 1 ]]; then
        warn "若提示 'insufficient permission for adding an object'：执行 sudo bash deploy/scripts/fix-ownership.sh 后重试；"
        die "更新代码失败：直连/镜像/源码包都拿不到新代码，请检查网络后再执行"
      fi
      log "已更新到：$(git -c safe.directory='*' log --oneline -1)"
    else
      warn "当前目录不是 git 仓库（可能是 scp 上传的），跳过 git pull，仅重新构建"
    fi

    # 关键：git pull 可能已经把 deploy.sh 自己更新了，而 bash 还在按旧文件的偏移继续读，
    # 会导致"新加的步骤被跳过"。这里用**新脚本**重新执行同样的参数（DEPLOY_REEXEC 防死循环）。
    if [[ -z "${DEPLOY_REEXEC:-}" ]]; then
      DEPLOY_REEXEC=1
      log "代码已更新，改用最新版 deploy.sh 继续执行 ..."
      export DEPLOY_REEXEC
      exec bash "${PROJECT_DIR}/deploy.sh" "${ORIGINAL_ARGS[@]}"
    fi
    # 老部署升级时也要保证 Node 就绪：机器上没 Node（或版本 < 18）时，下面那句 npm ci
    # 会直接 "npm: command not found" 中断更新（真机踩过：全新机器 Node 没装上，
    # update 分支不装 Node，只会在这里失败）。放在 re-exec 之后 → 用的是刚拉下来的新逻辑。
    if [[ $SKIP_APT -eq 0 ]]; then ensure_node; fi
    # 老部署升级：给 .env 顶部补说明注释（只加注释，不动任何值）
    ensure_env_header
    # 老部署升级时自愈：补 .env 里**新增**的键（只加缺失的，绝不改已有值）。
    # 「下载原始文件」需要 ORIGINAL_DL_SECRET —— --update 不走主流程的 .env 段，必须在这里补。
    if [[ -f .env ]]; then
      if ! grep -q '^ORIGINAL_DL_SECRET=' .env; then
        echo "ORIGINAL_DL_SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')" >> .env
        chmod 600 .env
        log "已为现有 .env 补齐 ORIGINAL_DL_SECRET（「下载原始文件」的密码种子；不影响其它配置）"
      fi
    fi
    # 老部署升级时自愈：补 yt-dlp-ejs / JS 运行时（缺了 YouTube 一定失败）
    if [[ $SKIP_APT -eq 0 ]]; then ensure_ytdlp_stack; fi
    if [[ $SKIP_APT -eq 0 ]]; then ensure_cookie_browser; fi
    # 确保 transmission 的两个目录存在 + 核对它实际用的目录（缺失会让 BT 静默失效）
    ensure_transmission_dirs
    # 网络调优：跨国链路上单连接吞吐（--update 分支不会走到主流程，必须在这儿也调一次）
    enable_bbr || true
    # 反代：新服务器只开放 80，必须保证 nginx 在（同样不能等主流程）
    ensure_nginx_proxy || true

  # 老部署升级时把"写死的并发上限"改成 0=不限：准入只该由磁盘空间决定。
  # 注意：.env 的优先级高于代码里的默认值，所以光改代码对**已部署的机器无效**，
  # 必须在 .env 这一层改掉（这条自愈就是干这个的）。
  # 只替换"我们曾经写进去的旧默认值"，用户自己调过的其它数字不动。
  if [[ -f .env ]]; then
    changed_env=0
    for kv in "MAX_CONCURRENT:3" "CONCURRENCY_TRANSMISSION:1" "CONCURRENCY_TRANSMISSION:3" "CONCURRENCY_ARIA2:2" "CONCURRENCY_WEBVIDEO:2"; do
      k="${kv%%:*}"; v="${kv##*:}"
      if grep -q "^${k}=${v}$" .env; then
        sed -i "s/^${k}=${v}$/${k}=0/" .env
        changed_env=1
      fi
    done
    if [[ $changed_env -eq 1 ]]; then
      log "已修正 .env：并发上限改为 0=不限（准入只由磁盘空间决定：装得下的就下，装不下的先跳过等回血）"
    fi
  fi

  # 老部署升级时修正 BT 目录：以前我们把 download-dir 指到 /ttdownload/...（root 所有），
  # 而 transmission 以 debian-transmission 运行 → 下完搬过去 "Permission denied (13)"，
  # 每个完成的种子都失败。这里改回 transmission 自己的目录。
  if [[ -f .env ]]; then
    if grep -q '^BT_DOWNLOAD_DIR=.*/ttdownload/' .env; then
      sed -i 's|^BT_DOWNLOAD_DIR=.*$|BT_DOWNLOAD_DIR=/var/lib/transmission/downloads|' .env
      log "已修正 .env：BT_DOWNLOAD_DIR 改为 /var/lib/transmission/downloads（原来指向我们没有权限的目录）"
    fi
    grep -q '^BT_DOWNLOAD_DIR=' .env || echo 'BT_DOWNLOAD_DIR=/var/lib/transmission/downloads' >> .env
    grep -q '^TRANSMISSION_INCOMPLETE_DIR=' .env || echo 'TRANSMISSION_INCOMPLETE_DIR=/var/lib/transmission/incomplete' >> .env
  fi

  # 老部署升级时补齐「全站鉴权」账号密码（缺了就生成并打印，否则等于没有鉴权）
    if [[ -f .env ]]; then
      if ! grep -q '^WEB_AUTH_USER=' .env; then echo "WEB_AUTH_USER=${WEB_AUTH_USER:-admin}" >> .env; log "已补齐 WEB_AUTH_USER"; fi
      if ! grep -q '^WEB_SESSION_HOURS=' .env; then echo "WEB_SESSION_HOURS=168" >> .env; fi
      if ! grep -q '^WEB_SESSION_SECRET=' .env; then echo "WEB_SESSION_SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" >> .env; fi
      if ! grep -q '^WEB_AUTH_PASSWORD=' .env; then
        GEN_PW="$(gen_password || true)"
        [[ -n "$GEN_PW" ]] || GEN_PW="ChangeMe$(date +%s)"
        echo "WEB_AUTH_PASSWORD=${GEN_PW}" >> .env
        log "已为现有部署生成网页登录密码（写入 .env）：${GEN_PW}"
      fi
      chmod 600 .env 2>/dev/null || true
    fi
    log "重新安装依赖并构建后端（以 ${REPO_OWNER} 身份，避免产物变 root 所有）..."
    if [[ -f package-lock.json ]]; then as_owner npm ci --no-audit --no-fund || as_owner npm install --no-audit --no-fund; else as_owner npm install --no-audit --no-fund; fi
    as_owner npm run build
    if [[ $SKIP_WEB -eq 0 && -f web/package.json ]]; then
      log "重新构建前端 ...（vite 会清空 public/ 再重建，这一步别 Ctrl-C）"
      # ⚠️ vite 的 outDir 是 ../public 且 emptyOutDir=true：构建一开始就把 public/ 清空。
      #    构建失败/被杀 → 站点变白页。所以先备份，失败/超时/没产出 index.html 就回滚到旧前端。
      WEB_BAK="public.deploy-bak.$$"
      rm -rf "$WEB_BAK"
      if [[ -d public ]]; then cp -a public "$WEB_BAK"; fi
      # ⚠️ 1~2G 内存的机器上 rollup 在 "rendering chunks" 阶段会疯狂 swap（看着像卡死）甚至 OOM。
      #    给 Node 明确内存上限 + 20 分钟硬超时：卡住就报错，而不是无限等。
      if (cd web && (as_owner npm ci --no-audit --no-fund || as_owner npm install --no-audit --no-fund) \
            && as_owner env NODE_OPTIONS="--max-old-space-size=2048" timeout 1200 npm run build); then
        if [[ ! -f public/index.html ]]; then
          warn "前端构建结束但 public/index.html 不存在 —— 会白页，回滚到构建前的产物"
          rm -rf public
          if [[ -d "$WEB_BAK" ]]; then mv "$WEB_BAK" public; fi
          exit 1
        fi
        rm -rf "$WEB_BAK"
        log "前端构建完成"
      else
        warn "前端构建失败或超时（20 分钟）—— 已回滚到构建前的前端产物，服务仍是旧版"
        warn "多半是内存/CPU 不够：加 swap 或先 systemctl stop ${SERVICE_NAME} 再重试"
        rm -rf public
        if [[ -d "$WEB_BAK" ]]; then mv "$WEB_BAK" public; fi
        exit 1
      fi
    fi
    log "重启服务 ${SERVICE_NAME} ..."
    systemctl restart "$SERVICE_NAME"
    sleep 3
    if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      log "更新完成并已重启，健康检查通过 ✅"
    else
      warn "更新完成但健康检查失败，请查看日志：sudo ./deploy.sh --logs"
      journalctl -u "$SERVICE_NAME" -n 40 --no-pager || true
      exit 1
    fi
    exit 0 ;;
  status)
    systemctl status "$SERVICE_NAME" --no-pager || true
    curl -fsS "http://127.0.0.1:${PORT}/api/health" && echo || warn "健康检查失败"
    exit 0 ;;
  restart)
    systemctl restart "$SERVICE_NAME"
    sleep 2
    systemctl status "$SERVICE_NAME" --no-pager | head -12
    exit 0 ;;
  uninstall)
    systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$SERVICE_FILE"
    systemctl daemon-reload
    log "已卸载服务（数据目录 ${DOWNLOAD_ROOT} 保留）"
    exit 0 ;;
esac

# ---------------------------------------------------------------- 1. 系统依赖
if [[ $SKIP_APT -eq 0 ]]; then
  log "安装系统依赖（apt）..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  # 注意：transmission 不在这里装 —— 未安装时会调用 deploy/ubuntutr.sh（交互式安装配置）
  # build-essential/python3：better-sqlite3 若无预编译二进制时需要用 node-gyp 本机编译
  apt-get install -y curl ca-certificates gnupg openssl zip unzip ffmpeg jq build-essential python3 || true

  # Node.js：目标 Node 20（package.json 要求 >=18.17，但 18 已 EOL 且部分依赖要求 20）
  #   逻辑全在 ensure_node() 里（放在上面的函数区，测试脚手架能用假 apt 跑到它）
  ensure_node

  # yt-dlp 全家桶（本体 + ejs + JS 运行时），多重兜底
  ensure_ytdlp_stack
  ensure_cookie_browser
else
  warn "按参数要求跳过 apt 安装"
fi

for c in node npm openssl; do
  command -v "$c" >/dev/null 2>&1 || die "缺少必要命令: ${c}（请去掉 --no-apt 重新运行）"
done
warn "以下工具缺失只影响对应模块（脚本会继续）："
for c in aria2c transmission-daemon yt-dlp ffmpeg zip unzip; do
  command -v "$c" >/dev/null 2>&1 && log "  ✓ $c" || warn "  ✗ ${c}（对应模块不可用）"
done

# ---------------------------------------------------------------- 2. 目录树
log "创建下载目录树: $DOWNLOAD_ROOT"
mkdir -p \
  "$DOWNLOAD_ROOT/transmission/btzhongzi_zip" \
  "$DOWNLOAD_ROOT/transmission/btzhongzi_nodownd" \
  "$DOWNLOAD_ROOT/transmission/btzhongzi_yijingdownding" \
  "$DOWNLOAD_ROOT/transmission/downloads" \
  "$DOWNLOAD_ROOT/downd_aria2_path" \
  "$DOWNLOAD_ROOT/downd_web_tools/downdok" \
  "$DOWNLOAD_ROOT/downd_ok_p2" \
  "$DOWNLOAD_ROOT/downd_ok_p2_jiami_tmp" \
  "$DOWNLOAD_ROOT/xiaofeizhe_downd" \
  "$DOWNLOAD_ROOT/state"
chmod -R 755 "$DOWNLOAD_ROOT"

# transmission 自己的两个目录不在 $DOWNLOAD_ROOT 下（属主 debian-transmission），
# 必须在首次部署时就确认存在、且和 .env 指向一致 —— 否则 BT 下载完永远扫不到货（见函数注释）。
ensure_transmission_dirs

# ---------------------------------------------------------------- 3. 依赖与构建
cd "$PROJECT_DIR"
log "安装后端依赖（npm ci/install；以 ${REPO_OWNER} 身份执行）..."
if [[ -f package-lock.json ]]; then as_owner npm ci --no-audit --no-fund || as_owner npm install --no-audit --no-fund; else as_owner npm install --no-audit --no-fund; fi

log "构建后端（TypeScript -> dist）..."
as_owner npm run build

if [[ $SKIP_WEB -eq 0 ]]; then
  if [[ -f web/package.json ]]; then
    log "安装并构建前端（React + Vite -> public/）..."
    (cd web && (as_owner npm ci --no-audit --no-fund || as_owner npm install --no-audit --no-fund) && as_owner npm run build)
  else
    warn "未找到 web/package.json，跳过前端构建"
  fi
fi
[[ -d public ]] || warn "public/ 不存在：访问 / 只会显示后端提示页（可用 --skip-web 之外的方式重新构建）"

# ---------------------------------------------------------------- 4. .env
if [[ ! -f .env ]]; then
  log "生成 .env（首次部署）"
  ANDROID_TOKEN_VALUE="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  # 「下载原始文件」的密码种子：6 位密码每 15 分钟由它算出来（不是固定值，也不是明文密码）
  ORIGINAL_DL_SECRET_VALUE="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  WEB_AUTH_USER_VALUE="${WEB_AUTH_USER:-admin}"
  WEB_AUTH_PASSWORD_VALUE="${WEB_AUTH_PASSWORD:-}"
  [[ -n "$WEB_AUTH_PASSWORD_VALUE" ]] || WEB_AUTH_PASSWORD_VALUE="$(gen_password || true)"
  [[ -n "$WEB_AUTH_PASSWORD_VALUE" ]] || WEB_AUTH_PASSWORD_VALUE="ChangeMe$(date +%s)"
  WEB_SESSION_SECRET_VALUE="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  cat > .env <<EOF
${ENV_HEADER}
HOST=0.0.0.0
PORT=${PORT}
DOWNLOAD_ROOT=${DOWNLOAD_ROOT}
ENCRYPT_PASSWORD=ec3e458fcde2582e079f19368abc780f
RESERVE_FREE_BYTES=10737418240
MAX_CONCURRENT=0
CONCURRENCY_TRANSMISSION=0
CONCURRENCY_ARIA2=0
CONCURRENCY_WEBVIDEO=0

# BT: 直接用 transmission 自己的两个目录（它以下面的用户运行，只有它有写权限）。
# ⚠️ 千万不要在这里写我们自己的目录：transmission 下完从 incomplete 搬到 download-dir 时
#    会 "Permission denied (13)"，每个种子都失败、文件永远进不了 downloads（真机事故）。
BT_DOWNLOAD_DIR=/var/lib/transmission/downloads
TRANSMISSION_INCOMPLETE_DIR=/var/lib/transmission/incomplete
ANDROID_TOKEN=${ANDROID_TOKEN_VALUE}
# 「下载原始文件」密码种子（每 15 分钟换一次的 6 位数字由它推导；改它 = 立刻换号）
ORIGINAL_DL_SECRET=${ORIGINAL_DL_SECRET_VALUE}
# 网页登录账号密码（全站鉴权；部署完成后终端会打印一次）
WEB_AUTH_USER=${WEB_AUTH_USER_VALUE}
WEB_AUTH_PASSWORD=${WEB_AUTH_PASSWORD_VALUE}
WEB_SESSION_HOURS=168
WEB_SESSION_SECRET=${WEB_SESSION_SECRET_VALUE}
# 调试期：debug 记录外部命令 argv/退出码/stdout 摘要，排查完可改成 info 以减小日志
LOG_LEVEL=debug
# 自动获取访客 cookies（无头浏览器抓抖音/TikTok 等站点；0=关闭）
COOKIE_HARVEST_ENABLED=1
LOG_MAX_MB=20
LOG_KEEP_FILES=5
ARIA2_RPC_HOST=127.0.0.1
ARIA2_RPC_PORT=6800
ARIA2_RPC_SECRET=
ARIA2_BIN=aria2c
TRANSMISSION_RPC_HOST=127.0.0.1
TRANSMISSION_RPC_PORT=9091
TRANSMISSION_RPC_USER=
TRANSMISSION_RPC_PASSWORD=
TRANSMISSION_REMOTE_BIN=transmission-remote
YTDLP_BIN=yt-dlp
FFMPEG_BIN=ffmpeg
OPENSSL_BIN=openssl
ZIP_BIN=zip
UNZIP_BIN=unzip
EOF
  chmod 600 .env
  log "已生成 .env（安卓 Token 见文件内 ANDROID_TOKEN）"
else
  log ".env 已存在，保留现有配置（端口/Token/密码不会被覆盖）"
  ensure_env_header
  # 补齐可能缺失的项（老部署升级后也能用上新功能）
  backfill_env() {
    local kv key
    for kv in "$@"; do
      key="${kv%%=*}"
      if ! grep -q "^${key}=" .env; then
        echo "$kv" >> .env
        log "已为现有 .env 补齐 ${kv}"
      fi
    done
  }
  backfill_env \
    "DOWNLOAD_ROOT=${DOWNLOAD_ROOT}" \
    "PORT=${PORT}" \
    "LOG_LEVEL=debug" \
    "LOG_MAX_MB=20" \
    "LOG_KEEP_FILES=5" \
    "COOKIE_HARVEST_ENABLED=1" \
    "WEB_AUTH_USER=${WEB_AUTH_USER:-admin}" \
    "WEB_SESSION_HOURS=168" \
    "WEB_SESSION_SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" \
    "ORIGINAL_DL_SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  # 密码单独处理：缺了就生成一个，并在下面显著打印出来
  if ! grep -q '^WEB_AUTH_PASSWORD=' .env; then
    GEN_PW="$(gen_password)"
    echo "WEB_AUTH_PASSWORD=${GEN_PW}" >> .env
    warn "本次为老部署生成了网页登录密码（已写入 .env）：${GEN_PW}"
  fi
fi
set -a; . ./.env; set +a
PORT="${PORT:-8080}"

# ---------------------------------------------------------------- 5. aria2 / transmission 依赖（已安装则跳过）
ensure_aria2 || true
ensure_transmission || true
# 把 transmission RPC 凭据写进 .env（BT 模块需要；用户名默认 opengl）
configure_transmission_env

# ---------------------------------------------------------------- 6. 防火墙（如果启用了 ufw）
# 只放行 Web 端口；aria2/transmission 的 RPC 仅监听本机，无需对外开放
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  if ufw allow "${PORT}/tcp" >/dev/null 2>&1; then
    log "已放行防火墙端口 ${PORT}/tcp（ufw）"
  else
    warn "ufw 放行 ${PORT}/tcp 失败，如外网访问不了请手动执行：ufw allow ${PORT}/tcp"
  fi
fi

# ---------------------------------------------------------------- 6.5 网络调优（不限速）
enable_bbr || true

# ---------------------------------------------------------------- 6.6 nginx 反向代理（必须）
ensure_nginx_proxy || true

# ---------------------------------------------------------------- 7. systemd
log "注册 systemd 服务: ${SERVICE_FILE}"
NODE_BIN="$(command -v node)"
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=ttdownload-web (下载管理器 Web 应用)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${PROJECT_DIR}
EnvironmentFile=${PROJECT_DIR}/.env
ExecStart=${NODE_BIN} ${PROJECT_DIR}/dist/server.js
Restart=always
RestartSec=3
User=root
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
systemctl restart "$SERVICE_NAME"
sleep 3

# ---------------------------------------------------------------- 8. 自检
log "健康检查 ..."
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
    OK=1; break
  fi
  sleep 1
done

echo
if [[ "${OK:-0}" -eq 1 ]]; then
  IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  TOKEN="$(grep '^ANDROID_TOKEN=' .env | cut -d= -f2-)"
  log "============================== 部署成功 =============================="
  log "Web 管理界面 : http://${IP:-<服务器IP>}:${PORT}/"
  log "API 健康检查 : http://${IP:-<服务器IP>}:${PORT}/api/health"
  log "安卓 App 填写 : 服务器地址 http://${IP:-<服务器IP>}:${PORT}   Token ${TOKEN}"
  WEB_USER_SHOW="$(grep -E '^WEB_AUTH_USER=' .env 2>/dev/null | cut -d= -f2-)"
  WEB_PASS_SHOW="$(grep -E '^WEB_AUTH_PASSWORD=' .env 2>/dev/null | cut -d= -f2-)"
  log "网页登录账号 : ${WEB_USER_SHOW:-（未配置）}"
  log "网页登录密码 : ${WEB_PASS_SHOW:-（未配置，任何人不登录即可访问！）}"
  if [[ -n "$WEB_USER_SHOW" && -n "$WEB_PASS_SHOW" ]]; then
    log "登录地址     : http://${IP:-<服务器IP>}:${PORT}/  （走反代则为 http://<公网IP>${PROXY_PATH}/）"
  fi
  log "下载根目录   : ${DOWNLOAD_ROOT}"
  log "服务管理     : systemctl status|restart|stop ${SERVICE_NAME}"
  log "项目属主     : ${REPO_OWNER}（如发现 git/npm 报权限错误，跑 deploy/scripts/fix-ownership.sh 归位）"
  log "日志/排查    : http://${IP:-<服务器IP>}:${PORT}/logs 与 /report（一键下载诊断报告发给开发者）"
  log "自动 cookies : 抖音/TikTok 这类站点由服务器上的无头浏览器自动获取访客 cookies，无需人工导出"
  log "BT 反代开关  : 外网打不开 transmission 控制台时，可在「BT 种子下载」页一键开启反向代理，"
  log "               或执行 sudo ./deploy.sh --bt-proxy  → http://<公网IP>${BT_PROXY_PATH}/web/"
  # 若本机 80 端口已有服务（多半是 nginx）而本服务端口未必对外开放，给出子路径反代建议
  if command -v ss >/dev/null 2>&1 && ss -ltnH "sport = :80" 2>/dev/null | grep -q .; then
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi active && ! ufw status 2>/dev/null | grep -qE "(^|[[:space:]])${PORT}(/tcp)?([[:space:]]|$)"; then
      warn "检测到 80 端口已有服务（nginx?），且 ufw 未放行 ${PORT}：外网很可能访问不到本服务"
      log "   → 建议用子路径反向代理（不影响 80 根路径）：sudo ./deploy.sh --proxy"
    else
      log "端口可达性   : 如需确认外网能否访问 ${PORT}：sudo ./deploy.sh --check-ports"
      log "     若外网不通而 80 可用：sudo ./deploy.sh --proxy   → http://${IP:-<服务器IP>}${PROXY_PATH}/"
    fi
  fi
  log "日志文件     : journalctl -u ${SERVICE_NAME} -f   或   ${DOWNLOAD_ROOT}/state/app.log"
  log "===================================================================="
else
  warn "部署完成但健康检查失败，请查看：journalctl -u ${SERVICE_NAME} -n 80 --no-pager"
  exit 1
fi
