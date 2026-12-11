#!/usr/bin/env bash
#
# AI 图像工作台 · 备份校验脚本
#
# 作用：
#   1. 校验备份清单（逐文件重算 SHA-256 并与 manifest.sha256 比对）；
#   2. 抽样下载：随机抽取若干文件完整读取并重新计算摘要，同时校验图片文件头；
#   3. 校验数据库转储的结构完整性（pg_restore --list）；
#   4. 输出恢复耗时（文件回填耗时；加 --with-restore 时另测数据库恢复耗时）与校验结论。
#
# 用法：
#   bash deploy/verify.sh                       # 校验最新一份备份
#   bash deploy/verify.sh --backup /backups/xxx --sample 20 --with-restore
#
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

COMPOSE_DIR="${REPO_DIR}"
BACKUP_DIR=""
SAMPLE=5
WITH_RESTORE=0

log()  { printf '[verify] %s\n' "$*"; }
warn() { printf '[verify][警告] %s\n' "$*" >&2; }
die()  { printf '[verify][错误] %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：bash deploy/verify.sh [选项]

  --backup <dir>      备份目录（默认取备份根目录下最新的一份）
  --sample <n>        抽样下载的文件数量（默认 5）
  --with-restore      额外把数据库真实恢复到临时库并测量耗时（结束后自动删除临时库）
  --compose-dir <path> compose 文件所在目录（默认仓库根目录）
  -h, --help          显示本帮助
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --backup)       BACKUP_DIR="${2:-}"; shift 2 ;;
    --sample)       SAMPLE="${2:-}"; shift 2 ;;
    --with-restore) WITH_RESTORE=1; shift ;;
    --compose-dir)  COMPOSE_DIR="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

# 宿主路径记录：优先取 compose 目录，其次取备份根目录
BACKUP_ROOT="${REPO_DIR}/backups"
for candidate in "${COMPOSE_DIR}/host-paths.env" "${BACKUP_ROOT}/host-paths.env"; do
  if [ -f "${candidate}" ]; then
    # shellcheck disable=SC1090
    . "${candidate}"
    break
  fi
done
COMPOSE_DIR="${AIW_COMPOSE_DIR:-${COMPOSE_DIR}}"
BACKUP_ROOT="${AIW_HOST_BACKUP_ROOT:-${BACKUP_ROOT}}"

if [ -z "${BACKUP_DIR}" ]; then
  for d in $(ls -1d "${BACKUP_ROOT}"/20* 2>/dev/null | sort -r || true); do
    [ -d "${d}" ] && BACKUP_DIR="${d}" && break
  done
fi
[ -n "${BACKUP_DIR}" ] || die "找不到可校验的备份目录（先执行 deploy/backup.sh）"
[ -d "${BACKUP_DIR}" ] || die "备份目录不存在：${BACKUP_DIR}"

ENV_FILE="${COMPOSE_DIR}/.env"
DB_USER="aiw"
if [ -f "${ENV_FILE}" ]; then
  DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "${ENV_FILE}" | tail -n 1)"
  DB_USER="$(printf '%s' "${DATABASE_URL}" | sed -E 's#^[^:]+://([^:]+):.*#\1#')"
  [ -n "${DB_USER}" ] || DB_USER="aiw"
  export PGPASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' "${ENV_FILE}" | tail -n 1)"
fi

compose() { ( cd "${COMPOSE_DIR}" && docker compose "$@" ); }

log "校验备份：${BACKUP_DIR}"
RESULT=0

# ---------- 1. 清单校验 ----------
if [ -f "${BACKUP_DIR}/manifest.sha256" ]; then
  total_files="$(wc -l < "${BACKUP_DIR}/manifest.sha256" | tr -d ' ')"
  log "逐文件校验 SHA-256（共 ${total_files} 个文件）"
  if ( cd "${BACKUP_DIR}" && sha256sum -c --quiet manifest.sha256 ); then
    log "清单校验通过"
  else
    warn "清单校验失败：存在被修改或损坏的文件"
    RESULT=1
  fi
else
  warn "备份目录缺少 manifest.sha256，无法做清单校验"
  RESULT=1
fi

# ---------- 2. 抽样下载 ----------
log "抽样下载校验（样本数 ${SAMPLE}）"
mapfile -t ALL_FILES < <(cd "${BACKUP_DIR}" && find . -type f ! -name 'manifest.sha256' | sort)
total="${#ALL_FILES[@]}"
if [ "${total}" -eq 0 ]; then
  warn "备份目录中没有文件"
  RESULT=1
