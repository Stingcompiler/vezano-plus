"""M-06 (د-٢؛ 0005 §٣٠٣): رابط إثبات دفع السوق بسند الصرف في دفتر المشتري — عمودان في جدول قائم
(سياسات RLS والمفتاح المركّب كما هي)."""

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("market", "0016_promotion_requests"),
    ]

    operations = [
        migrations.AddField(
            model_name="marketpayment",
            name="ledger_receipt_id",
            field=models.UUIDField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="marketpayment",
            name="ledger_receipt_number",
            field=models.CharField(blank=True, default="", max_length=40),
        ),
    ]
