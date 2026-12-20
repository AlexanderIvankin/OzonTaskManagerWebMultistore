const { getStoreDB } = require('../config/database');

/**
 * Назначения заказов (store-N.db).
 *
 * Все методы принимают storeId первым аргументом.
 * JOIN с users делается через схему 'usersdb' (ATTACH users.db).
 */
class Assignment {
  /**
   * Назначить заказ сотруднику.
   * UPSERT сохраняет earnings_revoked_at — защита от двойного списания.
   *
   * @param {object} [opts]
   *   photoRequired             — snapshot user_stores.require_order_photo
   *   photoStaffApprovalRequired — snapshot user_stores.require_order_photo_staff_approval
   */
  static async assign(storeId, orderId, userId, opts = {}) {
    const db = getStoreDB(storeId);
    const photoRequired = opts.photoRequired ? 1 : 0;
    const photoStaffApprovalRequired = opts.photoStaffApprovalRequired ? 1 : 0;
    // ВАЖНО: completed НЕ перезаписывается. Иначе повторное назначение
    // (когда заказ уже завершён, но Ozon пропагирует статус, или кэш
    // списка ещё отдаёт его) перетрёт completed → assigned, и заказ
    // «потеряется» для CompletedOrders (earnings_history останется без
    // matching assignment). См. инцидент 86447867-0233-3 (20.12).
    await db.run(
      `INSERT INTO assignments
         (order_id, user_id, assigned_at, status,
          photo_required, photo_staff_approval_required)
       VALUES (?, ?, ?, 'assigned', ?, ?)
       ON CONFLICT(order_id) DO UPDATE SET
         user_id = excluded.user_id,
         assigned_at = excluded.assigned_at,
         status = CASE
           WHEN assignments.status = 'completed' THEN 'completed'
           ELSE 'assigned'
         END,
         photo_required = excluded.photo_required,
         photo_staff_approval_required = excluded.photo_staff_approval_required`,
      orderId, userId, Date.now(), photoRequired, photoStaffApprovalRequired
    );
  }

  /**
   * Завершить заказ + сохранить «слепок» (order_amount, offer_ids, products_json).
   */
  static async complete(storeId, orderId, { orderAmount = null, products = null } = {}) {
    const db = getStoreDB(storeId);
    const list = Array.isArray(products) ? products : null;

    const offerIds = list
      ? Array.from(
        new Set(
          list.map((p) => String(p.offer_id || '').trim()).filter(Boolean)
        )
      ).join(' ')
      : null;

    const productsJson = list
      ? JSON.stringify(
        list.map((p) => ({
          offer_id: p.offer_id || null,
          name: p.name || null,
          quantity: p.quantity || 1,
        }))
      )
      : null;

    const result = await db.run(
      `UPDATE assignments
       SET status = 'completed', completed_at = ?,
           order_amount = ?, offer_ids = ?, products_json = ?
       WHERE order_id = ? AND status = 'assigned'`,
      Date.now(),
      orderAmount === undefined ? null : orderAmount,
      offerIds,
      productsJson,
      orderId
    );

    if (!result || result.changes === 0) {
      // Assignment не найден в статусе 'assigned' — его удалили параллельно
      // (cleanExpiredAssignments/увольнение). Молча терять заказ нельзя:
      // сотрудник уже увидел "успешно завершён", а в БД статус не изменился.
      throw new Error(
        `Assignment.complete: заказ ${orderId} не найден в статусе 'assigned' ` +
        `(возможно, был снят параллельно)`
      );
    }
  }

  /**
   * АТОМАРНО «забронировать» отмену заработка (идемпотентность).
   */
  static async claimEarningsRevocation(storeId, orderId, userId, amount, reason = null) {
    const db = getStoreDB(storeId);
    const result = await db.run(
      `UPDATE assignments
       SET earnings_revoked_at = ?, earnings_revoked_amount = ?, earnings_revoke_reason = ?
       WHERE order_id = ? AND user_id = ? AND earnings_revoked_at IS NULL`,
      Date.now(), amount, reason, orderId, userId
    );
    return result.changes === 1;
  }

