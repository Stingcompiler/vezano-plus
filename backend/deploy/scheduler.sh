#!/usr/bin/env bash
# المهام المجدولة على الخادم الخاص (0005 §١٤٠) — حلقة بسيطة بتوقيت UTC بلا cron داخل الحاوية:
#   01:00 النسخة الليلية لقاعدة البيانات (backup.sh)، ثم حذف الزيارات الأقدم من 13 شهراً (0005 §٢١٩)
#   13:00 نسخة ثانية: أقصى ما يُفقد 12 ساعة لا 24 (مراجعة 2026-12-23 م٢٠)
#   04:00 GROW-01/02 (grow_compute) = 06:00 بتوقيت الخرطوم، فيصدق «الفحص التالي غداً 6 ص»
#   كل ساعة: فحص ذاتي للنسخ والقرص مع تنبيه بالبريد (ops_selfcheck؛ 0005 §١٤٨)
#   دائماً: موزّع الإشعارات الفورية (push_dispatch --loop؛ 0005 §٢١٦) — يُعاد تشغيله إن توقّف
set -u
push_pid=""
start_push() {
  uv run --no-sync python manage.py push_dispatch --loop &
  push_pid=$!
}
start_push
last_backup=""
last_midday=""
last_grow=""
last_check=""
while true; do
  if ! kill -0 "$push_pid" 2>/dev/null; then
    echo "push_dispatch stopped — restarting"
    start_push
  fi
  day=$(date -u +%F)
  hour=$(date -u +%H)
  if [ "$hour" = "01" ] && [ "$last_backup" != "$day" ]; then
    /app/deploy/backup.sh || echo "backup failed"
    uv run --no-sync python manage.py analytics_prune || echo "analytics_prune failed"
    last_backup=$day
  fi
  if [ "$hour" = "13" ] && [ "$last_midday" != "$day" ]; then
    BACKUP_NOTE="pg_dump custom — نسخة النهار" /app/deploy/backup.sh || echo "midday backup failed"
    last_midday=$day
  fi
  if [ "$hour" = "04" ] && [ "$last_grow" != "$day" ]; then
    uv run --no-sync python manage.py grow_compute || echo "grow_compute failed"
    last_grow=$day
  fi
  hour_key="$day-$hour"
  if [ "$last_check" != "$hour_key" ]; then
    uv run --no-sync python manage.py ops_selfcheck || echo "selfcheck failed"
    last_check=$hour_key
  fi
  sleep 60
done
