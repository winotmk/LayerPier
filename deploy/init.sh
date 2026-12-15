#!/usr/bin/env bash
#
# AI 图像工作台 · 部署初始化脚本
#
# 作用：
#   1. 生成彼此独立的随机密钥（会话密钥、渠道主密钥、数据库密码）；
#   2. 创建数据目录与备份目录；
#   3. 生成 .env：数据库密码同时绑定到 POSTGRES_PASSWORD 与 DATABASE_URL。
#
# 约束：
#   * 不覆盖已有密钥：.env 中已存在的值一律保留，只补齐缺失项；
#   * 不硬编码任何密钥，所有随机值都取自系统随机源；
#   * 可重复执行（幂等）。
#
# 用法：
#   sudo bash deploy/init.sh --public-origin https://workbench.example.com
#
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

COMPOSE_DIR="${REPO_DIR}"
PUBLIC_ORIGIN=""
APP_PORT="8080"
APP_TIMEZONE="Asia/Shanghai"
APP_VERSION="1.0.0"
DATA_ROOT="/data"
BACKUP_ROOT=""
ALLOWED_HOSTS="api.openai.com,generativelanguage.googleapis.com,api.minimax.cn,aihubmix.com"
FORCE=0

log()  { printf '[init] %s\n' "$*"; }
warn() { printf '[init][警告] %s\n' "$*" >&2; }
die()  { printf '[init][错误] %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：bash deploy/init.sh [选项]

  --public-origin <url>   外部 HTTPS 地址（必填），例如 https://workbench.example.com
  --app-port <port>       宿主机监听端口（默认 8080）
  --timezone <tz>         时区（默认 Asia/Shanghai）
  --app-version <ver>     版本号（默认 1.0.0）
  --data-root <path>      宿主数据目录（默认 /data，与容器内路径一致）
  --backup-root <path>    宿主备份目录（默认 <仓库>/backups）
  --compose-dir <path>    存放 .env 的目录（默认仓库根目录）
  --allowed-hosts <list>  允许出站的供应商域名，逗号分隔
  --force                 重新生成全部密钥（会丢失已有密钥，慎用）
  -h, --help              显示本帮助
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --public-origin) PUBLIC_ORIGIN="${2:-}"; shift 2 ;;
    --app-port)      APP_PORT="${2:-}"; shift 2 ;;
    --timezone)      APP_TIMEZONE="${2:-}"; shift 2 ;;
    --app-version)   APP_VERSION="${2:-}"; shift 2 ;;
    --data-root)     DATA_ROOT="${2:-}"; shift 2 ;;
    --backup-root)   BACKUP_ROOT="${2:-}"; shift 2 ;;
    --compose-dir)   COMPOSE_DIR="${2:-}"; shift 2 ;;
    --allowed-hosts) ALLOWED_HOSTS="${2:-}"; shift 2 ;;
    --force)         FORCE=1; shift ;;
    -h|--help)       usage; exit 0 ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

[ -n "${PUBLIC_ORIGIN}" ] || { usage; die "必须通过 --public-origin 指定外部地址"; }
case "${PUBLIC_ORIGIN}" in
  https://*) : ;;
  *) die "生产环境的 PUBLIC_ORIGIN 必须以 https:// 开头" ;;
esac

if [ -z "${BACKUP_ROOT}" ]; then
  BACKUP_ROOT="${REPO_DIR}/backups"
fi

ENV_FILE="${COMPOSE_DIR}/.env"

# ---------- 随机值生成（全部取自系统随机源，不硬编码） ----------

random_hex() {
  local n="${1:-32}"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "${n}"
  else
    head -c "${n}" /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

random_base64_32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 | tr -d '\n'
  else
    head -c 32 /dev/urandom | base64 | tr -d '\n'
  fi
}

# 与 apps/server/src/config.ts 的弱值检测保持一致：命中以下片段即视为示例值
is_weak_value() {
  local v="${1,,}"
  case "${v}" in
    *change-me*|*changeme*|*example*|*secret*|*password*|*test*) return 0 ;;
  esac
  return 1
}