else
  n="${SAMPLE}"
  [ "${n}" -gt "${total}" ] && n="${total}"
  [ "${n}" -lt 1 ] && n=1
  # 均匀抽样，覆盖文件列表的首尾
  step=$((total / n))
  [ "${step}" -lt 1 ] && step=1
  idx=0
  sample_ok=0
  sample_bad=0
  while [ "${idx}" -lt "${total}" ]; do
    rel="${ALL_FILES[${idx}]}"
    abs="${BACKUP_DIR}/${rel#./}"
    if [ -s "${abs}" ]; then
      digest="$(sha256sum "${abs}" | awk '{print $1}')"
      expected="$(awk -v p="${rel}" '$2 == p {print $1}' "${BACKUP_DIR}/manifest.sha256" | head -n 1)"
      if [ -z "${expected}" ] || [ "${digest}" = "${expected}" ]; then
        sample_ok=$((sample_ok + 1))
      else
        sample_bad=$((sample_bad + 1))
        warn "抽样文件摘要不一致：${rel}"
      fi
      # 图片文件头校验：PNG / JPEG / WebP
      case "${rel}" in
        *.png|*.jpg|*.jpeg|*.webp)
          head_hex="$(head -c 12 "${abs}" | od -An -tx1 | tr -d ' \n')"
          case "${head_hex}" in
            89504e47*) : ;;
            ffd8ff*)   : ;;
            52494646*) : ;;
            *) warn "抽样文件头异常（可能不是有效图片）：${rel}" ;;
          esac ;;
      esac
    else
      sample_bad=$((sample_bad + 1))
      warn "抽样文件为空或不可读：${rel}"
    fi
    idx=$((idx + step))
  done
  log "抽样结果：成功 ${sample_ok} 个，异常 ${sample_bad} 个"
  [ "${sample_bad}" -eq 0 ] || RESULT=1
fi

# ---------- 3. 数据库转储结构校验 ----------
if [ -f "${BACKUP_DIR}/db.dump" ]; then
  log "校验数据库转储结构（pg_restore --list）"
  if cat "${BACKUP_DIR}/db.dump" | compose exec -T db pg_restore --list >/dev/null 2>&1; then
    log "转储结构校验通过"
  else
    warn "转储结构校验失败，pg_restore 无法读取该归档"
    RESULT=1
  fi
else
  warn "备份目录缺少 db.dump"
  RESULT=1
fi

# ---------- 4. 恢复耗时 ----------
log "测量文件回填耗时"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
start_ts="$(date +%s)"
if command -v rsync >/dev/null 2>&1; then
  rsync -a "${BACKUP_DIR}/files/" "${TMP_DIR}/"
else
  cp -a "${BACKUP_DIR}/files/." "${TMP_DIR}/"
fi
end_ts="$(date +%s)"
file_seconds=$((end_ts - start_ts))
log "文件回填耗时：${file_seconds} 秒"

db_seconds="未测量（加 --with-restore 可实测）"
if [ "${WITH_RESTORE}" -eq 1 ]; then
  log "实测数据库恢复耗时（恢复到临时库）"
  TMP_DB="aiw_verify_$(date -u +%Y%m%d%H%M%S)"
  compose exec -T db createdb -U "${DB_USER}" "${TMP_DB}"
  start_ts="$(date +%s)"
  cat "${BACKUP_DIR}/db.dump" | compose exec -T db pg_restore -U "${DB_USER}" -d "${TMP_DB}" --no-owner --no-privileges
  end_ts="$(date +%s)"
  db_seconds="$((end_ts - start_ts)) 秒"
  log "数据库恢复耗时：${db_seconds}"
  compose exec -T db dropdb -U "${DB_USER}" "${TMP_DB}"
  log "临时数据库 ${TMP_DB} 已删除"
fi

# ---------- 5. 结论 ----------
echo
echo "==================== 备份校验报告 ===================="
echo "备份目录    ：${BACKUP_DIR}"
if [ -f "${BACKUP_DIR}/backup.json" ]; then
  echo "备份元数据  ："
  sed -n '1,20p' "${BACKUP_DIR}/backup.json" | sed 's/^/  /'
fi
echo "清单校验    ：$( [ "${RESULT}" -eq 0 ] && echo 通过 || echo 失败 )"
echo "抽样下载    ：样本 ${SAMPLE} 个"
echo "文件回填耗时：${file_seconds} 秒"
echo "数据库恢复耗时：${db_seconds}"
echo "主密钥      ：不在备份内，需另行恢复"
echo "=========================================================="

if [ "${RESULT}" -eq 0 ]; then
  log "校验通过"
  exit 0
fi
warn "校验未通过，请检查上面的明细"
exit 1