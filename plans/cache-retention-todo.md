# پیگیری آینده: مدیریت حجم `.ticktick/cache` و `.ticktick/backups`

در ممیزی Vault زندهٔ ویندوز (`e:\puria\Obsidian Vault`) مشخص شد پوشهٔ `.ticktick` به **۹,۰۹۴ فایل / ۱,۸۴۳.۷۴ مگابایت** رسیده است:

- **`.ticktick/cache/`**: `1,911` فایل — **`1,494.03 MB`** (عمدتاً اسنپ‌شات‌های تکراری `full-cache.json.previous-<timestamp>` با حجم حدود `0.84 MB` هر کدام)
- **`.ticktick/backups/`**: `7,170` فایل — **`349.71 MB`**
- **`.ticktick/journal/`** و **`.ticktick/reports/`**: جمعاً `13` فایل (`0 MB`)

## وضعیت فعلی
- در پلاگین `GDrive Direct Sync`، دو مسیر `.ticktick/cache` و `.ticktick/backups` به‌صورت موقت در `extraExcludes` قرار گرفته‌اند تا حجم سینک و مصرف حافظهٔ گوشی بالا نرود.
- هیچ فایلی از `.ticktick` حذف یا تغییر داده نشده است.

## کار پیشنهادی برای بعد در `ticktick-bridge`
1. افزودن سیاست نگهداری (Retention Policy) برای `full-cache.json.previous-*` (مثلاً نگهداری حداکثر ۳ یا ۵ نسخهٔ آخر به‌جای هزاران نسخه).
2. محدودکردن تعداد/سن فایل‌های `.ticktick/backups/` (یا فشرده‌سازی دوره‌ای و حذف نسخه‌های منقضی با تأیید).
3. افزودن تنظیم قابل‌مشاهدهٔ `maxCacheSnapshots` و `maxBackupCount` در تنظیمات `ticktick-bridge`.