# 主密钥：base64 编码的 32 字节；命中弱值片段时重新生成
random_master_key() {
  local key i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    key="$(random_base64_32)"
    if ! is_weak_value "${key}"; then printf '%s' "${key}"; return 0; fi
  done
  die "无法生成满足强度要求的主密钥，请检查 openssl 是否可用"
}

# ---------- 读取已有 .env（保留已有密钥） ----------

declare -A ENV_VALS=()

load_env() {
  local file="$1" line key value
  [ -f "${file}" ] || return 0
  while IFS= read -r line || [ -n "${line}" ]; do
    case "${line}" in ''|'#'*) continue ;; esac
    case "${line}" in *=*) : ;; *) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    value="${value%\"}"; value="${value#\"}"
    value="${value%\'}"; value="${value#\'}"
    ENV_VALS["${key}"]="${value}"
  done < "${file}"
}

ENV_ORDER=(
  APP_VERSION PUBLIC_ORIGIN APP_PORT APP_TIMEZONE NODE_ENV
  FEISHU_APP_ID FEISHU_APP_SECRET FEISHU_TENANT_KEY AIW_DEV_MOCK_AUTH
  POSTGRES_PASSWORD DATABASE_URL SESSION_SECRET PROVIDER_MASTER_KEY KEY_ID
  DATA_ROOT BACKUP_ROOT PROVIDER_ALLOWED_HOSTS WORKER_CONCURRENCY MAX_UPLOAD_MIB LOG_LEVEL
)

set_default() {
  local key="$1" value="$2"
  if [ "${FORCE}" -eq 1 ] || [ -z "${ENV_VALS[${key}]:-}" ]; then
    ENV_VALS["${key}"]="${value}"
  fi
}

load_env "${ENV_FILE}"

if [ "${FORCE}" -eq 1 ]; then
  warn "--force 已启用：现有密钥将被全部重新生成"
  ENV_VALS=()
fi

# 飞书参数留空由部署者手工填写；先登记空值，避免 set -u 下访问未定义键
set_default FEISHU_APP_ID         ""
set_default FEISHU_APP_SECRET     ""
set_default FEISHU_TENANT_KEY     ""
set_default APP_VERSION           "${APP_VERSION}"
set_default PUBLIC_ORIGIN         "${PUBLIC_ORIGIN}"
set_default APP_PORT              "${APP_PORT}"
set_default APP_TIMEZONE          "${APP_TIMEZONE}"
set_default NODE_ENV              "production"
set_default AIW_DEV_MOCK_AUTH     "false"
set_default KEY_ID                "primary"
set_default PROVIDER_ALLOWED_HOSTS "${ALLOWED_HOSTS}"
set_default WORKER_CONCURRENCY    "4"
set_default MAX_UPLOAD_MIB        "20"
set_default LOG_LEVEL             "info"
set_default DATA_ROOT             "/data"
set_default BACKUP_ROOT           "/backups"

# 数据库密码：仅含十六进制字符，可安全嵌入 DATABASE_URL；
# 同一个值同时写入 POSTGRES_PASSWORD 与 DATABASE_URL，保证容器内外一致。
if [ -z "${ENV_VALS[POSTGRES_PASSWORD]:-}" ]; then
  DB_PASSWORD="$(random_hex 24)"
else
  DB_PASSWORD="${ENV_VALS[POSTGRES_PASSWORD]}"
fi
ENV_VALS["POSTGRES_PASSWORD"]="${DB_PASSWORD}"

# DATABASE_URL 若已存在则保留（可能指向别的库），否则按 POSTGRES_PASSWORD 绑定生成
if [ -z "${ENV_VALS[DATABASE_URL]:-}" ]; then
  ENV_VALS["DATABASE_URL"]="postgres://aiw:${DB_PASSWORD}@db:5432/aiw"
fi

