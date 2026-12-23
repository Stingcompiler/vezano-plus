"""حدّ محاولات بسيط على ذاكرة Django المشتركة (مراجعة 2026-12-23 م٩، م١٧، م٢١).

النافذة ثابتة تبدأ من أول محاولة. في الإنتاج الذاكرة جدول في القاعدة، فالحدّ واحد لكل العمّال.
"""

from __future__ import annotations

import hashlib

from django.core.cache import cache


def _key(name: str, subject: str) -> str:
    # بصمة لا الأصل: عنوان الزائر واسم المستخدم لا يُحفظان في الجدول
    return f"rl:{name}:{hashlib.sha256(subject.encode()).hexdigest()[:32]}"


def count(name: str, subject: str) -> int:
    return int(cache.get(_key(name, subject)) or 0)


def hit(name: str, subject: str, window_seconds: int) -> int:
    """يسجّل محاولة ويعيد عددها في النافذة."""
    key = _key(name, subject)
    if cache.add(key, 1, window_seconds):
        return 1
    try:
        return int(cache.incr(key))
    except ValueError:  # انتهى المفتاح بين add وincr
        cache.add(key, 1, window_seconds)
        return 1


def clear(name: str, subject: str) -> None:
    cache.delete(_key(name, subject))
