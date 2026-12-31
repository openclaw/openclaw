package ai.openclaw.app.voice

import ai.openclaw.app.SecurePrefs
import android.icu.text.ListFormatter
import android.os.StatFs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.HashingSink
import okio.blackholeSink
import okio.buffer
import okio.source
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.Locale
import java.util.zip.GZIPInputStream

@Serializable
internal data class DictationCatalog(
  val modelBaseUrl: String,
  val vocabulary: String = "",
  val voiceDetector: Asset,
  val packs: Map<String, Asset>,
  val languages: Map<String, Language>,
) {
  @Serializable
  data class Asset(
    val file: String,
    val bytes: Long,
    val sha256: String,
  )

  @Serializable
  data class Language(
    val pack: String,
    val code: String,
  )

  fun language(locale: Locale): Language? {
    val tag = locale.toLanguageTag().substringBefore('-')
    return sequenceOf("$tag-${locale.script}", "$tag-${locale.country}", tag).firstNotNullOfOrNull(languages::get)
  }

  fun languageNames(
    pack: String,
    locale: Locale,
  ): String {
    val tags = languages.filter { (tag, language) -> language.pack == pack && '-' !in tag }.keys
    return ListFormatter.getInstance(locale).format(tags.map { Locale.forLanguageTag(it).getDisplayLanguage(locale) }.sorted())
  }

  companion object {
    private val json = Json { ignoreUnknownKeys = true }

    fun parse(text: String): DictationCatalog = json.decodeFromString(text)
  }
}

internal enum class DictationPackFailure {
  Interrupted,
  Storage,
}

internal sealed interface DictationPackState {
  data class NotDownloaded(
    val bytesLeft: Long,
    val failure: DictationPackFailure? = null,
  ) : DictationPackState

  data class Downloading(
    val percent: Int,
  ) : DictationPackState

  data class Downloaded(
    val bytes: Long,
  ) : DictationPackState
}

