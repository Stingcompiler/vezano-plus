"""إعدادات Sting — الخلفية Django/DRF.

المبدأ: الإعدادات الحساسة من البيئة؛ لا أسرار في المستودع (§١٣.٥).
قاعدة البيانات PostgreSQL 16 حصراً — اختبارات العزل والذرّية لا تصح على SQLite (§٥.٤، §٨.٣).
"""

from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlparse

BASE_DIR = Path(__file__).resolve().parent.parent

SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "dev-only-not-a-secret-change-me-32b")
# في الإنتاج يُطفأ DEBUG افتراضاً ويُرفض تشغيله صراحة: كان غياب `DJANGO_DEBUG` يشغّله، ومعه يُقبل
# مفتاح التطوير المنشور في المستودع وهو نفسه مفتاح توقيع JWT (مراجعة 2026-12-23 م١٣)
_PRODUCTION = os.environ.get("STING_ENV", "") == "production"
DEBUG = os.environ.get("DJANGO_DEBUG", "0" if _PRODUCTION else "1") == "1"
if _PRODUCTION and DEBUG:
    msg = "DJANGO_DEBUG=1 مرفوض حين STING_ENV=production"
    raise RuntimeError(msg)
ALLOWED_HOSTS = [
    h for h in os.environ.get("DJANGO_ALLOWED_HOSTS", "localhost,127.0.0.1").split(",") if h
]

# الإنتاج (Render — 0005 §١١٨): لا تشغيل بمفتاح التطوير، والطلب يصل عبر وكيل HTTPS
if not DEBUG:
    if SECRET_KEY.startswith("dev-only"):
        msg = "DJANGO_SECRET_KEY مطلوب في الإنتاج — مفتاح التطوير لا يُقبل"
        raise RuntimeError(msg)
    SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
    SECURE_CONTENT_TYPE_NOSNIFF = True

# كلفة رسائل التحقق (مراجعة 2026-12-23 م٩): سقف لكل عنوان في الساعة، وسقف يومي لكل رسائل الهاتف
STING_CODES_PER_ADDRESS_PER_HOUR = int(os.environ.get("STING_CODES_PER_ADDRESS_PER_HOUR", "30"))
STING_PHONE_CODES_PER_DAY = int(os.environ.get("STING_PHONE_CODES_PER_DAY", "500"))

# الحدود والأقفال مشتركة بين كل العمّال (م٢١): كانت في ذاكرة كل عملية، فيتضاعف كل حدّ بعددها ويُنسى
# عند كل نشر. الجدول تنشئه هجرة core. التطوير والاختبار على الذاكرة المحلية
if _PRODUCTION:
    CACHES = {
        "default": {
            "BACKEND": "django.core.cache.backends.db.DatabaseCache",
            "LOCATION": "sting_cache",
            "OPTIONS": {"MAX_ENTRIES": 50_000},
        }
    }

INSTALLED_APPS = [
    "django.contrib.contenttypes",
    "django.contrib.auth",
    "rest_framework",
    "drf_spectacular",
    "rest_framework_simplejwt.token_blacklist",
    "core",
    "sync",
    "catalog",
    "shifts",
    "parties",
    "sales",
    "inventory",
    "market",
    "stingops",
    # وحدات Sting تُضاف تدريجياً: core, sync, parties, catalog, inventory, sales,
    # purchasing, notifications, marketplace (§٤.١) — لا حزم فارغة قبل الحاجة (§٤.٤).
]

MIDDLEWARE = [
    # تطبيق الحاسوب (Tauri) يطلب /api من أصله المحلي — قبل غيره كي يجيب طلب الاستطلاع OPTIONS مباشرة
    "sting.desktop_cors.DesktopCorsMiddleware",
    "django.middleware.security.SecurityMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
    # PLT-09: قياس p95 حيّ لطلبات /api — عدّاد لا محتوى
    "stingops.metrics.LatencyMiddleware",
    # 0005 §٢٢٩: دولة المستأجر من عنوان طلباته — مرة في الساعة، والعنوان لا يُحفظ
    "stingops.tenant_country.TenantCountryMiddleware",
]

# أصلا تطبيق الحاسوب (ماك ثم ويندوز) — sting/desktop_cors.py
DESKTOP_ORIGINS = frozenset({"tauri://localhost", "http://tauri.localhost"})