  static async cancel(storeId, orderId, userId) {
    const db = getStoreDB(storeId);
    const assignment = await db.get(
      'SELECT * FROM assignments WHERE order_id = ? AND user_id = ? AND status = "assigned"',
      orderId, userId
    );
    if (!assignment) throw new Error('Order not found or already completed');
    await db.run('DELETE FROM assignments WHERE order_id = ?', orderId);
  }

  static async autoCancel(storeId, orderId) {
    const db = getStoreDB(storeId);
    await db.run('DELETE FROM assignments WHERE order_id = ?', orderId);
  }

  static async getActiveOrders(storeId, userId) {
    const db = getStoreDB(storeId);
    return db.all(
      `SELECT order_id, assigned_at FROM assignments
       WHERE user_id = ? AND status = "assigned"
       ORDER BY assigned_at`,
      userId
    );
  }

  static async getActiveOrdersCount(storeId, userId) {
    const db = getStoreDB(storeId);
    const row = await db.get(
      `SELECT COUNT(*) as count FROM assignments
       WHERE user_id = ? AND status = "assigned"`,
      userId
    );
    return row ? row.count : 0;
  }

  static async isAssignedToUser(storeId, orderId, userId) {
    const db = getStoreDB(storeId);
    const row = await db.get(
      `SELECT 1 FROM assignments
       WHERE order_id = ? AND user_id = ? AND status = "assigned"`,
      orderId, userId
    );
    return !!row;
  }

  /**
   * Все активные назначения магазина.
   * user_name тянем из usersdb.users через ATTACH.
   */
  static async getAllActive(storeId) {
    const db = getStoreDB(storeId);
    return db.all(
      `SELECT a.order_id, a.user_id, u.name AS user_name, a.assigned_at
       FROM assignments a
       LEFT JOIN usersdb.users u ON u.id = a.user_id
       WHERE a.status = 'assigned'
       ORDER BY a.assigned_at`
    );
  }

  static async getByOrderId(storeId, orderId) {
    const db = getStoreDB(storeId);
    return db.get('SELECT * FROM assignments WHERE order_id = ?', orderId);
  }

  static async getCompletedOrders(storeId, userId) {
    const db = getStoreDB(storeId);
    return db.all(
      `SELECT order_id, completed_at FROM assignments
       WHERE user_id = ? AND status = "completed"`,
      userId
    );
  }

  /**
 * Snapshot фото-флагов заказа + актуальное количество фото.
 * Используется в OrderService.finishOrder (gate) и в UI админки.
 */
  static async getPhotoState(storeId, orderId, userId = null) {
    const db = getStoreDB(storeId);
    const params = [orderId];
    let sql = `SELECT photo_required, photo_staff_approval_required,
                      photo_approved_at, photo_approved_by, user_id
               FROM assignments WHERE order_id = ?`;
    if (userId) {
      sql += ' AND user_id = ?';
      params.push(userId);
    }
    const a = await db.get(sql, ...params);
    if (!a) return null;

    const photoRow = await db.get(
      'SELECT COUNT(*) AS cnt FROM order_photos WHERE order_id = ?',
      orderId
    );
    return {
      required: !!a.photo_required,
      staffApprovalRequired: !!a.photo_staff_approval_required,
      approvedAt: a.photo_approved_at || null,
      approvedBy: a.photo_approved_by || null,
      photoCount: photoRow ? photoRow.cnt : 0,
      userId: a.user_id,
    };
  }

