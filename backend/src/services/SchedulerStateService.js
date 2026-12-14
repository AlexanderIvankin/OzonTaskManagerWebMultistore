// src/services/SchedulerStateService.js
//
// Персистентное состояние per-store планировщика (store-N.db → scheduler_state).
// Ключи — произвольные, значения — строки. Основной сценарий:
//   isDoneToday(storeId, 'promotionCleaner') → true/false
//   markDoneToday(storeId, 'promotionCleaner') → записать сегодняшнюю дату
//
// Зачем: in-memory gate (createDailyGate) сбрасывается при рестарте →
// тяжёлые daily-задачи перезапускаются на каждом рестарте, даже если
// уже успешно отработали сегодня.

const { getStoreDB } = require('../config/database');

const TIMEZONE = process.env.TIMEZONE || 'Europe/Moscow';

/** Сегодняшняя дата в TIMEZONE проекта, формат YYYY-MM-DD. */
function todayLocalKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

class SchedulerStateService {
  /** Прочитать value по ключу (или null). */
  static async getValue(storeId, key) {
    try {
      const db = getStoreDB(storeId);
      const row = await db.get(
        'SELECT value FROM scheduler_state WHERE key = ?',
        key
      );
      return row ? row.value : null;
    } catch (err) {
      console.warn(
        `[SchedulerState][store ${storeId}] getValue(${key}):`,
        err.message
      );
      return null;
    }
  }

  /** Записать value по ключу (upsert). */
  static async setValue(storeId, key, value) {
    try {
      const db = getStoreDB(storeId);
      await db.run(
        `INSERT INTO scheduler_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
        key, String(value), Date.now()
      );
      return true;
    } catch (err) {
      console.warn(
        `[SchedulerState][store ${storeId}] setValue(${key}):`,
        err.message
      );
      return false;
    }
  }

  /**
   * Задача уже успешно выполнена сегодня?
   * Сравниваем сохранённый YYYY-MM-DD с сегодняшним в TIMEZONE.
   */
  static async isDoneToday(storeId, key) {
    const last = await this.getValue(storeId, key);
    if (!last) return false;
    return last === todayLocalKey();
  }

  /** Отметить задачу как успешно выполненную сегодня. */
  static async markDoneToday(storeId, key) {
    return this.setValue(storeId, key, todayLocalKey());
  }
}

module.exports = SchedulerStateService;