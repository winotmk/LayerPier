#!/usr/bin/env bash
#
# AI 图像工作台 · 恢复脚本
#
# 目标：恢复到**全新空库与空卷**，绝不覆盖现有生产数据。
#
# 流程：
#   1. 校验备份清单（manifest.sha256）；
#   2. 在数据库容器中创建全新数据库并用 pg_restore 恢复；
#   3. 把备份中的图片文件复制到全新空目录；
#   4. 核对清单、版本引用（版本对应的文件是否真的落盘）与记录数量；
#   5. 提示主密钥需另行恢复，并给出切流步骤。
#
# 用法：
#   sudo bash deploy/restore.sh --backup /backups/20260101T020000Z --data-root /srv/aiw-restore/data
#
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

COMPOSE_DIR="${REPO_DIR}"
BACKUP_DIR=""
RESTORE_DATA_ROOT=""
NEW_DB_NAME=""
SKIP_VERIFY=0

log()  { printf '[restore] %s\n' "$*"; }
warn() { printf '[restore][警告] %s\n' "$*" >&2; }
die()  { printf '[restore][错误] %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：bash deploy/restore.sh --backup <备份目录> [选项]

  --backup <dir>       备份目录（包含 db.dump、files/、manifest.sha256），必填
  --data-root <path>   恢复后的图片数据目录，必须是不存在的空目录
  --db-name <name>     恢复目标数据库名（默认 aiw_restore_<时间戳>）
  --compose-dir <path> compose 文件所在目录（默认仓库根目录）
  --skip-verify        跳过清单校验（不推荐）
  -h, --help           显示本帮助
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --backup)      BACKUP_DIR="${2:-}"; shift 2 ;;
    --data-root)   RESTORE_DATA_ROOT="${2:-}"; shift 2 ;;
    --db-name)     NEW_DB_NAME="${2:-}"; shift 2 ;;
    --compose-dir) COMPOSE_DIR="${2:-}"; shift 2 ;;
    --skip-verify) SKIP_VERIFY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

[ -n "${BACKUP_DIR}" ] || { usage; die "必须通过 --backup 指定备份目录"; }
[ -d "${BACKUP_DIR}" ] || die "备份目录不存在：${BACKUP_DIR}"
[ -f "${BACKUP_DIR}/db.dump" ] || die "备份目录缺少 db.dump：${BACKUP_DIR}"

# 宿主路径记录：优先取 compose 目录，其次取备份根目录
for candidate in "${COMPOSE_DIR}/host-paths.env" "${REPO_DIR}/backups/host-paths.env"; do
  if [ -f "${candidate}" ]; then
    # shellcheck disable=SC1090
    . "${candidate}"
    break
  fi
done
COMPOSE_DIR="${AIW_COMPOSE_DIR:-${COMPOSE_DIR}}"

ENV_FILE="${COMPOSE_DIR}/.env"
[ -f "${ENV_FILE}" ] || die "找不到环境文件：${ENV_FILE}"

env_get() { sed -n "s/^$1=//p" "${ENV_FILE}" | tail -n 1; }

DATABASE_URL="$(env_get DATABASE_URL)"
DB_USER="$(printf '%s' "${DATABASE_URL}" | sed -E 's#^[^:]+://([^:]+):.*#\1#')"
[ -n "${DB_USER}" ] || DB_USER="aiw"
export PGPASSWORD="$(env_get POSTGRES_PASSWORD)"

if [ -z "${NEW_DB_NAME}" ]; then
  NEW_DB_NAME="aiw_restore_$(date -u +%Y%m%d%H%M%S)"
fi

compose() { ( cd "${COMPOSE_DIR}" && docker compose "$@" ); }
db_exec() { compose exec -T db psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d "$1" -tAc "$2"; }

# ---------- 1. 校验清单 ----------
if [ "${SKIP_VERIFY}" -eq 0 ] && [ -f "${BACKUP_DIR}/manifest.sha256" ]; then
  log "校验备份清单（SHA-256）"
  if ! ( cd "${BACKUP_DIR}" && sha256sum -c --quiet manifest.sha256 ); then
    die "备份清单校验失败，备份可能已损坏"
  fi
  log "清单校验通过"
else
  warn "已跳过清单校验"
fi