ROOT_URLCONF = "sting.urls"
WSGI_APPLICATION = "sting.wsgi.application"


def _database_from_url(url: str) -> dict[str, object]:
    u = urlparse(url)
    if u.scheme not in {"postgres", "postgresql"}:
        msg = "DATABASE_URL يجب أن يكون PostgreSQL — لا يُعتمد محرك آخر (§١٢.١)"
        raise RuntimeError(msg)
    return {
        "ENGINE": "django.db.backends.postgresql",
        "NAME": u.path.lstrip("/") or "sting_dev",
        "USER": u.username or "",
        "PASSWORD": u.password or "",
        "HOST": u.hostname or "",
        "PORT": str(u.port or ""),
        # اتصالات دائمة في الإنتاج تخفّف كلفة فتح اتصال لكل طلب (0 افتراضاً — الاختبارات)
        "CONN_MAX_AGE": int(os.environ.get("DB_CONN_MAX_AGE", "0")),
        "OPTIONS": {"options": "-c timezone=UTC"},
    }


DATABASES = {
    "default": _database_from_url(os.environ.get("DATABASE_URL", "postgresql:///sting_dev")),
}

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
AUTH_USER_MODEL = "core.User"
# اسم المستخدم فريد داخل المستأجر لا عالمياً (§٣.١)؛ الدخول يمرّ بمستأجر + اسم أو بهوية JWT (T0.6)،
# فيُسكَت فحص Django الذي يشترط تفرّداً عالمياً لـ USERNAME_FIELD.
SILENCED_SYSTEM_CHECKS = ["auth.E003"]

LANGUAGE_CODE = "ar"
# يوم العمل بتوقيت المنشأة (مراجعة التقارير R-04 — 0005 §٢٩١): الحفظ في القاعدة UTC دائماً (USE_TZ)،
# و«اليوم» وحدود الأيام (`localdate`، `__date`، `TruncDate`، `make_aware`) وأوقات الملفات بتوقيت
# الخرطوم (UTC+2 بلا توقيت صيفي). لا منطقة لكل منشأة بعد: السوق الأول السودان (المواصفة §١).
TIME_ZONE = "Africa/Khartoum"
USE_I18N = True
USE_TZ = True

REST_FRAMEWORK = {
    "DEFAULT_SCHEMA_CLASS": "drf_spectacular.openapi.AutoSchema",
    "DEFAULT_AUTHENTICATION_CLASSES": ["core.auth.tokens.SessionAuthentication"],
    "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.IsAuthenticated"],
    "DEFAULT_RENDERER_CLASSES": ["rest_framework.renderers.JSONRenderer"],
    "DEFAULT_PARSER_CLASSES": ["rest_framework.parsers.JSONParser"],
    # `?format=` معامل عمل عندنا (صيغة التصدير html/csv) لا اختيار عارض DRF: بدون هذا كان DRF يعيد
    # 404 لـ`?format=html` (لا عارض HTML) فتفشل معاينة كل تصدير (فحص 2026-10-17 F02)
    "URL_FORMAT_OVERRIDE": None,
}

from datetime import timedelta  # noqa: E402

# عقد JWT (§٩.٤): وصول قصير، تجديد مدوّر مع قائمة سوداء، إلغاء بالجلسة.
SIMPLE_JWT = {
    "ACCESS_TOKEN_LIFETIME": timedelta(minutes=15),
    "REFRESH_TOKEN_LIFETIME": timedelta(days=30),
    "ROTATE_REFRESH_TOKENS": True,
    "BLACKLIST_AFTER_ROTATION": True,
    "UPDATE_LAST_LOGIN": False,
    "ALGORITHM": "HS256",
    "SIGNING_KEY": SECRET_KEY,
    "AUTH_HEADER_TYPES": ("Bearer",),
    "USER_ID_FIELD": "id",
    "USER_ID_CLAIM": "user_id",
}

# متحقق PIN: يُقاس على العتاد قبل الاعتماد (§١٩.٢)؛ الطول ٤–٦ حسب إعداد المؤسسة (§٩.١)
PIN_DEFAULT_LENGTH = 6

