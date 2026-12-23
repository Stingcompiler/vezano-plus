from django.db import migrations

# مراجعة 2026-12-23 م٢١: جدول ذاكرة Django المشتركة (`DatabaseCache`) — نفس ما ينشئه createcachetable،
# في هجرة حتى لا يحتاج النشر أمراً إضافياً. بلا بيانات مستأجر: عدّادات حدود وأقفال بمفاتيح مُجزّأة.
SQL = """
CREATE TABLE IF NOT EXISTS sting_cache (
    cache_key varchar(255) NOT NULL PRIMARY KEY,
    value text NOT NULL,
    expires timestamp with time zone NOT NULL
);
CREATE INDEX IF NOT EXISTS sting_cache_expires ON sting_cache (expires);
GRANT SELECT, INSERT, UPDATE, DELETE ON sting_cache TO sting_app;
"""


class Migration(migrations.Migration):
    dependencies = [("core", "0046_trial_end_for_converted")]
    operations = [migrations.RunSQL(SQL, reverse_sql="DROP TABLE IF EXISTS sting_cache;")]
