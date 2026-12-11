#!/usr/bin/env bash
#
# AI 图像工作台 · 备份脚本
#
# 流程：
#   1. 进入维护模式：停止 app 容器（用户与 API 不再接受写入），数据库置为只读兜底；
#   2. 等待活动任务收尾：轮询 jobs 表，直到没有正在执行的任务；
#   3. 暂停 Worker；
#   4. pg_dump 自定义格式（-Fc）导出数据库；
#   5. 图片卷不可变增量复制（rsync --link-dest，未变化文件与上次备份共享 inode）；
#   6. 生成文件清单与 SHA-256；
#   7. 解除维护模式并恢复服务。
#
# 约束：
#   * 数据库目录绝不进入任何同步 / 复制工具，只使用 pg_dump 的逻辑导出；
#   * 主密钥不在备份内，需另行加密保管；
#   * 任何一步失败都要解除维护模式并告警。
#
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

COMPOSE_DIR="${REPO_DIR}"
USER_DATA_ROOT=""
USER_BACKUP_ROOT=""
DATA_ROOT=""
BACKUP_ROOT=""
DRAIN_TIMEOUT=900
MAINTENANCE_HOOK=""

log()  { printf '[backup] %s\n' "$*"; }
warn() { printf '[backup][警告] %s\n' "$*" >&2; }
die()  { printf '[backup][错误] %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：bash deploy/backup.sh [选项]

  --backup-root <path>      备份根目录（默认读取备份根目录下的 host-paths.env）
  --data-root <path>        宿主图片数据目录（默认读取 host-paths.env）
  --compose-dir <path>      compose 文件所在目录（默认仓库根目录）
  --drain-timeout <sec>     等待活动任务收尾的超时秒数（默认 900）
  --maintenance-hook <cmd>  进入维护模式时执行的额外命令（用于切换反代维护页）
  -h, --help                显示本帮助
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --backup-root)     USER_BACKUP_ROOT="${2:-}"; shift 2 ;;
    --data-root)       USER_DATA_ROOT="${2:-}"; shift 2 ;;
    --compose-dir)     COMPOSE_DIR="${2:-}"; shift 2 ;;
    --drain-timeout)   DRAIN_TIMEOUT="${2:-}"; shift 2 ;;
    --maintenance-hook) MAINTENANCE_HOOK="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

# ---------- 读取路径与配置 ----------

# 宿主路径记录：优先取 compose 目录，其次取备份根目录（由 deploy/init.sh 生成）
BACKUP_ROOT="${USER_BACKUP_ROOT:-${REPO_DIR}/backups}"
for candidate in "${COMPOSE_DIR}/host-paths.env" "${BACKUP_ROOT}/host-paths.env"; do
  if [ -f "${candidate}" ]; then
    # shellcheck disable=SC1090
    . "${candidate}"
    break
  fi
done
COMPOSE_DIR="${AIW_COMPOSE_DIR:-${COMPOSE_DIR}}"
DATA_ROOT="${USER_DATA_ROOT:-${AIW_HOST_DATA_ROOT:-${REPO_DIR}/data}}"
BACKUP_ROOT="${USER_BACKUP_ROOT:-${AIW_HOST_BACKUP_ROOT:-${BACKUP_ROOT}}}"

ENV_FILE="${COMPOSE_DIR}/.env"
[ -f "${ENV_FILE}" ] || die "找不到环境文件：${ENV_FILE}（请先执行 deploy/init.sh）"

env_get() {
  sed -n "s/^$1=//p" "${ENV_FILE}" | tail -n 1
}

DB_PASSWORD="$(env_get POSTGRES_PASSWORD)"
DATABASE_URL="$(env_get DATABASE_URL)"
[ -n "${DATABASE_URL}" ] || die ".env 中缺少 DATABASE_URL"

# 从 DATABASE_URL 解析数据库名与用户名（形如 postgres://user:pw@host:5432/dbname）
DB_TAIL="${DATABASE_URL##*/}"        # 最后一个斜杠之后
DB_TAIL="${DB_TAIL%%\?*}"            # 去掉查询串
DB_NAME="${DB_TAIL%%:*}"              # 去掉可能的端口
DB_USER="$(printf '%s' "${DATABASE_URL}" | sed -E 's#^[^:]+://([^:]+):.*#\1#')"
[ -n "${DB_NAME}" ] || DB_NAME="aiw"
[ -n "${DB_USER}" ] || DB_USER="aiw"
export PGPASSWORD="${DB_PASSWORD}"