# البريد (قناة رمز التحقق للبريد — 0005 §١١٧): SMTP لأي مزوّد (Resend، Amazon SES…) من البيئة
EMAIL_HOST = os.environ.get("EMAIL_HOST", "localhost")
EMAIL_PORT = int(os.environ.get("EMAIL_PORT", "587"))
EMAIL_HOST_USER = os.environ.get("EMAIL_HOST_USER", "")
EMAIL_HOST_PASSWORD = os.environ.get("EMAIL_HOST_PASSWORD", "")
EMAIL_USE_TLS = os.environ.get("EMAIL_USE_TLS", "1") == "1"
EMAIL_TIMEOUT = 10

SPECTACULAR_SETTINGS = {
    "TITLE": "Sting Systems API",
    "VERSION": "0.0.0",
    "OAS_VERSION": "3.1.0",
    "SERVE_INCLUDE_SCHEMA": False,
    # 0005 §١٦١ — مخططات الردود المرصودة للعمليات بلا مسلسِل
    "POSTPROCESSING_HOOKS": [
        "drf_spectacular.hooks.postprocess_schema_enums",
        "core.api_contract.postprocess_schema",
    ],
}


# السجلات (مراجعة 2026-11-10 ع-١٤): لم يكن للخادم إعداد سجلات، فأخطاء الطلبات (500) تخرج بلا وقت
# ولا مستوى، وسجلات التطبيق دون WARNING لا تخرج أصلاً. كل شيء إلى stderr — تجمعه الحاوية
# (`docker compose logs api worker`) — بوقت ومستوى واسم المسجِّل، وأثر الاستثناء كاملاً.
# لا يُسجَّل جسم طلب ولا ترويسة: لا رموز ولا بيانات عملاء في السجل.
LOG_LEVEL = os.environ.get("STING_LOG_LEVEL", "INFO").upper()
LOGGING: dict[str, object] = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {
        "line": {
            "format": "%(asctime)s %(levelname)s %(name)s: %(message)s",
            "datefmt": "%Y-%m-%dT%H:%M:%S%z",
        },
    },
    "handlers": {
        "stderr": {"class": "logging.StreamHandler", "formatter": "line"},
    },
    "root": {"handlers": ["stderr"], "level": LOG_LEVEL},
    "loggers": {
        # أخطاء الطلبات بأثرها؛ 4xx المتوقعة (403، 404) لا تملأ السجل
        "django.request": {"level": "ERROR"},
        "django.security": {"level": "WARNING"},
        # خادم التطوير يطبع سطراً لكل طلب بنفسه
        "django.server": {"propagate": False, "handlers": ["stderr"], "level": "INFO"},
    },
}

# تعليمات الدفع التي يراها التاجر في ORG-07 (مراجعة 2026-10-19، بند 10): JSON من
# {"bank": "...", "account": "...", "holder": "..."}. غير مضبوط = لا بطاقة تحويل (لا حساب مخترع).
PAYMENT_INSTRUCTIONS = os.environ.get("STING_PAYMENT_INSTRUCTIONS", "")

# متجر التطبيقات (0005 §٢١٥): ملفات التثبيت في تخزين خاص لا يخدمه الويب مباشرة؛ على OVH مجلد
# دائم (`app_releases` في docker-compose) فلا تضيع الملفات بإعادة إنشاء الحاوية.
APP_STORE_ROOT = Path(
    os.environ.get("STING_APP_STORE_ROOT", str(BASE_DIR / "private-app-releases"))
)
APP_STORE_MAX_BYTES = 512 * 1024 * 1024
# مراجعة 2026-11-08: سقف مجموع المثبِّتات، وفراغ يبقى على القرص المشترك مع قواعد البيانات
APP_STORE_TOTAL_MAX_BYTES = int(os.environ.get("STING_APP_STORE_TOTAL_MAX_BYTES", 6 * 1024**3))
APP_STORE_DISK_RESERVE_BYTES = int(
    os.environ.get("STING_APP_STORE_DISK_RESERVE_BYTES", 5 * 1024**3)
)
# تحليلات الزوار (0005 §٢١٩): قاعدة DB-IP Lite للدولة (CC BY 4.0) تُنزَّل في صورة الخادم؛ غيابها يجعل
# الدولة «غير معروفة» ولا يوقف العدّ
GEOIP_DB = Path(os.environ.get("STING_GEOIP_DB") or BASE_DIR / "geo" / "dbip-country-lite.mmdb")
ANALYTICS_RETENTION_DAYS = int(os.environ.get("STING_ANALYTICS_RETENTION_DAYS", 400))