# 会话密钥：64 位十六进制，长度与强度均满足生产要求
if [ -z "${ENV_VALS[SESSION_SECRET]:-}" ]; then
  ENV_VALS["SESSION_SECRET"]="$(random_hex 32)"
fi

# 渠道主密钥：base64 编码的 32 字节；丢失后渠道密钥无法解密，必须单独备份
if [ -z "${ENV_VALS[PROVIDER_MASTER_KEY]:-}" ]; then
  ENV_VALS["PROVIDER_MASTER_KEY"]="$(random_master_key)"
fi

write_env() {
  local out="${ENV_FILE}.tmp" key
  : > "${out}"
  {
    echo "# AI 图像工作台环境变量（由 deploy/init.sh 生成，请勿提交仓库）"
    echo "# 权限 600；本文件包含主密钥，改动后需重启 app 与 worker"
  } >> "${out}"
  for key in "${ENV_ORDER[@]}"; do
    printf '%s=%s\n' "${key}" "${ENV_VALS[${key}]:-}" >> "${out}"
  done
  # 保留模板中未列出的自定义变量
  for key in "${!ENV_VALS[@]}"; do
    case " ${ENV_ORDER[*]} " in
      *" ${key} "*) continue ;;
    esac
    printf '%s=%s\n' "${key}" "${ENV_VALS[${key}]}" >> "${out}"
  done
  mv "${out}" "${ENV_FILE}"
  chmod 600 "${ENV_FILE}"
}

write_env

# ---------- 目录 ----------

mkdir -p "${DATA_ROOT}" "${BACKUP_ROOT}"
chmod 750 "${DATA_ROOT}" "${BACKUP_ROOT}"

# 主密钥单独保存一份，便于脱离数据库做加密备份
MASTER_KEY_FILE="${BACKUP_ROOT}/master-key.txt"
if [ ! -f "${MASTER_KEY_FILE}" ]; then
  {
    echo "# AI 图像工作台 · 渠道主密钥（请单独加密备份，丢失后渠道密钥无法解密）"
    echo "PROVIDER_MASTER_KEY=${ENV_VALS[PROVIDER_MASTER_KEY]}"
    echo "KEY_ID=${ENV_VALS[KEY_ID]}"
  } > "${MASTER_KEY_FILE}"
  chmod 600 "${MASTER_KEY_FILE}"
fi

# 供 backup.sh / restore.sh / verify.sh 读取的宿主路径记录（位于备份根目录）
cat > "${BACKUP_ROOT}/host-paths.env.tmp" <<EOF
# 由 deploy/init.sh 生成，供 deploy/backup.sh、deploy/restore.sh、deploy/verify.sh 使用
AIW_COMPOSE_DIR=${COMPOSE_DIR}
AIW_HOST_DATA_ROOT=${DATA_ROOT}
AIW_HOST_BACKUP_ROOT=${BACKUP_ROOT}
EOF
mv "${BACKUP_ROOT}/host-paths.env.tmp" "${BACKUP_ROOT}/host-paths.env"
chmod 600 "${BACKUP_ROOT}/host-paths.env"

log "已生成环境文件：${ENV_FILE}"
log "数据目录：${DATA_ROOT}    备份目录：${BACKUP_ROOT}"
log "主密钥副本：${MASTER_KEY_FILE}（请另行加密备份，不要只留在本机）"
log "宿主路径记录：${BACKUP_ROOT}/host-paths.env"
if [ -z "${ENV_VALS[FEISHU_APP_ID]:-}" ]; then
  warn "请手工补齐 .env 中的 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_TENANT_KEY"
fi
if [ "${DATA_ROOT}" != "/data" ]; then
  warn "宿主数据目录 ${DATA_ROOT} 与容器内路径 /data 不同："
  warn "  运行 docker compose 前请执行 export DATA_ROOT=${DATA_ROOT}"
  warn "  （容器内仍从 .env 读取 DATA_ROOT=/data，两边指向同一卷）"
fi
log "下一步：补齐飞书参数后执行 docker compose up -d"