# ---------- 容器与数据库辅助 ----------

compose() {
  ( cd "${COMPOSE_DIR}" && docker compose "$@" )
}

db_exec() {
  compose exec -T db psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d "${DB_NAME}" -tAc "$1"
}

db_scalar() {
  db_exec "$1" | tr -d '[:space:]'
}

# ALTER DATABASE 属于事务级 DDL：目标库被置为只读后无法在目标库内执行，
# 因此统一从 postgres 维护库发起。
db_admin_exec() {
  compose exec -T db psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d postgres -tAc "$1"
}

MAINTENANCE_ON=0

enter_maintenance() {
  log "进入维护模式：停止 app 容器（用户与 API 暂停写入）"
  compose stop app >/dev/null
  if [ -n "${MAINTENANCE_HOOK}" ]; then
    log "执行维护钩子：${MAINTENANCE_HOOK}"
    sh -c "${MAINTENANCE_HOOK}" || warn "维护钩子执行失败，继续备份流程"
  fi
  MAINTENANCE_ON=1
}

leave_maintenance() {
  if [ "${MAINTENANCE_ON}" -eq 0 ]; then return 0; fi
  log "解除维护模式：恢复数据库写入并启动 app 与 worker"
  # 数据库只读是兜底措施，这里复位；失败时给出手工命令
  db_admin_exec "alter database \"${DB_NAME}\" reset default_transaction_read_only;" >/dev/null 2>&1 \
    || warn "数据库只读复位失败，请从 postgres 库手工执行：alter database \"${DB_NAME}\" reset default_transaction_read_only;"
  compose start app >/dev/null 2>&1 || warn "app 容器启动失败，请检查 docker compose logs app"
  compose start worker >/dev/null 2>&1 || warn "worker 容器启动失败，请检查 docker compose logs worker"
  MAINTENANCE_ON=0
}

on_exit() {
  local rc="$1"
  # 失败时清理未完成的暂存目录，避免残留半份备份
  if [ -n "${STAGING:-}" ] && [ -d "${STAGING}" ]; then
    rm -rf "${STAGING}" || true
  fi
  if [ "${MAINTENANCE_ON}" -eq 1 ]; then
    if [ "${rc}" -ne 0 ]; then
      warn "备份失败（退出码 ${rc}），正在解除维护模式并恢复服务"
    fi
    leave_maintenance
  fi
  exit "${rc}"
}
trap 'on_exit $?' EXIT
trap 'exit 130' INT TERM

# ---------- 前置检查 ----------

[ -d "${DATA_ROOT}" ] || die "图片数据目录不存在：${DATA_ROOT}（请先执行 deploy/init.sh）"
# 保护：绝不能把 PostgreSQL 数据目录交给任何复制 / 同步工具
if [ -f "${DATA_ROOT}/PG_VERSION" ]; then
  die "${DATA_ROOT} 看起来是 PostgreSQL 数据目录，数据库目录禁止进入备份复制流程"
fi
mkdir -p "${BACKUP_ROOT}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_ROOT}/${STAMP}"
STAGING="${BACKUP_ROOT}/.staging-${STAMP}"
mkdir -p "${STAGING}/files"

# ---------- 1. 进入维护模式 ----------
enter_maintenance

# ---------- 2. 等待活动任务收尾 ----------
log "等待活动任务收尾（最多 ${DRAIN_TIMEOUT} 秒）"
elapsed=0
while :; do
  if ! running="$(db_scalar "select count(*) from jobs where status in ('claimed','dispatching','running','persisting');")"; then
    warn "查询活动任务数量失败（数据库不可达？），按 0 处理"
    running=0
  fi
  case "${running}" in ''|*[!0-9]*) running=0 ;; esac
  if [ "${running}" -eq 0 ]; then
    log "没有正在执行的任务"
    break
  fi
  if [ "${elapsed}" -ge "${DRAIN_TIMEOUT}" ]; then
    warn "仍有 ${running} 个任务在执行，超过等待上限，继续备份（恢复后按失联流程处理）"
    break
  fi
  sleep 5
  elapsed=$((elapsed + 5))
  if [ $((elapsed % 60)) -eq 0 ]; then
    log "仍有 ${running} 个活动任务，已等待 ${elapsed} 秒"
  fi