# ---------- 2. 恢复到全新空库 ----------
log "创建全新数据库：${NEW_DB_NAME}"
if db_exec postgres "select 1 from pg_database where datname = '${NEW_DB_NAME}'" | grep -q 1; then
  die "数据库 ${NEW_DB_NAME} 已存在，请换一个名称（避免覆盖既有数据）"
fi
compose exec -T db createdb -U "${DB_USER}" "${NEW_DB_NAME}"

log "用 pg_restore 恢复数据库"
cat "${BACKUP_DIR}/db.dump" | compose exec -T db pg_restore -U "${DB_USER}" -d "${NEW_DB_NAME}" --no-owner --no-privileges
log "数据库恢复完成"

# ---------- 3. 恢复到全新空卷 ----------
if [ -z "${RESTORE_DATA_ROOT}" ]; then
  RESTORE_DATA_ROOT="${REPO_DIR}/restored-data-${NEW_DB_NAME}"
fi
if [ -e "${RESTORE_DATA_ROOT}" ] && [ -n "$(ls -A "${RESTORE_DATA_ROOT}" 2>/dev/null)" ]; then
  die "目标数据目录非空，拒绝覆盖：${RESTORE_DATA_ROOT}"
fi
mkdir -p "${RESTORE_DATA_ROOT}"
log "恢复图片文件到全新空目录：${RESTORE_DATA_ROOT}"
if command -v rsync >/dev/null 2>&1; then
  rsync -a "${BACKUP_DIR}/files/" "${RESTORE_DATA_ROOT}/"
else
  cp -a "${BACKUP_DIR}/files/." "${RESTORE_DATA_ROOT}/"
fi

# ---------- 4. 核对版本引用 ----------
log "核对版本引用与记录数量"
version_count="$(db_exec "${NEW_DB_NAME}" 'select count(*) from versions;' | tr -d '[:space:]')"
node_count="$(db_exec "${NEW_DB_NAME}" 'select count(*) from nodes;' | tr -d '[:space:]')"
edge_count="$(db_exec "${NEW_DB_NAME}" 'select count(*) from edges;' | tr -d '[:space:]')"
job_count="$(db_exec "${NEW_DB_NAME}" 'select count(*) from jobs;' | tr -d '[:space:]')"
migration_version="$(db_exec "${NEW_DB_NAME}" 'select version from schema_migrations order by applied_at desc, version desc limit 1;' | tr -d '[:space:]')"

missing=0
checked=0
while IFS='|' read -r key; do
  [ -n "${key}" ] || continue
  checked=$((checked + 1))
  if [ ! -f "${RESTORE_DATA_ROOT}/${key}" ]; then
    missing=$((missing + 1))
    [ "${missing}" -le 5 ] && warn "缺少文件：${key}"
  fi
done < <(db_exec "${NEW_DB_NAME}" "select f.storage_key from versions v join files f on f.id = v.file_id;" | tr -d '[:space:]')

log "版本数：${version_count}    节点数：${node_count}    连线数：${edge_count}    任务数：${job_count}"
log "迁移版本：${migration_version}"
log "已校验文件引用：${checked} 个，缺失 ${missing} 个"
[ "${missing}" -eq 0 ] || warn "有 ${missing} 个版本引用的文件缺失，恢复后这些图片可能无法显示"

# ---------- 5. 收尾提示 ----------
cat <<EOF

[restore] 恢复完成，摘要如下：
  数据库    ：${NEW_DB_NAME}
  数据目录  ：${RESTORE_DATA_ROOT}
  迁移版本  ：${migration_version}

[restore][重要] 主密钥（PROVIDER_MASTER_KEY）不在备份内，必须另行恢复：
  1. 从加密备份中取出与备份时一致的 PROVIDER_MASTER_KEY 与 KEY_ID；
  2. 写入恢复实例的 .env；
  3. 校验渠道密钥可解密（后台 → 渠道 → 测试连接）。

[restore] 切流建议（隔离环境先验证，不要直接改生产）：
  1. 把恢复实例的 DATABASE_URL 指向 ${NEW_DB_NAME}；
  2. 把容器内 DATA_ROOT 指向恢复出来的图片目录；
  3. 隔离环境禁止向真实供应商发请求，把已外发未完成任务转为待核对（unknown）；
  4. 通过抽样下载（bash deploy/verify.sh）与双人编辑验证后再切流。
EOF