package local.flimmer.app

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import kotlin.concurrent.thread

@InvokeArg
class InstallArgs {
  lateinit var path: String
}

/**
 * Hands a checked APK (server/src/update.rs) to Android's installer. Only a file with this app's package name and
 * signature gets there, so nobody is asked to install something else under Flimmer's name.
 */
@TauriPlugin
class UpdatePlugin(private val activity: Activity) : Plugin(activity) {
  /** The installer reads the file through the FileProvider, which cannot reach the app's data folder itself. */
  private val shared = File(activity.cacheDir, "updates")

  private fun answer(invoke: Invoke) {
    invoke.resolve(JSObject().put("value", activity.packageManager.canRequestPackageInstalls()))
  }

  @Command
  fun allowed(invoke: Invoke) = answer(invoke)

  /** Opens "Install unknown apps" for Flimmer. */
  @Command
  fun ask(invoke: Invoke) {
    val page = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
    open(invoke, page, "asked")
  }

  @ActivityCallback
  fun asked(invoke: Invoke, @Suppress("UNUSED_PARAMETER") result: ActivityResult) = answer(invoke)

  /** Answers when the user is back and this version still runs; a finished update ends the process instead. */
  @Command
  fun install(invoke: Invoke) {
    val file = File(invoke.parseArgs(InstallArgs::class.java).path)
    thread {
      try {
        if (!isFlimmer(file)) {
          invoke.reject("the APK is not signed like this app")
          return@thread
        }
        shared.deleteRecursively()
        val copy = file.copyTo(File(shared, file.name))
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", copy)
        val intent = Intent(Intent.ACTION_VIEW)
          .setDataAndType(uri, "application/vnd.android.package-archive")
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.runOnUiThread { open(invoke, intent, "installed") }
      } catch (e: Exception) {
        invoke.reject("the APK cannot be handed over: ${e.message}")
      }
    }
  }

  @ActivityCallback
  fun installed(invoke: Invoke, @Suppress("UNUSED_PARAMETER") result: ActivityResult) {
    thread { shared.deleteRecursively() }
    invoke.resolve(JSObject())
  }

  private fun open(invoke: Invoke, intent: Intent, callback: String) {
    try {
      startActivityForResult(invoke, intent, callback)
    } catch (e: Exception) {
      invoke.reject("Android does not open it: ${e.message}")
    }
  }

  @Suppress("DEPRECATION")
  private fun isFlimmer(file: File): Boolean {
    val pm = activity.packageManager
    var flags = PackageManager.GET_SIGNATURES
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) flags = flags or PackageManager.GET_SIGNING_CERTIFICATES
    val apk = pm.getPackageArchiveInfo(file.path, flags) ?: return false
    val own = signers(pm.getPackageInfo(activity.packageName, flags))
    return apk.packageName == activity.packageName && own.isNotEmpty() && signers(apk) == own
  }

  @Suppress("DEPRECATION")
  private fun signers(info: PackageInfo): Set<Signature> {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      // Android 9 leaves this empty for files; the old field has the same certificate then.
      info.signingInfo?.apkContentsSigners?.let { if (it.isNotEmpty()) return it.toSet() }
    }
    return info.signatures?.toSet() ?: emptySet()
  }
}
