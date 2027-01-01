package ai.openclaw.app.ui.chat

import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.voice.DictationCatalog
import ai.openclaw.app.voice.DictationPackFailure
import ai.openclaw.app.voice.DictationPackState
import ai.openclaw.app.voice.DictationPacks
import ai.openclaw.app.voice.TinyAsrTranscript
import android.Manifest
import android.app.Application
import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.ByteString.Companion.toByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.UUID
import java.util.zip.GZIPOutputStream
import kotlin.random.Random

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "pt-rBR")
class OnDeviceDictationTest {
  private val app = RuntimeEnvironment.getApplication() as Application
  private val server = MockWebServer()
  private val scope = CoroutineScope(Dispatchers.IO)
  private val directory = app.noBackupFilesDir.resolve(UUID.randomUUID().toString())
  private val prefs = SecurePrefs(app, app.getSharedPreferences(UUID.randomUUID().toString(), Context.MODE_PRIVATE))
  private val detector = gzip(Random(1).nextBytes(2_000))
  private val model = gzip(Random(2).nextBytes(400_000))

  @Before
  fun start() = server.start()

  @After
  fun stop() {
    scope.cancel()
    server.shutdown()
  }

  @Test
  fun interruptedPackContinuesAtTheNextDictationAndCanBeRemoved() {
    val packs = packs()
    assertEquals("en-es-it-pt", packs.packToOffer())
    server.enqueue(partialContent(detector))
    server.enqueue(partialContent(model).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
    packs.answerOffer("en-es-it-pt", accepted = true)
    assertEquals(DictationPackFailure.Interrupted, (await(packs) { it is DictationPackState.NotDownloaded } as DictationPackState.NotDownloaded).failure)
    assertNull(packs.readyFiles())
    server.takeRequest()
    server.takeRequest()

    val stored = directory.resolve("${sha256(model)}.part").length().toInt()
    assertTrue(stored in 1 until model.size)
    assertEquals(DictationPackFailure.Interrupted, (packs().states.value["en-es-it-pt"] as DictationPackState.NotDownloaded).failure)
    server.enqueue(partialContent(model.copyOfRange(stored, model.size)))
    assertNull(packs.packToOffer())
    await(packs) { it is DictationPackState.Downloaded }
    assertEquals("bytes=$stored-", server.takeRequest().getHeader("Range"))
    assertEquals("pt", packs.readyFiles()?.languageCode)
    assertEquals(400_000L, packs.readyFiles()?.model?.length())

    packs.remove("en-es-it-pt")
    await(packs) { it is DictationPackState.NotDownloaded }
    assertEquals(emptyList<String>(), directory.list()?.toList())
  }

  @Test
  fun fullStorageStopsBeforeDownloading() {
    val packs = packs(freeBytes = 1_000)
    packs.download("en-es-it-pt")
    assertEquals(DictationPackFailure.Storage, (await(packs) { it is DictationPackState.NotDownloaded } as DictationPackState.NotDownloaded).failure)
    assertEquals(0, server.requestCount)
  }

  @Test
  fun deviceLanguageSelectsItsPack() {
    val manifest =
      app.assets
        .open("dictation-packs.json")
        .bufferedReader()
        .use { it.readText() }
    val catalog = DictationCatalog.parse(manifest)
    val codes = listOf("pt-BR", "zh-TW", "zh-Hant-HK", "sr-Latn-RS", "iw-IL", "in-ID", "nb-NO", "eu-ES").associateWith { catalog.language(Locale.forLanguageTag(it))?.code }
    assertEquals(
      mapOf(
        "pt-BR" to "pt",
        "zh-TW" to "zh-Hant",
        "zh-Hant-HK" to "zh-Hant",
        "sr-Latn-RS" to "sr_latn",
        "iw-IL" to "he",
        "in-ID" to "id",
        "nb-NO" to "no-Bokmål",
        "eu-ES" to null,
      ),
      codes,
    )
  }

  @Test
  fun unusableEngineFallsBackToSystemRecognitionForTheSameTap() {
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    val packs = packs()
    directory.mkdirs()
    listOf(detector, model).forEach { directory.resolve(sha256(it)).writeText("unreadable") }
    val system = SystemRecognizer()
    val recognizer = OnDeviceDictationRecognizer(app, packs, system)

    recognizer.start {}
    assertFalse(system.started)
    withDeadline { !system.started }
    recognizer.destroy()
  }

  @Test
  fun transcriptJoinsWordsAndEndsAfterSilence() {
    val transcript = TinyAsrTranscript()
    transcript.apply("""[{"type":"commit","words":[{"text":"Abre","start":0.4,"end":0.8}]},{"type":"partial","open":[{"text":"o","start":1.0,"end":1.1}],"tail":[{"text":"chat...","start":1.2,"end":1.5}]}]""")
    transcript.apply("""[{"type":"partial","open":[],"tail":[]}]""")
    assertEquals("Abre o chat", transcript.text)
    transcript.apply("""[{"type":"commit","words":[{"text":"o","start":1.0,"end":1.1},{"text":"chat","start":1.2,"end":1.5},{"text":".","start":1.5,"end":1.6,"join":true}]},{"type":"eou","at":1.9,"p":0.9}]""")
    assertEquals("Abre o chat.", transcript.text)
    assertFalse(transcript.speechEnded(5.0))
    assertTrue(transcript.speechEnded(6.0))
  }

  private class SystemRecognizer : ChatDictationRecognizer {
    @Volatile var started = false
    override val isAvailable = true

    override fun start(onEvent: (ChatDictationRecognitionEvent) -> Unit) {
      started = true
    }

    override fun finish() = Unit

    override fun cancel() = Unit

    override fun destroy() = Unit
  }

  private fun packs(freeBytes: Long = Long.MAX_VALUE) =
    DictationPacks(
      catalog =
        DictationCatalog(
          modelBaseUrl = server.url("/").toString(),
          voiceDetector = DictationCatalog.Asset("vad.gz", detector.size.toLong(), sha256(detector)),
          packs = mapOf("en-es-it-pt" to DictationCatalog.Asset("model.gz", model.size.toLong(), sha256(model))),
          languages = mapOf("pt" to DictationCatalog.Language("en-es-it-pt", "pt")),
        ),
      engineIncluded = true,
      directory = directory,
      prefs = prefs,
      scope = scope,
      freeBytes = { freeBytes },
    )

  private fun await(
    packs: DictationPacks,
    condition: (DictationPackState) -> Boolean,
  ): DictationPackState = runBlocking { withTimeout(10_000) { packs.states.first { condition(it.getValue("en-es-it-pt")) }.getValue("en-es-it-pt") } }

  private fun withDeadline(waiting: () -> Boolean) {
    val deadline = System.nanoTime() + 10_000_000_000
    while (waiting()) {
      check(System.nanoTime() < deadline) { "Timed out" }
      shadowOf(app.mainLooper).idle()
      Thread.sleep(10)
    }
  }

  private fun partialContent(content: ByteArray) = MockResponse().setResponseCode(206).setBody(Buffer().write(content))

  private fun gzip(content: ByteArray): ByteArray = ByteArrayOutputStream().also { bytes -> GZIPOutputStream(bytes).use { it.write(content) } }.toByteArray()

  private fun sha256(content: ByteArray): String = content.toByteString().sha256().hex()
}
