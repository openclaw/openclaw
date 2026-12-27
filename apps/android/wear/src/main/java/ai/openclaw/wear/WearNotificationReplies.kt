package ai.openclaw.wear

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.util.Log
import androidx.core.database.sqlite.transaction
import java.io.File
import java.util.concurrent.TimeUnit

/** Text and notification to recover if an accepted reply fails after the watch process exits. */
internal class WearNotificationReplies(
  private val context: Context,
) {
  private val file = File(context.noBackupFilesDir, "notification-replies.db")
  private val db by lazy {
    SQLiteDatabase.openOrCreateDatabase(file, null).apply {
      execSQL(
        """CREATE TABLE IF NOT EXISTS pending (
          run TEXT NOT NULL, phone TEXT NOT NULL, session TEXT NOT NULL, route TEXT NOT NULL,
          tag TEXT NOT NULL, reply TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (run, phone, session, route))""",
      )
    }
  }
  private val cleanup by lazy {
    PendingIntent.getBroadcast(context, 0, Intent(context, WearReplyReceiver::class.java).setAction(CLEANUP), PendingIntent.FLAG_IMMUTABLE)
  }

  @Synchronized
  fun remember(
    attempt: WearSendAttempt,
    tag: String,
  ): Boolean =
    access {
      execSQL(
        "INSERT OR REPLACE INTO pending (run, phone, session, route, tag, reply, expires) VALUES (?, ?, ?, ?, ?, ?, ?)",
        arrayOf<Any>(attempt.idempotencyKey, attempt.phoneNodeId, attempt.sessionKey, attempt.gatewayRoute.orEmpty(), tag, attempt.message, System.currentTimeMillis() + TimeUnit.DAYS.toMillis(2)),
      )
      expireAndSchedule()
    } != null

  fun rememberDraft(
    attempt: WearSendAttempt,
    tag: String,
  ): Boolean = remember(attempt.copy(idempotencyKey = "draft:${attempt.idempotencyKey}"), tag)

  fun resolveDraft(
    inputId: String,
    phone: String,
    session: String,
    route: String?,
    remove: Boolean = true,
  ): Pending? = resolve("draft:$inputId", phone, session, route, remove)

  data class Pending(
    val tag: String,
    val text: String,
  )

  @Synchronized
  fun pendingRunIds(
    phone: String,
    session: String,
  ): List<String> {
    if (!file.exists()) return emptyList()
    return access {
      rawQuery("SELECT run FROM pending WHERE phone = ? AND session = ? AND run NOT LIKE 'draft:%'", arrayOf(phone, session)).use { cursor ->
        buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
      }
    }.orEmpty()
  }

  @Synchronized
  fun resolve(
    runId: String,
    phone: String,
    session: String,
    route: String?,
    remove: Boolean = true,
  ): Pending? {
    val where = "run = ? AND phone = ? AND session = ? AND (route = '' OR route = ?)"
    val args = arrayOf(runId, phone, session, route.orEmpty())
    return access {
      transaction {
        deleteExpired()
        val pending =
          rawQuery("SELECT tag, reply FROM pending WHERE $where", args).use {
            if (it.moveToFirst()) Pending(it.getString(0), it.getString(1)) else null
          }
        if (remove) delete("pending", where, args)
        pending
      }
    }
  }

  @Synchronized
  fun expireAndSchedule() {
    if (!file.exists()) return
    access {
      deleteExpired()
      val next = DatabaseUtils.longForQuery(this, "SELECT COALESCE(MIN(expires), 0) FROM pending", null)
      val alarms = context.getSystemService(AlarmManager::class.java)
      if (next == 0L) alarms.cancel(cleanup) else alarms.set(AlarmManager.RTC, next, cleanup)
    }
  }

  private fun SQLiteDatabase.deleteExpired() = delete("pending", "expires <= ?", arrayOf(System.currentTimeMillis().toString()))

  private inline fun <T> access(block: SQLiteDatabase.() -> T): T? =
    try {
      db.block()
    } catch (error: SQLiteException) {
      Log.w("OpenClawWear", "Could not access pending notification replies", error)
      null
    }

  companion object {
    const val CLEANUP = "ai.openclaw.wear.EXPIRE_NOTIFICATION_REPLIES"
  }
}