internal class DictationPacks(
  val catalog: DictationCatalog,
  val engineIncluded: Boolean,
  private val directory: File,
  private val prefs: SecurePrefs,
  private val scope: CoroutineScope,
  private val freeBytes: () -> Long = { StatFs(directory.parent).availableBytes },
) {
  data class Files(
    val model: File,
    val voiceDetector: File,
    val languageCode: String,
    val vocabulary: String,
  )

  private val client = OkHttpClient()
  private val storage = Mutex()
  private val downloads = mutableMapOf<String, Job>()
  private val _states = MutableStateFlow(catalog.packs.keys.associateWith { storedState(it) })
  val states: StateFlow<Map<String, DictationPackState>> = _states.asStateFlow()

  init {
    scope.launch(Dispatchers.IO) {
      storage.withLock {
        val current = (catalog.packs.values + catalog.voiceDetector).flatMap { listOf(installed(it), partial(it)) }.toSet()
        directory.listFiles()?.filterNot(current::contains)?.forEach(File::delete)
      }
    }
  }

  fun currentPack(): String? = catalog.language(Locale.getDefault())?.pack.takeIf { engineIncluded }

  fun readyFiles(): Files? {
    if (!engineIncluded || !prefs.onDeviceDictation.value) return null
    val language = catalog.language(Locale.getDefault()) ?: return null
    if (!isInstalled(language.pack)) return null
    return Files(installed(catalog.packs.getValue(language.pack)), installed(catalog.voiceDetector), language.code, catalog.vocabulary)
  }

  fun packToOffer(): String? {
    if (!prefs.onDeviceDictation.value) return null
    val pack = currentPack()?.takeUnless(::isInstalled) ?: return null
    if (pack in prefs.acceptedDictationPacks) {
      download(pack)
      return null
    }
    return pack.takeUnless { it in prefs.offeredDictationPacks }
  }

  fun answerOffer(
    pack: String,
    accepted: Boolean,
  ) {
    prefs.offeredDictationPacks += pack
    if (accepted) download(pack)
  }

  @Synchronized
  fun download(pack: String) {
    if (downloads[pack]?.isActive == true || isInstalled(pack)) return
    prefs.offeredDictationPacks += pack
    prefs.acceptedDictationPacks += pack
    setState(pack, DictationPackState.Downloading(0))
    downloads[pack] =
      scope.launch(Dispatchers.IO) {
        storage.withLock {
          val failure =
            try {
              fetch(pack)
              null
            } catch (_: IOException) {
              if (freeBytes() < spaceNeeded(pack)) DictationPackFailure.Storage else DictationPackFailure.Interrupted
            }
          refreshStates(pack, failure)
        }
      }
  }

  @Synchronized
  fun remove(pack: String) {
    prefs.acceptedDictationPacks -= pack
    val download = downloads.remove(pack)
    scope.launch(Dispatchers.IO) {
      download?.cancelAndJoin()
      storage.withLock {
        delete(catalog.packs.getValue(pack))
        if (catalog.packs.values.none { installed(it).exists() || partial(it).exists() }) delete(catalog.voiceDetector)
        refreshStates(pack)
      }
    }
  }

  private suspend fun fetch(pack: String) {
    if (!directory.isDirectory && !directory.mkdirs()) throw IOException("Dictation storage is unavailable")
    if (freeBytes() < spaceNeeded(pack)) throw IOException("Not enough storage")
    val assets = assets(pack)
    val total = assets.sumOf { it.bytes }
    assets.forEachIndexed { index, asset ->
      if (installed(asset).exists()) return@forEachIndexed
      val completed = assets.take(index).sumOf { it.bytes }
      receive(asset) { received -> setState(pack, DictationPackState.Downloading(((completed + received) * 100 / total).toInt())) }
      install(asset)
    }
  }

  private suspend fun receive(
    asset: DictationCatalog.Asset,
    onProgress: (Long) -> Unit,
  ) {
    val partial = partial(asset)
    var received = partial.length()
    if (received == asset.bytes) return
    val request =
      Request
        .Builder()
        .url(catalog.modelBaseUrl + asset.file)
        .header("Accept-Encoding", "identity")
        .header("Range", "bytes=$received-")
        .build()
    client.newCall(request).execute().use { response ->
      if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
      val resumes = response.code == 206
      if (!resumes) received = 0
      FileOutputStream(partial, resumes).use { output ->
        val input = response.body.byteStream()
        val buffer = ByteArray(64 * 1024)
        while (received < asset.bytes) {
          currentCoroutineContext().ensureActive()
          val count = input.read(buffer, 0, minOf(buffer.size.toLong(), asset.bytes - received).toInt())
          if (count < 0) throw IOException("Download ended early")
          output.write(buffer, 0, count)
          received += count
          onProgress(received)
        }
      }
    }
  }

  private fun install(asset: DictationCatalog.Asset) {
    val partial = partial(asset)
    val hash = HashingSink.sha256(blackholeSink())
    partial.source().buffer().use { it.readAll(hash) }
    if (hash.hash.hex() != asset.sha256) {
      partial.delete()
      throw IOException("Checksum mismatch")
    }
    val unpacked = File(directory, "${asset.sha256}.tmp")
    GZIPInputStream(partial.inputStream()).use { input ->
      FileOutputStream(unpacked).use { output ->
        input.copyTo(output)
        output.fd.sync()
      }
    }
    if (!unpacked.renameTo(installed(asset))) throw IOException("Could not install the voice pack")
    partial.delete()
  }

  private fun storedState(
    pack: String,
    failure: DictationPackFailure? = null,
  ): DictationPackState =
    if (isInstalled(pack)) {
      DictationPackState.Downloaded(assets(pack).sumOf { it.bytes })
    } else {
      val interrupted = DictationPackFailure.Interrupted.takeIf { partial(catalog.packs.getValue(pack)).exists() }
      DictationPackState.NotDownloaded(missing(pack).sumOf { it.bytes - partial(it).length() }, failure ?: interrupted)
    }

  private fun refreshStates(
    changed: String,
    failure: DictationPackFailure? = null,
  ) = _states.update { states ->
    states.mapValues { (pack, state) ->
      when {
        pack == changed -> storedState(pack, failure)
        state is DictationPackState.Downloading -> state
        else -> storedState(pack, (state as? DictationPackState.NotDownloaded)?.failure)
      }
    }
  }

  private fun setState(
    pack: String,
    state: DictationPackState,
  ) = _states.update { it + (pack to state) }

  private fun spaceNeeded(pack: String): Long = missing(pack).sumOf { it.bytes * 9 / 4 - partial(it).length() }

  private fun missing(pack: String) = assets(pack).filterNot { installed(it).exists() }

  private fun isInstalled(pack: String): Boolean = missing(pack).isEmpty()

  private fun assets(pack: String) = listOf(catalog.voiceDetector, catalog.packs.getValue(pack))

  private fun installed(asset: DictationCatalog.Asset) = File(directory, asset.sha256)

  private fun partial(asset: DictationCatalog.Asset) = File(directory, "${asset.sha256}.part")

  private fun delete(asset: DictationCatalog.Asset) {
    installed(asset).delete()
    partial(asset).delete()
  }
}