  /**
 * Batch-версия getPhotoState: для массива orderId одним заходом.
 * Используется в buildActiveOrders / buildCompletedOrdersAwaitingDeliver,
 * чтобы не делать N+1 запросов.
 * @returns {Map<string, { required, staffApprovalRequired, approvedAt, photoCount }>}
 */
  static async getPhotoStatesBatch(storeId, orderIds) {
    const result = new Map();
    if (!Array.isArray(orderIds) || !orderIds.length) return result;
    const db = getStoreDB(storeId);
    const placeholders = orderIds.map(() => '?').join(',');

    const assigns = await db.all(
      `SELECT order_id, photo_required, photo_staff_approval_required, photo_approved_at
       FROM assignments WHERE order_id IN (${placeholders})`,
      ...orderIds
    );
    const photos = await db.all(
      `SELECT order_id, COUNT(*) AS cnt FROM order_photos
       WHERE order_id IN (${placeholders}) GROUP BY order_id`,
      ...orderIds
    );
    const countMap = new Map(photos.map((p) => [p.order_id, Number(p.cnt) || 0]));

    for (const a of assigns) {
      result.set(a.order_id, {
        required: !!a.photo_required,
        staffApprovalRequired: !!a.photo_staff_approval_required,
        approvedAt: a.photo_approved_at || null,
        photoCount: countMap.get(a.order_id) || 0,
      });
    }
    return result;
  }

  /**
   * Завершённые заказы с фильтрами и пагинацией.
   * JOIN с usersdb.users для user_name.
   */
  static async getCompletedOrdersPaged(storeId, {
    userId = null,
    days = null,
    limit = 25,
    offset = 0,
    orderId = null,
    offerId = null,
  } = {}) {
    const db = getStoreDB(storeId);

    const where = ["a.status = 'completed'"];
    const params = [];

    if (userId) { where.push('a.user_id = ?'); params.push(userId); }
    if (days) {
      where.push('a.completed_at >= ?');
      params.push(Date.now() - days * 24 * 60 * 60 * 1000);
    }
    if (orderId) {
      where.push("a.order_id LIKE ? ESCAPE '\\'");
      params.push(`%${String(orderId).replace(/[\\%_]/g, '\\$&')}%`);
    }
    if (offerId) {
      where.push("a.offer_ids LIKE ? ESCAPE '\\'");
      params.push(`%${String(offerId).replace(/[\\%_]/g, '\\$&')}%`);
    }
    const whereSql = where.join(' AND ');

    const totalRow = await db.get(
      `SELECT COUNT(*) AS count FROM assignments a WHERE ${whereSql}`,
      ...params
    );
    const total = totalRow ? totalRow.count : 0;

    let sql = `
      SELECT a.order_id, a.completed_at, a.user_id, u.name AS user_name,
             a.order_amount, a.offer_ids, a.products_json,
        (SELECT COALESCE(SUM(amount), 0)
           FROM earnings_history eh
          WHERE eh.order_id = a.order_id AND eh.user_id = a.user_id) AS amount,
        (SELECT COUNT(*)
           FROM order_photos op
          WHERE op.order_id = a.order_id) AS photo_count
      FROM assignments a
      LEFT JOIN usersdb.users u ON u.id = a.user_id
      WHERE ${whereSql}
      ORDER BY a.completed_at DESC
    `;
    if (limit !== 'all') {
      sql += ' LIMIT ? OFFSET ?';
      params.push(limit, offset);
    }
    const rows = await db.all(sql, ...params);

    const items = rows.map((row) => {
      let products = null;
      if (row.products_json) {
        try { products = JSON.parse(row.products_json); } catch { products = null; }
      }
      return {
        order_id: row.order_id,
        completed_at: row.completed_at,
        user_id: row.user_id,
        user_name: row.user_name,
        order_amount:
          row.order_amount === null || row.order_amount === undefined
            ? null
            : Number(row.order_amount),
        amount: Number(row.amount) || 0,
        offer_ids: row.offer_ids || null,
        products,
        photo_count: Number(row.photo_count) || 0,
      };
    });

    return {
      items,
      total,
      hasMore: limit === 'all' ? false : offset + items.length < total,
    };
  }
}

module.exports = Assignment;