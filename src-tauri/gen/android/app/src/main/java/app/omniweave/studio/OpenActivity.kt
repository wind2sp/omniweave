// Omniweave (GPL-3.0-or-later) — the door for files other apps hand over ("Open with" ACTION_VIEW, "Share" ACTION_SEND /
// SEND_MULTIPLE). It has no window: the intent is passed on to MainActivity and this finishes at once.
//
// Why not MainActivity itself: a caller may start the viewer with FLAG_ACTIVITY_CLEAR_TASK (most likely Samsung's
// screenshot thumbnail, 2026-11-28 — the app was in front, the thumbnail was tapped, the screen stayed empty). Android
// then finishes the running MainActivity and creates a new one in the same process, which the Tauri runtime does not
// survive (on the emulator: native abort "pthread_mutex_lock called on a destroyed mutex"; the old page had already
// taken the file, so it was on the recent list after a restart). Passed on from here, MainActivity (singleTask) gets the
// file in onNewIntent when it runs, or starts with it — never re-created by the caller's flags.
//
// The read grant the caller gave this activity is passed on with the intent (data and ClipData, FLAG_GRANT_*); a
// SEND whose EXTRA_STREAM is not in ClipData gets it put there, so the grant covers it. Each hand-over is written to
// logcat (tag "Omniweave") and to cache/received.txt (the last few), which the 정보 screen shows (SharePlugin.received).
package app.omniweave.studio

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import java.io.File

class OpenActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val src = intent
    try {
      if (src != null) {
        val fwd = Intent(src)
        fwd.setClass(this, MainActivity::class.java)
        // the caller's task flags (CLEAR_TASK, MULTIPLE_TASK, NEW_DOCUMENT …) stay behind; the grants go on
        val grants = src.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
        fwd.flags = grants or Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK
        val stream = streamOf(src)
        if (fwd.clipData == null && stream.isNotEmpty()) {
          val clip = ClipData.newRawUri("", stream[0])
          for (u in stream.drop(1)) clip.addItem(ClipData.Item(u))
          fwd.clipData = clip
        }
        note(src, stream)
        startActivity(fwd)
      }
    } catch (e: Exception) {
      Log.e("Omniweave", "open: could not pass the file on: $e")
      record("open error ${e.javaClass.simpleName}: ${e.message}")
    }
    finish()
  }

  @Suppress("DEPRECATION")
  private fun streamOf(i: Intent): List<Uri> {
    val out = ArrayList<Uri>()
    try {
      (i.extras?.get(Intent.EXTRA_STREAM) as? Uri)?.let { out.add(it) }
      (i.extras?.get(Intent.EXTRA_STREAM) as? ArrayList<*>)?.forEach { (it as? Uri)?.let { u -> out.add(u) } }
    } catch (e: Exception) {
      // a stream of another type: nothing to add
    }
    return out
  }

  /** what came in, for the record: action, flags, type, the URIs' authorities (never a file name or path) */
  private fun note(i: Intent, stream: List<Uri>) {
    val uris = ArrayList<Uri>()
    i.data?.let { uris.add(it) }
    uris.addAll(stream)
    i.clipData?.let { c -> for (k in 0 until c.itemCount) c.getItemAt(k).uri?.let { uris.add(it) } }
    val auth = uris.map { it.scheme + "://" + it.authority }.distinct().joinToString(",")
    val line = "in ${i.action?.substringAfterLast('.')} flags=0x${Integer.toHexString(i.flags)} type=${i.type} uris=${uris.distinct().size} from=$auth caller=${referrer?.authority ?: "?"}"
    Log.i("Omniweave", line)
    record(line)
  }

  private fun record(line: String) = recordReceived(this, line)

  companion object {
    /** the last hand-overs and how reading them went (also written from SharePlugin.receivedNote) */
    fun recordReceived(ctx: android.content.Context, line: String) {
      try {
        val f = File(ctx.cacheDir, "received.txt")
        val stamp = java.text.SimpleDateFormat("MM-dd HH:mm:ss", java.util.Locale.ROOT).format(java.util.Date())
        val lines = (if (f.isFile) f.readLines() else listOf()) + "$stamp $line"
        f.writeText(lines.takeLast(12).joinToString("\n") + "\n")
      } catch (e: Exception) {
        Log.w("Omniweave", "record: $e")
      }
    }
  }
}