done

# ---------- 3. 暂停 Worker 并把数据库置为只读 ----------
log "暂停 Worker"
compose stop worker >/dev/null
log "数据库置为只读（兜底，防止备份期间发生任何写入）"
db_admin_exec "alter database \"${DB_NAME}\" set default_transaction_read_only = on;" >/dev/null
db_exec "select pg_terminate_backend(pid) from pg_stat_activity where datname = '${DB_NAME}' and pid <> pg_backend_pid();" >/dev/null 2>&1 || true

# ---------- 4. pg_dump 自定义格式 ----------
log "导出数据库（pg_dump -Fc 自定义格式）"
compose exec -T db pg_dump -U "${DB_USER}" -d "${DB_NAME}" -Fc > "${STAGING}/db.dump"
dump_size="$(wc -c < "${STAGING}/db.dump" | tr -d ' ')"
[ "${dump_size}" -gt 0 ] || die "pg_dump 产物为空"
if [ "$(head -c 5 "${STAGING}/db.dump")" != "PGDMP" ]; then
  die "pg_dump 产物格式不正确（缺少 PGDMP 头）"
fi
log "数据库导出完成：${dump_size} 字节"

# ---------- 5. 图片卷不可变增量复制 ----------
# 未变化的文件与上一份备份共享 inode（硬链接），历史备份因此保持不变（不可变）。
copy_images() {
  local dest="$1" prev="${2:-}"
  if command -v rsync >/dev/null 2>&1; then
    if [ -n "${prev}" ] && [ -d "${prev}" ]; then
      log "增量复制图片卷（rsync --link-dest，未变化文件与上次备份共享 inode）"
      rsync -a --delete --link-dest="${prev}" "${DATA_ROOT}/" "${dest}/"
    else
      log "首次备份：完整复制图片卷"
      rsync -a --delete "${DATA_ROOT}/" "${dest}/"
    fi
    return 0
  fi
  warn "未找到 rsync，退化为硬链接复制（要求数据目录与备份目录在同一文件系统）"
  if [ -n "${prev}" ] && [ -d "${prev}" ]; then
    cp -al "${DATA_ROOT}/." "${dest}/" 2>/dev/null || cp -a "${DATA_ROOT}/." "${dest}/"
  else
    cp -a "${DATA_ROOT}/." "${dest}/"
  fi
}

PREV=""
for d in $(ls -1d "${BACKUP_ROOT}"/20* 2>/dev/null | sort || true); do
  [ "${d}" = "${DEST}" ] && continue
  [ -d "${d}/files" ] && PREV="${d}/files"
done
copy_images "${STAGING}/files" "${PREV}"

# ---------- 6. 备份元数据与文件清单 ----------
log "生成备份元数据与文件清单"
file_count="$(find "${STAGING}" -type f ! -name 'backup.json' ! -name 'manifest.sha256' | wc -l | tr -d ' ')"
total_bytes="$(du -sb "${STAGING}" 2>/dev/null | awk '{print $1}')"
migration_version="$(db_scalar "select version from schema_migrations order by applied_at desc, version desc limit 1;" || echo '')"
app_version="$(env_get APP_VERSION || true)"
cat > "${STAGING}/backup.json" <<EOF
{
  "stamp": "${STAMP}",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "appVersion": "${app_version}",
  "migrationVersion": "${migration_version}",
  "database": "${DB_NAME}",
  "fileCount": ${file_count},
  "totalBytes": ${total_bytes:-0},
  "note": "主密钥不在本备份内，需另行恢复"
}
EOF

log "生成文件清单与 SHA-256"
( cd "${STAGING}" && find . -type f ! -name 'manifest.sha256' -print0 \
  | sort -z | xargs -0 sha256sum > manifest.sha256 )

# 备份完成后置为只读，保证历史备份不被后续操作修改
chmod -R a-w "${STAGING}" 2>/dev/null || true
mv "${STAGING}" "${DEST}"
chmod -R u+w "${DEST}" 2>/dev/null || true
chmod -R a-w "${DEST}" 2>/dev/null || true

# ---------- 7. 解除维护 ----------
leave_maintenance

log "备份完成：${DEST}"
log "文件数：${file_count}    总字节：${total_bytes:-未知}"
log "校验：bash deploy/verify.sh --backup ${DEST}"